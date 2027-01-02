import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as os from "node:os";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { McpCandidate } from "../../../src/contract/mcp.ts";
import type { SchemaObject } from "../../../src/contract/schema.ts";
import { digestBytes } from "../../../src/core/config/pointer.ts";
import type { OwnerApproval } from "../../../src/core/trust/index.ts";
import type {
  InvocationRequest,
  OperationDeclaration,
  ResultEnvelope,
} from "../../../src/generated/types.ts";
import manifest from "../../../src/blocks/agent-config/forge.block.json" with { type: "json" };
import applyInput from "../../../src/blocks/agent-config/schemas/apply-input.json" with { type: "json" };
import backupDeleteInput from "../../../src/blocks/agent-config/schemas/backup-delete-input.json" with { type: "json" };
import initInput from "../../../src/blocks/agent-config/schemas/init-input.json" with { type: "json" };
import rollbackInput from "../../../src/blocks/agent-config/schemas/rollback-input.json" with { type: "json" };
import trustInput from "../../../src/blocks/agent-config/schemas/trust-input.json" with { type: "json" };

setDefaultTimeout(60_000);

const bin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");
const operationDriver = resolve(import.meta.dirname, "operation-driver.mjs");
import { foreground } from "../../../src/assembly/agent-config/commands.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";

const schemas: Readonly<Record<string, SchemaObject>> = {
  "setup.apply": applyInput,
  "setup.backup-delete": backupDeleteInput,
  "setup.init": initInput,
  "setup.rollback": rollbackInput,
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

function fixture() {
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-agent-config-rollback-")),
  );
  const root = join(work, "config");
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
  config("instructions/shared/behavior.md", "Be direct.\n");
  config(
    "skills/review/SKILL.md",
    "---\nname: review\ndescription: Reviews changes.\n---\nSteps.\n",
  );
  config(
    "mcp/servers.json",
    JSON.stringify({ mcpServers: { docs: { command: "docs-server" } } }),
  );
  const manifestText = (options: {
    instruction: string;
    skill: string;
    hygiene: boolean;
    mcp: boolean;
    harnesses?: string;
    instructions?: string;
  }) => {
    config("instructions/shared/behavior.md", `${options.instruction}\n`);
    config(
      "skills/review/SKILL.md",
      `---\nname: review\ndescription: Reviews changes.\n---\n${options.skill}\n`,
    );
    config(
      "agent-config.yaml",
      `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: ${options.harnesses ?? "[claude, hermes]"}
  instructions: ${options.instructions ?? "[instructions/shared/behavior.md]"}
  skills: [skills/*]
${options.mcp ? "  mcp: mcp/servers.json\n" : ""}harnessHygiene:
  enableToolSearch: ${options.hygiene}
`,
    );
  };
  manifestText({
    instruction: "Be direct.",
    skill: "Steps.",
    hygiene: false,
    mcp: false,
  });

  const runHandler = async (
    op: string,
    input: Record<string, unknown> = {},
    approve = true,
  ): Promise<ResultEnvelope> => {
    using _home = spyOn(os, "homedir").mockReturnValue(home);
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
        attendedApproval: () =>
          Promise.resolve(approve ? approvalToken : undefined),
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

  const cli = (args: readonly string[]) => {
    const node = Bun.which("node");
    if (!node) throw new Error("Node is required");
    const { exitCode, stdout, stderr } = Bun.spawnSync([node, bin, ...args], {
      cwd: root,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        FORGE_DEVICE_ROOT: deviceRoot,
        FORGE_DAEMON: "0",
      },
      windowsHide: true,
    });
    const text = stdout.toString();
    return {
      exitCode,
      stderr: stderr.toString(),
      envelope: JSON.parse(text) as ResultEnvelope,
    };
  };

  const operation = (
    op: "setup.rollback" | "setup.backup-delete",
    input: Record<string, unknown>,
    approve = true,
  ) => {
    const node = Bun.which("node");
    if (!node) throw new Error("Node is required");
    const schema = `src/blocks/agent-config/schemas/${op === "setup.rollback" ? "rollback" : "backup-delete"}-input.json`;
    const { exitCode, stdout, stderr } = Bun.spawnSync(
      [
        node,
        operationDriver,
        JSON.stringify({ root, deviceRoot, op, input, approve, schema }),
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          FORGE_DEVICE_ROOT: deviceRoot,
          FORGE_DAEMON: "0",
        },
        windowsHide: true,
      },
    );
    const text = stdout.toString();
    if (text === "") throw new Error(stderr.toString() || `exit ${exitCode}`);
    return JSON.parse(text) as { envelope: ResultEnvelope };
  };

  const runOperation = async (
    op: "setup.rollback" | "setup.backup-delete",
    input: Record<string, unknown>,
    approve = true,
  ) => ({ envelope: await runHandler(op, input, approve) });

  const applyInProcess = async () => {
    const envelope = await runHandler("setup.apply", { nonInteractive: true });
    return { exitCode: envelope.ok ? 0 : 1, envelope };
  };

  return {
    work,
    root,
    home,
    deviceRoot,
    config,
    write,
    manifestText,
    runHandler,
    runOperation,
    applyInProcess,
    cli,
    operation,
    [Symbol.dispose]: () => rmSync(work, { recursive: true, force: true }),
  };
}

async function applyCurrent(f: ReturnType<typeof fixture>) {
  expect((await f.runHandler("setup.trust")).ok).toBe(true);
  const applied = await f.applyInProcess();
  expect(applied.exitCode).toBe(0);
  expect(applied.envelope).toMatchObject({
    ok: true,
    result: { kind: "agent-config.changed" },
  });
  return applied.envelope;
}

async function applyPiTools(f: ReturnType<typeof fixture>) {
  const path = join(f.home, ".pi/agent/settings.json");
  f.write(path, '{"defaultTools":["read","+codemode"]}\n');
  expect((await f.runHandler("setup.init")).ok).toBe(true);
  f.manifestText({
    instruction: "Be direct.",
    skill: "Steps.",
    hygiene: true,
    mcp: false,
    harnesses: "[pi]",
  });
  await applyCurrent(f);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
    defaultTools: ["read", "+codemode", "+tool_search"],
  });
  return path;
}

test("Pi rollback keeps owner tools added after apply with a whole-key journal", async () => {
  using f = fixture();
  const path = await applyPiTools(f);
  writeFileSync(
    path,
    JSON.stringify({
      defaultTools: ["read", "+codemode", "+tool_search", "+owner"],
    }),
  );
  expect((await f.runOperation("setup.rollback", {})).envelope).toMatchObject({
    ok: true,
  });
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
    defaultTools: ["read", "+codemode", "+owner"],
  });
}, 60_000);

test("Pi rollback refuses a managed edit and force preserves unmanaged selections", async () => {
  using f = fixture();
  const path = await applyPiTools(f);
  const edited = JSON.stringify({
    defaultTools: ["+owner", "-tool_search", "-codemode"],
  });
  writeFileSync(path, edited);
  expect((await f.runOperation("setup.rollback", {})).envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(readFileSync(path, "utf8")).toBe(edited);
  expect(
    (await f.runOperation("setup.rollback", { force: true })).envelope,
  ).toMatchObject({ ok: true });
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
    defaultTools: ["+owner", "-codemode"],
  });
}, 60_000);

test("removing the managed Pi selection refuses rollback before other files change", async () => {
  using f = fixture();
  const path = await applyPiTools(f);
  const instructions = join(f.home, ".pi/agent/AGENTS.md");
  const applied = readFileSync(instructions, "utf8");
  const edited = JSON.stringify({ defaultTools: ["read", "+codemode"] });
  writeFileSync(path, edited);
  expect((await f.runOperation("setup.rollback", {})).envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(readFileSync(path, "utf8")).toBe(edited);
  expect(readFileSync(instructions, "utf8")).toBe(applied);
}, 60_000);

async function prepareTwoApplies(f: ReturnType<typeof fixture>) {
  f.write(join(f.home, ".claude/settings.json"), '{"theme":"dark"}\n');
  expect((await f.runHandler("setup.init")).ok).toBe(true);
  await applyCurrent(f);
  f.manifestText({
    instruction: "Be exact.",
    skill: "Changed steps.",
    hygiene: true,
    mcp: true,
  });
  await applyCurrent(f);
}

function oversizeInstructions(f: ReturnType<typeof fixture>) {
  const text = "x".repeat(600_000);
  f.config("instructions/shared/extra.md", `${text}\n`);
  f.manifestText({
    instruction: text,
    skill: "Steps.",
    hygiene: false,
    mcp: false,
    instructions:
      "[instructions/shared/behavior.md, instructions/shared/extra.md]",
  });
}

async function stopAfterRecoveryWithOversizedApply(
  f: ReturnType<typeof fixture>,
  useCli = false,
) {
  oversizeInstructions(f);
  expect((await f.runHandler("setup.trust")).ok).toBe(true);
  const stopped = useCli
    ? f.cli(["setup", "apply", "--non-interactive", "--json"])
    : await f.applyInProcess();
  expect(stopped.exitCode).not.toBe(0);
  expect(stopped.envelope).toMatchObject({
    ok: false,
    error: { code: "LIMIT_EXCEEDED" },
  });
}

function journal(deviceRoot: string) {
  return JSON.parse(
    readFileSync(join(deviceRoot, "agent-config-journal.json"), "utf8"),
  ) as {
    backupId: string;
    status: string;
    entries: {
      path: string;
      backupFile?: string;
      expectedAfterSha256: string;
    }[];
  };
}

test("apply then rollback restores owned keys and standalone files and deletes created files", async () => {
  using f = fixture();
  await prepareTwoApplies(f);
  const before = journal(f.deviceRoot);
  expect(before.backupId).toMatch(/^[0-9a-f-]{36}$/);
  expect(
    existsSync(join(f.deviceRoot, "agent-config-backups", before.backupId)),
  ).toBe(true);

  const rolled = f.operation("setup.rollback", {});
  expect(rolled.envelope).toMatchObject({
    ok: true,
    result: { kind: "agent-config.rolled-back", backupId: before.backupId },
  });
  expect(readFileSync(join(f.home, ".claude/AGENTS.md"), "utf8")).toContain(
    "Be direct.",
  );
  expect(readFileSync(join(f.home, ".claude/AGENTS.md"), "utf8")).not.toContain(
    "Be exact.",
  );
  expect(
    readFileSync(join(f.home, ".agents/skills/review/SKILL.md"), "utf8"),
  ).toContain("Steps.");
  const settings = JSON.parse(
    readFileSync(join(f.home, ".claude/settings.json"), "utf8"),
  ) as { theme?: string; env?: Record<string, string> };
  expect(settings.theme).toBe("dark");
  expect(settings.env?.ENABLE_TOOL_SEARCH).toBe("false");
  expect(existsSync(join(f.home, ".claude.json"))).toBe(false);

  const reapplied = f.cli(["setup", "apply", "--non-interactive", "--json"]);
  expect(reapplied.exitCode).toBe(0);
  expect(readFileSync(join(f.home, ".claude/AGENTS.md"), "utf8")).toContain(
    "Be exact.",
  );
});

test("a user key added after apply survives rollback", async () => {
  using f = fixture();
  await prepareTwoApplies(f);
  const path = join(f.home, ".claude/settings.json");
  const settings = JSON.parse(readFileSync(path, "utf8")) as Record<
    string,
    unknown
  >;
  settings.userAdded = { nested: true };
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);

  const rolled = await f.runOperation("setup.rollback", {});
  expect(rolled.envelope).toMatchObject({ ok: true });
  const restored = JSON.parse(readFileSync(path, "utf8")) as {
    userAdded?: { nested?: boolean };
    env?: Record<string, string>;
  };
  expect(restored.userAdded?.nested).toBe(true);
  expect(restored.env?.ENABLE_TOOL_SEARCH).toBe("false");
});

test("a Forge-owned key edited after apply is refused without force and restored with force", async () => {
  using f = fixture();
  await prepareTwoApplies(f);
  const path = join(f.home, ".claude/settings.json");
  const settings = JSON.parse(readFileSync(path, "utf8")) as {
    env: Record<string, string>;
  };
  settings.env.ENABLE_TOOL_SEARCH = "owner-edit";
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);

  const refused = await f.runOperation("setup.rollback", {});
  expect(refused.envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(JSON.stringify(refused.envelope)).toContain(".claude/settings.json");
  expect(
    (JSON.parse(readFileSync(path, "utf8")) as { env: Record<string, string> })
      .env.ENABLE_TOOL_SEARCH,
  ).toBe("owner-edit");

  const forced = await f.runOperation("setup.rollback", { force: true });
  expect(forced.envelope).toMatchObject({ ok: true });
  expect(
    (JSON.parse(readFileSync(path, "utf8")) as { env: Record<string, string> })
      .env.ENABLE_TOOL_SEARCH,
  ).toBe("false");
});

test("a pending apply journal is unwound before the next apply completes", async () => {
  using f = fixture();
  await prepareTwoApplies(f);
  const current = journal(f.deviceRoot);
  const agentFile = current.entries.find(
    (entry) => entry.path === ".claude/AGENTS.md",
  );
  expect(agentFile?.backupFile).toBeDefined();
  const backup = readFileSync(
    join(
      f.deviceRoot,
      "agent-config-backups",
      current.backupId,
      agentFile!.backupFile!,
    ),
  );
  writeFileSync(join(f.home, ".claude/AGENTS.md"), backup);
  writeFileSync(
    join(f.deviceRoot, "agent-config-journal.json"),
    JSON.stringify({ ...current, status: "pending" }),
  );
  const applied = await f.applyInProcess();
  expect(applied.exitCode).toBe(0);
  expect(applied.envelope).toMatchObject({
    ok: true,
    result: { kind: "agent-config.changed" },
  });
  expect(readFileSync(join(f.home, ".claude/AGENTS.md"), "utf8")).toContain(
    "Be exact.",
  );
  expect(
    (
      JSON.parse(
        readFileSync(join(f.home, ".claude/settings.json"), "utf8"),
      ) as {
        env: Record<string, string>;
      }
    ).env.ENABLE_TOOL_SEARCH,
  ).toBe("true");
  expect(journal(f.deviceRoot).status).toBe("committed");
});

test("crash-after-applied-state restores the previous applied state", async () => {
  using f = fixture();
  f.write(join(f.home, ".claude/settings.json"), '{"theme":"dark"}\n');
  expect((await f.runHandler("setup.init")).ok).toBe(true);
  await applyCurrent(f);
  const appliedPath = join(f.deviceRoot, "agent-config-applied.json");
  const agentPath = join(f.home, ".claude/AGENTS.md");
  const settingsPath = join(f.home, ".claude/settings.json");
  const firstApplied: unknown = JSON.parse(readFileSync(appliedPath, "utf8"));
  const firstAgent = readFileSync(agentPath, "utf8");
  f.manifestText({
    instruction: "Be exact.",
    skill: "Changed steps.",
    hygiene: true,
    mcp: true,
  });
  await applyCurrent(f);
  const current = journal(f.deviceRoot);
  writeFileSync(
    join(f.deviceRoot, "agent-config-journal.json"),
    JSON.stringify({ ...current, status: "pending" }),
  );

  await stopAfterRecoveryWithOversizedApply(f, true);

  expect(JSON.parse(readFileSync(appliedPath, "utf8"))).toEqual(firstApplied);
  expect(readFileSync(agentPath, "utf8")).toBe(firstAgent);
  const restored = JSON.parse(readFileSync(settingsPath, "utf8")) as {
    theme?: string;
    env?: Record<string, string>;
  };
  expect(restored.theme).toBe("dark");
  expect(restored.env?.ENABLE_TOOL_SEARCH).toBe("false");
  expect(journal(f.deviceRoot).status).toBe("committed");

  f.manifestText({
    instruction: "Be exact.",
    skill: "Changed steps.",
    hygiene: true,
    mcp: true,
  });
  expect((await f.runHandler("setup.trust")).ok).toBe(true);
  const reapplied = await f.applyInProcess();
  expect(reapplied.exitCode).toBe(0);
  expect(reapplied.envelope).toMatchObject({
    ok: true,
    result: { kind: "agent-config.changed" },
  });
  expect(readFileSync(agentPath, "utf8")).toContain("Be exact.");
});

test("crash-first-apply deletes the applied state", async () => {
  using f = fixture();
  expect((await f.runHandler("setup.init")).ok).toBe(true);
  await applyCurrent(f);
  const appliedPath = join(f.deviceRoot, "agent-config-applied.json");
  const agentPath = join(f.home, ".claude/AGENTS.md");
  const soulPath = join(f.home, ".hermes/SOUL.md");
  expect(existsSync(appliedPath)).toBe(true);
  const current = journal(f.deviceRoot);
  writeFileSync(
    join(f.deviceRoot, "agent-config-journal.json"),
    JSON.stringify({ ...current, status: "pending" }),
  );

  await stopAfterRecoveryWithOversizedApply(f);

  expect(existsSync(appliedPath)).toBe(false);
  expect(existsSync(agentPath)).toBe(false);
  expect(existsSync(soulPath)).toBe(false);
  expect(journal(f.deviceRoot).status).toBe("committed");
});

test("recovery-retry after the applied-state restore is a no-op", async () => {
  using f = fixture();
  await prepareTwoApplies(f);
  const current = journal(f.deviceRoot);
  const rolled = await f.runOperation("setup.rollback", {});
  expect(rolled.envelope).toMatchObject({ ok: true });
  const appliedPath = join(f.deviceRoot, "agent-config-applied.json");
  const agentPath = join(f.home, ".claude/AGENTS.md");
  const settingsPath = join(f.home, ".claude/settings.json");
  const appliedBefore = readFileSync(appliedPath, "utf8");
  const agentBefore = readFileSync(agentPath, "utf8");
  const settingsBefore = readFileSync(settingsPath, "utf8");
  writeFileSync(
    join(f.deviceRoot, "agent-config-journal.json"),
    JSON.stringify({ ...current, status: "pending" }),
  );

  await stopAfterRecoveryWithOversizedApply(f);

  expect(readFileSync(appliedPath, "utf8")).toBe(appliedBefore);
  expect(readFileSync(agentPath, "utf8")).toBe(agentBefore);
  expect(readFileSync(settingsPath, "utf8")).toBe(settingsBefore);
  expect(journal(f.deviceRoot).status).toBe("committed");
});

test("a rejected apply approval leaves pending apply files untouched", async () => {
  using f = fixture();
  await prepareTwoApplies(f);
  const current = journal(f.deviceRoot);
  const journalPath = join(f.deviceRoot, "agent-config-journal.json");
  writeFileSync(journalPath, JSON.stringify({ ...current, status: "pending" }));
  const agentPath = join(f.home, ".claude/AGENTS.md");
  const settingsPath = join(f.home, ".claude/settings.json");
  const appliedPath = join(f.deviceRoot, "agent-config-applied.json");
  const agentBefore = readFileSync(agentPath, "utf8");
  const settingsBefore = readFileSync(settingsPath, "utf8");
  const appliedBefore = readFileSync(appliedPath, "utf8");

  const refused = await f.runHandler("setup.apply", {}, false);
  expect(refused).toMatchObject({
    ok: false,
    error: { code: "APPROVAL_REQUIRED" },
  });
  expect(readFileSync(agentPath, "utf8")).toBe(agentBefore);
  expect(readFileSync(settingsPath, "utf8")).toBe(settingsBefore);
  expect(readFileSync(appliedPath, "utf8")).toBe(appliedBefore);
  expect(journal(f.deviceRoot).status).toBe("pending");
});

async function legacyJournal(f: ReturnType<typeof fixture>) {
  const path = join(f.home, ".hermes/SOUL.md");
  f.write(path, "owner prefix\n");
  await prepareTwoApplies(f);
  const current = journal(f.deviceRoot);
  expect(current).toMatchObject({
    schemaVersion: "forge.agent-config-journal/1",
  });
  const entry = current.entries.find(
    (item) => item.path === ".hermes/SOUL.md",
  )!;
  entry.expectedAfterSha256 = digestBytes(readFileSync(path));
  writeFileSync(
    join(f.deviceRoot, "agent-config-journal.json"),
    JSON.stringify(current),
  );
  return path;
}

async function expectEditRefused(
  f: ReturnType<typeof fixture>,
  path: string,
  edited: string,
) {
  writeFileSync(path, edited);
  expect((await f.runOperation("setup.rollback", {})).envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(readFileSync(path, "utf8")).toBe(edited);
}

test("legacy-journal-untouched restores the previous shared block", async () => {
  using f = fixture();
  const path = await legacyJournal(f);
  const expected = readFileSync(path, "utf8").replace(
    "Be exact.",
    "Be direct.",
  );
  expect((await f.runOperation("setup.rollback", {})).envelope).toMatchObject({
    ok: true,
  });
  expect(readFileSync(path, "utf8")).toBe(expected);
});

test("legacy-journal-edited refuses a changed managed block", async () => {
  using f = fixture();
  const path = await legacyJournal(f);
  await expectEditRefused(
    f,
    path,
    readFileSync(path, "utf8").replace("Be exact.", "Owner edit."),
  );
});

async function removeCodexBlock(f: ReturnType<typeof fixture>) {
  const path = join(f.home, ".codex/config.toml");
  f.write(path, 'model = "owner"\n');
  f.write(join(f.home, ".claude/settings.json"), '{"theme":"dark"}\n');
  expect((await f.runHandler("setup.init")).ok).toBe(true);
  const harnesses = "[claude, codex]";
  f.manifestText({
    instruction: "Be direct.",
    skill: "Steps.",
    hygiene: false,
    mcp: true,
    harnesses,
  });
  await applyCurrent(f);
  expect(readFileSync(path, "utf8")).toContain("[mcp_servers.docs]");
  f.manifestText({
    instruction: "Be direct.",
    skill: "Steps.",
    hygiene: false,
    mcp: false,
    harnesses,
  });
  await applyCurrent(f);
  expect(readFileSync(path, "utf8")).not.toContain("[mcp_servers.docs]");

  return path;
}

test("removed-block-untouched restores the block and keeps owner TOML", async () => {
  using f = fixture();
  const path = await removeCodexBlock(f);
  expect((await f.runOperation("setup.rollback", {})).envelope).toMatchObject({
    ok: true,
  });
  expect(readFileSync(path, "utf8")).toContain("[mcp_servers.docs]");
  expect(readFileSync(path, "utf8")).toContain('model = "owner"');
});

test("removed-block-edited refuses edits to the remaining TOML", async () => {
  using f = fixture();
  const path = await removeCodexBlock(f);
  await expectEditRefused(
    f,
    path,
    readFileSync(path, "utf8") + "# owner edit\n",
  );
});

test("an empty-block journal digest accepts only the original remaining TOML", async () => {
  using f = fixture();
  const path = await removeCodexBlock(f);
  const remaining = readFileSync(path, "utf8");
  const current = journal(f.deviceRoot);
  const entry = current.entries.find(
    (item) => item.path === ".codex/config.toml",
  )!;
  expect(entry.expectedAfterSha256).toBe(digestBytes(remaining));
  entry.expectedAfterSha256 = digestBytes("");
  writeFileSync(
    join(f.deviceRoot, "agent-config-journal.json"),
    JSON.stringify(current),
  );
  await expectEditRefused(f, path, remaining + "# owner edit\n");
  writeFileSync(path, remaining);
  expect((await f.runOperation("setup.rollback", {})).envelope).toMatchObject({
    ok: true,
  });
  expect(readFileSync(path, "utf8")).toContain("[mcp_servers.docs]");
});

test("removed-block-recovery unwinds a pending removal before apply", async () => {
  using f = fixture();
  const path = await removeCodexBlock(f);
  writeFileSync(
    join(f.deviceRoot, "agent-config-journal.json"),
    JSON.stringify({ ...journal(f.deviceRoot), status: "pending" }),
  );
  await stopAfterRecoveryWithOversizedApply(f);
  expect(journal(f.deviceRoot).status).toBe("committed");
  expect(readFileSync(path, "utf8")).toContain("[mcp_servers.docs]");
});

test("rollback preserves user keys in a settings file created by apply", async () => {
  using f = fixture();
  await prepareTwoApplies(f);
  const path = join(f.home, ".claude.json");
  const settings = JSON.parse(readFileSync(path, "utf8")) as Record<
    string,
    unknown
  >;
  settings.userAdded = { nested: true };
  writeFileSync(
    path,
    `${JSON.stringify(settings, null, 2)}
`,
  );

  const rolled = await f.runOperation("setup.rollback", {});
  expect(rolled.envelope).toMatchObject({ ok: true });
  const restored = JSON.parse(readFileSync(path, "utf8")) as {
    userAdded?: { nested?: boolean };
    mcpServers?: unknown;
  };
  expect(restored.userAdded?.nested).toBe(true);
  expect(restored.mcpServers).toBeUndefined();
});

test("forced rollback unwinds a pending journal after an owned edit", async () => {
  using f = fixture();
  await prepareTwoApplies(f);
  const current = journal(f.deviceRoot);
  writeFileSync(
    join(f.deviceRoot, "agent-config-journal.json"),
    JSON.stringify({ ...current, status: "pending" }),
  );
  const path = join(f.home, ".claude/settings.json");
  const settings = JSON.parse(readFileSync(path, "utf8")) as {
    env: Record<string, string>;
  };
  settings.env.ENABLE_TOOL_SEARCH = "owner-edit";
  writeFileSync(
    path,
    `${JSON.stringify(settings, null, 2)}
`,
  );

  const forced = await f.runOperation("setup.rollback", { force: true });
  expect(forced.envelope).toMatchObject({ ok: true });
  expect(
    (JSON.parse(readFileSync(path, "utf8")) as { env: Record<string, string> })
      .env.ENABLE_TOOL_SEARCH,
  ).toBe("false");
});

test("rollback restores deleted standalone files byte for byte and recovery unwinds pending deletions", async () => {
  using f = fixture();
  f.config(
    "skills/extra/SKILL.md",
    "---\nname: extra\ndescription: Extra skill.\n---\nExtra body.\n",
  );
  f.config("workflows/dispatch.ts", "export const run = true;\n");
  f.config("hooks/guard.js", "export const guard = true;\n");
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
  expect((await f.runHandler("setup.init")).ok).toBe(true);
  await applyCurrent(f);
  const extraAgentsPath = join(f.home, ".agents/skills/extra/SKILL.md");
  const extraClaudePath = join(f.home, ".claude/skills/extra/SKILL.md");
  const hookPath = join(f.home, ".agents/hooks/guard.js");
  const workflowPath = join(f.home, ".t3/workflows/dispatch.ts");
  const extraBytes = readFileSync(extraAgentsPath);
  const hookBytes = readFileSync(hookPath);
  const workflowBytes = readFileSync(workflowPath);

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
  await applyCurrent(f);
  expect(existsSync(extraAgentsPath)).toBe(false);
  expect(existsSync(extraClaudePath)).toBe(false);
  expect(existsSync(hookPath)).toBe(false);
  expect(existsSync(workflowPath)).toBe(false);

  const rolled = await f.runOperation("setup.rollback", {});
  expect(rolled.envelope).toMatchObject({ ok: true });
  expect(readFileSync(extraAgentsPath).equals(extraBytes)).toBe(true);
  expect(readFileSync(extraClaudePath).equals(extraBytes)).toBe(true);
  expect(readFileSync(hookPath).equals(hookBytes)).toBe(true);
  expect(readFileSync(workflowPath).equals(workflowBytes)).toBe(true);

  const reapplied = await f.applyInProcess();
  expect(reapplied.exitCode).toBe(0);
  expect(existsSync(extraAgentsPath)).toBe(false);
  expect(existsSync(extraClaudePath)).toBe(false);
  expect(existsSync(hookPath)).toBe(false);
  expect(existsSync(workflowPath)).toBe(false);

  writeFileSync(
    join(f.deviceRoot, "agent-config-journal.json"),
    JSON.stringify({ ...journal(f.deviceRoot), status: "pending" }),
  );
  await stopAfterRecoveryWithOversizedApply(f);
  expect(journal(f.deviceRoot).status).toBe("committed");
  expect(readFileSync(extraAgentsPath).equals(extraBytes)).toBe(true);
  expect(readFileSync(extraClaudePath).equals(extraBytes)).toBe(true);
  expect(readFileSync(hookPath).equals(hookBytes)).toBe(true);
  expect(readFileSync(workflowPath).equals(workflowBytes)).toBe(true);
}, 60_000);

test("rollback skips a .claude/skills entry that is now behind a link to .agents/skills", async () => {
  using f = fixture();
  f.config(
    "skills/extra/SKILL.md",
    "---\nname: extra\ndescription: Extra skill.\n---\nExtra body.\n",
  );
  f.config(
    "agent-config.yaml",
    `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude, hermes]
  instructions: [instructions/shared/behavior.md]
  skills: [skills/*]
`,
  );
  expect((await f.runHandler("setup.init")).ok).toBe(true);
  await applyCurrent(f);

  const agentsExtra = join(f.home, ".agents/skills/extra");
  const claudeExtra = join(f.home, ".claude/skills/extra");
  rmSync(claudeExtra, { recursive: true, force: true });
  symlinkSync(
    agentsExtra,
    claudeExtra,
    process.platform === "win32" ? "junction" : "dir",
  );

  const rolled = await f.runOperation("setup.rollback", {});
  expect(rolled.envelope).toMatchObject({ ok: true });
  expect(existsSync(join(agentsExtra, "SKILL.md"))).toBe(false);
  expect(realpathSync.native(claudeExtra)).toBe(
    realpathSync.native(agentsExtra),
  );
}, 60_000);

const extraSkillProfile = (harnesses: string, skills: string) =>
  `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [${harnesses}]
  instructions: [instructions/shared/behavior.md]
  skills: [${skills}]
`;

async function applyThenChange(
  f: ReturnType<typeof fixture>,
  harnesses: string,
  skills: string,
) {
  f.config(
    "skills/extra/SKILL.md",
    "---\nname: extra\ndescription: Extra skill.\n---\nExtra body.\n",
  );
  f.config(
    "agent-config.yaml",
    extraSkillProfile("claude, hermes", "skills/*"),
  );
  expect((await f.runHandler("setup.init")).ok).toBe(true);
  await applyCurrent(f);
  const saved = readFileSync(join(f.home, ".agents/skills/extra/SKILL.md"));
  f.config("agent-config.yaml", extraSkillProfile(harnesses, skills));
  await applyCurrent(f);
  return saved;
}

test("rollback refuses to replace a recreated file it had deleted until forced", async () => {
  using f = fixture();
  const saved = await applyThenChange(f, "claude, hermes", "skills/review");
  const path = join(f.home, ".agents/skills/extra/SKILL.md");
  expect(existsSync(path)).toBe(false);
  f.write(path, "Recreated by the owner.\n");

  const refused = await f.runOperation("setup.rollback", {});
  expect(refused.envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(readFileSync(path, "utf8")).toBe("Recreated by the owner.\n");

  const forced = await f.runOperation("setup.rollback", { force: true });
  expect(forced.envelope).toMatchObject({ ok: true });
  expect(readFileSync(path).equals(saved)).toBe(true);
}, 60_000);

test("rollback refuses success when a linked Claude skill no longer has its saved content", async () => {
  using f = fixture();
  await applyThenChange(f, "hermes", "skills/*");
  const agentsExtra = join(f.home, ".agents/skills/extra");
  const claudeExtra = join(f.home, ".claude/skills/extra");
  rmSync(claudeExtra, { recursive: true, force: true });
  symlinkSync(
    agentsExtra,
    claudeExtra,
    process.platform === "win32" ? "junction" : "dir",
  );
  f.write(join(agentsExtra, "SKILL.md"), "Changed by the owner.\n");

  const refused = await f.runOperation("setup.rollback", {});
  expect(refused.envelope).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_CONFLICT",
      observed: { refused: [".claude/skills/extra/SKILL.md"] },
    },
  });

  const forced = await f.runOperation("setup.rollback", { force: true });
  expect(forced.envelope).toMatchObject({ ok: true });
  expect(readFileSync(join(agentsExtra, "SKILL.md"), "utf8")).toBe(
    "Changed by the owner.\n",
  );
}, 60_000);

test("forced block rollback preserves surrounding user content", async () => {
  using f = fixture();
  await prepareTwoApplies(f);
  const path = join(f.home, ".hermes/SOUL.md");
  const changed = readFileSync(path, "utf8").replace(
    "Be exact.",
    "Owner edit.",
  );
  writeFileSync(
    path,
    `owner prefix

${changed}
owner suffix
`,
  );

  const refused = await f.runOperation("setup.rollback", {});
  expect(refused.envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  const forced = await f.runOperation("setup.rollback", { force: true });
  expect(forced.envelope).toMatchObject({ ok: true });
  const restored = readFileSync(path, "utf8");
  expect(restored).toContain("owner prefix");
  expect(restored).toContain("owner suffix");
  expect(restored).toContain("Be direct.");
  expect(restored).not.toContain("Owner edit.");
  expect(restored).not.toContain("Be exact.");
});

test("backup-delete protects pending and redirected backups", async () => {
  using f = fixture();
  await prepareTwoApplies(f);
  const current = journal(f.deviceRoot);
  const backups = join(f.deviceRoot, "agent-config-backups");
  const dir = join(backups, current.backupId);
  expect(existsSync(dir)).toBe(true);

  const escaping = await f.runOperation("setup.backup-delete", {
    backupId: "../outside",
  });
  expect(escaping.envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_INVALID" },
  });
  const missing = await f.runOperation("setup.backup-delete", {
    backupId: "00000000-0000-4000-8000-000000000000",
  });
  expect(missing.envelope).toMatchObject({
    ok: false,
    error: { code: "CONTEXT_MISSING" },
  });
  expect(existsSync(dir)).toBe(true);

  const journalPath = join(f.deviceRoot, "agent-config-journal.json");
  writeFileSync(journalPath, JSON.stringify({ ...current, status: "pending" }));
  const pending = await f.runOperation("setup.backup-delete", {
    backupId: current.backupId,
  });
  expect(pending.envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(existsSync(dir)).toBe(true);
  writeFileSync(journalPath, JSON.stringify(current));

  const outside = join(f.work, "outside-backups");
  renameSync(backups, outside);
  symlinkSync(
    outside,
    backups,
    process.platform === "win32" ? "junction" : "dir",
  );
  const redirected = await f.runOperation("setup.backup-delete", {
    backupId: current.backupId,
  });
  expect(redirected.envelope).toMatchObject({
    ok: false,
    error: { code: "ACCOUNT_INTEGRITY" },
  });
  expect(existsSync(join(outside, current.backupId))).toBe(true);
  unlinkSync(backups);
  renameSync(outside, backups);

  const deleted = await f.runOperation("setup.backup-delete", {
    backupId: current.backupId,
  });
  expect(deleted.envelope).toMatchObject({
    ok: true,
    result: { backupId: current.backupId, deleted: true },
  });
  expect(existsSync(dir)).toBe(false);
});

test("rollback without approval refuses and writes nothing", async () => {
  using f = fixture();
  await prepareTwoApplies(f);
  const agentPath = join(f.home, ".claude/AGENTS.md");
  const settingsPath = join(f.home, ".claude/settings.json");
  const agentBefore = readFileSync(agentPath, "utf8");
  const settingsBefore = readFileSync(settingsPath, "utf8");

  const refused = await f.runOperation("setup.rollback", {}, false);
  expect(refused.envelope).toMatchObject({
    ok: false,
    error: { code: "APPROVAL_REQUIRED" },
  });
  expect(readFileSync(agentPath, "utf8")).toBe(agentBefore);
  expect(readFileSync(settingsPath, "utf8")).toBe(settingsBefore);
});
