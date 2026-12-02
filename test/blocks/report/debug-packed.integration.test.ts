import { expect, setDefaultTimeout, test } from "bun:test";
import {
  withCliOwnerApproval,
  approvalReply,
} from "../../fixtures/owner-approval.mjs";
import { briefFor, bundleKey, latest } from "./debug-fixtures.ts";
import { packedReportFixture } from "./packed-fixtures.ts";
import {
  fingerprint,
  keyFor,
  namespace,
  ok,
  stageProbe,
  summary,
} from "./probes.ts";

setDefaultTimeout(30_000);
const list = { method: "tools/list", params: {} };
const tools = (value: unknown) =>
  (value as { tools: { name: string; annotations?: unknown }[] }).tools;
const tool = (name: string, args: object) => ({
  method: "tools/call",
  params: { name, arguments: args },
});
const input = { fingerprint, bundle: true };
const show = tool("report_show", input);
const catalog = (op: string, input: object) =>
  tool("catalog_call", { op, input });
const configure = (input: object) => tool("report_configure", input);
const create = tool("report_create", { message: summary });
const readonly = { readOnly: true, expose: ["report"] };

test("R9 installed CLI and MCP expose show only by selection and read it in read-only mode", async () => {
  using f = packedReportFixture();
  const hidden = await f.mcp([
    list,
    show,
    catalog("report.show", input),
    {
      method: "resources/list",
      params: {},
    },
  ]);
  expect(tools(hidden.results[0]).map(({ name }) => name)).not.toContain(
    "report_show",
  );
  expect(hidden.results[1]).toEqual({
    error: { code: -32602, message: "Unknown tool." },
  });
  expect(f.mcpEnvelope(hidden.results[2])).toMatchObject({
    ok: false,
    error: { code: "UNKNOWN_COMMAND" },
  });
  expect(JSON.stringify(hidden.results[3])).not.toContain("skill://report/");

  f.configureMcp({ expose: ["report"] });
  const challenge = await f.mcp([configure({ level: "debug" })]);
  const approval = approvalReply(f.mcpEnvelope(challenge.results[0]));
  const privateInput = "FixturePackedBundlePrivateValue";
  const message = `Review with --token ${privateInput}`;
  const key = keyFor("Review with [redacted]");
  const writes = await f.mcp([
    configure({ level: "debug", approval }),
    tool("report_create", { message }),
  ]);
  expect(ok(f.mcpEnvelope(writes.results[0]))).toMatchObject({
    level: "debug",
  });
  expect(ok(f.mcpEnvelope(writes.results[1]))).toMatchObject({
    fingerprint: key,
    count: 1,
  });
  const saved = await f.read(namespace, key);
  const bundle = latest(saved, key)?.value as {
    fingerprint: string;
    revision: number;
  };
  const help = f.cli(["report", "show", "--help"]);
  expect(help.status).toBe(0);
  expect(help.stdout).toContain("--bundle");
  const cli = f.cli(["report", "show", key, "--bundle"]);
  expect(cli.status, "R9 installed CLI supports show").toBe(0);
  const envelope = f.envelope(cli.stdout);
  expect(ok(envelope)).toEqual({
    report: expect.objectContaining({ fingerprint: key, count: 1 }),
    bundle,
    brief: briefFor(bundle),
    posting: "unlinked",
  });
  expect(bundle).toMatchObject({ build: { bun: "unavailable" } });
  expect(f.cli(["--text", "report", "show", key, "--bundle"]).stdout).toContain(
    "Recent operations are limited",
  );

  f.configureMcp(readonly);
  const args = { fingerprint: key, bundle: true };
  const response = await f.mcp([
    list,
    tool("report_show", args),
    create,
    configure({ level: "local" }),
  ]);
  expect(
    tools(response.results[0]).find(({ name }) => name === "report_show"),
  ).toMatchObject({
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  });
  expect(f.mcpEnvelope(response.results[1])).toEqual(envelope);
  for (const refused of response.results.slice(2))
    expect(refused).toEqual({
      error: { code: -32602, message: "Unknown tool." },
    });
  f.configureMcp({ ...readonly, budget: 0 });
  const overflow = await f.mcp([
    list,
    catalog("report.show", args),
    catalog("report.create", { message }),
  ]);
  expect(tools(overflow.results[0]).map(({ name }) => name)).not.toContain(
    "report_show",
  );
  expect(f.mcpEnvelope(overflow.results[1])).toEqual(envelope);
  expect(f.mcpEnvelope(overflow.results[2])).toMatchObject({
    ok: false,
    error: { code: "UNKNOWN_COMMAND" },
  });
  expect(await f.read(namespace, key)).toEqual(saved);
  expect([
    hidden.stderr,
    challenge.stderr,
    writes.stderr,
    cli.stderr,
    response.stderr,
    overflow.stderr,
  ]).toEqual(["", "", "", "", "", ""]);
  expect(
    JSON.stringify([hidden, challenge, writes, cli, response, overflow]),
  ).not.toContain(privateInput);
});

test("R9 renamed shipped show keeps its provenance and an admitted same-id show gets ordinary state", async () => {
  using f = packedReportFixture();
  const builtin = {
    source: { builtin: "forge/report" },
    rename: { report: "diagnostic" },
  };
  stageProbe(f.root, "probe", "packed-probe", "show");
  const run = withCliOwnerApproval((args: string[], expected = 0) => {
    const response = f.cli(args);
    expect(response.status, response.stderr + response.stdout).toBe(expected);
    return f.envelope(response.stdout);
  });
  const added = ok(run(["block", "add", "./probe"]));
  expect(added).toMatchObject({ blockId: "forge/report", admitted: false });
  ok(run(["block", "admit", String(added.digest)]));
  const blocks = {
    builtin,
    probe: { source: { path: "./probe" }, rename: { report: "probe" } },
  };
  f.configureMcp({ expose: ["diagnostic", "probe"], readOnly: true }, blocks);
  const configure = ["diagnostic", "configure", "--input"];
  const level = "debug";
  const approval = approvalReply(
    run([...configure, JSON.stringify({ level })], 1),
  );
  expect(
    ok(run([...configure, JSON.stringify({ level, approval })])),
  ).toMatchObject({ level });
  expect(ok(run(["diagnostic", "create", summary]))).toMatchObject({
    fingerprint,
  });
  const stored = ok(run(["diagnostic", "show", fingerprint, "--bundle"]));
  const bundle = latest(await f.read(namespace, fingerprint));
  expect(bundle).toBeDefined();
  expect(stored.bundle).toEqual(bundle!.value);
  const response = await f.mcp([
    list,
    tool("diagnostic_show", input),
    tool("probe_show", { key: bundleKey(fingerprint) }),
    show,
    {
      method: "resources/read",
      params: { uri: "skill://diagnostic/reference.md" },
    },
  ]);
  expect(ok(f.mcpEnvelope(response.results[1]))).toEqual(stored);
  expect(ok(f.mcpEnvelope(response.results[2]))).toEqual({
    host: false,
    row: null,
    list: [],
    range: [],
    history: [],
    events: [],
  });
  expect(response.results[3]).toEqual({
    error: { code: -32602, message: "Unknown tool." },
  });
  expect(JSON.stringify(response.results[4])).toContain("diagnostic.show");
  expect(JSON.stringify(response.results[4])).not.toContain(
    "diagnostic.create",
  );
  expect(response.stderr).toBe("");
});
