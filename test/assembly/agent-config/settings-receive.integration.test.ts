import * as recovery from "../../../src/assembly/agent-config/undo.ts";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as io from "../../../src/adapters/fs/durable-io.ts";
import { GIT_LOCATION_VARIABLES } from "../../../src/adapters/vcs-git/index.ts";
import { gitRunner } from "../../../src/assembly/agent-config/git-sync.ts";
import { foreground as setupOps } from "../../../src/assembly/agent-config/commands.ts";
import {
  fetchFromDevice,
  fetchSettingsBundle,
  answerSettingsBundle,
  SETTINGS_BUNDLE_BYTES,
  SETTINGS_PULL_DIR,
  SETTINGS_PULL_REF_PREFIX,
  settingsPrefix,
} from "../../../src/assembly/agent-config/settings-carrier.ts";
import { compileBundle } from "../../../src/blocks/agent-config/index.ts";
import { PIN_PATH } from "../../../src/blocks/agent-config/source.ts";
import { yamlConfigCodec } from "../../../src/adapters/config-yaml/index.ts";
import { readNamedFiles } from "../../../src/adapters/fs/named-files.ts";
import { MESSAGE_BYTES } from "../../../src/assembly/artifact-transfer/format.ts";
import { answerByStart } from "../../../src/assembly/mesh-answer.ts";
import {
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "../../../src/assembly/mesh-config.ts";
import { meshIdentity } from "../../../src/assembly/mesh-identity.ts";
import { listenMesh } from "../../../src/assembly/mesh-node.ts";
import { listenLimits } from "../../../src/assembly/mesh-commands.ts";
import { pickFreePort } from "../../../src/assembly/remote-connect.ts";
import { signBundlePin as signPin } from "../../../src/blocks/agent-config/trust.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { digest, type OwnerApproval } from "../../../src/core/trust/index.ts";
import type { McpCandidate } from "../../../src/contract/mcp.ts";
import type { OperationDeclaration } from "../../../src/generated/types.ts";
import manifest from "../../../src/blocks/agent-config/forge.block.json" with { type: "json" };
import pullInput from "../../../src/blocks/agent-config/schemas/pull-input.json" with { type: "json" };
import initInput from "../../../src/blocks/agent-config/schemas/init-input.json" with { type: "json" };

setDefaultTimeout(60_000);

const MANIFEST = `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude]
  instructions: [instructions/shared/behavior.md]
`;

const BEHAVIOR = "instructions/shared/behavior.md";
const approve = () => Promise.resolve(Object.freeze({}) as OwnerApproval);

function git(cwd: string, home: string, args: readonly string[]): string {
  const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  for (const key of Object.keys(env))
    if (GIT_LOCATION_VARIABLES.has(key.toUpperCase()))
      Reflect.deleteProperty(env, key);
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env,
    windowsHide: true,
  });
  if (result.exitCode !== 0)
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr.toString()}`,
    );
  return result.stdout.toString();
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function treeSnapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(root)) return out;
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const key = rel ? `${rel}/${name}` : name;
      const stat = lstatSync(full);
      if (stat.isDirectory()) walk(full, key);
      else out[key] = readFileSync(full).toString("base64");
    }
  };
  walk(root, "");
  return out;
}

function makeTarget(op: string): McpCandidate {
  return {
    op,
    admitted: true,
    declaration: manifest.operations[
      op as keyof typeof manifest.operations
    ] as unknown as OperationDeclaration,
    docs: { title: op, summary: `Run ${op}` },
    inputSchema: op === "setup.init" ? initInput : pullInput,
  };
}

function signBundlePin(root: string, revision: number, privateKeyPem: string) {
  const files = readNamedFiles(root, {
    folders: [
      "hooks",
      "instructions",
      "mcp",
      "routing",
      "secrets",
      "skills",
      "workflows",
    ],
    files: ["agent-config.yaml", PIN_PATH],
  });
  const compiled = compileBundle(files, yamlConfigCodec);
  if (!compiled.ok) throw new Error("compile failed");
  const signed = signPin(
    compiled.bundle.manifest.profile.name,
    revision,
    compiled.bundle.bundleDigest,
    privateKeyPem,
  );
  writeText(join(root, PIN_PATH), `${JSON.stringify(signed, null, 2)}\n`);
}

function makeBundle(
  repo: string,
  home: string,
  range: readonly string[],
  outFile: string,
): { body: Buffer; commit: string; digest: string } {
  git(repo, home, ["bundle", "create", outFile, ...range]);
  const body = readFileSync(outFile);
  const commit = git(repo, home, ["rev-parse", "HEAD"]).trim();
  return { body, commit, digest: digest(body) };
}

const bundleFrame = (meta: object, piece: Uint8Array = Buffer.alloc(0)) =>
  Buffer.concat([
    Buffer.from(`${settingsPrefix}${JSON.stringify(meta)}\n`),
    piece,
  ]);

async function makeWorld(folder = "", tracked?: string) {
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-settings-receive-")),
  );
  const gitHome = join(work, "git-home");
  const bare = join(work, "remote.git");
  const seed = join(work, "seed");
  mkdirSync(gitHome);
  mkdirSync(seed);
  git(work, gitHome, ["init", "--bare", "-b", "main", bare]);
  writeText(join(seed, folder, "agent-config.yaml"), MANIFEST);
  writeText(join(seed, folder, BEHAVIOR), "Be direct.\n");
  if (tracked) writeText(join(seed, folder, tracked), "original\n");
  git(seed, gitHome, ["init", "-b", "main"]);
  git(seed, gitHome, ["config", "user.name", "Seed"]);
  git(seed, gitHome, ["config", "user.email", "seed@example.test"]);
  git(seed, gitHome, ["config", "commit.gpgsign", "false"]);
  git(seed, gitHome, ["add", "-A"]);
  git(seed, gitHome, ["commit", "-m", "seed"]);
  git(seed, gitHome, ["remote", "add", "origin", bare]);
  git(seed, gitHome, ["push", "-u", "origin", "main"]);
  const seedSha = git(seed, gitHome, ["rev-parse", "HEAD"]).trim();

  const deskRepo = join(work, "desk", "config");
  const deskDevice = join(work, "desk", "device");
  const laptopRepo = join(work, "laptop", "config");
  const laptopDevice = join(work, "laptop", "device");
  const laptopHome = join(work, "laptop", "home");
  mkdirSync(laptopHome, { recursive: true });
  const savedEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
  };
  process.env.HOME = laptopHome;
  process.env.USERPROFILE = laptopHome;
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
  };
  git(work, gitHome, ["clone", bare, deskRepo]);
  git(work, gitHome, ["clone", bare, laptopRepo]);
  for (const dir of [deskRepo, laptopRepo]) {
    git(dir, gitHome, ["config", "user.name", "Test"]);
    git(dir, gitHome, ["config", "user.email", "test@example.test"]);
    git(dir, gitHome, ["config", "commit.gpgsign", "false"]);
  }

  const deskId = await meshIdentity(deskDevice).acquire();
  const laptopId = await meshIdentity(laptopDevice).acquire();
  const deskPem = deskId.publicKeyPem();
  const laptopPem = laptopId.publicKeyPem();
  const deskPort = await pickFreePort();

  writeMeshNodeConfig(deskDevice, {
    v: 1,
    enabled: true,
    nodeId: "desk",
    role: "hub",
    settings: deskRepo,
    peers: [{ nodeId: "laptop", role: "worker", publicKeyPem: laptopPem }],
  });
  writeMeshNodeConfig(laptopDevice, {
    v: 1,
    enabled: true,
    nodeId: "laptop",
    role: "worker",
    transports: { lan: { enabled: true } },
    peers: [
      {
        nodeId: "desk",
        role: "hub",
        publicKeyPem: deskPem,
        lan: { host: "127.0.0.1", port: deskPort },
      },
    ],
  });

  const runSetup = async (
    op: "setup.init" | "setup.pull",
    input: Record<string, unknown> = {},
    caller: "human" | "agent" = "human",
  ) => {
    try {
      return await setupOps.get(op)!(
        {
          schemaVersion: "forge.invocation/1",
          requestId: "req-1",
          op,
          input,
          caller,
          dryRun: false,
          context: {
            actor: { kind: "human", id: "owner" },
            device: { id: laptopDevice },
          },
        },
        makeTarget(op),
        {
          root: join(laptopRepo, folder),
          stateRoot: laptopRepo,
          manifestRoot: laptopRepo,
          deviceRoot: laptopDevice,
          attendedApproval: approve,
        },
        undefined,
      );
    } catch (error) {
      if (error instanceof ForgeFailure)
        return {
          ok: false as const,
          error: error.error,
          result: undefined,
          warnings: [],
        };
      throw error;
    }
  };

  const commitDesk = (text: string, msg: string) => {
    writeText(join(deskRepo, folder, BEHAVIOR), text);
    git(deskRepo, gitHome, ["add", "."]);
    git(deskRepo, gitHome, ["commit", "-m", msg]);
    return git(deskRepo, gitHome, ["rev-parse", "HEAD"]).trim();
  };

  const stateOf = () => ({
    refs: git(laptopRepo, gitHome, ["for-each-ref"]),
    head: git(laptopRepo, gitHome, ["rev-parse", "HEAD"]).trim(),
    files: Object.fromEntries(
      Object.entries(treeSnapshot(laptopRepo)).filter(
        ([k]) => !k.startsWith(".git/objects/"),
      ),
    ),
    device: treeSnapshot(laptopDevice),
    home: treeSnapshot(laptopHome),
  });

  const startServer = async (
    custom?: (
      req: Uint8Array,
      peer: { nodeId: string },
      sig: AbortSignal,
    ) => Promise<Uint8Array>,
  ) => {
    const controller = new AbortController();
    const handler =
      custom ??
      answerByStart({
        [settingsPrefix.trimEnd()]: answerSettingsBundle(deskDevice),
      });
    const listener = await listenMesh(
      readMeshNodeConfig(deskDevice),
      { privateKey: deskId.privateKey, handle: handler },
      {
        port: deskPort,
        limits: listenLimits,
        current: () => readMeshNodeConfig(deskDevice),
      },
      controller.signal,
    );
    return async () => {
      controller.abort();
      await listener.close();
      await listener.closed.catch(() => undefined);
    };
  };

  const setDeskSharing = (on: boolean) => {
    const { settings: _s, ...cfg } = readMeshNodeConfig(deskDevice);
    writeMeshNodeConfig(deskDevice, on ? { ...cfg, settings: deskRepo } : cfg);
  };

  return {
    work,
    gitHome,
    bare,
    seedSha,
    deskRepo,
    deskDevice,
    deskPort,
    deskId,
    laptopRepo,
    laptopDevice,
    laptopHome,
    laptopPem,
    runSetup,
    commitDesk,
    stateOf,
    startServer,
    setDeskSharing,
    cleanup: () => {
      restoreEnv();
      rmSync(work, { recursive: true, force: true });
    },
  };
}

test("same commit by Git and by device gives same preview; apply from device then Git pull says nothing new", async () => {
  const w = await makeWorld();
  using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
  const stop = await w.startServer();
  try {
    expect((await w.runSetup("setup.init")).ok).toBe(true);
    const secondSha = w.commitDesk("Be concise.\n", "second");
    git(w.deskRepo, w.gitHome, ["push", "origin", "main"]);

    const gitPreview = await w.runSetup("setup.pull", { preview: true });
    const devPreview = await w.runSetup("setup.pull", { from: "desk" });
    expect(gitPreview).toMatchObject({ ok: true });
    expect(devPreview).toMatchObject({ ok: true });
    expect(devPreview.result).toEqual(gitPreview.result);
    expect(devPreview.warnings).toEqual([]);
    expect(readdirSync(w.laptopRepo).some((n) => n.includes("bundle"))).toBe(
      false,
    );

    const agentPreview = await w.runSetup(
      "setup.pull",
      { from: "desk" },
      "agent",
    );
    expect(agentPreview.ok).toBe(true);
    const agentApply = await w.runSetup(
      "setup.pull",
      { from: "desk", apply: true },
      "agent",
    );
    expect(agentApply.ok).toBe(false);

    const remove = io.removePrivateTreeNow;
    let deferred = false;
    using _cleanup = spyOn(io, "removePrivateTreeNow").mockImplementation(
      (path) => {
        if (
          dirname(path) === join(w.laptopDevice, SETTINGS_PULL_DIR) &&
          git(w.laptopRepo, w.gitHome, ["rev-parse", "HEAD"]).trim() ===
            secondSha
        ) {
          deferred = true;
          throw new Error("busy");
        }
        remove(path);
      },
    );
    const applied = await w.runSetup("setup.pull", {
      from: "desk",
      apply: true,
    });
    expect(deferred).toBe(true);
    expect(applied).toMatchObject({
      ok: true,
      result: { before: w.seedSha, after: secondSha, changed: true },
    });

    const afterGit = await w.runSetup("setup.pull");
    expect(afterGit).toMatchObject({
      ok: true,
      result: { before: secondSha, after: secondSha, changed: false },
    });

    const sameDev = await w.runSetup("setup.pull", { from: "desk" });
    expect(sameDev).toMatchObject({
      ok: true,
      result: { before: secondSha, after: secondSha, changed: false },
      warnings: [{ code: "UP_TO_DATE", message: "Nothing new from desk." }],
    });
  } finally {
    await stop();
    w.cleanup();
  }
});

test("parallel device previews leave the shared pull directory ready for another pull", async () => {
  const w = await makeWorld();
  using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
  const stop = await w.startServer();
  try {
    expect((await w.runSetup("setup.init")).ok).toBe(true);
    w.commitDesk("Second.\n", "second");
    const fetch = () =>
      fetchFromDevice(
        gitRunner(w.laptopRepo, 10_000, undefined, true),
        w.laptopRepo,
        w.laptopDevice,
        w.seedSha,
        "main",
        "desk",
      );
    const first = await fetch();
    try {
      const second = await fetch();
      try {
        expect(first.ref).not.toBe(second.ref);
        expect(first.target).toBe(second.target);
      } finally {
        await second.cleanup?.();
      }
      expect(readdirSync(join(w.laptopDevice, SETTINGS_PULL_DIR))).toHaveLength(
        1,
      );
    } finally {
      await first.cleanup?.();
    }
    expect(readdirSync(join(w.laptopDevice, SETTINGS_PULL_DIR))).toEqual([]);
  } finally {
    await stop();
    w.cleanup();
  }
});

for (const source of ["Git", "device"]) {
  test(`device must include history accepted from ${source} even after local reset`, async () => {
    const w = await makeWorld();
    using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
    const stop = await w.startServer();
    try {
      expect((await w.runSetup("setup.init")).ok).toBe(true);
      w.commitDesk("Second.\n", "second");
      if (source === "Git")
        git(w.deskRepo, w.gitHome, ["push", "origin", "main"]);
      expect(
        await w.runSetup(
          "setup.pull",
          source === "Git" ? { apply: true } : { from: "desk", apply: true },
        ),
      ).toMatchObject({ ok: true });
      for (const repo of [w.laptopRepo, w.deskRepo])
        git(repo, w.gitHome, ["reset", "--hard", w.seedSha]);
      const preview = () => w.runSetup("setup.pull", { from: "desk" });
      const conflict = { ok: false, error: { code: "INPUT_CONFLICT" } };
      expect(await preview()).toMatchObject(conflict);
      w.commitDesk("Fork.\n", "fork");
      expect(await preview()).toMatchObject(conflict);
    } finally {
      await stop();
      w.cleanup();
    }
  });
}

for (const scenario of ["behind", "missing", "retry"]) {
  test(`repeat device apply with Git upstream ${scenario}`, async () => {
    const w = await makeWorld();
    using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
    const stop = await w.startServer();
    try {
      expect((await w.runSetup("setup.init")).ok).toBe(true);
      const commit = w.commitDesk("Be concise.\n", "second");
      if (scenario === "missing")
        git(w.laptopRepo, w.gitHome, ["branch", "--unset-upstream"]);
      const pull = () =>
        w.runSetup("setup.pull", { from: "desk", apply: true });
      const blocker = join(w.laptopHome, ".claude");
      if (scenario === "retry") writeFileSync(blocker, "blocked");
      const first = await pull();
      if (scenario === "retry") {
        expect(!first.ok && first.error.message).toContain(
          "applying settings failed",
        );
        rmSync(blocker);
      } else expect(first.ok).toBe(true);
      expect(w.stateOf().head).toBe(commit);
      expect(await pull()).toMatchObject({
        ok: true,
        result: { before: commit, after: commit, changed: false },
      });
      if (scenario === "behind") {
        const unchanged = {
          ok: true,
          result: { before: commit, after: commit, changed: false },
        };
        expect(await w.runSetup("setup.pull")).toMatchObject(unchanged);
        git(w.deskRepo, w.gitHome, ["push", "origin", "main"]);
        expect(await w.runSetup("setup.pull")).toMatchObject(unchanged);
      }
      expect(readFileSync(join(blocker, "AGENTS.md"), "utf8")).toContain(
        "Be concise.",
      );
    } finally {
      await stop();
      w.cleanup();
    }
  });
}
test("clear answers for unknown device, not reachable, and sharing off", async () => {
  const w = await makeWorld();
  using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
  try {
    expect((await w.runSetup("setup.init")).ok).toBe(true);
    const unknown = await w.runSetup("setup.pull", { from: "missing" });
    expect(unknown.ok).toBe(false);
    expect(JSON.stringify(unknown)).toContain("No trusted device is named");

    const unreachable = await w.runSetup("setup.pull", { from: "desk" });
    expect(unreachable.ok).toBe(false);
    expect(JSON.stringify(unreachable)).toContain("could not be reached");

    w.setDeskSharing(false);
    const stop = await w.startServer();
    try {
      const off = await w.runSetup("setup.pull", { from: "desk" });
      expect(off.ok).toBe(false);
      expect(JSON.stringify(off)).toContain("turned off");
    } finally {
      await stop();
    }
  } finally {
    w.cleanup();
  }
});

test("receiver refuses older bundle, split history, and no-upstream rollback across devices", async () => {
  const w = await makeWorld();
  using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
  const stop = await w.startServer();
  try {
    expect((await w.runSetup("setup.init")).ok).toBe(true);
    const secondSha = w.commitDesk("Second.\n", "second");
    git(w.laptopRepo, w.gitHome, ["branch", "--unset-upstream"]);
    const applied = await w.runSetup("setup.pull", {
      from: "desk",
      apply: true,
    });
    expect(applied).toMatchObject({ ok: true });

    const otherId = await meshIdentity(join(w.work, "other-dev")).acquire();
    const otherPort = await pickFreePort();
    const otherDev = join(w.work, "other-dev");
    const otherRepo = join(w.work, "other-repo");
    git(w.work, w.gitHome, ["clone", w.bare, otherRepo]);
    writeMeshNodeConfig(otherDev, {
      v: 1,
      enabled: true,
      nodeId: "other",
      role: "hub",
      settings: otherRepo,
      peers: [{ nodeId: "laptop", role: "worker", publicKeyPem: w.laptopPem }],
    });
    const curLaptop = readMeshNodeConfig(w.laptopDevice);
    writeMeshNodeConfig(w.laptopDevice, {
      ...curLaptop,
      peers: [
        ...curLaptop.peers,
        {
          nodeId: "other",
          role: "hub",
          publicKeyPem: otherId.publicKeyPem(),
          lan: { host: "127.0.0.1", port: otherPort },
        },
      ],
    });
    const ctrl = new AbortController();
    const otherListener = await listenMesh(
      readMeshNodeConfig(otherDev),
      {
        privateKey: otherId.privateKey,
        handle: answerByStart({
          [settingsPrefix.trimEnd()]: answerSettingsBundle(otherDev),
        }),
      },
      {
        port: otherPort,
        limits: listenLimits,
        current: () => readMeshNodeConfig(otherDev),
      },
      ctrl.signal,
    );
    try {
      git(w.laptopRepo, w.gitHome, ["reset", "--hard", w.seedSha]);
      const beforeOlder = w.stateOf();
      const older = await w.runSetup("setup.pull", { from: "other" });
      expect(older.ok).toBe(false);
      expect(w.stateOf()).toEqual(beforeOlder);
    } finally {
      ctrl.abort();
      await otherListener.close();
      await otherListener.closed.catch(() => undefined);
    }

    git(w.laptopRepo, w.gitHome, ["reset", "--hard", secondSha]);
    writeText(join(w.laptopRepo, BEHAVIOR), "Local fork.\n");
    git(w.laptopRepo, w.gitHome, ["add", "."]);
    git(w.laptopRepo, w.gitHome, ["commit", "-m", "fork"]);
    const thirdSha = w.commitDesk("Desk fork.\n", "desk fork");
    const beforeSplit = w.stateOf();
    const split = await w.runSetup("setup.pull", { from: "desk" });
    expect(split.ok).toBe(false);
    expect(w.stateOf()).toEqual(beforeSplit);
    expect(git(w.laptopRepo, w.gitHome, ["rev-list", "--all"])).not.toContain(
      thirdSha,
    );
  } finally {
    await stop();
    w.cleanup();
  }
});

test("receiver refuses wrong signature and missing signature without changing refs, files, or trust", async () => {
  const w = await makeWorld();
  using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
  const owner = generateKeyPairSync("ed25519");
  const wrong = generateKeyPairSync("ed25519");
  const ownerPem = owner.publicKey
    .export({ format: "pem", type: "spki" })
    .toString();
  const stop = await w.startServer();
  try {
    expect((await w.runSetup("setup.init", { publicKey: ownerPem })).ok).toBe(
      true,
    );

    const unsignedSha = w.commitDesk("Unsigned.\n", "unsigned");
    const beforeMissing = w.stateOf();
    const missing = await w.runSetup("setup.pull", { from: "desk" });
    expect(missing.ok).toBe(false);
    expect(w.stateOf()).toEqual(beforeMissing);
    expect(git(w.laptopRepo, w.gitHome, ["rev-list", "--all"])).not.toContain(
      unsignedSha,
    );

    signBundlePin(
      w.deskRepo,
      1,
      wrong.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    );
    git(w.deskRepo, w.gitHome, ["add", "."]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "wrong sig"]);
    const wrongSha = git(w.deskRepo, w.gitHome, ["rev-parse", "HEAD"]).trim();
    const beforeWrong = w.stateOf();
    const bad = await w.runSetup("setup.pull", { from: "desk" });
    expect(bad.ok).toBe(false);
    expect(w.stateOf()).toEqual(beforeWrong);
    expect(git(w.laptopRepo, w.gitHome, ["rev-list", "--all"])).not.toContain(
      wrongSha,
    );
    expect(
      git(w.laptopRepo, w.gitHome, ["for-each-ref", SETTINGS_PULL_REF_PREFIX]),
    ).toBe("");
  } finally {
    await stop();
    w.cleanup();
  }
});

test("a short settings piece is refused before asking for another", async () => {
  let calls = 0;
  const body = Buffer.from("ab");
  await expect(
    fetchSettingsBundle(
      () => {
        calls++;
        return Promise.resolve(
          bundleFrame(
            {
              commit: "a".repeat(40),
              branch: "refs/heads/main",
              digest: digest(body),
              size: body.length,
            },
            body.subarray(calls - 1, calls),
          ),
        );
      },
      undefined,
      new AbortController().signal,
    ),
  ).rejects.toThrow("Invalid bundle piece size");
  expect(calls).toBe(1);
});

test("settings errors escape device file names and branch names", async () => {
  const w = await makeWorld();
  using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
  try {
    expect((await w.runSetup("setup.init")).ok).toBe(true);
    for (const reply of [
      { error: "secret", files: ["bad\u202ename\nfile"] },
      { same: true, commit: w.seedSha, branch: "refs/heads/bad\u202ename" },
    ]) {
      const stop = await w.startServer(() =>
        Promise.resolve(bundleFrame(reply)),
      );
      try {
        const result = await w.runSetup("setup.pull", { from: "desk" });
        expect(!result.ok && result.error.message).toContain("bad\\u202ename");
        expect(!result.ok && result.error.message).not.toContain("\n");
      } finally {
        await stop();
      }
    }
  } finally {
    w.cleanup();
  }
});

test("the transfer deadline spans successive settings exchanges", async () => {
  const w = await makeWorld();
  using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
  const deadline = new AbortController();
  let calls = 0;
  const stop = await w.startServer(() => {
    if (++calls === 2) deadline.abort();
    return Promise.resolve(
      bundleFrame(
        {
          commit: "a".repeat(40),
          branch: "refs/heads/main",
          digest: digest(Buffer.alloc(MESSAGE_BYTES)),
          size: MESSAGE_BYTES,
        },
        Buffer.alloc(calls === 1 ? MESSAGE_BYTES - 1024 : 1024),
      ),
    );
  });
  try {
    expect((await w.runSetup("setup.init")).ok).toBe(true);
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    using _timer = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 60_000 ? deadline.signal : timeout(ms),
    );
    const result = await w.runSetup("setup.pull", { from: "desk" });
    expect(calls).toBe(2);
    expect(!result.ok && result.error.message).toContain(
      "timed out after 60 seconds",
    );
  } finally {
    await stop();
    w.cleanup();
  }
});

test("device import refuses a compressed Git object above the allocation limit and cleans up", async () => {
  const w = await makeWorld();
  using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
  try {
    expect((await w.runSetup("setup.init")).ok).toBe(true);
    const large = join(w.deskRepo, "large.bin");
    writeFileSync(large, "");
    truncateSync(large, 65 * 1024 * 1024);
    w.commitDesk("New.\n", "large object");
    const bundle = makeBundle(
      w.deskRepo,
      w.gitHome,
      ["refs/heads/main", `^${w.seedSha}`],
      join(w.work, "large.bundle"),
    );
    const before = w.stateOf();
    const stop = await w.startServer(() =>
      Promise.resolve(
        bundleFrame(
          {
            commit: bundle.commit,
            branch: "refs/heads/main",
            digest: bundle.digest,
            size: bundle.body.length,
          },
          bundle.body,
        ),
      ),
    );
    try {
      const result = await w.runSetup("setup.pull", { from: "desk" });
      expect(!result.ok && result.error.message).toContain(
        "Could not import bundle",
      );
      expect(w.stateOf()).toEqual(before);
      expect(readdirSync(join(w.laptopDevice, SETTINGS_PULL_DIR))).toEqual([]);
    } finally {
      await stop();
    }
  } finally {
    w.cleanup();
  }
});

test("receiver refuses changed byte, second ref, above limit, and connection cut with nothing changed", async () => {
  const w = await makeWorld();
  using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
  expect((await w.runSetup("setup.init")).ok).toBe(true);
  w.commitDesk("New.\n", "new");
  const bundle = makeBundle(
    w.deskRepo,
    w.gitHome,
    ["refs/heads/main", `^${w.seedSha}`],
    join(w.work, "good.bundle"),
  );
  git(w.deskRepo, w.gitHome, ["branch", "extra", "HEAD"]);
  const twoRef = makeBundle(
    w.deskRepo,
    w.gitHome,
    ["refs/heads/main", "refs/heads/extra", `^${w.seedSha}`],
    join(w.work, "two.bundle"),
  );
  const before = w.stateOf();

  for (const mode of ["byte", "second-ref", "over-limit", "cut"] as const) {
    let calls = 0;
    const stop = await w.startServer(() => {
      calls++;
      if (mode === "byte") {
        const bad = Buffer.from(bundle.body);
        bad[bad.length - 1] = bad[bad.length - 1]! ^ 1;
        return Promise.resolve(
          bundleFrame(
            {
              commit: bundle.commit,
              branch: "refs/heads/main",
              digest: bundle.digest,
              size: bad.length,
            },
            bad,
          ),
        );
      }
      if (mode === "second-ref")
        return Promise.resolve(
          bundleFrame(
            {
              commit: twoRef.commit,
              branch: "refs/heads/main",
              digest: twoRef.digest,
              size: twoRef.body.length,
            },
            twoRef.body,
          ),
        );
      if (mode === "over-limit")
        return Promise.resolve(
          bundleFrame({
            commit: bundle.commit,
            branch: "refs/heads/main",
            digest: bundle.digest,
            size: SETTINGS_BUNDLE_BYTES + 1,
          }),
        );
      if (calls === 1)
        return Promise.resolve(
          bundleFrame(
            {
              commit: bundle.commit,
              branch: "refs/heads/main",
              digest: bundle.digest,
              size: MESSAGE_BYTES,
            },
            Buffer.alloc(MESSAGE_BYTES - 1024),
          ),
        );
      return Promise.reject(new Error("cut"));
    });
    try {
      const res = await w.runSetup("setup.pull", { from: "desk" });
      expect(res.ok).toBe(false);
      expect(w.stateOf()).toEqual(before);
    } finally {
      await stop();
    }
  }
  w.cleanup();
});

test("killed run leftover dir and temp ref are cleaned up by next run, unrelated entries kept", async () => {
  const w = await makeWorld();
  using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
  const stop = await w.startServer();
  try {
    expect((await w.runSetup("setup.init")).ok).toBe(true);
    const deadId = "999999999-0123456789abcdef";
    const liveId = `${process.pid}-fedcba9876543210`;
    const parent = join(w.laptopDevice, SETTINGS_PULL_DIR);
    mkdirSync(join(parent, `pull-${deadId}`), { recursive: true });
    writeFileSync(join(parent, `pull-${deadId}`, "b"), "stale");
    mkdirSync(join(parent, `pull-${liveId}`), { recursive: true });
    mkdirSync(join(parent, "unrelated"), { recursive: true });
    git(w.laptopRepo, w.gitHome, [
      "update-ref",
      `${SETTINGS_PULL_REF_PREFIX}${deadId}`,
      w.seedSha,
    ]);
    git(w.laptopRepo, w.gitHome, [
      "update-ref",
      `${SETTINGS_PULL_REF_PREFIX}${liveId}`,
      w.seedSha,
    ]);
    git(w.laptopRepo, w.gitHome, [
      "update-ref",
      `${SETTINGS_PULL_REF_PREFIX}keep`,
      w.seedSha,
    ]);

    const res = await w.runSetup("setup.pull", { from: "desk" });
    expect(res).toMatchObject({ ok: true });
    expect(existsSync(join(parent, `pull-${deadId}`))).toBe(false);
    expect(existsSync(join(parent, `pull-${liveId}`))).toBe(true);
    expect(existsSync(join(parent, "unrelated"))).toBe(true);
    const refs = git(w.laptopRepo, w.gitHome, [
      "for-each-ref",
      "--format=%(refname)",
      SETTINGS_PULL_REF_PREFIX,
    ]);
    expect(refs).not.toContain(deadId);
    expect(refs).toContain(liveId);
    expect(refs).toContain(`${SETTINGS_PULL_REF_PREFIX}keep`);
  } finally {
    await stop();
    w.cleanup();
  }
});

async function importLargeFile(repo: string) {
  const child = spawn("git", ["fast-import", "--quiet"], { cwd: repo });
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  function* input() {
    yield "commit refs/heads/main\ncommitter Test <test@example.test> 1700000000 +0000\ndata 4\nhuge\nfrom refs/heads/main^0\nM 100644 inline huge.bin\ndata 536870913\n";
    const chunk = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < 512; i++) yield chunk;
    yield "x\n\ndone\n";
  }
  await pipeline(input(), child.stdin);
  expect(await done).toBe(0);
}

for (const name of ["huge.bin", ".gitattributes", "small.txt"]) {
  test(`nested device preview checks outside file ${name} before checkout`, async () => {
    const w = await makeWorld("settings");
    using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
    try {
      expect((await w.runSetup("setup.init")).ok).toBe(true);
      if (name === "huge.bin") await importLargeFile(w.deskRepo);
      else {
        w.commitDesk("Changed.\n", "settings");
        writeText(
          join(w.deskRepo, name),
          name === ".gitattributes"
            ? "*.md working-tree-encoding=BAD-ENCODING\n"
            : "small\n",
        );
        git(w.deskRepo, w.gitHome, ["add", name]);
        git(w.deskRepo, w.gitHome, ["commit", "-m", "outside"]);
      }
      const bundle = makeBundle(
        w.deskRepo,
        w.gitHome,
        ["refs/heads/main", `^${w.seedSha}`],
        join(w.work, "outside.bundle"),
      );
      expect(bundle.body.length).toBeLessThan(MESSAGE_BYTES - 1024);
      const before = w.stateOf();
      const stop = await w.startServer(() =>
        Promise.resolve(
          bundleFrame(
            {
              commit: bundle.commit,
              branch: "refs/heads/main",
              digest: bundle.digest,
              size: bundle.body.length,
            },
            bundle.body,
          ),
        ),
      );
      try {
        const result = await w.runSetup("setup.pull", { from: "desk" });
        expect(existsSync(join(w.laptopRepo, name))).toBe(false);
        expect(w.stateOf()).toEqual(before);
        if (name === "small.txt") expect(result).toMatchObject({ ok: true });
        else
          expect(!result.ok && result.error.message).toContain(
            name === "huge.bin" ? 'Oversized "huge.bin"' : '".gitattributes"',
          );
      } finally {
        await stop();
      }
    } finally {
      w.cleanup();
    }
  }, 120_000);
}

test("a held dead pull folder is retried on the next device preview", async () => {
  const w = await makeWorld();
  using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
  const stop = await w.startServer();
  try {
    expect((await w.runSetup("setup.init")).ok).toBe(true);
    const parent = join(w.laptopDevice, SETTINGS_PULL_DIR);
    const held = join(parent, "pull-999999999-0123456789abcdef");
    const other = join(parent, "pull-999999999-1123456789abcdef");
    mkdirSync(held, { recursive: true });
    mkdirSync(other);
    const remove = io.removePrivateTreeNow;
    const holder =
      process.platform === "win32"
        ? Bun.spawn([process.execPath, "-e", "setInterval(()=>{},1000)"], {
            cwd: held,
          })
        : undefined;
    const mock = holder
      ? undefined
      : spyOn(io, "removePrivateTreeNow").mockImplementation((path) => {
          if (path === held)
            throw Object.assign(new Error("held"), { code: "EPERM" });
          remove(path);
        });
    try {
      expect(await w.runSetup("setup.pull", { from: "desk" })).toMatchObject({
        ok: true,
      });
      expect(existsSync(held)).toBe(true);
      expect(existsSync(other)).toBe(false);
    } finally {
      mock?.mockRestore();
      holder?.kill();
      await holder?.exited;
    }
    expect(await w.runSetup("setup.pull", { from: "desk" })).toMatchObject({
      ok: true,
    });
    expect(existsSync(held)).toBe(false);
  } finally {
    await stop();
    w.cleanup();
  }
});

for (const [oldPath, nextPath] of [
  ["item", "item/child.md"],
  ["item/child.md", "item"],
  ["Notes.md", "notes.md"],
] as const) {
  test(`device pull replaces tracked ${oldPath} with ${nextPath}`, async () => {
    const w = await makeWorld("", oldPath);
    using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
    const stop = await w.startServer();
    try {
      expect((await w.runSetup("setup.init")).ok).toBe(true);
      git(w.deskRepo, w.gitHome, ["rm", oldPath]);
      writeText(join(w.deskRepo, nextPath), "replacement\n");
      const after = w.commitDesk("Be direct.\n", "replace tracked entry");
      expect(
        await w.runSetup("setup.pull", { from: "desk", apply: true }),
      ).toMatchObject({
        ok: true,
        result: { after },
      });
      expect(readFileSync(join(w.laptopRepo, nextPath), "utf8")).toBe(
        "replacement\n",
      );
    } finally {
      await stop();
      w.cleanup();
    }
  });
}

test("device pull refuses a case collision with an unchanged incoming file", async () => {
  const w = await makeWorld("", "notes.md");
  using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
  const stop = await w.startServer();
  try {
    expect((await w.runSetup("setup.init")).ok).toBe(true);
    const blob = git(w.deskRepo, w.gitHome, [
      "rev-parse",
      "HEAD:notes.md",
    ]).trim();
    git(w.deskRepo, w.gitHome, [
      "update-index",
      "--add",
      "--cacheinfo",
      "100644",
      blob,
      "Notes.md",
    ]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "add case collision"]);
    const result = await w.runSetup("setup.pull", { from: "desk" });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
    expect(!result.ok && result.error.message).toContain(
      "Conflicting file or folder",
    );
  } finally {
    await stop();
    w.cleanup();
  }
});

for (const kind of ["ignored", "untracked"]) {
  for (const name of ["notes.md", "Notes.md"]) {
    test.skipIf(
      name === "Notes.md" &&
        process.platform !== "win32" &&
        process.platform !== "darwin",
    )(
      `device pull protects ${kind} ${name} from incoming notes.md`,
      async () => {
        const w = await makeWorld();
        using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
        const stop = await w.startServer();
        try {
          expect((await w.runSetup("setup.init")).ok).toBe(true);
          writeText(join(w.deskRepo, "notes.md"), "incoming\n");
          w.commitDesk("Be direct.\n", "add notes");
          if (kind === "ignored")
            writeText(join(w.laptopRepo, ".git/info/exclude"), name + "\n");
          const local = join(w.laptopRepo, name);
          writeText(local, "mine\n");
          expect(
            await w.runSetup("setup.pull", { from: "desk", apply: true }),
          ).toMatchObject({
            ok: false,
            error: { code: "INPUT_CONFLICT" },
          });
          expect(readFileSync(local, "utf8")).toBe("mine\n");
          expect(w.stateOf().head).toBe(w.seedSha);
        } finally {
          await stop();
          w.cleanup();
        }
      },
    );
  }
}
for (const from of ["desk", undefined]) {
  for (const long of [false, true]) {
    test.skipIf(long && process.platform !== "win32")(
      `failed checkout restores settings via ${from ?? "git"} (long path ${long})`,
      async () => {
        const w = await makeWorld();
        using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
        const stop = await w.startServer();
        try {
          expect((await w.runSetup("setup.init")).ok).toBe(true);
          const options = { ...(from ? { from } : {}), apply: true };
          const local = (...args: string[]) =>
            git(w.laptopRepo, w.gitHome, args);
          const desk = (...args: string[]) => git(w.deskRepo, w.gitHome, args);
          const lock = join(w.laptopRepo, ".git", "refs", "heads", "main.lock");
          const deep = join("notes", "a".repeat(120), "b".repeat(120), "x.md");
          if (long) {
            desk("config", "core.longpaths", "true");
            local("config", "core.longpaths", "false");
            writeText(join(w.deskRepo, deep), "deep");
          }
          writeText(join(w.deskRepo, "aaa.md"), "new");
          w.commitDesk("Changed.\n", "change");
          if (!from) desk("push", "origin", "main");
          const before = w.stateOf();
          if (!long) writeFileSync(lock, "");
          const failed = await w.runSetup("setup.pull", options);
          if (!long) rmSync(lock);
          expect(failed.ok).toBe(false);
          expect(local("status", "--porcelain")).toBe("");
          expect(w.stateOf().head).toBe(before.head);
          expect(w.stateOf().device).toEqual(before.device);
          expect(existsSync(join(w.laptopRepo, "notes"))).toBe(false);
          expect(JSON.stringify(failed)).toContain("Nothing changed");
          if (long) local("config", "core.longpaths", "true");
          expect(await w.runSetup("setup.pull", options)).toMatchObject({
            ok: true,
          });
        } finally {
          await stop();
          w.cleanup();
        }
      },
      180000,
    );
  }
}

for (const wasLink of [false, true]) {
  test.skipIf(process.platform !== "linux")(
    `failed merge restores a ${wasLink ? "link" : "file"} after a type change`,
    async () => {
      const w = await makeWorld();
      try {
        const local = (...args: string[]) => git(w.laptopRepo, w.gitHome, args);
        const path = join(w.laptopRepo, "aaa");
        const replace = (link: boolean) => {
          rmSync(path, { force: true });
          if (link) symlinkSync(BEHAVIOR, path);
          else writeFileSync(path, "regular");
          local("add", "aaa");
        };
        replace(wasLink);
        local("commit", "-m", "original");
        const before = local("rev-parse", "HEAD").trim();
        replace(!wasLink);
        const blob = local("rev-parse", "HEAD:agent-config.yaml").trim();
        local(
          "update-index",
          "--add",
          "--cacheinfo",
          "100644",
          blob,
          "zzz/" + "z".repeat(256),
        );
        local("commit", "-m", "type change and oversized name");
        const target = local("rev-parse", "HEAD").trim();
        local("reset", "--hard", before);
        const undo = await recovery.prepareUndo(w.laptopRepo, before, target);
        expect(() => local("merge", "--ff-only", target)).toThrow();
        expect(lstatSync(path).isSymbolicLink()).toBe(!wasLink);
        await undo();
        expect(lstatSync(path).isSymbolicLink()).toBe(wasLink);
        expect(local("status", "--porcelain")).toBe("");
      } finally {
        w.cleanup();
      }
    },
    60_000,
  );
}

test("a concurrent file survives failed checkout recovery", async () => {
  const w = await makeWorld();
  try {
    writeText(join(w.deskRepo, "aaa.md"), "incoming");
    const target = w.commitDesk("Changed.\n", "change");
    git(w.laptopRepo, w.gitHome, ["fetch", w.deskRepo, "main"]);
    const { prepareUndo } =
      await import("../../../src/assembly/agent-config/undo.ts");
    const undo = await prepareUndo(w.laptopRepo, w.seedSha, target);
    const file = join(w.laptopRepo, "aaa.md");
    writeText(file, "mine");
    expect(await undo()).toContain("aaa.md");
    expect(readFileSync(file, "utf8")).toBe("mine");
  } finally {
    w.cleanup();
  }
});

for (const mode of ["diverged", "git", "device"]) {
  test(`refused ${mode} pull keeps ignored file matching incoming bytes`, async () => {
    const w = await makeWorld();
    using _home = spyOn(os, "homedir").mockReturnValue(w.laptopHome);
    const stop = await w.startServer();
    try {
      expect((await w.runSetup("setup.init")).ok).toBe(true);
      if (mode === "diverged")
        git(w.laptopRepo, w.gitHome, [
          "commit",
          "--allow-empty",
          "-m",
          "local",
        ]);
      writeText(join(w.deskRepo, "notes.md"), "incoming");
      w.commitDesk("Changed.\n", "add notes");
      if (mode !== "device")
        git(w.deskRepo, w.gitHome, ["push", "origin", "main"]);
      writeText(join(w.laptopRepo, ".git/info/exclude"), "notes.md\n");
      const file = join(w.laptopRepo, "notes.md");
      const prepare = recovery.prepareUndo;
      using _prepare = spyOn(recovery, "prepareUndo").mockImplementation(
        (...args) => {
          if (mode === "device") writeText(file, "incoming");
          return prepare(...args);
        },
      );
      if (mode !== "device") writeText(file, "incoming");
      const before = w.stateOf();
      const result = await w.runSetup("setup.pull", {
        ...(mode === "device" ? { from: "desk", apply: true } : {}),
      });
      expect(_prepare).toHaveBeenCalledTimes(1);
      expect(result.ok).toBe(false);
      expect(readFileSync(file, "utf8")).toBe("incoming");
      expect(w.stateOf().head).toBe(before.head);
    } finally {
      await stop();
      w.cleanup();
    }
  }, 60_000);
}
