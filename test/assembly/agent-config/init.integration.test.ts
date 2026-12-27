import { expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { McpCandidate } from "../../../src/contract/mcp.ts";
import type { SchemaObject } from "../../../src/contract/schema.ts";
import type { OwnerApproval } from "../../../src/core/trust/index.ts";
import type {
  InvocationRequest,
  OperationDeclaration,
  ResultEnvelope,
} from "../../../src/generated/types.ts";
import manifest from "../../../src/blocks/agent-config/forge.block.json" with { type: "json" };
import checkInput from "../../../src/blocks/agent-config/schemas/check-input.json" with { type: "json" };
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
const { ForgeFailure } = (await import(
  new URL("../../../dist/src/contract/failure.js", import.meta.url).href
)) as typeof import("../../../src/contract/failure.ts");

const schemas: Readonly<Record<string, SchemaObject>> = {
  "setup.check": checkInput,
  "setup.init": initInput,
  "setup.trust": trustInput,
};

const MANIFEST = `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude]
  instructions: [instructions/shared/behavior.md]
`;

const targetFor = (op: string): McpCandidate => {
  const declaration = manifest.operations[
    op as keyof typeof manifest.operations
  ] as unknown as OperationDeclaration;
  return {
    op,
    admitted: true,
    declaration,
    docs: { title: op, summary: `Run ${op}` },
    inputSchema: schemas[op]!,
  };
};

const approvalToken = Object.freeze({}) as OwnerApproval;

function fixture() {
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-agent-config-init-")),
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
  config("agent-config.yaml", MANIFEST);
  config("instructions/shared/behavior.md", "Be direct.\n");

  const runHandler = async (
    op: string,
    input: Record<string, unknown> = {},
    options: {
      approve?: (ask: string) => Promise<OwnerApproval | undefined>;
      targetRoot?: string;
      deviceId?: string;
      dryRun?: boolean;
    } = {},
  ): Promise<ResultEnvelope> => {
    const handler = foreground.get(op)!;
    const request: InvocationRequest = {
      schemaVersion: "forge.invocation/1",
      requestId: `req-${op}`,
      op,
      input,
      caller: "human",
      ...(options.dryRun ? { dryRun: true } : {}),
      context: {
        actor: { kind: "human", id: "owner" },
        device: { id: options.deviceId ?? deviceRoot },
      },
    };
    const paths = {
      root: options.targetRoot ?? root,
      stateRoot: options.targetRoot ?? root,
      manifestRoot: options.targetRoot ?? root,
      deviceRoot,
      ...(options.approve ? { attendedApproval: options.approve } : {}),
    };
    try {
      return await handler(request, targetFor(op), paths);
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

  const cli = (
    args: readonly string[],
    options: { cwd?: string; extraEnv?: Record<string, string> } = {},
  ) => {
    const node = Bun.which("node");
    if (!node) throw new Error("Node is required");
    const { exitCode, stdout } = Bun.spawnSync([node, bin, ...args], {
      cwd: options.cwd ?? root,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        FORGE_DEVICE_ROOT: deviceRoot,
        FORGE_DAEMON: "0",
        ...options.extraEnv,
      },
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
    runHandler,
    cli,
    [Symbol.dispose]: () => rmSync(work, { recursive: true, force: true }),
  };
}

test("built CLI refuses non-interactive and agent-session setup init with APPROVAL_REQUIRED", () => {
  using f = fixture();
  const initRes = f.cli(["setup", "init", "--json"]);
  expect(initRes.exitCode).not.toBe(0);
  expect(initRes.envelope).toMatchObject({
    ok: false,
    error: { code: "APPROVAL_REQUIRED" },
  });

  const agentRes = f.cli(["setup", "init", "--json"], {
    extraEnv: { FORGE_AGENT: "1" },
  });
  expect(agentRes.exitCode).not.toBe(0);
  expect(agentRes.envelope).toMatchObject({
    ok: false,
    error: { code: "APPROVAL_REQUIRED" },
  });
});

test("setup init pins profile and Ed25519 key, refuses cross-profile rebind, and verifies signed pins", async () => {
  using f = fixture();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privPem = privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();

  expect(f.cli(["setup", "check", "--json"])).toMatchObject({
    exitCode: 0,
    envelope: {
      ok: true,
      result: { trust: { state: "uninitialized" } },
    },
  });

  const declined = await f.runHandler("setup.init", { publicKey: pubPem });
  expect(declined).toMatchObject({
    ok: false,
    error: { code: "APPROVAL_REQUIRED" },
  });

  const initialized = await f.runHandler(
    "setup.init",
    { publicKey: pubPem },
    { approve: () => Promise.resolve(approvalToken) },
  );
  expect(initialized).toEqual({
    ok: true,
    op: "setup.init",
    status: "OK",
    result: {
      profile: "personal",
      revision: 0,
      hasPublicKey: true,
    },
    warnings: [],
  });

  const afterInit = f.cli(["setup", "check", "--json"]).envelope;
  expect(afterInit).toMatchObject({
    ok: false,
    result: { trust: { state: "untrusted_bundle" } },
  });
  expect(afterInit.result).toBeDefined();
  const digest = (afterInit.result as { digest: string }).digest;
  f.config(
    PIN_PATH,
    JSON.stringify(signBundlePin("personal", 1, digest, privPem)),
  );

  expect(f.cli(["setup", "check", "--json"]).envelope).toMatchObject({
    ok: false,
    result: {
      trust: { state: "trusted", source: "signed-pin", revision: 1 },
    },
  });

  f.write(join(f.home, ".claude/AGENTS.md"), "Local edits.");
  f.write(join(f.home, ".claude/CLAUDE.md"), "@AGENTS.md\n");
  expect(f.cli(["setup", "check", "--json"])).toMatchObject({
    exitCode: 0,
    envelope: {
      ok: true,
      result: {
        files: expect.arrayContaining([
          expect.objectContaining({ state: "different" }),
        ]) as unknown[],
      },
    },
  });
  rmSync(join(f.home, ".claude/AGENTS.md"));
  mkdirSync(join(f.home, ".claude/AGENTS.md"));
  expect(f.cli(["setup", "check", "--json"])).toMatchObject({
    exitCode: 1,
    envelope: {
      ok: false,
      result: {
        files: expect.arrayContaining([
          expect.objectContaining({ state: "unreadable" }),
        ]) as unknown[],
      },
    },
  });
  const workRoot = join(f.work, "work-config");
  f.write(
    join(workRoot, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        "agent-config": { source: { builtin: "forge/agent-config" } },
      },
    }),
  );
  f.write(
    join(workRoot, "agent-config.yaml"),
    "schemaVersion: forge.agent-config/1\nprofile:\n  name: work\n  dataRule: zdr\n  deniedProviders: [opencode]\n  harnesses: [claude]\n  instructions: [instructions/shared/behavior.md]\n",
  );
  f.write(join(workRoot, "instructions/shared/behavior.md"), "Work rules.\n");

  const rebind = await f.runHandler(
    "setup.init",
    {},
    {
      targetRoot: workRoot,
      approve: () => Promise.resolve(approvalToken),
    },
  );
  expect(rebind).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(
    f.cli(["setup", "check", "--json"], { cwd: workRoot }).envelope,
  ).toMatchObject({
    ok: false,
    result: { trust: { state: "scope_mismatch" } },
  });
});

test("setup init fails closed on secrets, private keys, wrong device context, dryRun and mid-approval profile change", async () => {
  using f = fixture();
  const { privateKey } = generateKeyPairSync("ed25519");
  const privPem = privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();
  let prompted = false;
  const approve = () => {
    prompted = true;
    return Promise.resolve(approvalToken);
  };

  expect(
    await f.runHandler("setup.init", { publicKey: privPem }, { approve }),
  ).toMatchObject({
    ok: false,
    error: { code: "INPUT_INVALID" },
  });
  expect(prompted).toBe(false);

  expect(
    await f.runHandler(
      "setup.init",
      {},
      { deviceId: join(f.work, "other-device"), approve },
    ),
  ).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });

  expect(
    await f.runHandler("setup.init", {}, { dryRun: true, approve }),
  ).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE" },
  });

  const raced = await f.runHandler(
    "setup.init",
    {},
    {
      approve: () => {
        f.config(
          "agent-config.yaml",
          "schemaVersion: forge.agent-config/1\nprofile:\n  name: work\n  dataRule: zdr\n  deniedProviders: [opencode]\n  harnesses: [claude]\n  instructions: [instructions/shared/behavior.md]\n",
        );
        return Promise.resolve(approvalToken);
      },
    },
  );
  expect(raced).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });

  const secret = `ghp_${"a1B2".repeat(9)}`;
  f.config("hooks/leak.js", `const k = "${secret}";\n`);
  prompted = false;
  expect(await f.runHandler("setup.init", {}, { approve })).toMatchObject({
    ok: false,
    error: { code: "INPUT_INVALID" },
  });
  expect(prompted).toBe(false);
});

test("setup check refuses a planted trust record inside an unhardened device folder", () => {
  using f = fixture();
  mkdirSync(f.deviceRoot, { recursive: true, mode: 0o755 });
  chmodSync(f.deviceRoot, 0o755);
  writeFileSync(
    join(f.deviceRoot, "agent-config-trust.json"),
    JSON.stringify({
      schemaVersion: "forge.agent-config-trust/1",
      profile: "personal",
      revision: 1,
      pinnedDigest: `sha256:${"a".repeat(64)}`,
      updatedAt: "2026-12-18T00:00:00.000Z",
    }),
    { mode: 0o644 },
  );
  const res = f.cli(["setup", "check", "--json"]);
  expect(res.exitCode).not.toBe(0);
  expect(res.envelope).toMatchObject({
    ok: false,
    error: { code: "ACCOUNT_INTEGRITY" },
  });
});

test("setup trust advances monotonic revision, refuses replays and mid-approval edits, and updates setup check", async () => {
  using f = fixture();
  const beforeInit = f.cli(["setup", "trust", "--json"]);
  expect(beforeInit.exitCode).not.toBe(0);
  expect(beforeInit.envelope).toMatchObject({
    ok: false,
    error: { code: "CONTEXT_MISSING" },
  });

  expect(
    (
      await f.runHandler(
        "setup.init",
        {},
        { approve: () => Promise.resolve(approvalToken) },
      )
    ).ok,
  ).toBe(true);

  const nonInteractive = f.cli(["setup", "trust", "--json"]);
  expect(nonInteractive.exitCode).not.toBe(0);
  expect(nonInteractive.envelope).toMatchObject({
    ok: false,
    error: { code: "APPROVAL_REQUIRED" },
  });

  const approved = await f.runHandler(
    "setup.trust",
    {},
    { approve: () => Promise.resolve(approvalToken) },
  );
  expect(approved).toMatchObject({
    ok: true,
    result: {
      profile: "personal",
      revision: 1,
      digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) as string,
    },
  });

  expect(
    await f.runHandler(
      "setup.trust",
      { revision: 1 },
      { approve: () => Promise.resolve(approvalToken) },
    ),
  ).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });

  expect(f.cli(["setup", "check", "--json"]).envelope).toMatchObject({
    ok: false,
    result: {
      trust: { state: "trusted", source: "local-pin", revision: 1 },
    },
  });

  f.config("instructions/shared/behavior.md", "Edited after trust.\n");
  expect(f.cli(["setup", "check", "--json"]).envelope).toMatchObject({
    ok: false,
    result: { trust: { state: "digest_mismatch" } },
  });

  const raced = await f.runHandler(
    "setup.trust",
    {},
    {
      approve: () => {
        f.config("instructions/shared/behavior.md", "Edited during prompt.\n");
        return Promise.resolve(approvalToken);
      },
    },
  );
  expect(raced).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });

  expect(
    await f.runHandler(
      "setup.trust",
      { revision: 1_000_000_000 },
      { approve: () => Promise.resolve(approvalToken) },
    ),
  ).toMatchObject({
    ok: true,
    result: { revision: 1_000_000_000 },
  });

  expect(
    await f.runHandler(
      "setup.trust",
      {},
      { approve: () => Promise.resolve(approvalToken) },
    ),
  ).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });

  expect(f.cli(["setup", "check", "--json"]).envelope).toMatchObject({
    ok: false,
    result: {
      trust: { state: "trusted", source: "local-pin", revision: 1_000_000_000 },
    },
  });
});
