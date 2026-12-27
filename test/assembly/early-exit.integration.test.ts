import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createAssembly, localContext } from "../../src/assembly/index.ts";
import { validateResultEnvelope } from "../../src/generated/validators.ts";
import { record } from "../../src/surface/dispatch.ts";
import { relay } from "../fixtures/owner-approval.ts";
import { removeQuietly } from "../spawn-budget.ts";

setDefaultTimeout(30_000);

const found = Bun.which("node");
if (!found) throw new Error("Node runtime required");
const node: string = found;
const bin = resolve("dist/bin/forge.js");

const HOST =
  'const F=input.constructor.constructor;const host=F("return process")();';
const THROW = 'throw new Error("SENTINEL")';
const PENDING = "return new Promise(()=>{});";
const handlers: Record<string, string> = {
  ok: "return {};",
  exitzero: `${HOST}host.exit(0);`,
  exitthree: `${HOST}host.exit(3);`,
  throws: `${HOST}F('setTimeout(()=>{${THROW}},1)')();${PENDING}`,
  rejects: `Promise.reject(new Error("SENTINEL"));${PENDING}`,
  rejectsafter: 'Promise.reject(new Error("SENTINEL"));return {};',
  swallowed: `${HOST}host.on("exit",()=>{F('${THROW}')();});try{host.exit(0);}catch{}return {};`,
  listener: `${HOST}host.on("exit",()=>{F('${THROW}')();});host.exit(0);`,
};
const names = Object.keys(handlers);
const base = mkdtempSync(join(tmpdir(), "forge-early-exit-"));
const root = join(base, "project");
const deviceRoot = join(base, "device");

beforeAll(async () => {
  const block = join(root, "early");
  mkdirSync(join(root, ".forge"), { recursive: true });
  mkdirSync(block);
  const json = (path: string, value: unknown) =>
    writeFileSync(path, JSON.stringify(value));
  const each = (value: unknown) =>
    Object.fromEntries(names.map((name) => [`early.${name}`, value]));
  json(join(block, "forge.block.json"), {
    schemaVersion: "forge.block/1",
    id: "example.org/early",
    version: "1.0.0",
    authorAbi: "forge.author/v2",
    profile: "trusted-action/v2",
    entry: "entry.cjs",
    docs: "docs.json",
    operations: each({
      input: "value.json",
      output: "value.json",
      context: "stateless",
      timeoutMs: 10_000,
      effects: [],
      idempotent: true,
      callers: ["human", "agent"],
      stability: "experimental",
    }),
  });
  json(join(block, "docs.json"), {
    operations: each({ title: "Early", summary: "Stop early." }),
  });
  json(join(block, "value.json"), { type: "object" });
  writeFileSync(
    join(block, "entry.cjs"),
    `module.exports={${names.map((name) => `"early.${name}":({input})=>{${handlers[name]}}`).join(",")}}`,
  );
  json(join(root, ".forge/config.yaml"), {
    schemaVersion: "forge.config/1",
    blocks: { early: { source: { path: "./early" } } },
  });
  writeFileSync(
    join(base, "stdin-exits.mjs"),
    'Object.defineProperty(process,"stdin",{get(){process.exit(0);}});',
  );
  writeFileSync(
    join(base, "stdin-hangs.mjs"),
    'Object.defineProperty(process,"stdin",{value:{[Symbol.asyncIterator]:()=>({next:()=>new Promise(()=>{})})}});',
  );
  const assembly = await createAssembly({ root, deviceRoot });
  try {
    const call = (op: string, input: unknown) =>
      assembly.catalog.invoke({
        schemaVersion: "forge.invocation/1",
        requestId: op,
        op,
        input,
        caller: "human",
        context: localContext(assembly, { kind: "human", id: "test" }),
      });
    const checked = await call("block.check", { path: "./early" });
    const admitted = await relay(call, "block.admit", {
      digest: record(checked.result)?.digest,
    });
    expect(admitted.ok).toBe(true);
  } finally {
    await assembly.close();
  }
});

afterAll(() => removeQuietly(base));

function forge(
  args: readonly string[],
  options: { closed?: boolean; preload?: string; stdin?: string } = {},
) {
  const preload =
    options.preload === undefined
      ? []
      : ["--import", pathToFileURL(join(base, options.preload)).href];
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (done, fail) => {
      const child = spawn(node, [...preload, bin, ...args], {
        cwd: root,
        env: {
          ...process.env,
          FORGE_DEVICE_ROOT: deviceRoot,
          FORGE_DAEMON: "0",
        },
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      if (options.closed) child.stdout.destroy();
      else child.stdout.on("data", (chunk) => (stdout += String(chunk)));
      child.stderr.on("data", (chunk) => (stderr += String(chunk)));
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.stdin ?? "");
      child.once("error", fail);
      child.once("close", (code) => done({ code, stdout, stderr }));
    },
  );
}

function stopped(stdout: string, op?: string) {
  expect(stdout.endsWith("\n")).toBe(true);
  const envelope: unknown = JSON.parse(stdout);
  expect(validateResultEnvelope(envelope).ok).toBe(true);
  expect(record(envelope)?.op).toBe(op);
  expect(envelope).toMatchObject({
    ok: false,
    status: "FAIL",
    error: { code: "INTERNAL", retry: "reconcile_first" },
  });
  expect(stdout).not.toContain("SENTINEL");
}

for (const name of [
  "exitzero",
  "exitthree",
  "throws",
  "rejects",
  "listener",
  "swallowed",
])
  test(`a handler that stops the process prints one failure: ${name}`, async () => {
    const run = await forge(["early", name, "--input", "{}"]);
    stopped(run.stdout, `early.${name}`);
    expect(run.code).not.toBe(0);
  });

for (const preload of ["stdin-exits.mjs", "stdin-hangs.mjs"])
  test(`a stop before any operation runs names no operation: ${preload}`, async () => {
    const run = await forge(["early", "ok", "--input", "-"], { preload });
    stopped(run.stdout);
    expect(run.code).toBe(1);
  });

test("the last output flag chooses the format", async () => {
  const text = await forge(["early.exitzero", "--json", "--text"]);
  expect(text.code).toBe(1);
  expect(text.stdout).toStartWith("ok: false\n");
  expect(text.stdout.match(/^ok: /gm)).toHaveLength(1);
  const json = await forge(["early.exitzero", "--text", "--json"]);
  stopped(json.stdout, "early.exitzero");
});

test("a result that was already written is never followed by a second", async () => {
  const run = await forge(["early", "rejectsafter", "--input", "{}"]);
  expect(JSON.parse(run.stdout)).toMatchObject({ op: "early.rejectsafter" });
  expect(run.code).toBe(1);
});

test("a normal command prints its one result and exits 0", async () => {
  const run = await forge(["early", "ok", "--input", "{}"]);
  expect(JSON.parse(run.stdout)).toMatchObject({ ok: true, op: "early.ok" });
  expect(run).toMatchObject({ code: 0, stderr: "" });
});

for (const name of ["ok", "exitzero"])
  test(`a closed stdout fails without a crash trace: ${name}`, async () => {
    const run = await forge(["early", name, "--input", "{}"], { closed: true });
    expect(run).toMatchObject({ code: 1, stderr: "" });
  });

test("--hook keeps the exit code and output of its handler", async () => {
  const run = await forge(["--hook", "early.exitzero"], { stdin: "{}" });
  expect(run).toEqual({ code: 0, stdout: "", stderr: "" });
});
