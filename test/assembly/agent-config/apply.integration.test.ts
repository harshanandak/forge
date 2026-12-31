import { writeApplyJournal } from "../../../src/assembly/agent-config/trust-store.ts";
import {
  createApplyBackup,
  restoreApplyJournal,
} from "../../../src/assembly/agent-config/rollback.ts";
import { digestBytes } from "../../../src/core/config/pointer.ts";
import { grantCommand } from "../../../src/assembly/grant-command.ts";
import { expect, setDefaultTimeout, test } from "bun:test";
import { promisify } from "node:util";
import { execFile, execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { yamlConfigCodec } from "../../../src/adapters/config-yaml/index.ts";
import {
  pointsToSamePath,
  writeDurableIfExpected,
} from "../../../src/adapters/fs/index.ts";
import type { McpCandidate } from "../../../src/contract/mcp.ts";
import checkOutput from "../../../src/blocks/agent-config/schemas/check-output.json" with { type: "json" };
import {
  validateWithSchema,
  type SchemaObject,
} from "../../../src/contract/schema.ts";
import type { OwnerApproval } from "../../../src/core/trust/index.ts";
import type {
  InvocationRequest,
  OperationDeclaration,
  ResultEnvelope,
} from "../../../src/generated/types.ts";
import manifest from "../../../src/blocks/agent-config/forge.block.json" with { type: "json" };
import applyInput from "../../../src/blocks/agent-config/schemas/apply-input.json" with { type: "json" };
import initInput from "../../../src/blocks/agent-config/schemas/init-input.json" with { type: "json" };
import trustInput from "../../../src/blocks/agent-config/schemas/trust-input.json" with { type: "json" };
import { PIN_PATH } from "../../../src/blocks/agent-config/source.ts";
import { DEFAULT_PARSE_LIMITS } from "../../../src/contract/untrusted.ts";
import { signBundlePin } from "../../../src/blocks/agent-config/trust.ts";

setDefaultTimeout(60_000);

const bin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");
const applyDriver = resolve(import.meta.dirname, "apply-driver.mjs");
const { assertDeleted, foreground } = (await import(
  new URL(
    "../../../dist/src/assembly/agent-config/commands.js",
    import.meta.url,
  ).href
)) as typeof import("../../../src/assembly/agent-config/commands.ts");
const { ForgeFailure } = (await import(
  new URL("../../../dist/src/contract/failure.js", import.meta.url).href
)) as typeof import("../../../src/contract/failure.ts");

const schemas: Readonly<Record<string, SchemaObject>> = {
  "setup.apply": applyInput,
  "setup.init": initInput,
  "setup.trust": trustInput,
};
const approvalToken = Object.freeze({}) as OwnerApproval;

const targetFor = (op: string): McpCandidate => ({
  op,
  admitted: true,
  declaration: manifest.operations[
    op as keyof typeof manifest.operations
  ] as unknown as OperationDeclaration,
  docs: { title: op, summary: `Run ${op}` },
  inputSchema: schemas[op]!,
});

function fixture(
  folder = "config",
  compareRoutes: "none" | "single" | "multiple" = "none",
) {
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-agent-config-apply-")),
  );
  const root = join(work, folder);
  const home = join(work, "home");
  const deviceRoot = join(work, "device");
  mkdirSync(home);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const config = (path: string, text: string) => write(join(root, path), text);
  config(
    ".forge/config.yaml",
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        "agent-config": { source: { builtin: "forge/agent-config" } },
      },
    }),
  );
  config(
    "agent-config.yaml",
    `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude, hermes]
  instructions: [instructions/shared/behavior.md]
  skills: [skills/*]
  mcp: mcp/servers.json
`,
  );
  config("instructions/shared/behavior.md", "Be direct.\n");
  config(
    "skills/review/SKILL.md",
    "---\nname: review\ndescription: Reviews changes.\n---\nSteps.\n",
  );
  config(
    "mcp/servers.json",
    JSON.stringify({
      mcpServers: {
        docs: {
          url: "https://docs.example.test/mcp",
          headers: { Authorization: "Bearer secret://personal/docs" },
        },
      },
    }),
  );
  config(
    "secrets/schema.json",
    JSON.stringify({ variables: { DOCS_TOKEN: "secret://personal/docs" } }),
  );

  const runHandler = async (
    op: string,
    input: Record<string, unknown> = {},
    options: {
      approve?: (ask: string) => Promise<OwnerApproval | undefined>;
    } = {},
  ): Promise<ResultEnvelope> => {
    const request: InvocationRequest = {
      schemaVersion: "forge.invocation/1",
      requestId: `req-${op}`,
      op,
      input,
      caller: "human",
      context: {
        actor: { kind: "human", id: "owner" },
        device: { id: deviceRoot },
      },
    };
    try {
      return await foreground.get(op)!(request, targetFor(op), {
        root,
        stateRoot: root,
        manifestRoot: root,
        deviceRoot,
        ...(options.approve ? { attendedApproval: options.approve } : {}),
      });
    } catch (error) {
      if (error instanceof ForgeFailure)
        return {
          ok: false,
          op,
          status: "FAIL",
          error: error.error,
          warnings: [],
        };
      throw error;
    }
  };
  const approveOp = (op: string, input: Record<string, unknown> = {}) =>
    runHandler(op, input, { approve: () => Promise.resolve(approvalToken) });

  const command = (
    args: readonly string[],
    extraEnv: Record<string, string | undefined> = {},
  ) => {
    const node = Bun.which("node");
    if (!node) throw new Error("Node is required");
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      FORGE_DEVICE_ROOT: deviceRoot,
      FORGE_DAEMON: "0",
      ...extraEnv,
    };
    for (const [k, v] of Object.entries(env))
      if (v === undefined) delete env[k];
    const { exitCode, stdout } = Bun.spawnSync([node, bin, ...args], {
      cwd: root,
      env,
      windowsHide: true,
    });
    return {
      exitCode,
      envelope: JSON.parse(stdout.toString()) as ResultEnvelope,
    };
  };

  const cli = (
    args: readonly string[],
    env: Record<string, string | undefined> = {},
  ) => {
    const builtin = command(args, env);
    if (
      args[0] === "setup" &&
      args[1] === "route" &&
      (compareRoutes === "single" ||
        (compareRoutes === "multiple" &&
          args[args.indexOf("--project") + 1] === "demo"))
    ) {
      const block = command(["routing", "get", ...args.slice(2)], env);
      const answer = (reply: ResultEnvelope) =>
        reply.ok
          ? reply.result
          : { code: reply.error.code, message: reply.error.message };
      const expected = structuredClone(answer(builtin.envelope)) as {
        quota?: { warning?: string };
      };
      if (
        expected.quota?.warning?.startsWith("quota snapshot ignored") ||
        expected.quota?.warning === "quota snapshot unreadable"
      ) {
        expected.quota.warning = "quota snapshot ignored";
        expect(JSON.stringify(block.envelope)).not.toContain("private-pool");
      }
      if (
        args[args.indexOf("--role") + 1] === "other" &&
        !builtin.envelope.ok &&
        builtin.envelope.error.code === "INPUT_CONFLICT"
      ) {
        expect(answer(block.envelope)).toEqual({
          code: "INPUT_INVALID",
          message: "Unknown routing role.",
        });
        expect(block.exitCode).toBe(6);
        return builtin;
      }
      expect(answer(block.envelope)).toEqual(expected);
      expect(block.exitCode).toBe(builtin.exitCode);
    }
    return builtin;
  };
  const nodeApply = (
    input: Record<string, unknown>,
    extraEnv: Record<string, string | undefined> = {},
    holdApproval = false,
  ) => {
    const node = Bun.which("node");
    if (!node) throw new Error("Node is required");
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      FORGE_DEVICE_ROOT: deviceRoot,
      FORGE_DAEMON: "0",
      ...extraEnv,
    };
    for (const [k, v] of Object.entries(env))
      if (v === undefined) delete env[k];
    const child = spawn(
      node,
      [applyDriver, JSON.stringify({ root, deviceRoot, input, holdApproval })],
      {
        cwd: root,
        env,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        windowsHide: true,
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    const done = new Promise<{ envelope: ResultEnvelope; prompts: number }>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => {
          if (code !== 0) {
            reject(new Error(stderr || stdout));
            return;
          }
          resolve(
            JSON.parse(stdout) as { envelope: ResultEnvelope; prompts: number },
          );
        });
      },
    );
    const prompted = new Promise<void>((resolve) => {
      child.once("message", () => resolve());
    });
    return {
      done,
      prompted,
      release: () => child.send("release"),
    };
  };

  return {
    work,
    root,
    home,
    deviceRoot,
    config,
    write,
    approveOp,
    runHandler,
    cli,
    nodeApply,
    [Symbol.dispose]: () => rmSync(work, { recursive: true, force: true }),
  };
}
test("setup apply refuses uninitialized, untrusted, missing HTTP MCP env var, cross-scope, and local edits", async () => {
  using f = fixture();
  const uninit = f.cli(["setup", "apply", "--json"], { DOCS_TOKEN: "ok" });
  expect(uninit.exitCode).not.toBe(0);
  expect(uninit.envelope).toMatchObject({
    ok: false,
    error: { code: "CONTEXT_MISSING" },
  });

  expect((await f.approveOp("setup.init")).ok).toBe(true);
  const untrusted = f.cli(["setup", "apply", "--json"], { DOCS_TOKEN: "ok" });
  expect(untrusted.exitCode).not.toBe(0);
  expect(untrusted.envelope).toMatchObject({
    ok: false,
    error: { code: "APPROVAL_REQUIRED" },
  });

  expect((await f.approveOp("setup.trust")).ok).toBe(true);

  const wrongProfile = f.cli(
    ["setup", "apply", "--profile", "work", "--json"],
    { DOCS_TOKEN: "ok" },
  );
  expect(wrongProfile.exitCode).not.toBe(0);
  expect(wrongProfile.envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });

  const missingEnv = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: undefined,
  });
  expect(missingEnv.exitCode).not.toBe(0);
  expect(missingEnv.envelope).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_CONFLICT",
      observed: { missing: ["DOCS_TOKEN"] },
    },
  });
  expect(existsSync(join(f.home, ".claude/AGENTS.md"))).toBe(false);

  const missingAttended = await f.nodeApply({}, { DOCS_TOKEN: undefined }).done;
  expect(missingAttended.prompts).toBe(0);
  expect(missingAttended.envelope).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_CONFLICT",
      observed: { missing: ["DOCS_TOKEN"] },
    },
  });
  expect(existsSync(join(f.home, ".claude/AGENTS.md"))).toBe(false);

  const presentEnv = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(presentEnv.exitCode).toBe(0);
  expect(existsSync(join(f.home, ".claude/AGENTS.md"))).toBe(true);

  f.write(join(f.home, ".claude/AGENTS.md"), "Hand edited.\n");
  const drift = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(drift.exitCode).not.toBe(0);
  expect(drift.envelope).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_CONFLICT",
      observed: {
        refusals: [{ code: "DRIFT_LOCAL_EDIT", path: ".claude/AGENTS.md" }],
      },
    },
  });
  expect(readFileSync(join(f.home, ".claude/AGENTS.md"), "utf8")).toBe(
    "Hand edited.\n",
  );
});

test("setup apply journals writes, projects files cleanly, verifies signed pins and rejects rollbacks", async () => {
  using f = fixture();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privPem = privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();

  expect((await f.approveOp("setup.init", { publicKey: pubPem })).ok).toBe(
    true,
  );
  f.write(join(f.home, ".claude.json"), '{"theme":"dark"}\n');
  f.write(join(f.home, ".hermes/SOUL.md"), "My own notes.\n");

  const checkV1 = f.cli(["setup", "check", "--json"]).envelope;
  const digestV1 = (checkV1.result as { digest: string }).digest;
  expect(checkV1).toMatchObject({
    ok: false,
    status: "FAIL",
    result: {
      digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) as string,
    },
  });
  expect((await f.approveOp("setup.trust")).ok).toBe(false);
  f.config(
    PIN_PATH,
    JSON.stringify(signBundlePin("personal", 2, digestV1, privPem)),
  );

  const { envelope: applied, prompts: approvalPrompts } = await f.nodeApply(
    { profile: "personal" },
    { DOCS_TOKEN: "ok" },
  ).done;
  expect(approvalPrompts).toBe(1);
  expect(applied).toMatchObject({
    ok: true,
    result: {
      kind: "agent-config.changed",
      profile: "personal",
      revision: 2,
      digest: digestV1,
      source: "signed-pin",
      changedSections: ["instructions", "skills", "mcp"],
    },
  });

  expect(readFileSync(join(f.home, ".claude/AGENTS.md"), "utf8")).toContain(
    "Be direct.",
  );
  expect(
    JSON.parse(readFileSync(join(f.home, ".claude.json"), "utf8")),
  ).toMatchObject({
    theme: "dark",
    mcpServers: {
      docs: { type: "http", url: "https://docs.example.test/mcp" },
    },
  });
  const soul = readFileSync(join(f.home, ".hermes/SOUL.md"), "utf8");
  expect(soul).toContain("My own notes.");
  expect(soul).toContain("Be direct.");
  const journal = JSON.parse(
    readFileSync(join(f.deviceRoot, "agent-config-journal.json"), "utf8"),
  ) as {
    status: string;
    backupId: string;
    entries: {
      path: string;
      backupFile?: string;
      keysPatched?: string[][];
    }[];
  };
  expect(journal.status).toBe("committed");
  expect(journal.entries.length).toBeGreaterThan(0);
  expect(applied).toMatchObject({ result: { backupId: journal.backupId } });
  const backupDir = join(
    f.deviceRoot,
    "agent-config-backups",
    journal.backupId,
  );
  expect(existsSync(backupDir)).toBe(true);
  const settingsEntry = journal.entries.find(
    (entry) => entry.path === ".claude.json",
  );
  expect(settingsEntry?.keysPatched).toEqual([["mcpServers"]]);
  expect(settingsEntry?.backupFile).toBeDefined();
  const settingsBackup = join(backupDir, settingsEntry!.backupFile!);
  expect(readFileSync(settingsBackup, "utf8")).toBe('{"theme":"dark"}\n');
  if (process.platform !== "win32") {
    expect(statSync(backupDir).mode & 0o777).toBe(0o700);
    expect(statSync(settingsBackup).mode & 0o777).toBe(0o600);
  }

  const signedOnly = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(signedOnly.exitCode).not.toBe(0);
  expect(signedOnly.envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });

  const trustedSame = await f.approveOp("setup.trust", {});
  expect(trustedSame).toMatchObject({
    ok: true,
    result: { profile: "personal", revision: 2 },
  });
  const rerun = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(rerun.exitCode).toBe(0);
  expect(rerun.envelope).toMatchObject({
    ok: true,
    result: {
      revision: 2,
      source: "signed-pin",
      changedSections: [],
      written: [],
    },
  });
  const rerunJournal = JSON.parse(
    readFileSync(join(f.deviceRoot, "agent-config-journal.json"), "utf8"),
  ) as { status: string };
  expect(rerunJournal.status).toBe("committed");

  f.config("instructions/shared/behavior.md", "Tampered.\n");
  expect((await f.approveOp("setup.trust")).ok).toBe(false);
  const tampered = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(tampered.exitCode).not.toBe(0);
  expect(tampered.envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });

  f.config("instructions/shared/behavior.md", "Be direct.\n");
  f.config(
    PIN_PATH,
    JSON.stringify(signBundlePin("personal", 1, digestV1, privPem)),
  );
  const { envelope: rollback, prompts: rollbackPrompts } = await f.nodeApply(
    {},
    { DOCS_TOKEN: "ok" },
  ).done;
  expect(rollback).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(rollbackPrompts).toBe(0);
  expect((await f.approveOp("setup.trust")).ok).toBe(false);
  const otherKey = generateKeyPairSync("ed25519")
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  f.config(
    PIN_PATH,
    JSON.stringify(signBundlePin("personal", 2, digestV1, otherKey)),
  );
  expect((await f.approveOp("setup.trust")).ok).toBe(false);
  expect(
    f.cli(["setup", "apply", "--non-interactive", "--json"], {
      DOCS_TOKEN: "ok",
    }).envelope.ok,
  ).toBe(false);

  rmSync(join(f.root, PIN_PATH));
  expect((await f.approveOp("setup.trust")).ok).toBe(false);
  expect(
    f.cli(["setup", "apply", "--non-interactive", "--json"], {
      DOCS_TOKEN: "ok",
    }).envelope.ok,
  ).toBe(false);
  expect((await f.nodeApply({}, { DOCS_TOKEN: "ok" }).done).envelope.ok).toBe(
    false,
  );
  f.config(
    PIN_PATH,
    JSON.stringify(signBundlePin("personal", 2, digestV1, privPem)),
  );

  writeFileSync(
    join(f.deviceRoot, "agent-config-journal.json"),
    JSON.stringify({ ...rerunJournal, status: "pending" }),
  );
  const pendingRecovered = f.cli(
    ["setup", "apply", "--non-interactive", "--json"],
    { DOCS_TOKEN: "ok" },
  );
  expect(pendingRecovered.exitCode).toBe(0);
  expect(pendingRecovered.envelope).toMatchObject({
    ok: true,
    result: { kind: "agent-config.changed" },
  });
  const committedJournal = JSON.parse(
    readFileSync(join(f.deviceRoot, "agent-config-journal.json"), "utf8"),
  ) as { status: string };
  expect(committedJournal.status).toBe("committed");
}, 60000);

test("a committed journal without backup metadata remains readable", async () => {
  using f = fixture();
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  const applied = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(applied.exitCode).toBe(0);
  const journalPath = join(f.deviceRoot, "agent-config-journal.json");
  const legacy = JSON.parse(readFileSync(journalPath, "utf8")) as {
    backupId?: string;
    entries: { backupFile?: string }[];
  };
  delete legacy.backupId;
  for (const entry of legacy.entries) delete entry.backupFile;
  writeFileSync(journalPath, JSON.stringify(legacy));

  const rerun = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(rerun.exitCode).toBe(0);
  expect(rerun.envelope).toMatchObject({
    ok: true,
    result: { changedSections: [], written: [] },
  });
});

test("non-interactive apply uses a locally trusted digest without an approval callback and refuses untrusted changes", async () => {
  using f = fixture();
  expect((await f.approveOp("setup.init")).ok).toBe(true);

  const untrustedRun = await f.nodeApply(
    { nonInteractive: true },
    { DOCS_TOKEN: "ok" },
  ).done;
  expect(untrustedRun.prompts).toBe(0);
  expect(untrustedRun.envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(JSON.stringify(untrustedRun.envelope)).toContain("forge setup trust");
  expect(readdirSync(f.home)).toEqual([]);

  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  const appliedRun = await f.nodeApply(
    { nonInteractive: true },
    { DOCS_TOKEN: "ok" },
  ).done;
  expect(appliedRun.prompts).toBe(0);
  expect(appliedRun.envelope).toMatchObject({
    ok: true,
    result: { kind: "agent-config.changed", source: "local-pin" },
  });
  expect(readFileSync(join(f.home, ".claude/AGENTS.md"), "utf8")).toContain(
    "Be direct.",
  );

  f.config("instructions/shared/behavior.md", "Changed after trust.\n");
  const changedRun = await f.nodeApply(
    { nonInteractive: true },
    { DOCS_TOKEN: "ok" },
  ).done;
  expect(changedRun.prompts).toBe(0);
  expect(changedRun.envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(JSON.stringify(changedRun.envelope)).toContain("forge setup trust");
});

test("a concurrent apply refuses UNAVAILABLE while the lock is held and the lock is released", async () => {
  using f = fixture();
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  const first = f.nodeApply({}, { DOCS_TOKEN: "ok" }, true);
  await first.prompted;

  const lockPath = join(f.deviceRoot, "agent-config.lock");
  expect(existsSync(lockPath)).toBe(true);
  const names = readdirSync(lockPath);
  expect(names).toHaveLength(1);
  expect(names[0]?.startsWith("owner-")).toBe(true);
  const owner = JSON.parse(readFileSync(join(lockPath, names[0]!), "utf8")) as {
    startTime?: unknown;
  };
  expect(typeof owner.startTime).toBe("string");

  const second = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(second.exitCode).not.toBe(0);
  expect(second.envelope).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE" },
  });

  first.release();
  const finished = await first.done;
  expect(finished.prompts).toBe(1);
  expect(finished.envelope).toMatchObject({
    ok: true,
    result: { kind: "agent-config.changed" },
  });
  expect(existsSync(lockPath)).toBe(false);
});

test("a stale apply lock from a dead process is reclaimed", async () => {
  using f = fixture();
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},10000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  await new Promise<void>((resolve) => child.once("spawn", resolve));
  const lockPath = join(f.deviceRoot, "agent-config.lock");
  mkdirSync(lockPath, { recursive: true });
  writeFileSync(
    join(lockPath, `owner-${child.pid}-${randomUUID()}`),
    JSON.stringify({ startTime: "stale-process-start" }),
  );
  child.kill();
  await new Promise<void>((resolve) => child.once("exit", resolve));

  const applied = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(applied.exitCode).toBe(0);
  expect(applied.envelope).toMatchObject({
    ok: true,
    result: { kind: "agent-config.changed" },
  });
  expect(existsSync(lockPath)).toBe(false);
});

test("setup apply projects documented hygiene keys, preserves user keys, reports manual steps, and is idempotent", async () => {
  using f = fixture();
  f.config(
    "agent-config.yaml",
    `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude, hermes, pi, codex]
  instructions: [instructions/shared/behavior.md]
  skills: [skills/*]
  mcp: mcp/servers.json
harnessHygiene:
  disableBuiltinMemory: true
  enableCodeMode: true
  enableToolSearch: true
`,
  );
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  f.write(
    join(f.home, ".claude/settings.json"),
    '{"theme":"dark","env":{"OTHER":"x"}}\n',
  );
  f.write(
    join(f.home, ".pi/agent/settings.json"),
    '{"model":"pi-test","defaultTools":["read","bash"]}\n',
  );
  f.write(
    join(f.home, ".hermes/config.yaml"),
    "theme: dark\nmemory:\n  custom: keep\n",
  );

  const applied = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(applied.exitCode).toBe(0);
  expect(applied.envelope).toMatchObject({
    ok: true,
    result: {
      kind: "agent-config.changed",
      changedSections: ["instructions", "skills", "mcp", "hygiene"],
    },
  });
  if (!applied.envelope.ok) throw new Error("apply failed");
  const result = applied.envelope.result as {
    notices?: { code: string; harness: string; flag: string }[];
  };
  expect(result.notices).toHaveLength(5);
  expect(
    result.notices?.map(({ code, harness, flag }) => ({ code, harness, flag })),
  ).toEqual([
    { code: "MANUAL_STEP", harness: "codex", flag: "disableBuiltinMemory" },
    { code: "MANUAL_STEP", harness: "codex", flag: "enableCodeMode" },
    { code: "MANUAL_STEP", harness: "codex", flag: "enableToolSearch" },
    { code: "MANUAL_STEP", harness: "pi", flag: "disableBuiltinMemory" },
    { code: "MANUAL_STEP", harness: "hermes", flag: "enableCodeMode" },
  ]);

  const claude = JSON.parse(
    readFileSync(join(f.home, ".claude/settings.json"), "utf8"),
  ) as {
    theme?: string;
    autoMemoryEnabled?: boolean;
    env?: Record<string, string>;
  };
  expect(claude.theme).toBe("dark");
  expect(claude.autoMemoryEnabled).toBe(false);
  expect(claude.env).toMatchObject({
    OTHER: "x",
    CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1",
    ENABLE_TOOL_SEARCH: "true",
  });

  const pi = JSON.parse(
    readFileSync(join(f.home, ".pi/agent/settings.json"), "utf8"),
  ) as { model?: string; defaultTools?: string[] };
  expect(pi.model).toBe("pi-test");
  expect(pi.defaultTools).toEqual([
    "read",
    "bash",
    "+codemode",
    "+tool_search",
  ]);

  const hermesText = readFileSync(join(f.home, ".hermes/config.yaml"), "utf8");
  const decoded = yamlConfigCodec.decode(hermesText, DEFAULT_PARSE_LIMITS);
  if (!decoded.ok) throw new Error("hermes config is invalid YAML");
  const hermes = decoded.value as {
    theme?: string;
    memory?: Record<string, unknown>;
    tools?: { tool_search?: { enabled?: string } };
    mcp_servers?: Record<string, unknown>;
  };
  expect(hermes.theme).toBe("dark");
  expect(hermes.memory).toMatchObject({
    custom: "keep",
    memory_enabled: false,
    user_profile_enabled: false,
  });
  expect(hermes.tools?.tool_search?.enabled).toBe("on");
  expect(hermes.mcp_servers?.docs).toBeDefined();

  const codex = readFileSync(join(f.home, ".codex/config.toml"), "utf8");
  expect(codex).toContain("[mcp_servers.docs]");
  expect(codex).not.toContain("memories");
  expect(codex).not.toContain("code_mode");

  const rerun = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(rerun.exitCode).toBe(0);
  expect(rerun.envelope).toMatchObject({
    ok: true,
    result: { changedSections: [], written: [] },
  });
  if (!rerun.envelope.ok) throw new Error("rerun failed");
  expect(
    (rerun.envelope.result as { notices?: unknown[] }).notices,
  ).toHaveLength(5);
});

test("a harness hygiene override beats the global flag", async () => {
  using f = fixture();
  const manifestWithHygiene = (
    override: boolean,
  ) => `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude, hermes, pi]
  instructions: [instructions/shared/behavior.md]
  skills: [skills/*]
  mcp: mcp/servers.json
harnessHygiene:
  enableToolSearch: true
${override ? "  overrides:\n    claude: { enableToolSearch: false }\n    pi: { enableToolSearch: false }\n" : ""}`;
  f.config("agent-config.yaml", manifestWithHygiene(false));
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  const first = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(first.exitCode).toBe(0);
  const initial = JSON.parse(
    readFileSync(join(f.home, ".claude/settings.json"), "utf8"),
  ) as { env?: Record<string, string> };
  expect(initial.env?.ENABLE_TOOL_SEARCH).toBe("true");

  f.config("agent-config.yaml", manifestWithHygiene(true));
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  const second = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(second.exitCode).toBe(0);
  expect(second.envelope).toMatchObject({
    ok: true,
    result: { changedSections: ["hygiene"] },
  });
  const overridden = JSON.parse(
    readFileSync(join(f.home, ".claude/settings.json"), "utf8"),
  ) as { env?: Record<string, string> };
  expect(overridden.env?.ENABLE_TOOL_SEARCH).toBe("false");
  const pi = JSON.parse(
    readFileSync(join(f.home, ".pi/agent/settings.json"), "utf8"),
  ) as { defaultTools?: string[] };
  expect(pi.defaultTools).toEqual(["+tool_search", "-tool_search"]);

  const rerun = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(rerun.exitCode).toBe(0);
  expect(rerun.envelope).toMatchObject({
    ok: true,
    result: { changedSections: [], written: [] },
  });
});

test("a malformed hygiene settings file refuses the apply without partial writes", async () => {
  using f = fixture();
  f.config(
    "agent-config.yaml",
    `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude, hermes]
  instructions: [instructions/shared/behavior.md]
  skills: [skills/*]
  mcp: mcp/servers.json
harnessHygiene:
  enableToolSearch: true
`,
  );
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  f.write(join(f.home, ".claude/settings.json"), "{\n");

  const applied = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(applied.exitCode).not.toBe(0);
  expect(applied.envelope).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_CONFLICT",
      observed: {
        refusals: [{ code: "FILE_INVALID", path: ".claude/settings.json" }],
      },
    },
  });
  expect(readFileSync(join(f.home, ".claude/settings.json"), "utf8")).toBe(
    "{\n",
  );
  expect(existsSync(join(f.home, ".claude/AGENTS.md"))).toBe(false);
  expect(existsSync(join(f.home, ".claude.json"))).toBe(false);
});

test("writeDurableIfExpected refuses concurrent creation, modification, and deletion after planning", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-apply-cas-")));
  try {
    const enc = new TextEncoder();
    writeDurableIfExpected(
      root,
      ".claude/new.md",
      enc.encode("first\n"),
      undefined,
      { strict: true },
    );
    expect(readFileSync(join(root, ".claude/new.md"), "utf8")).toBe("first\n");
    if (process.platform !== "win32") {
      expect(statSync(join(root, ".claude")).mode & 0o777).toBe(0o700);
      expect(statSync(join(root, ".claude/new.md")).mode & 0o777).toBe(0o600);
    }

    expect(() =>
      writeDurableIfExpected(
        root,
        ".claude/raced.md",
        enc.encode("planned\n"),
        undefined,
        {
          strict: true,
          beforeCommit: () =>
            writeFileSync(join(root, ".claude/raced.md"), "concurrent\n"),
        },
      ),
    ).toThrow("Target file changed after planning.");
    expect(readFileSync(join(root, ".claude/raced.md"), "utf8")).toBe(
      "concurrent\n",
    );

    expect(() =>
      writeDurableIfExpected(
        root,
        ".claude/new.md",
        enc.encode("second\n"),
        enc.encode("first\n"),
        {
          strict: true,
          beforeCommit: () =>
            writeFileSync(join(root, ".claude/new.md"), "edited\n"),
        },
      ),
    ).toThrow("Target file changed after planning.");
    expect(readFileSync(join(root, ".claude/new.md"), "utf8")).toBe("edited\n");

    expect(() =>
      writeDurableIfExpected(
        root,
        ".claude/new.md",
        enc.encode("third\n"),
        enc.encode("edited\n"),
        {
          strict: true,
          beforeCommit: () => rmSync(join(root, ".claude/new.md")),
        },
      ),
    ).toThrow("Target file changed after planning.");
    expect(existsSync(join(root, ".claude/new.md"))).toBe(false);

    writeFileSync(join(root, ".claude/ok.md"), "before\n");
    writeDurableIfExpected(
      root,
      ".claude/ok.md",
      enc.encode("after\n"),
      enc.encode("before\n"),
      { strict: true },
    );
    expect(readFileSync(join(root, ".claude/ok.md"), "utf8")).toBe("after\n");

    mkdirSync(join(root, ".swap"));
    expect(() =>
      writeDurableIfExpected(
        root,
        ".swap/new.md",
        enc.encode("moved\n"),
        undefined,
        {
          strict: true,
          beforeCommit: () => {
            renameSync(join(root, ".swap"), join(root, ".swap-moved"));
            mkdirSync(join(root, ".swap"));
          },
        },
      ),
    ).toThrow("Target file changed after planning.");
    expect(existsSync(join(root, ".swap/new.md"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function configureRoute(f: ReturnType<typeof fixture>) {
  const first = { provider: "codex", model: "alpha" };
  const second = { provider: "claude", model: "beta" };
  const foreign = { provider: "pi", model: "gamma" };
  const options = { reasoningEffort: "medium", serviceTier: "priority" };
  const manifest = {
    schemaVersion: "forge.agent-config/1",
    profile: {
      name: "personal",
      dataRule: "zdr",
      deniedProviders: ["opencode"],
      harnesses: ["claude"],
      routing: "routing/policy.json",
      routingScope: {
        user: "owner",
        project: "demo",
        zoneOrOrg: "personal",
        placements: {
          first: { ...first, zoneOrOrg: "personal" },
          second: { ...second, zoneOrOrg: "personal" },
          foreign: { ...foreign, zoneOrOrg: "work" },
        },
      },
    },
  };
  f.config("agent-config.yaml", JSON.stringify(manifest));
  const policy = JSON.stringify({
    schemaVersion: "forge.routing-policy/2",
    providers: {},
    roles: {
      build: { target: "first" },
      other: { target: "first", scope: { zoneOrOrg: "work" } },
    },
    targets: {
      first: { ...first, options, fallbacks: ["foreign", "second"] },
      foreign,
      second,
    },
  });
  f.config("routing/policy.json", policy);
  return { first, second, options, manifest, policy };
}

test("routing gives agents the applied target over MCP and leaves default tools and instructions unchanged when off", async () => {
  using f = routerFixture();
  configureRoute(f);
  await f.approveOp("setup.init");
  await f.approveOp("setup.trust");
  expect(
    f.cli(["setup", "apply", "--non-interactive", "--json"]).exitCode,
  ).toBe(0);
  const refused = f.cli([
    "routing",
    "get",
    "--project",
    "tools",
    "--role",
    "build",
    "--json",
  ]).envelope;
  expect(refused).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_INVALID",
      repair: expect.stringContaining("forge setup route") as string,
    },
  });
  const mcp = (enabled?: boolean) => {
    f.config(
      ".forge/config.yaml",
      JSON.stringify({
        schemaVersion: "forge.config/1",
        ...(enabled ? { mcp: { expose: ["routing.get"] } } : {}),
        blocks:
          enabled === undefined
            ? {}
            : { routing: { source: { path: "./router" }, enabled } },
      }),
    );
    const input =
      [
        {
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "router", version: "1" },
          },
        },
        { method: "notifications/initialized" },
        { id: 2, method: "tools/list", params: {} },
        ...(enabled
          ? [
              {
                id: 3,
                method: "tools/call",
                params: {
                  name: "catalog_call",
                  arguments: { op: "routing.get", input: { role: "build" } },
                },
              },
            ]
          : []),
      ]
        .map((frame) => JSON.stringify({ jsonrpc: "2.0", ...frame }))
        .join("\n") + "\n";
    const raw = execFileSync(Bun.which("node")!, [bin, "--mcp"], {
      cwd: f.root,
      env: {
        PATH: process.env.PATH,
        HOME: f.home,
        USERPROFILE: f.home,
        FORGE_DEVICE_ROOT: f.deviceRoot,
        FORGE_DAEMON: "0",
      },
      input,
      encoding: "utf8",
      timeout: 15000,
    });
    const replies = raw
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            id: number;
            result: {
              instructions: string;
              tools: unknown[];
              structuredContent: unknown;
            };
          },
      );
    return { raw, replies };
  };
  const surface = (enabled?: boolean) => {
    const { raw, replies } = mcp(enabled);
    const instructions = replies.find((r) => r.id === 1)?.result.instructions;
    const tools = replies.find((r) => r.id === 2)?.result.tools;
    expect(typeof instructions).toBe("string");
    expect(tools?.length).toBeGreaterThan(0);
    return raw;
  };
  expect(surface(false)).toBe(surface());
  expect(
    mcp(true).replies.find((r) => r.id === 3)?.result.structuredContent,
  ).toMatchObject({
    ok: true,
    result: { primary: { provider: "codex", model: "alpha" } },
  });
}, 60000);

function routerFixture(mode: "single" | "multiple" = "single") {
  const f = fixture("demo", mode);
  try {
    cpSync(
      resolve(import.meta.dirname, "../../../blocks/routing"),
      join(f.root, "router"),
      {
        recursive: true,
      },
    );
    f.config(
      ".forge/config.yaml",
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: {
          "agent-config": { source: { builtin: "forge/agent-config" } },
          routing: { source: { path: "./router" } },
        },
      }),
    );
    execFileSync(
      Bun.which("node")!,
      [resolve(import.meta.dirname, "router-driver.mjs"), bin],
      {
        cwd: f.root,
        env: {
          PATH: process.env.PATH,
          HOME: f.home,
          USERPROFILE: f.home,
          FORGE_DEVICE_ROOT: f.deviceRoot,
          FORGE_DAEMON: "0",
        },
      },
    );
    return f;
  } catch (error) {
    f[Symbol.dispose]();
    throw error;
  }
}

test("a legacy scope accepts an unused denied placement but never routes to it", async () => {
  using f = routerFixture();
  const { manifest, first, second, options } = configureRoute(f);
  manifest.profile.routingScope.placements.foreign = {
    provider: "opencode",
    model: "gamma",
    zoneOrOrg: "personal",
  };
  f.config("agent-config.yaml", JSON.stringify(manifest));
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  expect(
    f.cli(["setup", "apply", "--non-interactive", "--json"]).exitCode,
  ).toBe(0);
  expect(
    f.cli(
      [
        "setup",
        "route",
        "--role",
        "build",
        "--explicit",
        '["foreign"]',
        "--json",
      ],
      {
        FORGE_QUOTA_SNAPSHOT: undefined,
      },
    ).envelope,
  ).toMatchObject({
    ok: true,
    result: {
      primary: { ...first, options },
      fallbacks: [{ ...second, options: {} }],
    },
  });
}, 60_000);

test("setup route accepts USERPROFILE without HOME on Windows and requires HOME on POSIX", async () => {
  using f = routerFixture();
  configureRoute(f);
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  expect(
    f.cli(["setup", "apply", "--non-interactive", "--json"]).exitCode,
  ).toBe(0);
  const result = f.cli(["setup", "route", "--role", "build", "--json"], {
    HOME: undefined,
    USERPROFILE: f.home,
  });
  expect(result.exitCode).toBe(process.platform === "win32" ? 0 : 4);
  expect(result.envelope.ok).toBe(process.platform === "win32");
});

test("setup route verifies committed ownership and returns only trusted placements without writes", async () => {
  using f = routerFixture();
  const { first, second, options, manifest, policy } = configureRoute(f);
  const snapshot = () =>
    readdirSync(f.work, { recursive: true, encoding: "utf8" })
      .sort()
      .map((name) => {
        const path = join(f.work, name);
        const stat = statSync(path);
        return [
          name,
          stat.mtimeMs,
          stat.isFile() ? readFileSync(path).toString("base64") : null,
        ];
      });
  const route = (
    exit: number,
    role = "build",
    env: Record<string, string | undefined> = {},
  ) => {
    const before = snapshot();
    const result = f.cli(["setup", "route", "--role", role, "--json"], {
      FORGE_QUOTA_SNAPSHOT: undefined,
      ...env,
    });
    expect(snapshot()).toEqual(before);
    expect(result.exitCode).toBe(exit);
    if (exit)
      expect(result.envelope).toMatchObject({
        ok: false,
        error: { code: exit === 6 ? "INPUT_INVALID" : "INPUT_CONFLICT" },
      });
    return result.envelope;
  };
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  route(4);
  expect(
    f.cli(["setup", "apply", "--non-interactive", "--json"]).exitCode,
  ).toBe(0);
  const success = route(0);
  expect(success.ok && success.result).toEqual({
    primary: { ...first, options },
    fallbacks: [{ ...second, options: {} }],
    quota: {
      size: "normal",
      chosenWithoutUsage: true,
      candidates: [
        {
          provider: "codex",
          model: "alpha",
          state: "unknown",
          action: "kept",
        },
        {
          provider: "claude",
          model: "beta",
          state: "unknown",
          action: "kept",
        },
      ],
    },
  });
  route(6, "unknown");
  route(4, "other");
  route(4, "build", { HOME: undefined, USERPROFILE: undefined });
  const absent = join(f.work, "absent");
  route(4, "build", { HOME: absent, USERPROFILE: absent });
  expect(existsSync(absent)).toBe(false);
  const journal = join(f.deviceRoot, "agent-config-journal.json");
  const original = readFileSync(journal, "utf8");
  const record = JSON.parse(original) as Record<string, unknown>;
  for (const change of [{ status: "pending" }, { revision: 2 }]) {
    writeFileSync(journal, JSON.stringify({ ...record, ...change }));
    route(4);
  }
  writeFileSync(journal, original);
  const installed = join(f.home, ".agent-state/forge-routing-policy.json");
  writeFileSync(installed, policy + " ");
  route(4);
  renameSync(installed, installed + ".missing");
  route(4);
  renameSync(installed + ".missing", installed);
  writeFileSync(installed, policy);
  route(0);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  route(4);
  expect(
    f.cli(["setup", "apply", "--non-interactive", "--json"]).exitCode,
  ).toBe(0);
  route(0);
  manifest.profile.routingScope.placements.foreign.zoneOrOrg = "personal";
  f.config("agent-config.yaml", JSON.stringify(manifest));
  route(4);
  manifest.profile.deniedProviders = ["codex"];
  f.config("agent-config.yaml", JSON.stringify(manifest));
  expect((await f.approveOp("setup.trust")).ok).toBe(false);
  route(4);
});

const ownPolicy = ".agent-state/forge-routing-policy.json";
const formerPolicy = ".agent-state/routing-policy.json";
const otherToolPolicy = JSON.stringify({
  schemaVersion: "forge.routing-policy/2",
  managedBy: "other-tool",
  projects: {},
  reviews: {},
});

async function appliedRoute(f: ReturnType<typeof fixture>) {
  const { policy } = configureRoute(f);
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  const apply = () => f.cli(["setup", "apply", "--non-interactive", "--json"]);
  const routeExit = () =>
    f.cli(["setup", "route", "--role", "build", "--json"]).exitCode;
  return { policy, apply, routeExit };
}

function rollback(f: ReturnType<typeof fixture>, force = false) {
  const { stdout } = Bun.spawnSync(
    [
      Bun.which("node")!,
      resolve(import.meta.dirname, "operation-driver.mjs"),
      JSON.stringify({
        root: f.root,
        deviceRoot: f.deviceRoot,
        op: "setup.rollback",
        input: { force },
        schema: "src/blocks/agent-config/schemas/rollback-input.json",
      }),
    ],
    {
      cwd: f.root,
      env: {
        ...process.env,
        HOME: f.home,
        USERPROFILE: f.home,
        FORGE_DEVICE_ROOT: f.deviceRoot,
        FORGE_DAEMON: "0",
      },
      windowsHide: true,
    },
  );
  return (JSON.parse(stdout.toString()) as { envelope: ResultEnvelope })
    .envelope;
}

function moveToFormerPath(f: ReturnType<typeof fixture>, policy: string) {
  rmSync(join(f.home, ownPolicy), { force: true });
  f.write(join(f.home, formerPolicy), policy);
  for (const name of ["agent-config-applied.json", "agent-config-journal.json"])
    writeFileSync(
      join(f.deviceRoot, name),
      readFileSync(join(f.deviceRoot, name), "utf8").replaceAll(
        ownPolicy,
        formerPolicy,
      ),
    );
}

test("setup apply leaves another tool's routing file alone and setup route still works", async () => {
  using f = routerFixture();
  const other = join(f.home, formerPolicy);
  f.write(other, otherToolPolicy);
  const { policy, apply, routeExit } = await appliedRoute(f);
  expect(apply().exitCode).toBe(0);
  expect(readFileSync(other, "utf8")).toBe(otherToolPolicy);
  expect(readFileSync(join(f.home, ownPolicy), "utf8")).toBe(policy);
  expect(routeExit()).toBe(0);
});

test("setup apply moves an applied routing policy off the former path and rollback restores it", async () => {
  using f = routerFixture();
  const { policy, apply, routeExit } = await appliedRoute(f);
  expect(apply().exitCode).toBe(0);
  moveToFormerPath(f, policy);
  expect(routeExit()).toBe(0);

  expect(apply().exitCode).toBe(0);
  expect(readFileSync(join(f.home, ownPolicy), "utf8")).toBe(policy);
  expect(existsSync(join(f.home, formerPolicy))).toBe(false);
  expect(routeExit()).toBe(0);

  expect(rollback(f).ok).toBe(true);
  expect(readFileSync(join(f.home, formerPolicy), "utf8")).toBe(policy);
  expect(existsSync(join(f.home, ownPolicy))).toBe(false);
  expect(routeExit()).toBe(0);
});

test("setup apply refuses to remove a former routing file that changed after apply", async () => {
  using f = routerFixture();
  const { policy, apply, routeExit } = await appliedRoute(f);
  expect(apply().exitCode).toBe(0);
  moveToFormerPath(f, policy);
  const other = join(f.home, formerPolicy);
  writeFileSync(other, otherToolPolicy);

  const refused = apply();
  expect(refused.exitCode).toBe(4);
  expect(refused.envelope).toMatchObject({
    error: {
      observed: {
        refusals: [
          {
            code: "DRIFT_LOCAL_EDIT",
            path: formerPolicy,
            message: "Local file has unowned edits; reconcile before removing.",
          },
        ],
      },
    },
  });
  expect(readFileSync(other, "utf8")).toBe(otherToolPolicy);
  expect(existsSync(join(f.home, ownPolicy))).toBe(false);

  renameSync(other, `${other}.aside`);
  expect(apply().exitCode).toBe(0);
  renameSync(`${other}.aside`, other);
  expect(apply().exitCode).toBe(0);
  expect(readFileSync(other, "utf8")).toBe(otherToolPolicy);
  expect(routeExit()).toBe(0);
});

test("setup route paces by FORGE_QUOTA_SNAPSHOT and honors explicit targets", async () => {
  using f = routerFixture();
  const { first, second, options, manifest, policy } = configureRoute(f);
  (manifest.profile.routingScope.placements as Record<string, unknown>).canary =
    { zoneOrOrg: "personal", provider: "claude", model: "fable-2" };
  f.config("agent-config.yaml", JSON.stringify(manifest));
  const parsed = JSON.parse(policy) as {
    targets: Record<string, Record<string, unknown>>;
  };
  parsed.targets["first"] = {
    ...first,
    options,
    pool: "steady",
    fallbacks: ["canary", "second"],
  };
  parsed.targets["canary"] = {
    provider: "claude",
    model: "fable-2",
    explicitOnly: true,
  };
  parsed.targets["second"] = { ...second, pool: "glut" };
  f.config("routing/policy.json", JSON.stringify(parsed));
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  expect(
    f.cli(["setup", "apply", "--non-interactive", "--json"]).exitCode,
  ).toBe(0);
  const snapshotPath = join(f.work, "quota-snapshot.json");
  const observedAt = new Date().toISOString();
  writeFileSync(
    snapshotPath,
    JSON.stringify({
      schemaVersion: "forge.quota-snapshot/1",
      observedAt,
      pools: {
        steady: { usedPct: 50, windowElapsedPct: 60 },
        glut: { usedPct: 5, windowElapsedPct: 90 },
      },
    }),
  );
  const run = (
    args: readonly string[],
    env: Record<string, string | undefined> = {},
  ) =>
    f.cli(["setup", "route", "--role", "build", ...args, "--json"], {
      FORGE_QUOTA_SNAPSHOT: snapshotPath,
      ...env,
    });
  const paced = run(["--size", "hard"]);
  expect(paced.exitCode).toBe(0);
  expect(paced.envelope.result).toMatchObject({
    primary: { ...second, options: {} },
    fallbacks: [{ ...first, options }],
    quota: {
      snapshotAt: observedAt,
      size: "hard",
      candidates: [
        {
          provider: "codex",
          model: "alpha",
          pool: "steady",
          state: "normal",
          action: "demoted",
        },
        {
          provider: "claude",
          model: "beta",
          pool: "glut",
          state: "surplus",
          action: "promoted",
        },
      ],
    },
  });
  const named = run(["--explicit", '["canary"]']);
  expect(named.exitCode).toBe(0);
  expect(named.envelope.result).toMatchObject({
    primary: { model: "beta" },
    fallbacks: [{ model: "alpha" }, { model: "fable-2" }],
  });
  writeFileSync(
    snapshotPath,
    JSON.stringify({ schemaVersion: "other", pools: {} }),
  );
  const warned = run([]);
  writeFileSync(
    snapshotPath,
    JSON.stringify({
      schemaVersion: "forge.quota-snapshot/1",
      observedAt,
      pools: { "private-pool": { usedPct: 200 } },
    }),
  );
  expect(run([]).exitCode).toBe(0);
  expect(warned.exitCode).toBe(0);
  expect(warned.envelope.result).toMatchObject({
    primary: { ...first, options },
    quota: {
      size: "normal",
      candidates: [
        { model: "alpha", state: "unknown", action: "kept" },
        { model: "beta", state: "unknown", action: "kept" },
      ],
    },
  });
  expect(
    warned.envelope.ok &&
      (warned.envelope.result as { quota: { warning?: string } }).quota.warning,
  ).toContain("quota snapshot ignored");
  writeFileSync(
    snapshotPath,
    JSON.stringify({
      schemaVersion: "forge.quota-snapshot/1",
      observedAt,
      pools: {
        steady: {
          usedPct: 99,
          resetsAt: new Date(Date.now() + 7_200_000).toISOString(),
        },
        glut: {
          usedPct: 97,
          resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      },
    }),
  );
  const exhausted = run([]);
  expect(exhausted.exitCode).toBe(4);
  expect(JSON.stringify(exhausted.envelope)).toContain("quota-exhausted");
  expect(JSON.stringify(exhausted.envelope)).toContain("retry at");
});

test("setup route stays fail-open when the quota snapshot path is untraversable or a directory", async () => {
  using f = routerFixture();
  const { first, second, options } = configureRoute(f);
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  expect(
    f.cli(["setup", "apply", "--non-interactive", "--json"]).exitCode,
  ).toBe(0);
  const fileParent = join(f.work, "regular-file");
  writeFileSync(fileParent, "not a directory");
  for (const snapshotPath of [join(fileParent, "snap.json"), f.work]) {
    const result = f.cli(["setup", "route", "--role", "build", "--json"], {
      FORGE_QUOTA_SNAPSHOT: snapshotPath,
    });
    expect(result.exitCode).toBe(0);
    expect(result.envelope.result).toMatchObject({
      primary: { ...first, options },
      fallbacks: [{ ...second, options: {} }],
    });
    const quota = (result.envelope.result as { quota: { warning?: string } })
      .quota;
    expect(quota.warning).toMatch(/^quota snapshot/);
  }
});

test("setup apply writes Claude skills, deletes removed standalone files, refuses edited or unowned removals, and emits external skill notices", async () => {
  using f = fixture();
  f.config(
    "agent-config.yaml",
    `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude, hermes]
  instructions: [instructions/shared/behavior.md]
  skills: [skills/*]
  workflows: [workflows/dispatch.ts]
  hooks: [hooks/guard.js]
`,
  );
  f.config(
    "skills/extra/SKILL.md",
    "---\nname: extra\ndescription: Extra skill.\n---\nExtra.\n",
  );
  f.config(
    "skills/external.json",
    JSON.stringify({ skills: ["ext-alpha", { name: "ext-beta" }] }),
  );
  f.config("workflows/dispatch.ts", "export const run = true;\n");
  f.config("hooks/guard.js", "export const guard = true;\n");
  f.write(join(f.home, ".agents/skills/unowned/SKILL.md"), "Unowned.\n");
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);

  const first = f.cli(["setup", "apply", "--non-interactive", "--json"]);
  expect(first.exitCode).toBe(0);
  expect(
    readFileSync(join(f.home, ".agents/skills/review/SKILL.md"), "utf8"),
  ).toContain("Reviews changes.");
  expect(
    readFileSync(join(f.home, ".claude/skills/review/SKILL.md"), "utf8"),
  ).toContain("Reviews changes.");
  expect(
    readFileSync(join(f.home, ".claude/skills/extra/SKILL.md"), "utf8"),
  ).toContain("Extra.");
  expect(
    readFileSync(join(f.home, ".agents/hooks/guard.js"), "utf8"),
  ).toContain("guard");
  expect(
    readFileSync(join(f.home, ".t3/workflows/dispatch.ts"), "utf8"),
  ).toContain("run");
  expect(first.envelope).toMatchObject({
    ok: true,
    result: {
      notices: [
        {
          code: "MANUAL_STEP",
          flag: "externalSkills",
        },
      ],
    },
  });
  if (!first.envelope.ok) throw new Error("apply failed");
  const notices = (
    first.envelope.result as { notices: readonly { instruction: string }[] }
  ).notices;
  expect(notices[0]?.instruction).toContain("ext-alpha");
  expect(notices[0]?.instruction).toContain("ext-beta");

  f.config(
    "agent-config.yaml",
    `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude, hermes]
  instructions: [instructions/shared/behavior.md]
  skills: [skills/review]
`,
  );
  expect((await f.approveOp("setup.trust")).ok).toBe(true);

  f.write(join(f.home, ".agents/hooks/guard.js"), "local edit\n");
  const refused = f.cli(["setup", "apply", "--non-interactive", "--json"]);
  expect(refused.exitCode).not.toBe(0);
  expect(refused.envelope).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_CONFLICT",
      observed: {
        refusals: [
          expect.objectContaining({
            code: "DRIFT_LOCAL_EDIT",
            path: ".agents/hooks/guard.js",
          }),
        ],
      },
    },
  });
  expect(existsSync(join(f.home, ".agents/skills/extra/SKILL.md"))).toBe(true);

  f.write(
    join(f.home, ".agents/hooks/guard.js"),
    "export const guard = true;\n",
  );
  const second = f.cli(["setup", "apply", "--non-interactive", "--json"]);
  expect(second.exitCode).toBe(0);
  expect(existsSync(join(f.home, ".agents/skills/extra/SKILL.md"))).toBe(false);
  expect(existsSync(join(f.home, ".claude/skills/extra/SKILL.md"))).toBe(false);
  expect(existsSync(join(f.home, ".agents/hooks/guard.js"))).toBe(false);
  expect(existsSync(join(f.home, ".t3/workflows/dispatch.ts"))).toBe(false);
  expect(existsSync(join(f.home, ".agents/skills/review/SKILL.md"))).toBe(true);
  expect(existsSync(join(f.home, ".claude/skills/review/SKILL.md"))).toBe(true);
  expect(existsSync(join(f.home, ".agents/skills/unowned/SKILL.md"))).toBe(
    true,
  );
}, 60_000);

test("a deleted file counts as gone only when nothing is left at its path", () => {
  using f = fixture();
  const path = ".agents/skills/extra/SKILL.md";
  const target = join(f.home, path);
  expect(() => assertDeleted(f.home, path)).not.toThrow();

  mkdirSync(target, { recursive: true });
  expect(() => assertDeleted(f.home, path)).toThrow("Post-delete verification");
  rmSync(target, { recursive: true });

  linkDir(join(f.home, "elsewhere"), target);
  expect(() => assertDeleted(f.home, path)).toThrow("Post-delete verification");
}, 60_000);

const linkDir = (target: string, link: string) =>
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");

test.each(["", "/review"])(
  "first setup apply fills .agents/skills%s when the Claude link to it was made first",
  async (suffix) => {
    using f = fixture();
    const agentsSkills = join(f.home, `.agents/skills${suffix}`);
    const claudeSkills = join(f.home, `.claude/skills${suffix}`);
    mkdirSync(dirname(claudeSkills), { recursive: true });
    linkDir(agentsSkills, claudeSkills);
    expect(existsSync(agentsSkills)).toBe(false);
    expect((await f.approveOp("setup.init")).ok).toBe(true);
    expect((await f.approveOp("setup.trust")).ok).toBe(true);

    const applied = f.cli(["setup", "apply", "--non-interactive", "--json"], {
      DOCS_TOKEN: "ok",
    });
    expect(applied.exitCode).toBe(0);
    expect(
      readFileSync(join(f.home, ".claude/skills/review/SKILL.md"), "utf8"),
    ).toContain("Reviews changes.");
    expect(realpathSync.native(claudeSkills)).toBe(
      realpathSync.native(agentsSkills),
    );
  },
  60_000,
);

test("setup apply skips linked Claude skill folder when it points to .agents/skills", async () => {
  using f = fixture();
  const agentsSkill = join(f.home, ".agents/skills/review");
  const claudeSkill = join(f.home, ".claude/skills/review");
  mkdirSync(agentsSkill, { recursive: true });
  mkdirSync(dirname(claudeSkill), { recursive: true });
  linkDir(agentsSkill, claudeSkill);
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);

  const applied = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(applied.exitCode).toBe(0);
  expect(readFileSync(join(agentsSkill, "SKILL.md"), "utf8")).toContain(
    "Reviews changes.",
  );
  expect(realpathSync.native(claudeSkill)).toBe(
    realpathSync.native(agentsSkill),
  );
  const state = JSON.parse(
    readFileSync(join(f.deviceRoot, "agent-config-applied.json"), "utf8"),
  ) as { files: Record<string, string> };
  expect(state.files[".agents/skills/review/SKILL.md"]).toMatch(/^sha256:/);
  expect(state.files[".claude/skills/review/SKILL.md"]).toBeUndefined();
}, 60_000);

test("setup apply skips whole .claude/skills link when it points to .agents/skills", async () => {
  using f = fixture();
  const agentsSkills = join(f.home, ".agents/skills");
  const claudeSkills = join(f.home, ".claude/skills");
  mkdirSync(agentsSkills, { recursive: true });
  mkdirSync(dirname(claudeSkills), { recursive: true });
  linkDir(agentsSkills, claudeSkills);
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);

  const applied = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(applied.exitCode).toBe(0);
  expect(readFileSync(join(agentsSkills, "review/SKILL.md"), "utf8")).toContain(
    "Reviews changes.",
  );
  expect(realpathSync.native(claudeSkills)).toBe(
    realpathSync.native(agentsSkills),
  );
  const state = JSON.parse(
    readFileSync(join(f.deviceRoot, "agent-config-applied.json"), "utf8"),
  ) as { files: Record<string, string> };
  expect(state.files[".agents/skills/review/SKILL.md"]).toMatch(/^sha256:/);
  expect(state.files[".claude/skills/review/SKILL.md"]).toBeUndefined();
}, 60_000);

test("a missing link target is followed through links before its parent steps are applied", () => {
  using f = fixture();
  const inner = join(f.work, "outside/inner");
  const middle = join(f.home, "middle");
  const link = join(f.home, "link");
  mkdirSync(inner, { recursive: true });
  linkDir(inner, middle);
  linkDir(`${middle}/../skill`, link);
  const reached = readlinkSync(link).includes("..")
    ? join(f.work, "outside/skill")
    : join(f.home, "skill");

  for (const candidate of [
    join(f.work, "outside/skill"),
    join(f.home, "skill"),
  ])
    expect(pointsToSamePath(link, candidate)).toBe(candidate === reached);
});

test("setup apply records Claude copies that replaced a link even when no file changes", async () => {
  using f = fixture();
  const agentsSkill = join(f.home, ".agents/skills/review");
  const claudeSkill = join(f.home, ".claude/skills/review");
  mkdirSync(agentsSkill, { recursive: true });
  mkdirSync(dirname(claudeSkill), { recursive: true });
  linkDir(agentsSkill, claudeSkill);
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  const apply = () =>
    f.cli(["setup", "apply", "--non-interactive", "--json"], {
      DOCS_TOKEN: "ok",
    }).exitCode;
  const owned = () =>
    (
      JSON.parse(
        readFileSync(join(f.deviceRoot, "agent-config-applied.json"), "utf8"),
      ) as { files: Record<string, string> }
    ).files[".claude/skills/review/SKILL.md"];
  expect(apply()).toBe(0);
  expect(owned()).toBeUndefined();

  rmSync(claudeSkill);
  mkdirSync(claudeSkill);
  writeFileSync(
    join(claudeSkill, "SKILL.md"),
    readFileSync(join(agentsSkill, "SKILL.md")),
  );
  expect(apply()).toBe(0);
  expect(owned()).toMatch(/^sha256:/);
}, 60_000);

test("setup apply refuses a .claude/skills link pointing to an unrelated folder", async () => {
  using f = fixture();
  const other = join(f.work, "other-skills");
  const claudeSkill = join(f.home, ".claude/skills/review");
  mkdirSync(other, { recursive: true });
  mkdirSync(dirname(claudeSkill), { recursive: true });
  linkDir(other, claudeSkill);
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);

  const refused = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(refused.exitCode).not.toBe(0);
  expect(refused.envelope).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_CONFLICT",
      observed: {
        refusals: [
          { code: "TARGET_UNREADABLE", path: ".claude/skills/review/SKILL.md" },
        ],
      },
    },
  });
}, 60_000);

test("dropping a skill while its Claude folder is linked removes .agents once and never deletes through the link", async () => {
  using f = fixture();
  f.config(
    "skills/extra/SKILL.md",
    "---\nname: extra\ndescription: Extra skill.\n---\nExtra.\n",
  );
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  expect(
    f.cli(["setup", "apply", "--non-interactive", "--json"], {
      DOCS_TOKEN: "ok",
    }).exitCode,
  ).toBe(0);

  const agentsExtra = join(f.home, ".agents/skills/extra");
  const claudeExtra = join(f.home, ".claude/skills/extra");
  rmSync(claudeExtra, { recursive: true, force: true });
  linkDir(agentsExtra, claudeExtra);

  f.config(
    "agent-config.yaml",
    `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude, hermes]
  instructions: [instructions/shared/behavior.md]
  skills: [skills/review]
  mcp: mcp/servers.json
`,
  );
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  const removed = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(removed.exitCode).toBe(0);
  expect(existsSync(join(agentsExtra, "SKILL.md"))).toBe(false);
  expect(realpathSync.native(claudeExtra)).toBe(
    realpathSync.native(agentsExtra),
  );
  const state = JSON.parse(
    readFileSync(join(f.deviceRoot, "agent-config-applied.json"), "utf8"),
  ) as { files: Record<string, string> };
  expect(state.files[".agents/skills/extra/SKILL.md"]).toBeUndefined();
  expect(state.files[".claude/skills/extra/SKILL.md"]).toBeUndefined();
  const journal = JSON.parse(
    readFileSync(join(f.deviceRoot, "agent-config-journal.json"), "utf8"),
  ) as { entries: { path: string; action?: string }[] };
  const extraEntries = journal.entries.filter((entry) =>
    entry.path.includes("skills/extra/"),
  );
  expect(extraEntries).toHaveLength(1);
  expect(extraEntries[0]).toMatchObject({
    path: ".agents/skills/extra/SKILL.md",
    action: "delete",
    kind: "standalone",
  });
}, 60_000);

test("setup route verifies the whole bundle before choosing independent project chains", async () => {
  using f = routerFixture("multiple");
  const { manifest, policy, first, second, options } = configureRoute(f);
  const { user, zoneOrOrg, placements } = manifest.profile.routingScope;
  const foreign = { provider: "pi", model: "gamma" };
  const backup = { provider: "codex", model: "delta" };
  const projects = {
    demo: {
      placements: { first: placements.first, second: placements.second },
    },
    tools: {
      placements: {
        foreign: { ...foreign, zoneOrOrg },
        backup: { ...backup, zoneOrOrg },
        second: placements.second,
      },
    },
  };
  const save = () =>
    f.config(
      "agent-config.yaml",
      JSON.stringify({
        ...manifest,
        profile: {
          ...manifest.profile,
          routingScope: { user, zoneOrOrg, projects },
        },
      }),
    );
  save();
  const parsed = JSON.parse(policy) as { targets: Record<string, object> };
  parsed.targets.backup = backup;
  parsed.targets.foreign = { ...foreign, fallbacks: ["backup", "second"] };
  f.config(
    "routing/policy.json",
    JSON.stringify({
      ...parsed,
      temporary: [
        {
          id: "switch",
          role: "build",
          scope: { project: "tools" },
          target: "foreign",
          until: "2099-01-01T00:00:00Z",
        },
        {
          id: "outside",
          role: "build",
          scope: { project: "elsewhere" },
          target: "second",
          until: "2099-01-01T00:00:00Z",
        },
      ],
    }),
  );
  const route = (...args: string[]) =>
    f.cli(["setup", "route", "--role", "build", "--json", ...args], {
      FORGE_QUOTA_SNAPSHOT: undefined,
    }).envelope;
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  expect((await f.approveOp("setup.trust")).ok).toBe(true);
  expect(
    f.cli(["setup", "apply", "--non-interactive", "--json"]).exitCode,
  ).toBe(0);
  for (const args of [
    [],
    ["--project", "absent"],
    ["--project", "constructor"],
  ])
    expect(route(...args)).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
  expect(route("--project", "demo", "--explicit", '["foreign"]')).toMatchObject(
    {
      ok: true,
      result: {
        primary: { ...first, options },
        fallbacks: [{ ...second, options: {} }],
      },
    },
  );
  expect(route("--project", "tools")).toMatchObject({
    ok: true,
    result: {
      primary: { ...foreign, options: {} },
      fallbacks: [
        { ...backup, options: {} },
        { ...second, options: {} },
      ],
    },
  });
  projects.tools.placements.foreign.model = "changed";
  save();
  for (const args of [[], ["--project", "absent"], ["--project", "demo"]])
    expect(route(...args)).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
}, 60_000);

function recordingBlock(f: ReturnType<typeof fixture>) {
  const node = Bun.which("node");
  if (!node) throw new Error("Node is required");
  const driver = resolve(import.meta.dirname, "routing-source-driver.mjs");
  const recorded: unknown[] = [];
  return {
    recorded,
    async read(replacement = "") {
      const { stdout } = await promisify(execFile)(
        node,
        [
          driver,
          JSON.stringify({
            root: f.root,
            deviceRoot: f.deviceRoot,
            home: f.home,
            replacement,
          }),
        ],
        {
          cwd: f.root,
          env: { PATH: process.env.PATH, HOME: f.root, USERPROFILE: f.root },
          encoding: "utf8",
          windowsHide: true,
        },
      );
      const raw = JSON.parse(stdout) as ReturnType<
        typeof import("../../../src/assembly/agent-config/commands.ts").routingSource
      >;
      recorded.push(raw);
      return raw;
    },
  };
}

test("the recording block receives no policy before apply or after trust, file, manifest or journal changes", async () => {
  using f = fixture("demo");
  const { apply, policy } = await appliedRoute(f);
  const block = recordingBlock(f);
  expect(await block.read()).toBe("untrusted");
  expect(apply().exitCode).toBe(0);
  expect(await block.read()).toHaveProperty("policy");
  block.recorded.length = 0;
  const trust = join(f.deviceRoot, "agent-config-trust.json");
  renameSync(trust, trust + ".saved");
  expect(await block.read()).toBe("untrusted");
  renameSync(trust + ".saved", trust);
  const installed = join(f.home, ownPolicy);
  writeFileSync(installed, policy + " ");
  expect(await block.read()).toBe("untrusted");
  writeFileSync(installed, policy);
  const manifestPath = join(f.root, "agent-config.yaml");
  const original = readFileSync(manifestPath, "utf8");
  writeFileSync(manifestPath, original.replace('"demo"', '"other"'));
  expect(await block.read()).toBe("untrusted");
  writeFileSync(manifestPath, original);
  const journal = join(f.deviceRoot, "agent-config-journal.json");
  const record = JSON.parse(readFileSync(journal, "utf8")) as Record<
    string,
    unknown
  >;
  writeFileSync(journal, JSON.stringify({ ...record, status: "pending" }));
  expect(await block.read()).toBe("untrusted");
  expect(block.recorded).toEqual(Array(4).fill("untrusted"));
}, 60_000);

for (const legacy of [true, false]) {
  test(
    legacy
      ? "a recording block sees neither denied nor foreign legacy placements"
      : "a recording block sees only the invocation project's placements",
    async () => {
      using f = fixture("demo");
      const { manifest, policy } = configureRoute(f);
      f.config(
        "routing/policy.json",
        policy.replace('"zoneOrOrg":"work"', '"project":"other"'),
      );
      const { user, zoneOrOrg, project, placements } =
        manifest.profile.routingScope;
      const allowed = { first: placements.first };
      const routingScope = legacy
        ? {
            user,
            zoneOrOrg,
            project,
            placements: {
              ...allowed,
              foreign: placements.foreign,
              denied: { provider: "opencode", model: "hidden", zoneOrOrg },
            },
          }
        : {
            user,
            zoneOrOrg,
            projects: {
              demo: { placements: allowed },
              other: { placements: { second: placements.second } },
            },
          };
      f.config(
        "agent-config.yaml",
        JSON.stringify({
          ...manifest,
          profile: { ...manifest.profile, routingScope },
        }),
      );
      expect((await f.approveOp("setup.init")).ok).toBe(true);
      expect((await f.approveOp("setup.trust")).ok).toBe(true);
      expect(
        f.cli(["setup", "apply", "--non-interactive", "--json"]).exitCode,
      ).toBe(0);
      const block = recordingBlock(f);
      const raw = await block.read("approved");
      if (typeof raw === "string") throw new Error(raw);
      expect<unknown>(raw.scope).toEqual({
        user,
        zoneOrOrg,
        project,
        placements: allowed,
        restrictions: { user: {}, zoneOrOrg: {}, project: {} },
      });
      expect(Object.keys(raw.policy.roles).sort()).toEqual(["build"]);
      expect(JSON.stringify(raw)).not.toContain(f.work);
      expect(raw.quota?.pools).toEqual({});
      expect(JSON.stringify(raw)).not.toMatch(
        /other|second|beta|foreign|gamma|opencode|hidden|account|token|private|\\/i,
      );
      expect(block.recorded).toEqual([raw]);
    },
    60_000,
  );
}

test("routing grants stay in the approving project even for identical bytes and project names", async () => {
  using first = fixture("demo");
  using second = fixture("demo");
  await appliedRoute(first);
  expect(await recordingBlock(first).read("approved")).toBe("untrusted");
  expect(
    await recordingBlock({ ...second, deviceRoot: first.deviceRoot }).read(
      "reuse",
    ),
  ).toMatchObject({ code: "GRANT_REQUIRED" });
}, 30000);

test("routing approval names the project and account rights", async () => {
  using f = fixture("demo-");
  const result = await recordingBlock(f).read("question");
  const { digest } = result as unknown as { digest: string };
  expect(result).toHaveProperty(
    "question",
    `Grant effects "files:read" to block "example.org/routing" at "${digest}". Its code runs with your account rights and can read routing settings and quota state for project "demo-".`,
  );
  expect(JSON.stringify(result)).not.toContain(f.root);
}, 30000);

test("routing reference discloses owner labels and pool names", () => {
  const page = readFileSync(
    resolve(
      import.meta.dirname,
      "../../../docs/reference/service-providers.md",
    ),
    "utf8",
  );
  expect(page).toContain("owner labels such as `user` and quota pool names");
}, 5000);

const routingCommand = (digest: string) => grantCommand(digest, ["files:read"]);

test("routing reports require project approval after a legacy file grant", async () => {
  using f = fixture("demo");
  expect((await f.approveOp("setup.init")).ok).toBe(true);
  const result = (await recordingBlock(f).read("reports")) as unknown as {
    digest: string;
  };
  const next = [routingCommand(result.digest)];
  const check = f.cli(["setup", "check", "--json"]).envelope.result;
  expect(validateWithSchema(checkOutput, check)).toEqual([]);
  expect({
    ...result,
    check,
  }).toMatchObject({
    reconcile: { ready: false, blocks: [{ status: "grants_required", next }] },
    check: { blocks: [{ state: "grants_required", next }] },
  });
  const config = join(f.root, ".forge/config.yaml");
  const document = JSON.parse(readFileSync(config, "utf8")) as {
    blocks: { routing?: { enabled: boolean } };
  };
  document.blocks.routing!.enabled = false;
  writeFileSync(config, JSON.stringify(document));
  expect(f.cli(["setup", "check", "--json"]).envelope.result).toMatchObject({
    blocks: [{ state: "device_approved" }],
  });
  delete document.blocks.routing;
  writeFileSync(config, JSON.stringify(document));
  expect(f.cli(["setup", "check", "--json"]).envelope.result).toMatchObject({
    blocks: [{ state: "device_approved" }],
  });
}, 30000);

for (const [mode, code] of Object.entries({
  legacy: "GRANT_REQUIRED",
  revoked: "GRANT_REQUIRED",
  entry: "ADMISSION_REQUIRED",
  manifest: "ADMISSION_REQUIRED",
  agent: "APPROVAL_REQUIRED",
})) {
  test(`routing approval refuses ${mode}`, async () => {
    using f = fixture("demo");
    const result = await recordingBlock(f).read(mode);
    expect(result).toMatchObject({ code });
    if (mode === "agent") {
      const { digest } = result as unknown as { digest: string };
      expect(result).toHaveProperty("repair", routingCommand(digest));
    }
    if (mode === "legacy")
      expect(result).toHaveProperty(
        "repair",
        expect.stringContaining("forge config grant"),
      );
  }, 30000);
}

test("routing refuses an installed policy through a directory link within home", async () => {
  using f = fixture("demo");
  const { apply } = await appliedRoute(f);
  expect(apply().exitCode).toBe(0);
  const folder = dirname(join(f.home, ownPolicy));
  renameSync(folder, folder + "-moved");
  linkDir(folder + "-moved", folder);
  await expect(recordingBlock(f).read()).rejects.toThrow("INPUT_CONFLICT");
}, 60000);

function movedPolicy(f: ReturnType<typeof fixture>, pending = false) {
  const policy = "original policy";
  const digest = digestBytes(new TextEncoder().encode(policy));
  const old = join(f.home, formerPolicy);
  const own = join(f.home, ownPolicy);
  const { backupId } = createApplyBackup(
    f.deviceRoot,
    [{ path: formerPolicy }],
    new Map([[formerPolicy, new TextEncoder().encode(policy)]]),
  );
  f.write(own, policy);
  writeApplyJournal(f.deviceRoot, {
    schemaVersion: "forge.agent-config-journal/1",
    status: pending ? "pending" : "committed",
    profile: "demo",
    revision: 1,
    bundleDigest: digest,
    backupId,
    startedAt: "2026-01-01T00:00:00Z",
    entries: [
      { path: ownPolicy, kind: "standalone", expectedAfterSha256: digest },
      {
        path: formerPolicy,
        kind: "standalone",
        action: "delete",
        beforeSha256: digest,
        expectedAfterSha256: digest,
        backupFile: "file-0",
      },
    ],
  });
  return { policy, old, own };
}

test("routing rollback refuses before removing the new file", () => {
  using f = fixture();
  const { old, own, policy } = movedPolicy(f);
  f.write(old, otherToolPolicy);
  const result = rollback(f);
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).toContain(formerPolicy);
  expect(readFileSync(old, "utf8")).toBe(otherToolPolicy);
  expect(readFileSync(own, "utf8")).toBe(policy);
});

for (const pending of [false, true])
  test(`routing rollback saves the replaced file under force with pending=${pending}`, () => {
    using f = fixture();
    const { old, policy } = movedPolicy(f, pending);
    f.write(old, otherToolPolicy);
    const result = rollback(f, true);
    expect(result.ok).toBe(true);
    expect(readFileSync(old, "utf8")).toBe(policy);
    const { saved } = (result as { result: { saved: Record<string, string> } })
      .result;
    expect(readFileSync(join(f.deviceRoot, saved[formerPolicy]!), "utf8")).toBe(
      otherToolPolicy,
    );
  });
for (const force of [false, true]) {
  test(`routing rollback refuses a former policy link with force=${force}`, () => {
    using f = fixture();
    const { old, own, policy } = movedPolicy(f);
    const target = join(f.home, "other");
    f.write(target, otherToolPolicy);
    if (process.platform === "win32") linkDir(f.home, old);
    else symlinkSync(target, old, "file");
    const result = rollback(f, force);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain(formerPolicy);
    expect(readlinkSync(old)).toBeTruthy();
    expect(readFileSync(target, "utf8")).toBe(otherToolPolicy);
    expect(readFileSync(own, "utf8")).toBe(policy);
  });
}

for (const deleted of [false, true]) {
  test(`routing rollback recovers a pending move with former path deleted=${deleted}`, () => {
    using f = fixture();
    const { old, own, policy } = movedPolicy(f, true);
    if (!deleted) f.write(old, policy);
    expect(rollback(f).ok).toBe(true);
    expect(readFileSync(old, "utf8")).toBe(policy);
    expect(existsSync(own)).toBe(false);
  });
}

test("routing rollback keeps live files when the force backup cannot be created", () => {
  using f = fixture();
  const path = join(f.home, ownPolicy);
  f.write(path, otherToolPolicy);
  f.write(join(f.deviceRoot, "agent-config-backups"), "blocked");
  const digest = digestBytes(new TextEncoder().encode("original"));
  expect(() =>
    restoreApplyJournal({
      home: f.home,
      deviceRoot: f.deviceRoot,
      force: true,
      journal: {
        schemaVersion: "forge.agent-config-journal/1",
        status: "committed",
        profile: "demo",
        revision: 1,
        bundleDigest: digest,
        backupId: randomUUID(),
        startedAt: "2026-01-01T00:00:00Z",
        entries: [
          { path: ownPolicy, kind: "standalone", expectedAfterSha256: digest },
        ],
      },
    }),
  ).toThrow();
  expect(readFileSync(path, "utf8")).toBe(otherToolPolicy);
});
