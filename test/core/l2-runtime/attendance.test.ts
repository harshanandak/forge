import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeFileCapture } from "../../../src/adapters/node-runtime/capture.ts";
import { nodeRunIsolation } from "../../../src/adapters/node-runtime/isolation.ts";
import { Catalog, captureBlock } from "../../../src/core/catalog/index.ts";
import {
  proveAttendance,
  type Attendance,
} from "../../../src/core/runtime/attendance.ts";
import { Runtime } from "../../../src/core/runtime/index.ts";
import type { InvocationRequest } from "../../../src/generated/types.ts";
import { TrustStore, admit } from "../../fixtures/owner-approval.ts";

setDefaultTimeout(30_000);

let root: string;
let catalog: Catalog;
let trust: TrustStore;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "attendance-"));
  const json = (name: string, value: unknown) =>
    writeFileSync(join(root, name), JSON.stringify(value));
  const operation = {
    input: "any.json",
    output: "any.json",
    context: "stateless",
    timeoutMs: 5000,
    effects: [],
    idempotent: true,
    foregroundOnly: true,
    callers: ["human"],
    stability: "stable",
  };
  json("block.json", {
    schemaVersion: "forge.block/1",
    id: "example.org/vault",
    version: "1.0.0",
    authorAbi: "forge.author/v2",
    profile: "trusted-action/v2",
    entry: "index.cjs",
    docs: "docs.json",
    operations: { "vault.open": operation, "vault.close": operation },
  });
  json("any.json", {});
  json("docs.json", {});
  writeFileSync(
    join(root, "index.cjs"),
    "module.exports = { 'vault.open': () => 'opened', 'vault.close': () => 'closed' };",
  );
  const block = captureBlock(root, nodeFileCapture);
  catalog = new Catalog(
    {
      schemaVersion: "forge.config/1",
      blocks: { vault: { source: { path: "./vault" } } },
    },
    new Map([["vault", block]]),
  );
  trust = new TrustStore();
  admit(trust, block.digest);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const request = (op = "vault.open"): InvocationRequest => ({
  schemaVersion: "forge.invocation/1",
  requestId: "request-1",
  op,
  input: {},
  caller: "human",
  context: {},
});
const runtime = (attendance?: Attendance) =>
  new Runtime(catalog, trust, { isolation: nodeRunIsolation, attendance });
const refusal = { ok: false, error: { code: "UNAVAILABLE", retry: "never" } };

test("a proof runs its request once and never again", async () => {
  const typed = request();
  const proof = proveAttendance(typed);
  const host = runtime(proof);
  const [first, second] = await Promise.all([
    host.invoke(typed),
    host.invoke(typed),
  ]);
  expect(first).toMatchObject({ ok: true, result: "opened" });
  expect(second).toMatchObject(refusal);
  expect(await runtime(proof).invoke(typed)).toMatchObject(refusal);
});

test("a proof does not fit another operation or an equal copy of its request", async () => {
  const typed = request();
  const host = runtime(proveAttendance(typed));
  expect(await host.invoke(request("vault.close"))).toMatchObject(refusal);
  const other = runtime(proveAttendance(typed));
  expect(await other.invoke({ ...typed })).toMatchObject(refusal);
});

test("a refused first attempt uses up the proof", async () => {
  const typed = { ...request(), dryRun: true };
  const host = runtime(proveAttendance(typed));
  expect(await host.invoke(typed)).toMatchObject({ ok: false });
  typed.dryRun = false;
  expect(await host.invoke(typed)).toMatchObject(refusal);
});

test("no proof and a lookalike proof are refused", async () => {
  expect(await runtime().invoke(request())).toMatchObject(refusal);
  const fake = Object.freeze({}) as Attendance;
  expect(await runtime(fake).invoke(request())).toMatchObject(refusal);
  expect(await runtime(fake).invoke(undefined)).toMatchObject({
    ok: false,
    error: { code: "INPUT_INVALID" },
  });
});
