import asyncHooks from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const repo = process.argv[2];
if (repo === undefined) throw new Error("repository root argument missing");
const root = mkdtempSync(join(tmpdir(), "forge-engine-background-"));
const device = join(root, "d");
const project = join(root, "p");
const config = `schemaVersion: forge.config/1
blocks:
  accounts:
    source: { builtin: forge/accounts }
    enabled: true
  agent:
    source: { builtin: forge/agent }
    enabled: true
  board:
    source: { builtin: forge/board }
    enabled: true
  check:
    source: { builtin: forge/check }
    enabled: true
    config:
      commands: {}
  cloud:
    source: { builtin: forge/cloud }
    enabled: true
  memory:
    source: { builtin: forge/memory }
    enabled: true
  serve:
    source: { builtin: forge/serve }
    enabled: true
  work:
    source: { builtin: forge/work }
    enabled: true
`;

const als = new asyncHooks.AsyncLocalStorage();
const resources = new Map();
const promises = new Set();
const events = [];
let scope;
let replied = false;

const INERT_ABORT_TIMEOUT_STACK = "setWeakAbortSignalTimeout";
const INERT_STDIN_STACK = "getStdin";
const synchronousRandomBytes = "RANDOMBYTESREQUEST";
const isInert = (stack) =>
  stack.includes(INERT_ABORT_TIMEOUT_STACK) ||
  stack.includes(INERT_STDIN_STACK);
const tracked = (type) =>
  type === "Timeout" ||
  type === "Immediate" ||
  type === "TickObject" ||
  type === "PROCESSWRAP" ||
  (type.includes("REQ") && type !== synchronousRandomBytes);

const hook = asyncHooks.createHook({
  init(id, type, _trigger, resource) {
    if (als.getStore() !== scope) return;
    const item = { id, type, stack: new Error().stack };
    if (isInert(item.stack)) return;
    if (type === "PROMISE") promises.add(id);
    else if (tracked(type)) resources.set(id, { ...item, resource });
    if (replied && (type === "PROMISE" || tracked(type)))
      events.push({ phase: "init", ...item });
  },
  before(id) {
    if (!replied) return;
    const resource = resources.get(id);
    if (resource) events.push({ phase: "before", ...resource });
    else if (promises.has(id))
      events.push({ phase: "before", id, type: "PROMISE" });
  },
  after(id) {
    if (!replied) return;
    const resource = resources.get(id);
    if (resource) events.push({ phase: "after", ...resource });
    else if (promises.has(id))
      events.push({ phase: "after", id, type: "PROMISE" });
  },
  promiseResolve(id) {
    if (replied && promises.has(id))
      events.push({ phase: "settled", id, type: "PROMISE" });
    promises.delete(id);
  },
  destroy(id) {
    resources.delete(id);
  },
});
hook.enable();

function observe() {
  const active = [...resources.values()].filter(
    ({ type, resource }) => type !== "Timeout" || resource?._destroyed !== true,
  );
  return {
    active: active.map(({ id, type, stack }) => ({ id, type, stack })),
    events: events.splice(0),
  };
}

async function main() {
  mkdirSync(join(project, ".forge"), { recursive: true });
  writeFileSync(join(project, ".forge/config.yaml"), config);
  const bin = join(repo, "dist/bin/forge.js");
  const seeded = spawnSync(
    process.execPath,
    [
      bin,
      "issue",
      "create",
      "--input",
      JSON.stringify({ title: "seed" }),
      "--json",
    ],
    {
      cwd: project,
      env: { ...process.env, FORGE_DEVICE_ROOT: device },
      encoding: "utf8",
    },
  );
  if (seeded.status !== 0)
    throw new Error(`seed failed: ${seeded.stdout}${seeded.stderr}`);
  mkdirSync(device, { recursive: true });
  writeFileSync(join(device, "report-fallback.jsonl"), "not json\n");
  const seedId = JSON.parse(seeded.stdout).result.id;
  const engineModule = await import(
    pathToFileURL(join(repo, "dist/src/assembly/engine.js"))
  );
  const assemblyModule = await import(
    pathToFileURL(join(repo, "dist/src/assembly/index.js"))
  );
  const assembly = await assemblyModule.createAssembly({
    root: project,
    deviceRoot: device,
    oneShot: true,
  });
  const entries = assembly.catalog
    .list()
    .filter((entry) => engineModule.servesWarm(entry.declaration))
    .map((entry) => entry.op)
    .sort();
  const unavailable = assembly.catalog.unavailable().map((block) => block.name);
  await assembly.close();
  const inputs = {
    "check.show": { id: "00000000-0000-0000-0000-000000000000" },
    "cloud.block-invoke": { id: "missing", operation: "missing" },
    "cloud.block-show": { id: "forge/work" },
    "cloud.decision-show": { id: "ADR-001" },
    "config.explain": { path: "/blocks" },
    "config.preview": {
      patch: [{ op: "remove", path: "/blocks/missing" }],
    },
    "memory.export": { level: "device" },
    "memory.search": { query: "seed" },
    "memory.show": { id: "note-1" },
    "report.show": { fingerprint: `fp1:${"0".repeat(64)}` },
    "template.show": { template: "delivery" },
  };
  for (const op of [
    "issue.comments",
    "issue.events",
    "issue.links",
    "issue.orient",
    "issue.resume",
    "issue.show",
  ])
    inputs[op] = { id: seedId };
  const engine = engineModule.createForgeEngine();
  const env = { ...process.env, FORGE_DEVICE_ROOT: device };
  scope = {};
  await engine.run({
    argv: ["config", "show", "--input", "{}", "--json"],
    cwd: project,
    env,
  });
  const checked = [];
  const leaks = [];
  try {
    for (const op of entries) {
      const [noun, verb] = op.split(".");
      scope = {};
      replied = false;
      events.length = 0;
      resources.clear();
      promises.clear();
      const reply = await als.run(scope, () =>
        engine.run({
          argv: [
            noun,
            verb,
            "--input",
            JSON.stringify(inputs[op] ?? {}),
            "--json",
          ],
          cwd: project,
          env,
        }),
      );
      replied = true;
      const immediate = observe();
      await new Promise((resolve) => setTimeout(resolve, 30));
      const later = observe();
      const found = [...immediate.active, ...immediate.events, ...later.events];
      checked.push({ op, kind: reply.kind, exitCode: reply.exitCode ?? null });
      if (reply.kind !== "done")
        leaks.push({
          op,
          phase: "reply",
          type: reply.kind,
          reason: reply.reason,
        });
      for (const leak of found.slice(0, 8)) leaks.push({ op, ...leak });
    }
  } finally {
    await engine.close();
  }
  return { unavailable, checked, leaks };
}

let report;
try {
  report = await main();
} finally {
  hook.disable();
  rmSync(root, { recursive: true, force: true });
}
process.stdout.write(`${JSON.stringify(report)}\n`);
if (report.unavailable.length > 0 || report.leaks.length > 0) process.exit(2);
