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
  const message = (): string => {
    try {
      readGuard(root);
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  writeFileSync(saved, "{broken", { mode: 0o600 });
  expect(() => readGuard(root)).toThrow(/mesh-guard\.json/);
  expect(() => readGuard(root)).toThrow(/not valid JSON/i);
  expect(() => readGuard(root)).toThrow(
    /forge mesh guard set rules\.json --reset/,
  );
  expect(message()).not.toContain(root);

  writeFileSync(saved, "[{}]", { mode: 0o600 });
  expect(() => readGuard(root)).toThrow(/rules not valid/);

  writeFileSync(saved, '{"a":1,"a":2}', { mode: 0o600 });
  expect(() => readGuard(root)).toThrow(/not valid JSON/);

  writeFileSync(saved, Buffer.from([0xff, 0xfe]), { mode: 0o600 });
  expect(() => readGuard(root)).toThrow(/not valid UTF-8/i);

  if (process.platform !== "win32") {
    writeFileSync(saved, "[]");
    chmodSync(saved, 0o644);
    expect(() => readGuard(root)).toThrow(/not private.*chmod 600/);
    expect(message()).not.toContain(root);
  }

  rmSync(saved);
  mkdirSync(saved);
  expect(() => readGuard(root)).toThrow(/not a regular file/);
  expect(message()).not.toContain(root);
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
    problem: expect.stringContaining("not valid JSON") as string,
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
  ).rejects.toThrow(/mesh-guard\.json.*not valid JSON.*--reset/i);

  await expect(
    check(
      req("mesh.guard-check", { shell: "bash", command: "echo ok" }),
      checkTarget,
      paths,
      undefined,
    ),
  ).rejects.toThrow(/mesh-guard\.json.*not valid JSON/i);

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
  expect(askSeen).toContain("not valid JSON");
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

test.each(["[]", "{other!", null])(
  "mesh.guard-set --reset refuses if damaged file changes during confirmation (%s)",
  async (replacement) => {
    const { root, rulesFile } = setup();
    const saved = join(root, "mesh-guard.json");
    writeFileSync(saved, "{broken", { mode: 0o600 });
    const set = foreground.get("mesh.guard-set")!;
    const input = { file: rulesFile, reset: true };
    const paths = {
      deviceRoot: root,
      projectRoot: root,
      attendedApproval: () => {
        if (replacement === null) rmSync(saved);
        else writeFileSync(saved, replacement);
        return Promise.resolve(approve("mesh.guard-set", input, root));
      },
    } as unknown as Parameters<typeof set>[2];
    await expect(
      set(req("mesh.guard-set", input), setTarget, paths, undefined),
    ).rejects.toThrow(/changed while you were confirming/);
    expect(existsSync(saved) ? readFileSync(saved, "utf8") : null).toBe(
      replacement,
    );
  },
);
function resetCase() {
  const { root, rulesFile } = setup();
  const saved = join(root, "mesh-guard.json");
  const input = { file: rulesFile, reset: true };
  const prompts: string[] = [];
  const set = foreground.get("mesh.guard-set")!;
  const paths = {
    deviceRoot: root,
    projectRoot: root,
    attendedApproval: (ask: string) => {
      prompts.push(ask);
      return Promise.resolve(approve("mesh.guard-set", input, root));
    },
  } as unknown as Parameters<typeof set>[2];
  const run = (target: McpCandidate, args: Record<string, unknown>) =>
    (target === setTarget ? set : foreground.get(target.op)!)(
      req(target.op, args),
      target,
      paths,
      undefined,
    );
  return {
    root,
    saved,
    prompts,
    reset: () => run(setTarget, input),
    set: () => run(setTarget, { file: rulesFile }),
    check: () => run(checkTarget, { shell: "bash", command: "echo ok" }),
  };
}

test.each([
  '{"/private/token_SECRET":1}',
  "/private/token_SECRET",
  '[{"/private/token_SECRET":true}]',
])("damaged guard diagnostics exclude file contents (%s)", async (damage) => {
  const d = resetCase();
  writeFileSync(d.saved, damage, { mode: 0o600 });
  for (const run of [d.set, d.check]) {
    await expect(run()).rejects.toThrow(
      /^((?!private|token_SECRET).)*mesh-guard\.json((?!private|token_SECRET).)*$/,
    );
  }
  const result = await d.reset();
  expect(result.ok).toBe(true);
  expect(JSON.stringify([result, d.prompts])).not.toMatch(
    /private|token_SECRET/,
  );
});

test("oversized guard resets once and reuses a backup from an interrupted reset", async () => {
  const d = resetCase();
  const bytes = Buffer.alloc(65537, 255);
  writeFileSync(d.saved, bytes, { mode: 0o600 });
  await expect(d.check()).rejects.toThrow(/too large/);
  const name = backupGuard(d.root)!;
  expect((await d.reset()).result).toEqual({ rules: 0, backup: name });
  expect(readFileSync(join(d.root, name))).toEqual(bytes);
  expect(readGuard(d.root)).toEqual([]);
  expect((await d.reset()).result).toEqual({ rules: 0 });
  expect(readdirSync(d.root).filter((n) => n.includes(".damaged-"))).toEqual([
    name,
  ]);
});

test("reset refuses a junction and directory", async () => {
  const d = resetCase();
  symlinkSync(d.root, d.saved, "junction");
  await expect(d.reset()).rejects.toThrow(/not a regular file/);
  rmSync(d.saved);
  mkdirSync(d.saved);
  expect(() => readGuard(d.root)).toThrow(
    /not a regular file.*move.*away.*forge mesh guard set rules\.json/i,
  );
  await expect(d.reset()).rejects.toThrow(/not a regular file/);
});
