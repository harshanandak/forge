import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readReportSettings } from "../../../src/assembly/report-settings.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import { dispatch, record } from "../../../src/surface/dispatch.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import { approvalReply } from "../../fixtures/owner-approval.mjs";
import {
  type open,
  readDeviceReport,
  reportFixture,
  withDeviceReportState,
} from "./fixtures.ts";
import {
  fingerprint,
  keyFor,
  namespace,
  ok,
  stageProbe,
  summary,
} from "./probes.ts";

setDefaultTimeout(30_000);

type Fixture = ReturnType<typeof reportFixture>;
type Opened = Awaited<ReturnType<typeof open>>;
const settingsNamespace = "~builtin/forge-report-settings-v1";
const projectId = "7d7775a5-3784-4869-9eaf-369406fa2a45";
const replacementId = "cc424fc6-1a83-463b-aa8d-4cde59031fa7";
const unlinked = "Show separate next action";
const settings = (f: Fixture) =>
  readDeviceReport(f.device, settingsNamespace, "settings");
const debug = { level: "debug" };
const local = { level: "local" };

function args(input: object, noun = "report") {
  return [noun, "configure", "--input", JSON.stringify(input)];
}

async function configure(cli: Opened["cli"], input: object, noun = "report") {
  const first = await cli(args(input, noun));
  const envelope = first.envelope;
  const evidence =
    envelope?.ok === false && envelope.error.code === "APPROVAL_REQUIRED"
      ? approvalReply(envelope)
      : {
          request: "unissued-fixture",
          quote: "yes",
          source: { harness: "fixture", thread: "fixture" },
        };
  return {
    first,
    reply: await cli(args({ ...input, approval: evidence }, noun)),
  };
}

function refused(reply: ResultEnvelope | undefined, code: string) {
  expect(reply).toMatchObject({ ok: false, error: { code } });
}

async function tracker(f: Fixture, id = projectId) {
  const root = join(
    f.root,
    id === projectId ? "pinned-tracker" : "other-tracker",
  );
  mkdirSync(join(root, ".forge"), { recursive: true });
  const manifest = join(root, ".forge", "project.json");
  writeFileSync(manifest, JSON.stringify({ schema: 1, id }));
  writeFileSync(
    join(root, ".forge", "config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        work: {
          source: { builtin: "forge/work" },
          config: { idPrefix: "fixture" },
        },
      },
    }),
  );
  let issue = "";
  let another = "";
  await f.withAssembly(
    async ({ call }) => {
      issue = String(
        ok(await call("issue.create", { title: "Existing issue" })).id,
      );
      another = String(
        ok(await call("issue.create", { title: "Different issue" })).id,
      );
      expect(issue).not.toBe(another);
      expect(ok(await call("issue.show", { id: issue })).title).toBe(
        "Existing issue",
      );
    },
    undefined,
    root,
  );
  const state = new LocalState(join(root, ".forge", "state.sqlite"));
  try {
    const row = (await state.open(false))?.get(
      "forge/core-project",
      "identity",
    );
    expect(row?.value).toMatchObject({ projectId: id });
    const storeId = String((row?.value as { id?: string }).id);
    expect(storeId).toMatch(/^[a-f0-9]{16}$/u);
    return { root, manifest, storeId, issue, another };
  } finally {
    await state.close();
  }
}

test("R1 approved debug setting persists across assemblies and keeps its root private", async () => {
  using f = reportFixture();
  f.configure({});
  expect((await settings(f)).rows).toEqual([]);
  const t = await tracker(f);
  await f.withAssembly(async ({ cli }) => {
    const { first, reply } = await configure(cli, {
      ...debug,
      tracker: t.storeId,
    });
    expect(reply.envelope, "R1 approved device setting succeeds").toMatchObject(
      {
        ok: true,
        op: "report.configure",
        result: { level: "debug", revision: 1 },
      },
    );
    refused(first.envelope, "APPROVAL_REQUIRED");
    for (const output of [reply.stdout, first.stdout])
      expect(output).not.toContain("pinned-tracker");
  });
  const saved = await settings(f);
  expect(saved.row).toMatchObject({
    revision: 1,
    value: {
      level: "debug",
      tracker: { storeId: t.storeId, projectId, root: t.root },
    },
  });
  await f.withAssembly(async ({ cli }) => {
    const { reply } = await configure(cli, local);
    expect(reply.envelope).toMatchObject({
      ok: true,
      result: { level: "local", revision: 2 },
    });
  });
  expect((await settings(f)).row).toMatchObject({
    revision: 2,
    value: { level: "local" },
  });
});

test("R2 approved link pins only the selected device report and existing issue", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  const other = await tracker(f, replacementId);
  await f.withAssembly(async ({ call, cli }) => {
    for (const message of [summary, unlinked]) {
      expect(ok(await call("report.create", { message }))).toMatchObject({
        fingerprint: keyFor(message),
      });
    }
    const input = { ...debug, tracker: t.storeId, fingerprint, issue: t.issue };
    const { reply } = await configure(cli, input);
    expect(
      reply.envelope,
      "R2 approved existing-issue link succeeds",
    ).toMatchObject({
      ok: true,
      result: { level: "debug", revision: 1 },
    });
    const saved = await settings(f);
    expect(saved.row?.value).toMatchObject({
      tracker: { storeId: t.storeId, projectId },
      links: { [fingerprint]: t.issue },
    });
    expect((saved.row?.value as { links: object }).links).toEqual({
      [fingerprint]: t.issue,
    });
    const first = (await cli(args(input))).envelope;
    const approval = approvalReply(first);
    for (const substitute of [
      { fingerprint: keyFor(unlinked) },
      { issue: t.another },
      { tracker: other.storeId },
    ]) {
      refused(
        (await cli(args({ ...input, ...substitute, approval }))).envelope,
        "APPROVAL_REQUIRED",
      );
    }
    refused(
      (await cli(args({ ...input, fingerprint: keyFor("Absent report") })))
        .envelope,
      "NOT_FOUND",
    );
    refused(
      (await cli(args({ ...input, issue: "fixture-99999" }))).envelope,
      "NOT_FOUND",
    );
    refused(
      (await cli(args({ ...debug, fingerprint }))).envelope,
      "INPUT_INVALID",
    );
    expect(await settings(f)).toEqual(saved);
    expect(
      (await configure(cli, { ...debug, tracker: other.storeId })).reply
        .envelope,
    ).toMatchObject({
      ok: true,
      result: { revision: 2 },
    });
    refused(
      (await cli(args({ ...input, approval }))).envelope,
      "APPROVAL_REQUIRED",
    );
  });
  const stored = record((await settings(f)).row?.value);
  expect(stored).toMatchObject({
    tracker: { storeId: other.storeId, projectId: replacementId },
  });
  expect(stored?.links).toStrictEqual({});
  await f.withAssembly(
    async ({ call }) => {
      for (const id of [t.issue, t.another]) {
        expect(ok(await call("issue.comments", { id })).records).toEqual([]);
      }
    },
    undefined,
    t.root,
  );
});

test("settings require exact owner evidence for this device and revision", async () => {
  using f = reportFixture();
  using foreign = reportFixture();
  await f.withAssembly(async ({ cli }) => {
    const approval = approvalReply((await cli(args(debug))).envelope);
    const pending = approvalReply((await cli(args(debug))).envelope);
    expect((await settings(f)).rows).toEqual([]);
    refused(
      (await cli(args({ ...debug, approved: true }))).envelope,
      "INPUT_INVALID",
    );
    await foreign.withAssembly(async ({ cli: anotherCli }) => {
      refused(
        (await anotherCli(args({ ...debug, approval }))).envelope,
        "APPROVAL_REQUIRED",
      );
    });
    expect((await cli(args({ ...debug, approval }))).envelope).toMatchObject({
      ok: true,
      result: { level: "debug", revision: 1 },
    });
    for (const evidence of [approval, pending])
      refused(
        (await cli(args({ ...debug, approval: evidence }))).envelope,
        "APPROVAL_REQUIRED",
      );
  });
  expect((await settings(f)).events).toHaveLength(1);
  expect((await settings(foreign)).rows).toEqual([]);
});

test("default filing and malformed private settings never turn on debug", async () => {
  using f = reportFixture();
  f.configure({ report: { source: { builtin: "forge/report" } } });
  const original = readFileSync(f.config);
  await f.withAssembly(
    async ({ call }) => {
      expect(
        ok(await call("report.create", { message: summary })),
      ).toMatchObject({
        fingerprint,
        count: 1,
        promotion: "unpromoted",
      });
    },
    {
      env: { HOME: f.home, USERPROFILE: f.home, FORGE_REPORTS_LEVEL: "debug" },
    },
  );
  expect((await settings(f)).rows).toEqual([]);
  await withDeviceReportState(f.device, async (state) => {
    (await state.open(true))!.put(
      settingsNamespace,
      "settings",
      {
        level: "debug",
        tracker: { storeId: 5 },
      },
      { kind: "human", id: "fixture" },
      { expectRevision: 0 },
    );
  });
  const saved = await settings(f);
  expect(readReportSettings(saved.row!.value)).toStrictEqual({
    level: "local",
    links: {},
  });
  await f.withAssembly(async ({ call }) => {
    expect(ok(await call("report.create", { message: summary }))).toMatchObject(
      { fingerprint, count: 2 },
    );
  });
  expect(
    (await readDeviceReport(f.device, namespace, fingerprint)).rows,
  ).toHaveLength(1);
  expect(await settings(f)).toEqual(saved);
  expect(readFileSync(f.config)).toEqual(original);
}, 30_000);

test("a replaced project identity or cloud binding refuses a pinned tracker", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  const input = { ...debug, tracker: t.storeId };
  let fetches = 0;
  const providers = {
    cloudLogin: {
      fetch: () => {
        fetches++;
        throw Error("Unexpected network call");
      },
    },
  };
  await f.withAssembly(async ({ cli }) => {
    const { reply } = await configure(cli, input);
    expect(reply.envelope).toMatchObject({ ok: true });
    const approval = approvalReply((await cli(args(input))).envelope);
    writeFileSync(t.manifest, JSON.stringify({ schema: 1, id: replacementId }));
    refused(
      (await cli(args({ ...input, approval }))).envelope,
      "INPUT_CONFLICT",
    );
    writeFileSync(t.manifest, JSON.stringify({ schema: 1, id: projectId }));
    writeFileSync(
      join(t.root, ".forge", "cloud.json"),
      JSON.stringify({
        schema: 1,
        identity: projectId,
        origin: "https://forge.example",
        project: "fixture",
      }),
    );
    refused((await cli(args({ ...input, approval }))).envelope, "UNAVAILABLE");
  }, providers);
  expect(fetches).toBe(0);
  expect((await settings(f)).events).toHaveLength(1);
});

test("renamed shipped configure needs MCP exposure and admitted copies get no capability", async () => {
  using f = reportFixture();
  const folder = "probe";
  stageProbe(f.root, folder, "configure");
  const codePath = join(f.root, folder, "index.cjs");
  for (const file of ["forge.block.json", "docs.json"]) {
    const path = join(f.root, folder, file);
    const copy = JSON.parse(readFileSync(path, "utf8")) as {
      operations: Record<string, unknown>;
    };
    copy.operations["report.configure"] = copy.operations["report.create"];
    writeFileSync(path, JSON.stringify(copy));
  }
  writeFileSync(
    codePath,
    'module.exports = { "report.create": () => ({}), "report.save": () => ({}), "report.configure": ({services:{state}}) => ({ configure: typeof state.host?.configure, direct: typeof state.configure }) };',
  );
  const blocks = {
    report: {
      source: { builtin: "forge/report" },
      rename: { report: "feedback" },
    },
    probe: { source: { path: "./probe" }, rename: { report: "probe" } },
  };
  f.configure(blocks);
  await f.withAssembly(async ({ call, cli }) => {
    const { digest } = ok(await call("block.add", { path: "./probe" }));
    ok(await call("block.admit", { digest }));
    expect(ok(await call("probe.configure", debug))).toEqual({
      configure: "undefined",
      direct: "undefined",
    });
    expect(
      (await configure(cli, debug, "feedback")).reply.envelope,
    ).toMatchObject({
      ok: true,
      op: "feedback.configure",
    });
  });
  for (const [mcp, allowed] of [
    [{}, false],
    [{ expose: ["feedback.configure"], readOnly: true }, false],
    [{ expose: ["feedback.configure"] }, true],
  ] as const) {
    writeFileSync(
      f.config,
      JSON.stringify({ schemaVersion: "forge.config/1", blocks, mcp }),
    );
    await f.withAssembly(async ({ assembly, options }) => {
      const handlers = createMcpHandlers(
        assembly.mcpCatalog,
        assembly.exposure,
        options,
      );
      expect(
        handlers.listTools().some(({ name }) => name === "feedback_configure"),
      ).toBe(allowed);
      const answer = await dispatch(
        assembly.mcpCatalog,
        "feedback.configure",
        debug,
        options,
      );
      expect(answer.ok ? "OK" : answer.error.code).toBe(
        allowed ? "APPROVAL_REQUIRED" : "UNKNOWN_COMMAND",
      );
    });
  }
  expect((await settings(f)).events).toHaveLength(1);
});

import { requireSignature } from "../../fixtures/require-signature.ts";
test("signed report configuration asks for a signature without suggesting a chat reply", async () => {
  using f = reportFixture();
  const sign = requireSignature(f.device, f.root);
  await f.withAssembly(async ({ cli }) => {
    const first = (await cli(args(local))).envelope;
    expect(JSON.stringify(first)).not.toContain("Reply exactly");
    const approval = await sign(first);
    expect((await cli(args({ ...local, approval }))).envelope).toHaveProperty(
      "ok",
      true,
    );
  });
}, 30000);
