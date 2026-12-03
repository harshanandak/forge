import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFieldReportBatch } from "../../../field-reports/src/contract.ts";
import { dispatch } from "../../../src/surface/dispatch.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import { version } from "../../../src/version.ts";
import { approvalReply } from "../../fixtures/owner-approval.mjs";
import { setLevel } from "./debug-fixtures.ts";
import {
  type open,
  readDeviceReport,
  reportFixture,
  withDeviceReportState,
} from "./fixtures.ts";
import { keyFor, namespace, ok } from "./probes.ts";

setDefaultTimeout(30_000);

type Fixture = ReturnType<typeof reportFixture>;
type Cli = Awaited<ReturnType<typeof open>>["cli"];
const sharing = "~builtin/forge-report-sharing-v1";
const dayMs = 86_400_000;
const start = Date.UTC(2026, 11, 1);
const markers = [
  "fixture-secret-value",
  "/home/albatross-observation/private.txt",
  "albatross-observation",
  "repo-privacy-fixture",
  "project-privacy-fixture",
];
const message = `Could not save the observation. Password: ${markers.join(" ")}`;
const rows = async (f: Fixture) =>
  (await readDeviceReport(f.device, sharing, "policy")).rows;
const share = (cli: Cli, mode: "on" | "off", approval?: unknown) =>
  cli(
    approval
      ? ["report", "share", "--input", JSON.stringify({ mode, approval })]
      : ["report", "share", "--mode", mode],
  );

async function consent(cli: Cli, mode: "on" | "off") {
  const first = await share(cli, mode);
  expect(first.envelope).toMatchObject({
    ok: false,
    error: { code: "APPROVAL_REQUIRED" },
  });
  const approval = approvalReply(first.envelope);
  const result = (await share(cli, mode, approval)).envelope;
  expect(ok(result).enabled).toBe(mode === "on");
  return approval;
}

async function payload(preview: Record<string, unknown>, now: number) {
  expect(typeof preview.body).toBe("string");
  const body = String(preview.body);
  const bytes = new TextEncoder().encode(body);
  expect(preview.byteCount).toBe(bytes.length);
  const encoded = await decodeFieldReportBatch(bytes, now);
  expect(body).toBe(encoded.body);
  return encoded.batch;
}

test("fresh sharing reads are off, write-free, and show only an example", async () => {
  using f = reportFixture();
  f.configure({});
  await f.withAssembly(
    async ({ call, cli }) => {
      expect(ok(await call("report.sharing", {}))).toEqual({
        enabled: false,
        reason: "off",
        policyVersion: 1,
        revision: 0,
        lastSuccessfulBatchDay: null,
        nextEligibleAttempt: null,
      });
      expect(ok(await call("report.preview", {}))).toMatchObject({
        body: null,
        byteCount: 0,
        example: "Forge bug report; operation unknown; code unknown.",
      });
      expect(
        (await cli(["report", "share", "--mode", "on", "--dry-run"])).envelope,
      ).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
      expect(existsSync(f.device)).toBe(false);
      expect(ok(await call("report.create", { message })).count).toBe(1);
      expect(await rows(f)).toEqual([]);
    },
    {
      env: {
        HOME: f.home,
        USERPROFILE: f.home,
        CI: "true",
        FORGE_REPORT_SHARING: "on",
      },
    },
  );
});

test("share requires exact approval and keeps the debugging setting independent", async () => {
  using f = reportFixture();
  using other = reportFixture();
  await f.withAssembly(async ({ assembly, call, cli, options }) => {
    const refusal = await dispatch(
      assembly.catalog,
      "report.share",
      { mode: "on" },
      { ...options, caller: "human" },
    );
    expect(refusal).toMatchObject({
      ok: false,
      error: { code: "APPROVAL_REQUIRED" },
    });
    const approval = approvalReply(refusal);
    await other.withAssembly(async ({ cli }) => {
      expect((await share(cli, "on", approval)).envelope.ok).toBe(false);
    });
    for (const [mode, evidence] of [
      ["off", approval],
      ["on", { ...approval, quote: "yes to all" }],
    ] as const)
      expect((await share(cli, mode, evidence)).envelope.ok).toBe(false);
    expect(await rows(f)).toEqual([]);
    await setLevel(cli, "debug");
    const used = await consent(cli, "on");
    const saved = await rows(f);
    expect(saved.map(({ key }) => key).sort()).toEqual(["identity", "policy"]);
    expect((await share(cli, "on", used)).envelope.ok).toBe(false);
    expect(await rows(f)).toEqual(saved);
    await consent(cli, "off");
    expect(ok(await call("report.sharing", {}))).toMatchObject({
      enabled: false,
      revision: 2,
    });
    expect(
      (await rows(f))
        .filter(({ key }) => key !== "policy")
        .every(({ value }) => value === null),
    ).toBe(true);
    const debug = await readDeviceReport(
      f.device,
      "~builtin/forge-report-settings-v1",
      "settings",
    );
    expect(debug.row?.value).toMatchObject({ level: "debug" });
  });
});

test("DO_NOT_TRACK suppresses capture and preview without rewriting saved consent", async () => {
  using f = reportFixture();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await f.withAssembly(async ({ cli }) => {
      await consent(cli, "on");
    });
    const saved = await rows(f);
    for (const value of ["1", "false", " "]) {
      await f.withAssembly(
        async ({ call }) => {
          expect(ok(await call("report.sharing", {}))).toMatchObject({
            enabled: true,
            reason: "do-not-track",
          });
          expect(
            ok(await call("report.create", { message })).count,
          ).toBeGreaterThan(0);
          expect(ok(await call("report.preview", {}))).toMatchObject({
            body: null,
            byteCount: 0,
          });
        },
        { env: { HOME: f.home, USERPROFILE: f.home, DO_NOT_TRACK: value } },
      );
    }
    expect(await rows(f)).toEqual(saved);
    await f.withAssembly(
      async ({ call }) => {
        expect(ok(await call("report.sharing", {}))).toMatchObject({
          reason: "ready",
        });
        await call("report.create", { message });
        clock.mockReturnValue(start + dayMs);
        expect(
          (await payload(ok(await call("report.preview", {})), Date.now()))
            .reports[0]?.count,
        ).toBe(1);
      },
      { env: { HOME: f.home, USERPROFILE: f.home, DO_NOT_TRACK: "0" } },
    );
  } finally {
    clock.mockRestore();
  }
});

test("preview encodes only post-consent daily observations and fixed public fields", async () => {
  using f = reportFixture();
  writeFileSync(
    join(f.root, ".forge", "project.json"),
    JSON.stringify({
      schema: 1,
      id: "7d7775a5-3784-4869-9eaf-369406fa2a45",
      name: markers[4],
    }),
  );
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await f.withAssembly(async ({ call, cli }) => {
      const old = ok(await call("report.create", { message, kind: "suggest" }));
      expect(old.count).toBe(1);
      clock.mockReturnValue(start + dayMs + 123);
      await consent(cli, "on");
      expect(ok(await call("report.preview", {})).body).toBeNull();
      for (const count of [2, 3])
        expect(
          ok(await call("report.create", { message, kind: "suggest" })),
        ).toMatchObject({ fingerprint: old.fingerprint, count });
      expect(ok(await call("report.preview", {})).body).toBeNull();
      clock.mockReturnValue(start + 2 * dayMs);
      const saved = await readDeviceReport(f.device, sharing, "policy");
      const preview = ok(await call("report.preview", {}));
      const batch = await payload(preview, Date.now());
      expect(batch).toMatchObject({
        schemaVersion: "forge.field-reports/1",
        day: "2026-12-02",
      });
      expect(batch.reports).toEqual([
        {
          fingerprint: String(old.fingerprint),
          kind: "suggest",
          count: 2,
          firstSeen: "2026-12-02T00:00:00.000Z",
          lastSeen: "2026-12-02T00:00:00.000Z",
          forgeVersion: version,
          os: process.platform,
          harness: "cli",
          op: "unknown",
          code: "unknown",
          line: "Forge suggest report; operation unknown; code unknown.",
        },
      ]);
      const status = ok(await call("report.sharing", {}));
      expect(JSON.stringify(status).includes(batch.installId)).toBe(false);
      expect(ok(await call("report.preview", {}))).toEqual(preview);
      expect(await readDeviceReport(f.device, sharing, "policy")).toEqual(
        saved,
      );
      for (const item of [status, preview, ...saved.rows, ...saved.events])
        for (const marker of markers)
          expect(JSON.stringify(item).includes(marker)).toBe(false);
    });
  } finally {
    clock.mockRestore();
  }
});

test("identity rotates on the UTC boundary and revocation discards pending data", async () => {
  using f = reportFixture();
  const clock = spyOn(Date, "now").mockReturnValue(start + dayMs / 2);
  try {
    await f.withAssembly(async ({ call, cli }) => {
      await consent(cli, "on");
      const file = () => call("report.create", { message: "Check the clock" });
      const preview = () => call("report.preview", {}).then(ok);
      await file();
      clock.mockReturnValue(start + 29 * dayMs + dayMs - 1);
      expect((await preview()).body).toBeNull();
      await file();
      clock.mockReturnValue(start + 30 * dayMs);
      const before = await preview();
      const original = (await payload(before, Date.now())).installId;
      await file();
      expect(await preview()).toEqual(before);
      const recent = await rows(f);
      clock.mockReturnValue(start + 29 * dayMs);
      expect(ok(await call("report.sharing", {}))).toMatchObject({
        reason: "clock",
      });
      await file();
      expect(await rows(f)).toEqual(recent);
      clock.mockReturnValue(start + 37 * dayMs);
      const rotated = await payload(await preview(), Date.now());
      expect(rotated.installId).not.toBe(original);
      expect(rotated.reports[0]).toMatchObject({
        fingerprint: keyFor("Check the clock"),
        count: 1,
      });
      await consent(cli, "off");
      expect((await preview()).body).toBeNull();
      await consent(cli, "on");
      await file();
      clock.mockReturnValue(start + 38 * dayMs);
      const enabledAgain = await payload(await preview(), Date.now());
      expect([original, rotated.installId]).not.toContain(
        enabledAgain.installId,
      );
      expect(enabledAgain.reports[0]?.count).toBe(1);
      const local = await readDeviceReport(
        f.device,
        namespace,
        keyFor("Check the clock"),
      );
      expect(local.row?.value).toMatchObject({ count: 5 });
    });
  } finally {
    clock.mockRestore();
  }
});

test("malformed or unsupported policy remains off", async () => {
  for (const value of [
    { enabled: true },
    { enabled: true, policyVersion: 999 },
  ]) {
    using f = reportFixture();
    f.configure({ report: { source: { builtin: "forge/report" } } });
    await withDeviceReportState(f.device, async (state) => {
      (await state.open(true))!.put(
        sharing,
        "policy",
        value,
        { kind: "human", id: "fixture" },
        { expectRevision: 0 },
      );
    });
    const original = await rows(f);
    await f.withAssembly(async ({ call }) => {
      expect(ok(await call("report.sharing", {}))).toMatchObject({
        enabled: false,
        reason: "off",
      });
      expect(ok(await call("report.create", { message })).count).toBe(1);
      expect(ok(await call("report.preview", {})).body).toBeNull();
    });
    expect(await rows(f)).toEqual(original);
  }
});

test("MCP exposes sharing reads and guards the consent write", async () => {
  using f = reportFixture();
  writeFileSync(
    f.config,
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {},
      mcp: {
        readOnly: true,
        expose: ["report.share", "report.sharing", "report.preview"],
      },
    }),
  );
  await f.withAssembly(async ({ assembly, options }) => {
    const mcp = createMcpHandlers(
      assembly.mcpCatalog,
      {
        readOnly: true,
        expose: ["report.share", "report.sharing", "report.preview"],
      },
      options,
    );
    const names = mcp.listTools().map(({ name }) => name);
    expect(names).toContain("report_sharing");
    expect(names).toContain("report_preview");
    expect(names).not.toContain("report_share");
    expect(await mcp.callTool("report_sharing", {})).toMatchObject({
      ok: true,
      result: { enabled: false, reason: "off" },
    });
    expect(await mcp.callTool("report_preview", {})).toMatchObject({
      ok: true,
      result: { body: null, byteCount: 0 },
    });
    expect(await rows(f)).toEqual([]);
  });
});
