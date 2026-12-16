import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { decodeFieldReportBatch } from "../../../field-reports/src/contract.ts";
import { AGENT_MARKERS } from "../../../src/assembly/identity.ts";
import { observeSharing } from "../../../src/assembly/report-sharing-observations.ts";
import { dispatch } from "../../../src/surface/dispatch.ts";
import { version } from "../../../src/version.ts";
import { failure } from "../../../src/surface/result.ts";
import { approvalReply } from "../../fixtures/owner-approval.mjs";
import { candidate, fakeCatalog } from "../../surface/fixtures/catalog.ts";
import { tracker } from "./debug-fixtures.ts";
import {
  type open,
  readDeviceReport,
  reportFixture as baseReportFixture,
  withDeviceReportState,
} from "./fixtures.ts";
import { namespace, ok } from "./probes.ts";

setDefaultTimeout(30_000);

type Row = Record<string, unknown>;
type Cli = Awaited<ReturnType<typeof open>>["cli"];

async function reportRows(device: string) {
  return withDeviceReportState(device, async (state) => {
    const owner = await state.open(false);
    return owner?.list(namespace) ?? [];
  });
}

function frictionCatalog(op: string) {
  return {
    ...fakeCatalog([candidate(op)]),
    invoke: () =>
      Promise.resolve(failure("REVISION_CONFLICT", "privacy friction fixture")),
  };
}

async function captureFriction(
  f: ReturnType<typeof baseReportFixture>,
  op: string,
) {
  mkdirSync(f.device, { recursive: true });
  await f.withAssembly(async ({ options }) => {
    const result = await dispatch(
      frictionCatalog(op),
      op,
      { value: "private friction input" },
      options,
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code: "REVISION_CONFLICT" },
    });
  });
  const row = (await reportRows(f.device)).find(({ key }) => key !== undefined);
  expect(row?.value).toMatchObject({ kind: "friction", op });
  return String(row?.key);
}

function sharingFixture() {
  return baseReportFixture(undefined, {
    tty: () => ({ stdin: true, stderr: true }),
    confirm: () => Promise.resolve(false),
    code: (_ask, code) => Promise.resolve(code),
  });
}

async function person<T>(run: () => Promise<T>): Promise<T> {
  const previous = [...AGENT_MARKERS, "FORGE_HARNESS"].map(
    (key) => [key, process.env[key]] as const,
  );
  for (const [key] of previous) delete process.env[key];
  try {
    return await run();
  } finally {
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
}

test("friction-rows-stay-out-of-the-shared-batch", async () => {
  using f = sharingFixture();
  const dayMs = 86_400_000;
  const start = Date.UTC(2026, 11, 2);
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    const op = "sharefriction.write";
    const frictionFingerprint = await captureFriction(f, op);
    await f.withAssembly(async ({ cli, options }) => {
      const consent = await person(() => cli(["report", "share", "on"]));
      expect(ok(consent.envelope).enabled).toBe(true);
      const result = await dispatch(
        frictionCatalog(op),
        op,
        { value: "private friction input" },
        options,
      );
      expect(result).toMatchObject({ ok: false });
      const filed = await cli(["report", "create", "Ordinary sharing report"]);
      expect(filed.envelope).toMatchObject({ ok: true });
      await withDeviceReportState(f.device, async (state) => {
        const owner = await state.open(true);
        observeSharing(
          owner!,
          undefined,
          {
            labels: [],
            context: { forgeVersion: version, os: "linux", harness: "cli" },
            now: Date.now,
          },
          frictionFingerprint,
          "friction",
        );
      });
      clock.mockReturnValue(start + dayMs);
      const preview = ok((await cli(["report", "preview"])).envelope);
      expect(typeof preview.body).toBe("string");
      const bytes = new TextEncoder().encode(String(preview.body));
      const batch = await decodeFieldReportBatch(bytes, Date.now());
      expect(batch.batch.reports).toHaveLength(1);
      expect(batch.batch.reports[0]).toMatchObject({ kind: "bug" });
      expect(String(preview.body)).not.toContain("friction");
    });
  } finally {
    clock.mockRestore();
  }
});

async function configure(cli: Cli, input: object) {
  const first = await cli([
    "report",
    "configure",
    "--input",
    JSON.stringify(input),
  ]);
  const approval = approvalReply(first.envelope);
  const reply = await cli([
    "report",
    "configure",
    "--input",
    JSON.stringify({ ...input, approval }),
  ]);
  expect(reply.envelope).toMatchObject({ ok: true });
}

test("friction-rows-cannot-be-promoted", async () => {
  using f = baseReportFixture();
  const pinned = await tracker(f);
  const op = "promotefriction.write";
  const fingerprint = await captureFriction(f, op);
  await f.withAssembly(async ({ cli }) => {
    await configure(cli, { level: "debug", tracker: pinned.storeId });
    const reply = await cli(["report", "promote", fingerprint]);
    expect(reply.envelope).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
  });
  const { row } = await readDeviceReport(
    f.device,
    "~builtin/forge-report-settings-v1",
    "settings",
  );
  expect(JSON.stringify(row?.value)).not.toContain(fingerprint);
  let items: Row[] = [];
  await f.withAssembly(
    async ({ call }) => {
      items = ok(await call("issue.list", { limit: 1000 })).items as Row[];
    },
    undefined,
    pinned.root,
  );
  expect(
    items.filter(
      (item) =>
        typeof item.body === "string" && item.body.includes(fingerprint),
    ),
  ).toEqual([]);
});
