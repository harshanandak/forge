import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directApproval } from "../../src/assembly/approval.ts";
import { foreground } from "../../src/assembly/mesh-commands.ts";
import {
  backupGuard,
  inspectGuard,
  readGuard,
  writeGuard,
} from "../../src/assembly/mesh-config.ts";
import type { McpCandidate } from "../../src/contract/mcp.ts";
import type { InvocationRequest } from "../../src/generated/types.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import guardSetInput from "../../src/blocks/mesh/schemas/guard-set.json" with { type: "json" };
import guardSetOutput from "../../src/blocks/mesh/schemas/guard-set-output.json" with { type: "json" };
import guardCheckInput from "../../src/blocks/mesh/schemas/guard-check.json" with { type: "json" };
import guardCheckOutput from "../../src/blocks/mesh/schemas/guard-check-output.json" with { type: "json" };

setDefaultTimeout(10000);

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "forge-guard-"));
  dirs.push(dir);
  const root = join(dir, "device");
  writeGuard(root, []);
  rmSync(join(root, "mesh-guard.json"));
  const rulesFile = join(dir, "rules.json");
  writeFileSync(rulesFile, "[]");
  return { dir, root, rulesFile };
}

function makeTarget(
  op: string,
  inputSchema: Record<string, unknown>,
  outputSchema: Record<string, unknown>,
  effects: string[],
): McpCandidate {
  return {
    op,
    blockId: "forge/mesh",
    inputSchema,
    outputSchema,
    declaration: {
      input: "",
      output: "",
      context: "device",
      foregroundOnly: true,
      timeoutMs: 60000,
      effects,
      idempotent: true,
      callers: ["human"],
      stability: "experimental",
    },
  } as unknown as McpCandidate;
}

const deviceContext = { actor: "human", device: "desk" };
const req = (op: string, input: Record<string, unknown>): InvocationRequest =>
  ({
    schemaVersion: "forge.invocation/1",
    requestId: "req-1",
    caller: "cli",
    op,
    input,
    context: deviceContext,
  }) as unknown as InvocationRequest;

const setTarget = makeTarget("mesh.guard-set", guardSetInput, guardSetOutput, [
  "files:write",
]);
const checkTarget = makeTarget(
  "mesh.guard-check",
  guardCheckInput,
  guardCheckOutput,
  [],
);

function approve(op: string, input: Record<string, unknown>, root: string) {
  return directApproval({
    state: {
      put: (key, value) => ({
        namespace: "approvals",
        key,
        value,
        revision: 1,
        updatedAt: "",
        updatedBy: { kind: "human", id: "human" },
      }),
    },
    op,
    input,
    deviceRoot: root,
    projectRoot: root,
    method: "attended",
    ask: "confirm",
    relay: { harness: "cli", id: "t", pid: process.pid },
  });
}

test("readGuard names mesh-guard.json, the problem, and the reset command", () => {
  const { root } = setup();
  const saved = join(root, "mesh-guard.json");
  writeFileSync(saved, "{broken", { mode: 0o600 });
  expect(() => readGuard(root)).toThrow(/mesh-guard\.json/);
  expect(() => readGuard(root)).toThrow(/invalid JSON/i);
  expect(() => readGuard(root)).toThrow(/--reset/);

  writeFileSync(saved, "[{}]", { mode: 0o600 });
  expect(() => readGuard(root)).toThrow(/Rule 1/);

  writeFileSync(saved, '{"a":1,"a":2}', { mode: 0o600 });
  expect(() => readGuard(root)).toThrow(/Duplicate member name/);

  writeFileSync(saved, Buffer.from([0xff, 0xfe]), { mode: 0o600 });
  expect(() => readGuard(root)).toThrow(/invalid UTF-8/i);

  if (process.platform !== "win32") {
    writeFileSync(saved, "[]");
    chmodSync(saved, 0o644);
    expect(() => readGuard(root)).toThrow(/Private file refused/);
  }
});

test("inspectGuard reports missing, valid, and damaged states cleanly", () => {
  const { root } = setup();
  expect(inspectGuard(root)).toEqual({ ok: true, rules: [] });
  const saved = join(root, "mesh-guard.json");
  writeFileSync(saved, "[]", { mode: 0o600 });
  expect(inspectGuard(root)).toEqual({ ok: true, rules: [] });
  writeFileSync(saved, "{", { mode: 0o600 });
  expect(inspectGuard(root)).toMatchObject({
    ok: false,
    file: "mesh-guard.json",
    problem: expect.stringContaining("invalid JSON") as string,
  });
});

test("backupGuard keeps damaged bytes beside the file without overwriting earlier backups", () => {
  const { dir, root } = setup();
  const saved = join(root, "mesh-guard.json");
  writeFileSync(saved, "{first", { mode: 0o600 });
  const first = backupGuard(root);
  expect(first).toBeDefined();
  expect(readFileSync(join(root, first!), "utf8")).toBe("{first");
  writeFileSync(saved, "{second", { mode: 0o600 });
  const second = backupGuard(root);
  expect(second).toBeDefined();
  expect(second).not.toBe(first);
  expect(readFileSync(join(root, first!), "utf8")).toBe("{first");
  expect(readFileSync(join(root, second!), "utf8")).toBe("{second");

  rmSync(saved);
  symlinkSync(dir, saved, "junction");
  expect(() => backupGuard(root)).toThrow(ForgeFailure);
  rmSync(saved);
  mkdirSync(saved);
  expect(() => backupGuard(root)).toThrow(ForgeFailure);
});

test("mesh.guard-set refuses damaged file without --reset and requires attended confirmation with --reset", async () => {
  const { root, rulesFile } = setup();
  const saved = join(root, "mesh-guard.json");
  writeFileSync(saved, "{broken", { mode: 0o600 });
  const set = foreground.get("mesh.guard-set")!;
  const check = foreground.get("mesh.guard-check")!;
  const paths = {
    deviceRoot: root,
    projectRoot: root,
    attendedApproval: undefined,
  } as unknown as Parameters<typeof set>[2];

  await expect(
    set(
      req("mesh.guard-set", { file: rulesFile }),
      setTarget,
      paths,
      undefined,
    ),
  ).rejects.toThrow(/mesh-guard\.json.*invalid JSON.*--reset/i);

  await expect(
    check(
      req("mesh.guard-check", { shell: "bash", command: "echo ok" }),
      checkTarget,
      paths,
      undefined,
    ),
  ).rejects.toThrow(/mesh-guard\.json.*invalid JSON/i);

  await expect(
    set(
      req("mesh.guard-set", { file: rulesFile, reset: true }),
      setTarget,
      paths,
      undefined,
    ),
  ).rejects.toThrow(/APPROVAL_REQUIRED|person in a terminal/i);
  expect(readFileSync(saved, "utf8")).toBe("{broken");
  expect(readdirSync(root)).toEqual(["mesh-guard.json"]);

  let askSeen = "";
  const input = { file: rulesFile, reset: true };
  const confirmed = {
    ...paths,
    attendedApproval: (ask: string) => {
      askSeen = ask;
      return Promise.resolve(approve("mesh.guard-set", input, root));
    },
  } as unknown as Parameters<typeof set>[2];

  const result = await set(
    req("mesh.guard-set", input),
    setTarget,
    confirmed,
    undefined,
  );
  expect(askSeen).toContain("mesh-guard.json");
  expect(askSeen).toContain("invalid JSON");
  expect(result.ok).toBe(true);
  const out = result.result as { rules: number; backup: string };
  expect(out.rules).toBe(0);
  expect(out.backup).toMatch(/^mesh-guard\.json\.damaged-/);
  expect(existsSync(join(root, out.backup))).toBe(true);
  expect(readFileSync(join(root, out.backup), "utf8")).toBe("{broken");
  expect(readFileSync(saved, "utf8")).toBe("[]");
  if (process.platform !== "win32")
    expect(statSync(saved).mode & 0o777).toBe(0o600);
  expect(readGuard(root)).toEqual([]);

  writeFileSync(saved, "[bad", { mode: 0o600 });
  const result2 = await set(
    req("mesh.guard-set", input),
    setTarget,
    confirmed,
    undefined,
  );
  const out2 = result2.result as { rules: number; backup: string };
  expect(out2.backup).not.toBe(out.backup);
  expect(readFileSync(join(root, out.backup), "utf8")).toBe("{broken");
  expect(readFileSync(join(root, out2.backup), "utf8")).toBe("[bad");
});

test("mesh.guard-set --reset refuses if damaged file changes during confirmation", async () => {
  const { root, rulesFile } = setup();
  const saved = join(root, "mesh-guard.json");
  writeFileSync(saved, "{broken", { mode: 0o600 });
  const set = foreground.get("mesh.guard-set")!;
  const input = { file: rulesFile, reset: true };
  const paths = {
    deviceRoot: root,
    projectRoot: root,
    attendedApproval: () => {
      writeFileSync(saved, "[]", { mode: 0o600 });
      return Promise.resolve(approve("mesh.guard-set", input, root));
    },
  } as unknown as Parameters<typeof set>[2];
  await expect(
    set(req("mesh.guard-set", input), setTarget, paths, undefined),
  ).rejects.toThrow(/changed while you were confirming/);
  expect(readFileSync(saved, "utf8")).toBe("[]");
});
