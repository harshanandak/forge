import { expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { decodeFieldReportBatch } from "../../../field-reports/src/contract.ts";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import { record } from "../../../src/surface/dispatch.ts";
import {
  approvalReply,
  withCliOwnerApproval,
} from "../../fixtures/owner-approval.mjs";
import { packedConsumer } from "../../integration/packed-consumer.ts";
import { replaceOnce } from "./counterfactuals.ts";
import { latest } from "./debug-fixtures.ts";
import { withDeviceReportState } from "./fixtures.ts";
import { packedReportFixture } from "./packed-fixtures.ts";
import {
  filed,
  fingerprint,
  keyFor,
  namespace,
  proveCopies,
  start,
  summary,
} from "./probes.ts";

setDefaultTimeout(30_000);
const list = { method: "tools/list", params: {} };
const tools = (value: unknown) =>
  (value as { tools: { name: string }[] }).tools.map(({ name }) => name);
const tool = (name: string, args: object) => ({
  method: "tools/call",
  params: { name, arguments: args },
});
const envelope = (text: string) => JSON.parse(text) as ResultEnvelope;
const exposed = { expose: ["report.create"] };
const builtin = { source: { builtin: "forge/report" } };
const operation = tool("report_create", { message: summary });
const discovery = tool("catalog_call", {
  op: "report.create",
  input: { message: summary },
});
type Fixture = ReturnType<typeof packedReportFixture>;
const records = (f: Fixture) => fs.existsSync(join(f.device, "records.sqlite"));
function config(f: Fixture, mcp: object) {
  const text = JSON.stringify({
    schemaVersion: "forge.config/1",
    blocks: {},
    mcp,
  });
  fs.writeFileSync(f.config, text);
  return text;
}
function mcpEnvelope(value: unknown) {
  const result = value as {
    content: { text: string }[];
    structuredContent: ResultEnvelope;
  };
  expect(result.structuredContent).toEqual(envelope(result.content[0]!.text));
  return result.structuredContent;
}

test("the installed preview envelope exposes byte-exact UTF-8 through result.body", async () => {
  using f = packedReportFixture();
  const now = Date.UTC(2026, 11, 2);
  const clock = join(f.root, "preview-clock.mjs");
  f.env.NODE_OPTIONS = "--import=" + pathToFileURL(clock).href;
  fs.writeFileSync(clock, `Date.now = () => ${now - 86_400_000};`);
  const first = f.cli(["report", "share", "on"]);
  expect(envelope(first.stdout)).toMatchObject({
    ok: false,
    error: { code: "APPROVAL_REQUIRED" },
  });
  expect(record(envelope(first.stdout).result)?.request).toBeUndefined();
  await withDeviceReportState(f.device, async (state) => {
    const actor = { kind: "human", id: "packed-preview-fixture" } as const;
    (await state.open(true))!.putMany(
      "~builtin/forge-report-sharing-v2",
      [
        {
          key: "clock",
          expectRevision: 0,
          value: {
            version: 1,
            epoch: 1,
            day: now / 86_400_000 - 1,
          },
        },
        {
          key: "policy",
          expectRevision: 0,
          value: {
            enabled: true,
            policyVersion: 2,
            origin: "https://field-reports.invalid",
            consentAt: now - 86_400_000,
            consentDigest: `sha256:${"a".repeat(64)}`,
            confirmation: "attended-code",
          },
        },
      ],
      actor,
      {
        private: [
          {
            key: "identity",
            epoch: 1,
            value: { secret: "A".repeat(43), startDay: now / 86_400_000 - 1 },
          },
        ],
      },
    );
  });
  expect(f.cli(["report", "create", summary]).status).toBe(0);
  fs.writeFileSync(clock, `Date.now = () => ${now};`);
  const preview = f.cli(["report", "preview"]);
  expect(preview.status).toBe(0);
  const reply = envelope(preview.stdout);
  expect(reply.ok).toBe(true);
  if (!reply.ok) return;
  const result = record(reply.result);
  expect(typeof result?.body).toBe("string");
  const bytes = Buffer.from(String(result?.body), "utf8");
  expect(result?.byteCount).toBe(bytes.byteLength);
  const decoded = await decodeFieldReportBatch(bytes, now);
  expect(bytes).toEqual(Buffer.from(decoded.body, "utf8"));
  expect(decoded.batch.reports.map(({ fingerprint }) => fingerprint)).toEqual([
    "fp1:0d2be0fd68ce93a7659fbbcaca64e5b0a1a8381c9e609c553147f0d272217bc2",
  ]);
});

test("R3 installed CLI and exposed MCP replace the same private debug bundle", async () => {
  using f = packedReportFixture();
  config(f, exposed);
  const configure = ["report", "configure", "--input"];
  const first = f.cli([...configure, JSON.stringify({ level: "debug" })]);
  const approval = approvalReply(envelope(first.stdout));
  const enabled = f.cli([
    ...configure,
    JSON.stringify({ level: "debug", approval }),
  ]);
  expect(enabled.status).toBe(0);
  expect(envelope(enabled.stdout)).toMatchObject({
    ok: true,
    result: { level: "debug" },
  });
  const privateInput = "FixturePackedPrivateValue";
  const message = `Review with --token ${privateInput}`;
  const key = keyFor("Review with [redacted]");
  const filed = f.cli(["report", "create", message]);
  expect(filed.status).toBe(0);
  expect(envelope(filed.stdout)).toMatchObject({
    ok: true,
    result: { fingerprint: key, count: 1 },
    warnings: [],
  });
  const firstSaved = await f.read(namespace, key);
  expect(
    latest(firstSaved, key),
    "R3 packed CLI saves the first bundle",
  ).toMatchObject({
    revision: 1,
    value: {
      fingerprint: key,
      revision: 1,
      build: { bun: "unavailable" },
    },
  });
  const repeated = await f.mcp([tool("report_create", { message })]);
  expect(mcpEnvelope(repeated.results[0])).toMatchObject({
    ok: true,
    result: { fingerprint: key, count: 2 },
    warnings: [],
  });
  expect(filed.stderr).toBe("");
  expect(repeated.stderr).toBe("");
  const saved = await f.read(namespace, key);
  expect(latest(saved, key)).toMatchObject({
    revision: 2,
    value: {
      fingerprint: key,
      revision: 2,
      build: { bun: "unavailable" },
    },
  });
  expect(
    String(record(record(latest(saved, key)?.value)?.build)?.node),
  ).toMatch(/^\d+\.\d+\.\d+$/u);
  expect(JSON.stringify([filed, repeated, firstSaved, saved])).not.toContain(
    privateInput,
  );
});

test("packed report refuses missing entry, respects read-only MCP and rejects broken config", async () => {
  using f = packedReportFixture();
  missingEntry(f);
  config(f, {});
  const listed = await f.mcp([list]);
  expect(tools(listed.results[0])).toContain("report_create");
  expect(records(f)).toBe(false);
  config(f, { ...exposed, readOnly: true });
  const refused = await f.mcp([list, discovery, operation]);
  expect(tools(refused.results[0])).not.toContain("report_create");
  expect(mcpEnvelope(refused.results[1])).toMatchObject({
    error: { code: "UNKNOWN_COMMAND" },
  });
  expect(mcpEnvelope(refused.results[2])).toMatchObject({
    ok: false,
    error: { code: "UNKNOWN_COMMAND" },
  });
  expect(records(f)).toBe(false);
  fs.writeFileSync(f.config, "mcp: [");
  await expect(f.mcp([list])).rejects.toThrow(
    "Packed MCP exited 1 during initialize",
  );
});

test("packed report uses its exact namespace with lazy providers and isolates block copies", async () => {
  using f = packedReportFixture();
  const original = config(f, exposed);
  const before = start();
  const trace = join(f.home, "providers.log");
  const savedOptions = f.env.NODE_OPTIONS;
  f.env.NODE_OPTIONS =
    "--import=data:text/javascript," +
    encodeURIComponent(`
import { registerHooks } from "node:module";
globalThis.reportHit = (name) => process.getBuiltinModule("fs").appendFileSync(${JSON.stringify(trace)}, name + "\\n");
globalThis.fetch = () => reportHit("fetch");
registerHooks({load(url, context, next) {
  const loaded = next(url, context);
  if (url.endsWith("/dist/bin/forge.js")) return {...loaded, source: Buffer.from(loaded.source).toString().replaceAll("/src/assembly/cli-", "/src/assembly/")};
  if (!url.endsWith("/assembly/providers.js")) return loaded;
  return {...loaded, source: (${replaceOnce.toString()})(Buffer.from(loaded.source).toString(), "return providers;",
    'reportHit("loaded"); return new Proxy(providers,{get(target,key){if(["process","environment","openFiles","deviceFiles","runnerOutput","cloudLogin"].includes(key)) reportHit(key); return target[key];}});')};
}});
`);
  const first = f.cli(["report", "create", summary]);
  f.env.NODE_OPTIONS = savedOptions;
  expect(fs.readFileSync(trace, "utf8")).toBe("loaded\n");
  expect(first.stderr).toBe("");
  expect(envelope(first.stdout)).toMatchObject({
    ok: true,
    result: { fingerprint, count: 1, promotion: "unpromoted" },
    warnings: [],
  });
  const value = await filed(f, before, 1);
  for (const ns of ["forge/report", "forge/memory"])
    expect((await f.read(ns, fingerprint)).rows).toEqual([]);
  const repeatedAt = start();
  const repeated = await f.mcp([list, operation]);
  expect(repeated.stderr).toBe("");
  expect(tools(repeated.results[0])).toContain("report_create");
  expect(mcpEnvelope(repeated.results[1])).toMatchObject({
    ok: true,
    result: { fingerprint, count: 2 },
    warnings: [],
  });
  const row = await filed(f, repeatedAt, 2, "mcp", value.firstSeen);
  expect(fs.readFileSync(f.config, "utf8")).toBe(original);
  expect(fs.existsSync(join(f.root, ".forge/state.sqlite"))).toBe(false);
  const run = withCliOwnerApproval((args: string[], expected = 0) => {
    const response = f.cli(args);
    expect(response.status, response.stderr + response.stdout).toBe(expected);
    return envelope(response.stdout);
  });
  await proveCopies(
    f,
    (op, input, exit) =>
      run([...op.split("."), "--input", JSON.stringify(input)], exit),
    row,
  );
});

test("packed report keeps literal flags and redacts private CLI and MCP outputs", async () => {
  using f = packedReportFixture();
  const literal = f.cli(["report", "create", "--", "--help"]);
  expect(envelope(literal.stdout)).toMatchObject({
    ok: true,
    result: { fingerprint: keyFor("--help"), count: 1 },
  });
  expect((await f.read(namespace, keyFor("--help"))).row?.value).toMatchObject({
    summary: "--help",
    kind: "bug",
  });

  config(f, exposed);
  const label = basename(f.home);
  const project = "Fixture-Manifest";
  fs.writeFileSync(
    join(f.root, ".forge/project.json"),
    JSON.stringify({
      schema: 1,
      id: "11111111-1111-4111-8111-111111111111",
      name: project,
    }),
  );
  const token = "FixtureOpaqueCredential";
  const path = "/tmp/FixturePrivatePath";
  const message = `Open ${label.replaceAll(" ", "  ")} from ${path} in ${project} using --token ${token}`;
  const safe = "Open [redacted] from [redacted] in [redacted] using [redacted]";
  const key = keyFor(safe);
  const output = [
    f.cli(["--text", "report", "create", message]),
    f.cli([
      "report",
      "create",
      "--input",
      JSON.stringify({ message, extra: token }),
    ]),
  ];
  expect(output.map((r) => r.status)).toEqual([0, 6]);
  const privateReply = await f.mcp([tool("report_create", { message })]);
  expect(mcpEnvelope(privateReply.results[0])).toMatchObject({
    ok: true,
    result: { fingerprint: key, count: 2 },
    warnings: [],
  });
  const stored = await f.read(namespace, key);
  expect(stored.row?.value).toMatchObject({ summary: safe });
  const blocked = join(f.home, "FixturePrivateStore");
  fs.writeFileSync(blocked, "");
  f.env.FORGE_DEVICE_ROOT = blocked;
  const failed = f.cli(["report", "create", message]);
  expect(envelope(failed.stdout)).toMatchObject({
    ok: false,
    error: { message: "Could not file a device report." },
    warnings: [],
  });
  for (const secret of [label, token, path, project, blocked])
    expect(
      JSON.stringify([output, privateReply, stored, failed]),
    ).not.toContain(secret);
});

function missingEntry(f: Fixture) {
  const copy = fs.mkdtempSync(
    join(packedConsumer(), "private-report-install-"),
  );
  try {
    fs.cpSync(f.installed, copy, { recursive: true });
    expect(fs.readdirSync(dirname(f.installed))).not.toContain(basename(copy));
    const bin = join(copy, "dist/bin/forge.js");
    fs.unlinkSync(join(copy, "dist/src/blocks/report/entry.cjs"));
    for (const blocks of [{}, { report: builtin }]) {
      f.configure(blocks);
      const reply = f.cli(["report", "create", summary], bin);
      expect(reply.status).toBe(1);
      expect(envelope(reply.stdout)).toMatchObject({
        ok: false,
        error: { code: "PROVIDER_MISSING", reconcileWith: "config.show" },
        warnings: [],
      });
      expect(reply.stdout + reply.stderr).not.toContain(copy);
      expect(records(f)).toBe(false);
    }
    const shown = f.cli(["config", "show"], bin);
    expect(shown.status).toBe(6);
    for (const detail of ["forge/report", "PROVIDER_MISSING", "Repair"])
      expect(shown.stdout).toContain(detail);
    expect(f.cli(["catalog", "list"], bin).status).toBe(0);
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}
