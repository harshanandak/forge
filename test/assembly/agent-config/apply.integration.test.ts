import { expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { writeDurableIfExpected } from "../../../src/adapters/fs/index.ts";
import type { McpCandidate } from "../../../src/contract/mcp.ts";
import type { SchemaObject } from "../../../src/contract/schema.ts";
import type { OwnerApproval } from "../../../src/core/trust/index.ts";
import type {
  InvocationRequest,
  OperationDeclaration,
  ResultEnvelope,
} from "../../../src/generated/types.ts";
import manifest from "../../../src/blocks/agent-config/forge.block.json" with { type: "json" };
import initInput from "../../../src/blocks/agent-config/schemas/init-input.json" with { type: "json" };
import trustInput from "../../../src/blocks/agent-config/schemas/trust-input.json" with { type: "json" };
import { PIN_PATH } from "../../../src/blocks/agent-config/source.ts";
import { signBundlePin } from "../../../src/blocks/agent-config/trust.ts";

setDefaultTimeout(60_000);

const bin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");
const { foreground } = (await import(
  new URL(
    "../../../dist/src/assembly/agent-config/commands.js",
    import.meta.url,
  ).href
)) as typeof import("../../../src/assembly/agent-config/commands.ts");

const schemas: Readonly<Record<string, SchemaObject>> = {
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

function fixture() {
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-agent-config-apply-")),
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

  const approveOp = async (op: string, input: Record<string, unknown> = {}) => {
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
    return foreground.get(op)!(request, targetFor(op), {
      root,
      stateRoot: root,
      manifestRoot: root,
      deviceRoot,
      attendedApproval: () => Promise.resolve(approvalToken),
    });
  };

  const cli = (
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

  return {
    work,
    root,
    home,
    deviceRoot,
    config,
    write,
    approveOp,
    cli,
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

  const missingEnv = f.cli(["setup", "apply", "--json"], {
    DOCS_TOKEN: undefined,
  });
  expect(missingEnv.exitCode).not.toBe(0);
  expect(missingEnv.envelope).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_CONFLICT",
      observed: { refusals: [{ code: "ENV_MISSING", path: "DOCS_TOKEN" }] },
    },
  });
  expect(existsSync(join(f.home, ".claude/AGENTS.md"))).toBe(false);

  f.write(join(f.home, ".claude/AGENTS.md"), "Hand edited.\n");
  const drift = f.cli(["setup", "apply", "--json"], { DOCS_TOKEN: "ok" });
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
  if (!checkV1.ok) throw new Error("check failed");
  const digestV1 = (checkV1.result as { digest: string }).digest;
  f.config(
    PIN_PATH,
    JSON.stringify(signBundlePin("personal", 2, digestV1, privPem)),
  );

  const applied = f.cli(
    ["setup", "apply", "--profile", "personal", "--non-interactive", "--json"],
    { DOCS_TOKEN: "ok" },
  );
  expect(applied.exitCode).toBe(0);
  expect(applied.envelope).toMatchObject({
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
  ) as { status: string; entries: unknown[] };
  expect(journal.status).toBe("committed");
  expect(journal.entries.length).toBeGreaterThan(0);

  const rerun = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(rerun.exitCode).toBe(0);
  expect(rerun.envelope).toMatchObject({
    ok: true,
    result: { changedSections: [], written: [] },
  });
  const rerunJournal = JSON.parse(
    readFileSync(join(f.deviceRoot, "agent-config-journal.json"), "utf8"),
  ) as { status: string; entries: unknown[] };
  expect(rerunJournal.entries.length).toBe(journal.entries.length);

  f.config("instructions/shared/behavior.md", "Tampered.\n");
  const tampered = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(tampered.exitCode).not.toBe(0);
  expect(tampered.envelope).toMatchObject({
    ok: false,
    error: { code: "APPROVAL_REQUIRED" },
  });

  f.config("instructions/shared/behavior.md", "Be direct.\n");
  f.config(
    PIN_PATH,
    JSON.stringify(signBundlePin("personal", 1, digestV1, privPem)),
  );
  const rollback = f.cli(["setup", "apply", "--non-interactive", "--json"], {
    DOCS_TOKEN: "ok",
  });
  expect(rollback.exitCode).not.toBe(0);
  expect(rollback.envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });

  rmSync(join(f.root, PIN_PATH));
  f.config("instructions/shared/behavior.md", "Be direct and brief.\n");
  const trustedAfterSigned = await f.approveOp("setup.trust", {});
  expect(trustedAfterSigned).toMatchObject({
    ok: true,
    result: { profile: "personal", revision: 3 },
  });
  const appliedLocal = f.cli(
    ["setup", "apply", "--non-interactive", "--json"],
    {
      DOCS_TOKEN: "ok",
    },
  );
  expect(appliedLocal.exitCode).toBe(0);
  expect(appliedLocal.envelope).toMatchObject({
    ok: true,
    result: { revision: 3, source: "local-pin" },
  });

  writeFileSync(
    join(f.deviceRoot, "agent-config-journal.json"),
    JSON.stringify({ ...rerunJournal, status: "pending" }),
  );
  const pendingBlocked = f.cli(
    ["setup", "apply", "--non-interactive", "--json"],
    { DOCS_TOKEN: "ok" },
  );
  expect(pendingBlocked.exitCode).not.toBe(0);
  expect(pendingBlocked.envelope).toMatchObject({
    ok: false,
    error: { code: "ACCOUNT_INTEGRITY" },
  });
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
