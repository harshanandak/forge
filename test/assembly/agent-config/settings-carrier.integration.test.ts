import { foreground } from "../../../src/assembly/mesh-commands.ts";
import manifest from "../../../src/blocks/mesh/forge.block.json" with { type: "json" };
import inputSchema from "../../../src/blocks/mesh/schemas/settings-input.json" with { type: "json" };
import pullInputSchema from "../../../src/blocks/mesh/schemas/settings-pull-input.json" with { type: "json" };
import type { OperationDeclaration } from "../../../src/generated/types.ts";
import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { duplexPair } from "node:stream";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as processes from "../../../src/adapters/process/index.ts";
import { GIT_LOCATION_VARIABLES } from "../../../src/adapters/vcs-git/index.ts";
import {
  acceptMeshExchange,
  createMeshExchange,
} from "../../../src/assembly/mesh-exchange.ts";
import {
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "../../../src/assembly/mesh-config.ts";
import { trustedPeer } from "../../../src/assembly/mesh-pair.ts";
import { openMesh } from "../../../src/assembly/node-mesh.ts";
import { validateMeshNodeConfig } from "../../../src/contract/mesh-config.ts";
import {
  answerSettingsBundle,
  encodeSettingsRequest,
  SETTINGS_BUNDLE_BYTES,
  settingsPrefix,
} from "../../../src/assembly/agent-config/settings-carrier.ts";
import {
  pullSettings,
  SETTINGS_NEXT_STEPS,
} from "../../../src/assembly/agent-config/settings-pull.ts";
import type { DeviceConnection } from "../../../src/assembly/artifact-transfer/connect.ts";
import {
  selectMcpTools,
  type McpCandidate,
} from "../../../src/contract/mcp.ts";
import { runCli } from "../../../src/surface/cli.ts";
import { renderSkills } from "../../../src/surface/skills.ts";
import { candidate } from "../../surface/fixtures/catalog.ts";
import { parseJsonWithUniqueNames } from "../../../src/contract/json-unique-names.ts";
import { MESSAGE_BYTES } from "../../../src/assembly/artifact-transfer/format.ts";
import { digest, refuse } from "../../../src/core/trust/index.ts";
import {
  PIN_PATH,
  readSources,
} from "../../../src/blocks/agent-config/source.ts";
import { secretShape } from "../../../src/contract/secrets.ts";
import { signBundlePin } from "../../../src/blocks/agent-config/trust.ts";

const SETTINGS_ERRORS: Record<string, string> = {
  off: "Settings sharing is turned off on that device.",
  invalid: "Invalid settings request.",
  "not-full": "The settings folder on that device is not a full Git clone.",
  detached: "The settings folder on that device is not on a committed branch.",
  "too-large":
    "Settings exceed the history scan limits or the 8 MiB bundle limit.",
  secret: "Secret found in the settings history to be sent.",
  changed: "The settings branch changed during the transfer.",
  failed: "Could not prepare the settings bundle on that device.",
};

function decodeSettingsReply(bytes: Uint8Array) {
  if (bytes.length > MESSAGE_BYTES) return;
  const end = Buffer.from(bytes.subarray(0, 1024)).indexOf(10);
  if (end < 0) return;
  const line = Buffer.from(bytes.subarray(0, end)).toString("utf8");
  if (!line.startsWith(settingsPrefix)) return;
  const value = parseJsonWithUniqueNames(
    line.slice(settingsPrefix.length),
  ) as Record<string, unknown>;
  if (typeof value.error === "string")
    return value as { error: keyof typeof SETTINGS_ERRORS; files?: string[] };
  if (value.same === true)
    return value as { commit: string; branch: string; same: true };
  return {
    commit: value.commit as string,
    branch: value.branch as string,
    digest: value.digest as string,
    size: value.size as number,
    piece: bytes.subarray(end + 1),
  };
}

async function fetchSettingsBundle(
  exchange: (req: Uint8Array, signal: AbortSignal) => Promise<Uint8Array>,
  have: string | undefined,
  signal: AbortSignal,
) {
  let offset = 0;
  let commit: string | undefined;
  let branch: string | undefined;
  let bundleDigest: string | undefined;
  let size = 0;
  const pieces: Uint8Array[] = [];
  for (;;) {
    const raw = await exchange(
      encodeSettingsRequest(have, offset, commit, bundleDigest),
      signal,
    ).catch(() => refuse("UNAVAILABLE", "Connection lost."));
    const reply =
      decodeSettingsReply(raw) ?? refuse("VERIFY_FAILED", "Invalid reply.");
    if ("error" in reply) {
      const files = reply.files?.length ? `: ${reply.files.join(", ")}` : "";
      refuse(
        reply.error === "too-large" ? "LIMIT_EXCEEDED" : "UNAVAILABLE",
        `${SETTINGS_ERRORS[reply.error]}${files}`,
      );
    }
    if ("same" in reply)
      return {
        kind: "same" as const,
        commit: reply.commit,
        branch: reply.branch,
      };
    if (reply.size > SETTINGS_BUNDLE_BYTES)
      refuse("LIMIT_EXCEEDED", SETTINGS_ERRORS["too-large"]!);
    if (offset === 0) ({ commit, branch, digest: bundleDigest, size } = reply);
    else if (
      reply.commit !== commit ||
      reply.branch !== branch ||
      reply.digest !== bundleDigest ||
      reply.size !== size
    )
      refuse("VERIFY_FAILED", "Changed during transfer.");
    pieces.push(reply.piece);
    offset += reply.piece.length;
    if (offset < size) continue;
    const body = Buffer.concat(pieces);
    if (body.length !== size || digest(body) !== bundleDigest)
      refuse("VERIFY_FAILED", "Bundle digest does not match.");
    return {
      kind: "bundle" as const,
      commit,
      branch,
      digest: bundleDigest,
      body,
    };
  }
}
import { answerByStart } from "../../../src/assembly/mesh-answer.ts";

setDefaultTimeout(60_000);

const MANIFEST = `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude]
  instructions: [instructions/shared/behavior.md]
`;

const FAKE_TOKEN = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join("");

function makeLargeBlob(size = 1_500_000): Buffer {
  const blob = Buffer.alloc(size);
  let x = 0x12345678;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    blob[i] = (x & 0x7f) | 0x80;
  }
  return blob;
}

function git(
  cwd: string,
  home: string,
  args: readonly string[],
  extraEnv?: Record<string, string>,
  stdin?: Buffer,
): string {
  const env = {
    ...process.env,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    ...extraEnv,
  };
  for (const key of Object.keys(env))
    if (GIT_LOCATION_VARIABLES.has(key.toUpperCase()))
      Reflect.deleteProperty(env, key);
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env,
    stdin,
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

function makeWorld() {
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-settings-carrier-")),
  );
  const gitHome = join(work, "git-home");
  const bare = join(work, "remote.git");
  const seed = join(work, "seed");
  mkdirSync(gitHome);
  mkdirSync(seed);
  git(work, gitHome, ["init", "--bare", "-b", "main", bare]);
  writeText(
    join(seed, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        "agent-config": { source: { builtin: "forge/agent-config" } },
      },
    }),
  );
  writeText(join(seed, "agent-config.yaml"), MANIFEST);
  writeText(join(seed, "instructions/shared/behavior.md"), "Be direct.\n");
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
  git(work, gitHome, ["clone", bare, deskRepo]);
  git(deskRepo, gitHome, ["config", "user.name", "desk"]);
  git(deskRepo, gitHome, ["config", "user.email", "desk@example.test"]);
  git(deskRepo, gitHome, ["config", "commit.gpgsign", "false"]);

  const hub = generateKeyPairSync("ed25519");
  const worker = generateKeyPairSync("ed25519");
  const untrusted = generateKeyPairSync("ed25519");
  const hubPem = hub.publicKey
    .export({ format: "pem", type: "spki" })
    .toString();
  const workerPem = worker.publicKey
    .export({ format: "pem", type: "spki" })
    .toString();

  writeMeshNodeConfig(deskDevice, {
    v: 1,
    enabled: true,
    nodeId: "desk",
    role: "hub",
    peers: [{ nodeId: "laptop", role: "worker", publicKeyPem: workerPem }],
  });

  const enableSettings = (path: string | null = deskRepo) => {
    const { settings: _prev, ...cfg } = readMeshNodeConfig(deskDevice);
    writeMeshNodeConfig(deskDevice, {
      ...cfg,
      ...(path === null ? {} : { settings: path }),
    });
  };

  const askInProcess = async <T>(
    opts: {
      peerId?: string;
      peerKey?: KeyObject;
      onHandle?: (count: number, cut: () => void) => void;
    },
    use: (
      exchange: (req: Uint8Array, signal: AbortSignal) => Promise<Uint8Array>,
      signal: AbortSignal,
    ) => Promise<T>,
  ): Promise<T> => {
    const [near, far] = duplexPair();
    near.once("close", () => far.destroy());
    far.once("close", () => near.destroy());
    const signal = new AbortController().signal;
    const handler = answerByStart({
      [settingsPrefix.trimEnd()]: answerSettingsBundle(deskDevice),
    });
    let count = 0;
    const pending: Promise<Uint8Array>[] = [];
    const served = acceptMeshExchange(
      far,
      {
        role: "hub",
        privateKey: hub.privateKey,
        lookup: (id) =>
          id === "laptop"
            ? { role: "worker", publicKey: worker.publicKey }
            : undefined,
        async handle(req, peer, over) {
          opts.onHandle?.(++count, () => far.destroy());
          const work = Promise.resolve(handler(req, peer, over));
          pending.push(work);
          return work;
        },
      },
      signal,
      5000,
    ).catch(() => undefined);
    try {
      const target = { role: "hub" as const, publicKey: hub.publicKey };
      const self = {
        nodeId: opts.peerId ?? "laptop",
        role: "worker" as const,
        privateKey: opts.peerKey ?? worker.privateKey,
      };
      return await openMesh(
        target,
        [
          {
            kind: "tailscale",
            probe: () => Promise.resolve(true),
            connect: () => createMeshExchange(near, signal, 5000),
          },
        ],
        signal,
        async (channel) => {
          await channel.authenticate(self, target, signal);
          return use((req, over) => channel.exchange(req, over), signal);
        },
      );
    } finally {
      near.destroy();
      await served;
      await Promise.allSettled(pending);
    }
  };

  return {
    work,
    gitHome,
    bare,
    seedSha,
    deskRepo,
    deskDevice,
    hubPem,
    workerPem,
    untrusted,
    enableSettings,
    askInProcess,
    cleanup: () => rmSync(work, { recursive: true, force: true }),
  };
}

test("mesh settings on refuses a subfolder before approval and accepts a linked root for approval", async () => {
  const w = makeWorld();
  try {
    const op = "mesh.settings";
    const root = w.deskRepo;
    const deviceRoot = w.deskDevice;
    let asked = 0;
    const enable = (path: string) =>
      foreground.get(op)!(
        {
          schemaVersion: "forge.invocation/1",
          requestId: "settings",
          op,
          input: { mode: "on", path },
          caller: "human",
          context: {
            actor: { kind: "human", id: "owner" },
            device: { id: deviceRoot },
          },
        },
        {
          op,
          admitted: true,
          declaration: manifest.operations[
            op
          ] as unknown as OperationDeclaration,
          docs: { title: op, summary: op },
          inputSchema,
        },
        {
          root,
          stateRoot: root,
          manifestRoot: root,
          deviceRoot,
          attendedApproval: () => {
            asked++;
            return Promise.resolve(undefined);
          },
        },
      );
    const sub = join(root, "nested");
    mkdirSync(sub);
    await expect(enable(sub)).rejects.toThrow(/larger Git repository/);
    expect(asked).toBe(0);
    expect(readMeshNodeConfig(deviceRoot).settings).toBeUndefined();
    const link = join(w.work, "linked");
    symlinkSync(root, link, "junction");
    await expect(enable(link)).rejects.toThrow(/terminal/);
    expect(asked).toBe(1);
    w.enableSettings(link);
    expect(
      (
        await w.askInProcess({}, (ex, sig) =>
          fetchSettingsBundle(ex, undefined, sig),
        )
      ).kind,
    ).toBe("bundle");
  } finally {
    w.cleanup();
  }
});

test("settings sharing is off by default and blocks pairing new devices when on", () => {
  const w = makeWorld();
  try {
    expect(readMeshNodeConfig(w.deskDevice).settings).toBeUndefined();
    const untrustedPem = w.untrusted.publicKey
      .export({ format: "pem", type: "spki" })
      .toString();
    w.enableSettings();
    expect(readMeshNodeConfig(w.deskDevice).settings).toBe(w.deskRepo);
    expect(() =>
      validateMeshNodeConfig({
        v: 1,
        enabled: true,
        nodeId: "desk",
        role: "hub",
        settings: "relative/path",
        peers: [],
      }),
    ).toThrow("INPUT_INVALID");
    expect(() =>
      trustedPeer(
        { nodeId: "desk", role: "hub", publicKeyPem: w.hubPem },
        [{ nodeId: "laptop", role: "worker", publicKeyPem: w.workerPem }],
        { nodeId: "tablet", role: "worker", publicKeyPem: untrustedPem },
        true,
      ),
    ).toThrow("Disable sharing before adding a device.");
    w.enableSettings(null);
    expect(readMeshNodeConfig(w.deskDevice).settings).toBeUndefined();
  } finally {
    w.cleanup();
  }
});

test("sender refuses when switch is off or device is untrusted", async () => {
  const w = makeWorld();
  try {
    await expect(
      w.askInProcess({}, (exchange, signal) =>
        fetchSettingsBundle(exchange, undefined, signal),
      ),
    ).rejects.toThrow(/turned off/i);

    w.enableSettings();
    await expect(
      w.askInProcess(
        { peerId: "stranger", peerKey: w.untrusted.privateKey },
        (exchange, signal) => fetchSettingsBundle(exchange, undefined, signal),
      ),
    ).rejects.toThrow();
  } finally {
    w.cleanup();
  }
});

test("sender returns committed branch bundle and incremental bundle without secrets", async () => {
  const w = makeWorld();
  try {
    w.enableSettings();
    writeText(
      join(w.deskRepo, "instructions/shared/behavior.md"),
      "Be concise.\n",
    );
    git(w.deskRepo, w.gitHome, ["add", "."]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "second"]);
    const secondSha = git(w.deskRepo, w.gitHome, ["rev-parse", "HEAD"]).trim();
    writeText(join(w.deskRepo, "instructions/shared/behavior.md"), "Dirty.\n");

    const full = await w.askInProcess({}, (exchange, signal) =>
      fetchSettingsBundle(exchange, undefined, signal),
    );
    expect(full.kind).toBe("bundle");
    if (full.kind !== "bundle") return;
    expect(full.commit).toBe(secondSha);
    expect(full.branch).toBe("refs/heads/main");
    expect(full.digest).toBe(
      `sha256:${createHash("sha256").update(full.body).digest("hex")}`,
    );

    const inc = await w.askInProcess({}, (exchange, signal) =>
      fetchSettingsBundle(exchange, w.seedSha, signal),
    );
    expect(inc.kind).toBe("bundle");
    if (inc.kind !== "bundle") return;
    expect(inc.commit).toBe(secondSha);
    expect(inc.body.length).toBeLessThanOrEqual(full.body.length);

    const same = await w.askInProcess({}, (exchange, signal) =>
      fetchSettingsBundle(exchange, secondSha, signal),
    );
    expect(same).toEqual({
      kind: "same",
      commit: secondSha,
      branch: "refs/heads/main",
    });
    expect(readdirSync(w.deskRepo).some((n) => n.includes("bundle"))).toBe(
      false,
    );
  } finally {
    w.cleanup();
  }
});

test("sender refuses a secret in an older commit and names the file without the secret", async () => {
  const w = makeWorld();
  try {
    w.enableSettings();
    writeText(
      join(w.deskRepo, "instructions/shared/note.md"),
      `${FAKE_TOKEN}\n`,
    );
    git(w.deskRepo, w.gitHome, ["add", "."]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "leak"]);
    writeText(join(w.deskRepo, "instructions/shared/note.md"), "cleaned\n");
    git(w.deskRepo, w.gitHome, ["add", "."]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "clean"]);

    let message = "";
    try {
      await w.askInProcess({}, (exchange, signal) =>
        fetchSettingsBundle(exchange, w.seedSha, signal),
      );
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("instructions/shared/note.md");
    expect(message).not.toContain(FAKE_TOKEN);
  } finally {
    w.cleanup();
  }
});

test("sender refuses a shallow clone and a bundle above 8 MiB", async () => {
  const w = makeWorld();
  try {
    const shallow = join(w.work, "shallow");
    git(w.work, w.gitHome, [
      "clone",
      "--depth",
      "1",
      `file://${w.bare}`,
      shallow,
    ]);
    w.enableSettings(shallow);
    await expect(
      w.askInProcess({}, (exchange, signal) =>
        fetchSettingsBundle(exchange, undefined, signal),
      ),
    ).rejects.toThrow(/full Git clone/i);

    w.enableSettings(w.deskRepo);
    const big = Buffer.alloc(SETTINGS_BUNDLE_BYTES + 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 131 + 17) & 0xff;
    writeFileSync(join(w.deskRepo, "big.bin"), big);
    git(w.deskRepo, w.gitHome, ["add", "big.bin"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "too big"]);
    await expect(
      w.askInProcess({}, (exchange, signal) =>
        fetchSettingsBundle(exchange, w.seedSha, signal),
      ),
    ).rejects.toThrow(/8 MiB/i);
  } finally {
    w.cleanup();
  }
});

test("receiver refuses a changed byte, wrong size, and a cut connection", async () => {
  const w = makeWorld();
  try {
    w.enableSettings();
    const raw = await w.askInProcess({}, async (exchange, signal) => {
      const reply = await exchange(encodeSettingsRequest(undefined, 0), signal);
      return reply;
    });
    const decoded = decodeSettingsReply(raw);
    expect(decoded && "piece" in decoded).toBe(true);
    if (!decoded || !("piece" in decoded)) return;
    const tampered = Buffer.from(raw);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    await expect(
      fetchSettingsBundle(
        () => Promise.resolve(tampered),
        undefined,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/digest/i);

    const huge = Buffer.from(
      `${settingsPrefix}${JSON.stringify({ commit: w.seedSha, branch: "refs/heads/main", digest: `sha256:${"0".repeat(64)}`, size: SETTINGS_BUNDLE_BYTES + 1 })}\n`,
    );
    await expect(
      fetchSettingsBundle(
        () => Promise.resolve(huge),
        undefined,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/8 MiB/i);

    const blob = makeLargeBlob();
    writeFileSync(join(w.deskRepo, "data.bin"), blob);
    git(w.deskRepo, w.gitHome, ["add", "data.bin"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "multi-part"]);
    const multi = await w.askInProcess({}, (exchange, signal) =>
      fetchSettingsBundle(exchange, w.seedSha, signal),
    );
    expect(multi.kind).toBe("bundle");
    if (multi.kind === "bundle")
      expect(multi.body.length).toBeGreaterThan(1_048_576);
    await expect(
      w.askInProcess(
        { onHandle: (count, cut) => count === 2 && cut() },
        (exchange, signal) => fetchSettingsBundle(exchange, w.seedSha, signal),
      ),
    ).rejects.toThrow(/lost/i);
    expect(existsSync(join(w.deskRepo, ".git/index.lock"))).toBe(false);
  } finally {
    w.cleanup();
  }
});

test("sender refuses invalid request, detached HEAD, partial clone, and mid-transfer change", async () => {
  const w = makeWorld();
  try {
    w.enableSettings();
    const bad = await w.askInProcess({}, (ex, sig) =>
      ex(Buffer.from(`${settingsPrefix}bad`), sig),
    );
    expect(decodeSettingsReply(bad)).toEqual({ error: "invalid" });

    const blob = makeLargeBlob();
    writeFileSync(join(w.deskRepo, "data.bin"), blob);
    git(w.deskRepo, w.gitHome, ["add", "data.bin"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "multi"]);
    const first = decodeSettingsReply(
      await w.askInProcess({}, (ex, sig) =>
        ex(encodeSettingsRequest(w.seedSha, 0), sig),
      ),
    );
    expect(first && "piece" in first).toBe(true);
    if (!first || !("piece" in first)) return;
    await expect(
      w.askInProcess(
        {
          onHandle: (count) => {
            if (count === 2) {
              writeText(join(w.deskRepo, "next.md"), "moved\n");
              git(w.deskRepo, w.gitHome, ["add", "next.md"]);
              git(w.deskRepo, w.gitHome, ["commit", "-m", "moved"]);
            }
          },
        },
        (ex, sig) => fetchSettingsBundle(ex, w.seedSha, sig),
      ),
    ).rejects.toThrow(/changed/i);

    git(w.deskRepo, w.gitHome, ["checkout", "--detach", "HEAD"]);
    await expect(
      w.askInProcess({}, (ex, sig) => fetchSettingsBundle(ex, undefined, sig)),
    ).rejects.toThrow(/committed branch/i);

    git(w.deskRepo, w.gitHome, ["checkout", "main"]);
    git(w.deskRepo, w.gitHome, ["config", "extensions.partialclone", "origin"]);
    await expect(
      w.askInProcess({}, (ex, sig) => fetchSettingsBundle(ex, undefined, sig)),
    ).rejects.toThrow(/full Git clone/i);
  } finally {
    w.cleanup();
  }
});

test("sender refuses secrets in commit messages, author, committer, and branch names", async () => {
  const w = makeWorld();
  const refusalFor = async (have: string | undefined) => {
    try {
      await w.askInProcess({}, (ex, sig) => fetchSettingsBundle(ex, have, sig));
      return "";
    } catch (error) {
      return String(error);
    }
  };
  try {
    w.enableSettings();
    git(w.deskRepo, w.gitHome, ["commit", "--allow-empty", "-m", FAKE_TOKEN]);
    const leakedSha = git(w.deskRepo, w.gitHome, ["rev-parse", "HEAD"]).trim();

    const newestMsg = await refusalFor(w.seedSha);
    expect(newestMsg).toContain(leakedSha.slice(0, 7));
    expect(newestMsg).not.toContain(FAKE_TOKEN);

    git(w.deskRepo, w.gitHome, ["commit", "--allow-empty", "-m", "clean"]);
    const olderMsg = await refusalFor(w.seedSha);
    expect(olderMsg).toContain(leakedSha.slice(0, 7));
    expect(olderMsg).not.toContain(FAKE_TOKEN);

    git(w.deskRepo, w.gitHome, ["checkout", "-B", "author-leak", w.seedSha]);
    git(w.deskRepo, w.gitHome, ["commit", "--allow-empty", "-m", "clean"], {
      GIT_AUTHOR_NAME: FAKE_TOKEN,
    });
    const authorSha = git(w.deskRepo, w.gitHome, ["rev-parse", "HEAD"]).trim();
    const authorMsg = await refusalFor(w.seedSha);
    expect(authorMsg).toContain(authorSha.slice(0, 7));
    expect(authorMsg).not.toContain(FAKE_TOKEN);

    git(w.deskRepo, w.gitHome, ["checkout", "-B", "committer-leak", w.seedSha]);
    git(w.deskRepo, w.gitHome, ["commit", "--allow-empty", "-m", "clean"], {
      GIT_COMMITTER_NAME: FAKE_TOKEN,
    });
    const committerSha = git(w.deskRepo, w.gitHome, [
      "rev-parse",
      "HEAD",
    ]).trim();
    const committerMsg = await refusalFor(w.seedSha);
    expect(committerMsg).toContain(committerSha.slice(0, 7));
    expect(committerMsg).not.toContain(FAKE_TOKEN);

    git(w.deskRepo, w.gitHome, ["checkout", "-B", FAKE_TOKEN, w.seedSha]);
    const branchMsg = await refusalFor(w.seedSha);
    expect(branchMsg).toMatch(/Secret found/i);
    expect(branchMsg).not.toContain(FAKE_TOKEN);
  } finally {
    w.cleanup();
  }
});

test("sender keeps concurrent transfers apart, drops oldest on fifth, and clears all when off or expired", async () => {
  const w = makeWorld();
  const handle = answerSettingsBundle(w.deskDevice);
  const peer = {
    nodeId: "laptop",
    role: "worker" as const,
    publicKey: w.untrusted.publicKey,
  };
  const sig = new AbortController().signal;
  const ask = async (
    have: string | undefined,
    off = 0,
    commit?: string,
    sum?: string,
  ) =>
    decodeSettingsReply(
      await handle(encodeSettingsRequest(have, off, commit, sum), peer, sig),
    );
  const start = async (have: string) => {
    const first = await ask(have, 0);
    if (!first || !("piece" in first))
      throw new Error(`expected piece, got ${JSON.stringify(first)}`);
    expect(first.piece.length).toBeLessThan(first.size);
    return first;
  };
  const finish = async (
    have: string,
    first: {
      commit: string;
      branch: string;
      digest: string;
      size: number;
      piece: Uint8Array;
    },
  ) => {
    const parts = [first.piece];
    let offset = first.piece.length;
    while (offset < first.size) {
      const next = await ask(have, offset, first.commit, first.digest);
      if (!next || !("piece" in next)) return next;
      expect(next.commit).toBe(first.commit);
      expect(next.branch).toBe(first.branch);
      expect(next.digest).toBe(first.digest);
      expect(next.size).toBe(first.size);
      parts.push(next.piece);
      offset += next.piece.length;
    }
    const body = Buffer.concat(parts);
    expect(body.length).toBe(first.size);
    expect(digest(body)).toBe(first.digest);
    return { kind: "done" as const };
  };
  try {
    w.enableSettings();
    const bases = [w.seedSha];
    for (let i = 1; i <= 4; i++) {
      writeText(join(w.deskRepo, `step-${i}.md`), `step ${i}\n`);
      git(w.deskRepo, w.gitHome, ["add", "."]);
      git(w.deskRepo, w.gitHome, ["commit", "-m", `step-${i}`]);
      bases.push(git(w.deskRepo, w.gitHome, ["rev-parse", "HEAD"]).trim());
    }
    const blob = makeLargeBlob();
    writeFileSync(join(w.deskRepo, "data.bin"), blob);
    git(w.deskRepo, w.gitHome, ["add", "data.bin"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "multi-part"]);

    const t0 = await start(bases[0]!);
    const t1 = await start(bases[1]!);
    expect(t0.digest).not.toBe(t1.digest);
    const t2 = await start(bases[2]!);
    const t3 = await start(bases[3]!);
    const t4 = await start(bases[4]!);
    expect(await ask(bases[0], t0.piece.length, t0.commit, t0.digest)).toEqual({
      error: "changed",
    });
    for (const [base, first] of [
      [bases[1]!, t1],
      [bases[2]!, t2],
      [bases[3]!, t3],
      [bases[4]!, t4],
    ] as const) {
      expect(await finish(base, first)).toEqual({ kind: "done" });
    }
  } finally {
    w.cleanup();
  }
});

test("sender clears all prepared bundles when sharing turns off or expires", async () => {
  const w = makeWorld();
  const handle = answerSettingsBundle(w.deskDevice);
  const peer = {
    nodeId: "laptop",
    role: "worker" as const,
    publicKey: w.untrusted.publicKey,
  };
  const sig = new AbortController().signal;
  const ask = async (
    have: string | undefined,
    off = 0,
    commit?: string,
    sum?: string,
  ) =>
    decodeSettingsReply(
      await handle(encodeSettingsRequest(have, off, commit, sum), peer, sig),
    );
  const start = async (have: string) => {
    const first = await ask(have, 0);
    if (!first || !("piece" in first))
      throw new Error(`expected piece, got ${JSON.stringify(first)}`);
    expect(first.piece.length).toBeLessThan(first.size);
    return first;
  };
  try {
    w.enableSettings();
    const base0 = w.seedSha;
    writeText(join(w.deskRepo, "step-1.md"), "step 1\n");
    git(w.deskRepo, w.gitHome, ["add", "."]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "step-1"]);
    const base1 = git(w.deskRepo, w.gitHome, ["rev-parse", "HEAD"]).trim();
    const blob = makeLargeBlob();
    writeFileSync(join(w.deskRepo, "data.bin"), blob);
    git(w.deskRepo, w.gitHome, ["add", "data.bin"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "multi-part"]);

    const u0 = await start(base0);
    const u1 = await start(base1);
    w.enableSettings(null);
    expect(await ask(base0, u0.piece.length, u0.commit, u0.digest)).toEqual({
      error: "off",
    });
    w.enableSettings(w.deskRepo);
    expect(await ask(base0, u0.piece.length, u0.commit, u0.digest)).toEqual({
      error: "changed",
    });
    expect(await ask(base1, u1.piece.length, u1.commit, u1.digest)).toEqual({
      error: "changed",
    });

    const v0 = await start(base0);
    const v1 = await start(base1);
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 61_000;
      expect(await ask(base0, v0.piece.length, v0.commit, v0.digest)).toEqual({
        error: "changed",
      });
    } finally {
      Date.now = realNow;
    }
    expect(await ask(base1, v1.piece.length, v1.commit, v1.digest)).toEqual({
      error: "changed",
    });
  } finally {
    w.cleanup();
  }
});

test("incremental bundle strips boundary commit subject and remains fetchable", async () => {
  const w = makeWorld();
  try {
    w.enableSettings();
    const boundarySubject = `boundary ${FAKE_TOKEN}`;
    git(w.deskRepo, w.gitHome, [
      "commit",
      "--allow-empty",
      "-m",
      boundarySubject,
    ]);
    const boundarySha = git(w.deskRepo, w.gitHome, [
      "rev-parse",
      "HEAD",
    ]).trim();
    const receiver = join(w.work, "receiver");
    git(w.work, w.gitHome, ["clone", w.deskRepo, receiver]);
    writeText(join(w.deskRepo, "instructions/shared/after.md"), "Clean.\n");
    git(w.deskRepo, w.gitHome, ["add", "."]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "after boundary"]);
    const afterSha = git(w.deskRepo, w.gitHome, ["rev-parse", "HEAD"]).trim();

    const rawBundle = git(w.deskRepo, w.gitHome, [
      "bundle",
      "create",
      "-",
      "refs/heads/main",
      `^${boundarySha}`,
    ]);
    expect(rawBundle).toContain(FAKE_TOKEN);

    const inc = await w.askInProcess({}, (exchange, signal) =>
      fetchSettingsBundle(exchange, boundarySha, signal),
    );
    expect(inc.kind).toBe("bundle");
    if (inc.kind !== "bundle") return;
    expect(inc.commit).toBe(afterSha);
    expect(inc.branch).toBe("refs/heads/main");
    expect(inc.digest).toBe(digest(inc.body));
    const headerEnd = inc.body.indexOf("\n\n");
    expect(headerEnd).toBeGreaterThan(0);
    const header = inc.body.subarray(0, headerEnd).toString("latin1");
    expect(header).toContain(`-${boundarySha}`);
    expect(header).not.toContain(`-${boundarySha} `);
    expect(inc.body.toString("latin1")).not.toContain(FAKE_TOKEN);
    expect(inc.body.toString("latin1")).not.toContain(boundarySubject);

    const bundleFile = join(w.work, "incremental.bundle");
    writeFileSync(bundleFile, inc.body);
    git(receiver, w.gitHome, ["bundle", "verify", bundleFile]);
    git(receiver, w.gitHome, ["fetch", bundleFile, "refs/heads/main"]);
    expect(git(receiver, w.gitHome, ["rev-parse", "FETCH_HEAD"]).trim()).toBe(
      afterSha,
    );
  } finally {
    w.cleanup();
  }
});

const RANDOM_SIG_BODY = [
  "iQIzBAABCgAdFiEE9kL2mN4pQ6rS8tU0vW2xY4zA6bC8dE0fG2hJ4kL6mN8pQ0rS",
  "T2uV4wX6yZ8aB0cD2eF4gH6iJ8kL0mN2oP4qR6sT8uV0wX2yZ4aB6cD8eF0gH2iJ",
];
const FAKE_AWS_IN_BASE64 = ["AKIA", "0123456789ABCDEF"].join("");
const FAKE_RANDOM_SECRET = "z9Y8x7W6v5U4t3S2r1Q0p9O8n7M6l5K4j3H2g1F0";

function writeRawCommit(
  repo: string,
  home: string,
  parent: string,
  headers: readonly string[],
  message: string,
): string {
  const tree = git(repo, home, ["rev-parse", `${parent}^{tree}`]).trim();
  const raw = [
    `tree ${tree}`,
    `parent ${parent}`,
    "author Signer <signer@example.test> 1700000000 +0000",
    "committer Signer <signer@example.test> 1700000000 +0000",
    ...headers,
    "",
    message,
    "",
  ].join("\n");
  const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  for (const key of Object.keys(env))
    if (GIT_LOCATION_VARIABLES.has(key.toUpperCase()))
      Reflect.deleteProperty(env, key);
  const result = Bun.spawnSync(
    ["git", "hash-object", "-t", "commit", "-w", "--stdin"],
    { cwd: repo, env, stdin: Buffer.from(raw, "utf8"), windowsHide: true },
  );
  if (result.exitCode !== 0)
    throw new Error(`hash-object failed: ${result.stderr.toString()}`);
  const sha = result.stdout.toString().trim();
  git(repo, home, ["update-ref", "refs/heads/main", sha]);
  return sha;
}

function gpgSigHeader(
  field: "gpgsig" | "gpgsig-sha256",
  kind: "PGP SIGNATURE" | "SSH SIGNATURE" | "SIGNED MESSAGE",
  bodyLines: readonly string[],
  armorHeaders: readonly string[] = [],
  checksum?: string,
  endKind: string = kind,
): string[] {
  const inner = [
    ...armorHeaders,
    ...(kind === "SSH SIGNATURE" ? [] : [""]),
    ...bodyLines,
    ...(checksum ? [checksum] : []),
    `-----END ${endKind}-----`,
  ];
  return [
    `${field} -----BEGIN ${kind}-----`,
    ...inner.map((line) => ` ${line}`),
  ];
}

test("sender allows well-formed signed commits and still refuses secrets in message, armor headers, or body", async () => {
  expect(secretShape(RANDOM_SIG_BODY[0]!, true)).toBe("random-looking value");
  expect(secretShape(RANDOM_SIG_BODY[0]!, false)).toBeUndefined();
  expect(secretShape(FAKE_RANDOM_SECRET, true)).toBe("random-looking value");
  const tokenLine = `iQIzBAABCg+${FAKE_AWS_IN_BASE64}+9kL2mN4pQ6rS`;
  expect(tokenLine).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
  expect(secretShape(tokenLine, false)).toBe("AWS access key");

  const w = makeWorld();
  const refusalFor = async (have: string) => {
    try {
      await w.askInProcess({}, (ex, sig) => fetchSettingsBundle(ex, have, sig));
      return "";
    } catch (error) {
      return String(error);
    }
  };
  try {
    w.enableSettings();

    const pgpSha = writeRawCommit(
      w.deskRepo,
      w.gitHome,
      w.seedSha,
      gpgSigHeader(
        "gpgsig",
        "PGP SIGNATURE",
        [...RANDOM_SIG_BODY, "kL6mN8pQ0rS="],
        ["Version: test"],
        "=abcd",
      ),
      "signed pgp commit",
    );
    const pgpBundle = await w.askInProcess({}, (ex, sig) =>
      fetchSettingsBundle(ex, w.seedSha, sig),
    );
    expect(pgpBundle.kind).toBe("bundle");
    if (pgpBundle.kind === "bundle") expect(pgpBundle.commit).toBe(pgpSha);

    const sshSha = writeRawCommit(
      w.deskRepo,
      w.gitHome,
      w.seedSha,
      gpgSigHeader("gpgsig-sha256", "SSH SIGNATURE", [
        ...RANDOM_SIG_BODY,
        "kL6mN8pQ0rS==",
      ]),
      "signed ssh commit",
    );
    const sshBundle = await w.askInProcess({}, (ex, sig) =>
      fetchSettingsBundle(ex, w.seedSha, sig),
    );
    expect(sshBundle.kind).toBe("bundle");
    if (sshBundle.kind === "bundle") expect(sshBundle.commit).toBe(sshSha);

    const signedMsgSha = writeRawCommit(
      w.deskRepo,
      w.gitHome,
      w.seedSha,
      gpgSigHeader(
        "gpgsig",
        "SIGNED MESSAGE",
        RANDOM_SIG_BODY,
        ["Hash: SHA256"],
        "=abcd",
      ),
      "signed message commit",
    );
    const signedMsgBundle = await w.askInProcess({}, (ex, sig) =>
      fetchSettingsBundle(ex, w.seedSha, sig),
    );
    expect(signedMsgBundle.kind).toBe("bundle");
    if (signedMsgBundle.kind === "bundle")
      expect(signedMsgBundle.commit).toBe(signedMsgSha);

    const msgLeakSha = writeRawCommit(
      w.deskRepo,
      w.gitHome,
      w.seedSha,
      gpgSigHeader("gpgsig", "PGP SIGNATURE", RANDOM_SIG_BODY, [], "=abcd"),
      `message ${FAKE_RANDOM_SECRET}`,
    );
    expect(await refusalFor(w.seedSha)).toContain(msgLeakSha.slice(0, 7));

    const commentLeakSha = writeRawCommit(
      w.deskRepo,
      w.gitHome,
      w.seedSha,
      gpgSigHeader(
        "gpgsig",
        "PGP SIGNATURE",
        RANDOM_SIG_BODY,
        [`Comment: ${FAKE_RANDOM_SECRET}`],
        "=abcd",
      ),
      "clean message",
    );
    expect(await refusalFor(w.seedSha)).toContain(commentLeakSha.slice(0, 7));

    const tokenInSigSha = writeRawCommit(
      w.deskRepo,
      w.gitHome,
      w.seedSha,
      gpgSigHeader(
        "gpgsig",
        "PGP SIGNATURE",
        [RANDOM_SIG_BODY[0]!, tokenLine],
        [],
        "=abcd",
      ),
      "clean message",
    );
    const tokenInSigMsg = await refusalFor(w.seedSha);
    expect(tokenInSigMsg).toContain(tokenInSigSha.slice(0, 7));
    expect(tokenInSigMsg).not.toContain(FAKE_AWS_IN_BASE64);

    const sigInMessageSha = writeRawCommit(
      w.deskRepo,
      w.gitHome,
      w.seedSha,
      [],
      gpgSigHeader(
        "gpgsig",
        "PGP SIGNATURE",
        RANDOM_SIG_BODY,
        [],
        "=abcd",
      ).join("\n"),
    );
    expect(await refusalFor(w.seedSha)).toContain(sigInMessageSha.slice(0, 7));

    const missingEndSha = writeRawCommit(
      w.deskRepo,
      w.gitHome,
      w.seedSha,
      ["gpgsig -----BEGIN PGP SIGNATURE-----", " ", ` ${RANDOM_SIG_BODY[0]!}`],
      "missing end",
    );
    expect(await refusalFor(w.seedSha)).toContain(missingEndSha.slice(0, 7));

    const mismatchedEndSha = writeRawCommit(
      w.deskRepo,
      w.gitHome,
      w.seedSha,
      gpgSigHeader(
        "gpgsig",
        "PGP SIGNATURE",
        RANDOM_SIG_BODY,
        [],
        "=abcd",
        "SSH SIGNATURE",
      ),
      "mismatched end",
    );
    expect(await refusalFor(w.seedSha)).toContain(mismatchedEndSha.slice(0, 7));

    const nonBase64Sha = writeRawCommit(
      w.deskRepo,
      w.gitHome,
      w.seedSha,
      gpgSigHeader(
        "gpgsig",
        "PGP SIGNATURE",
        [RANDOM_SIG_BODY[0]!, "not base64!"],
        [],
        "=abcd",
      ),
      "non base64 line",
    );
    expect(await refusalFor(w.seedSha)).toContain(nonBase64Sha.slice(0, 7));
  } finally {
    w.cleanup();
  }
});

test("sender scans the fixed commit even if the branch moves during preparation", async () => {
  const w = makeWorld();
  try {
    w.enableSettings();
    writeText(
      join(w.deskRepo, "instructions/shared/moved.md"),
      `${FAKE_TOKEN}\n`,
    );
    git(w.deskRepo, w.gitHome, ["add", "."]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "moved-leak"]);
    const secretSha = git(w.deskRepo, w.gitHome, ["rev-parse", "HEAD"]).trim();
    const create = processes.createProcessPort;
    let movedForScan = false;
    let movedForBundle = false;
    const spy = spyOn(processes, "createProcessPort").mockImplementation(
      (options) => {
        const port = create(options);
        return {
          ...port,
          run(command, args, settings) {
            if (!movedForScan && args.includes("rev-list")) {
              movedForScan = true;
              git(w.deskRepo, w.gitHome, [
                "update-ref",
                "refs/heads/main",
                w.seedSha,
              ]);
            }
            if (
              movedForScan &&
              !movedForBundle &&
              args.includes("bundle") &&
              args.includes("create")
            ) {
              movedForBundle = true;
              git(w.deskRepo, w.gitHome, [
                "update-ref",
                "refs/heads/main",
                secretSha,
              ]);
            }
            return port.run(command, args, settings);
          },
        };
      },
    );
    let message = "";
    try {
      await w.askInProcess({}, (ex, sig) =>
        fetchSettingsBundle(ex, w.seedSha, sig),
      );
    } catch (error) {
      message = String(error);
    } finally {
      spy.mockRestore();
    }
    expect(movedForScan).toBe(true);
    expect(message).toMatch(/Secret found/i);
    expect(message).toContain("instructions/shared/moved.md");
    expect(message).not.toContain(FAKE_TOKEN);
  } finally {
    w.cleanup();
  }
});

test("sender refuses renamed secret filenames in a repository subdirectory", async () => {
  const w = makeWorld();
  try {
    const repo = join(w.work, "mono");
    const settingsDir = join(repo, "settings");
    mkdirSync(join(settingsDir, "notes"), { recursive: true });
    writeText(join(settingsDir, "notes", "plain.md"), "unchanged note\n");
    git(repo, w.gitHome, ["init", "-b", "main"]);
    git(repo, w.gitHome, ["config", "user.name", "mono"]);
    git(repo, w.gitHome, ["config", "user.email", "mono@example.test"]);
    git(repo, w.gitHome, ["config", "commit.gpgsign", "false"]);
    git(repo, w.gitHome, ["add", "-A"]);
    git(repo, w.gitHome, ["commit", "-m", "commit 1"]);
    const firstSha = git(repo, w.gitHome, ["rev-parse", "HEAD"]).trim();

    git(repo, w.gitHome, [
      "mv",
      "settings/notes/plain.md",
      `settings/notes/${FAKE_TOKEN}.md`,
    ]);
    git(repo, w.gitHome, ["commit", "-m", "commit 2"]);

    w.enableSettings(repo);
    let incMessage = "";
    try {
      await w.askInProcess({}, (ex, sig) =>
        fetchSettingsBundle(ex, firstSha, sig),
      );
    } catch (error) {
      incMessage = String(error);
    }
    expect(incMessage).toMatch(/Secret found/i);
    expect(incMessage).not.toContain(FAKE_TOKEN);

    git(repo, w.gitHome, [
      "mv",
      `settings/notes/${FAKE_TOKEN}.md`,
      "settings/notes/plain.md",
    ]);
    git(repo, w.gitHome, ["commit", "-m", "commit 3"]);

    let fullMessage = "";
    try {
      await w.askInProcess({}, (ex, sig) =>
        fetchSettingsBundle(ex, undefined, sig),
      );
    } catch (error) {
      fullMessage = String(error);
    }
    expect(fullMessage).toMatch(/Secret found/i);
    expect(fullMessage).not.toContain(FAKE_TOKEN);
  } finally {
    w.cleanup();
  }
});

test("sender matches the existing file scan across encodings and pin paths", async () => {
  const cases: readonly (readonly [string, Buffer, boolean])[] = [
    [
      "utf8-url.md",
      Buffer.from("url: https://user:p\u00e0ssw0rd@example.test/x\n", "utf8"),
      true,
    ],
    ["utf16le.bin", Buffer.from(`${FAKE_TOKEN}\n`, "utf16le"), true],
    ["nul-split.bin", Buffer.from(`ghp_\0${FAKE_TOKEN.slice(4)}\n`), true],
    [
      "invalid-utf8-token.bin",
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(FAKE_TOKEN)]),
      true,
    ],
    [
      "invalid-utf8-clean.bin",
      Buffer.from([0xff, 0xfe, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x0a]),
      false,
    ],
    [
      "foo-bundle.pin.json",
      Buffer.from(`{"pin":"${FAKE_RANDOM_SECRET}"}\n`, "utf8"),
      true,
    ],
    [
      "sub/bundle.pin.json",
      Buffer.from(`{"pin":"${FAKE_RANDOM_SECRET}"}\n`, "utf8"),
      true,
    ],
    [
      "bundle.pin.json",
      Buffer.from(`{"pin":"${FAKE_RANDOM_SECRET}"}\n`, "utf8"),
      false,
    ],
  ];

  const w = makeWorld();
  try {
    const repo = w.deskRepo;
    const baseSha = git(repo, w.gitHome, ["rev-parse", "HEAD"]).trim();
    w.enableSettings();

    for (const [path, bytes, expected] of cases) {
      const found = readSources(new Map([[path, bytes]])).problems.length > 0;
      expect({ path, found }).toEqual({ path, found: expected });

      git(repo, w.gitHome, ["reset", "--hard", baseSha]);
      git(repo, w.gitHome, ["clean", "-fd"]);
      const target = join(repo, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
      git(repo, w.gitHome, ["add", "-A"]);
      git(repo, w.gitHome, ["commit", "-m", "case"]);

      let refused = false;
      let message = "";
      try {
        await w.askInProcess({}, (ex, sig) =>
          fetchSettingsBundle(ex, baseSha, sig),
        );
      } catch (error) {
        refused = true;
        message = String(error);
      }
      expect({ path, refused }).toEqual({ path, refused: found });
      if (refused) expect(message).toMatch(/Secret found/i);
    }
  } finally {
    w.cleanup();
  }
});

function runtimeRandomValue(seed: string): string {
  const value = createHash("sha512")
    .update(seed)
    .digest("base64")
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(0, 40);
  expect(secretShape(value, true)).toBe("random-looking value");
  return value;
}

function runtimeEnvPath(dir: string, file: string): string {
  const full = `${dir}/${file}`;
  expect(secretShape(dir, true)).toBeUndefined();
  expect(secretShape(file, true)).toBeUndefined();
  expect(secretShape(full, true)).toBe("literal credential");
  return full;
}

function makeSignedPinJson(): string {
  const bundleDigest = `sha256:${"a".repeat(64)}`;
  for (let revision = 1; revision <= 20; revision++) {
    const { privateKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const json = `${JSON.stringify(
      signBundlePin("personal", revision, bundleDigest, pem),
      null,
      2,
    )}\n`;
    if (secretShape(json, true) === "random-looking value") return json;
  }
  throw new Error("Could not generate a signed pin that triggers randomness.");
}

function setHostileLogConfig(repo: string, gitHome: string, work: string) {
  const orderFile = join(work, "order-file");
  writeText(orderFile, "README.md\n");
  git(repo, gitHome, ["config", "log.showSignature", "true"]);
  git(repo, gitHome, ["config", "log.diffMerges", "off"]);
  git(repo, gitHome, ["config", "diff.renames", "true"]);
  git(repo, gitHome, ["config", "core.quotePath", "true"]);
  git(repo, gitHome, ["config", "diff.orderFile", orderFile]);
}

async function expectSettingsRefused(
  w: ReturnType<typeof makeWorld>,
  have: string | undefined,
  secret: string,
): Promise<void> {
  let message = "";
  try {
    await w.askInProcess({}, (ex, sig) => fetchSettingsBundle(ex, have, sig));
  } catch (error) {
    message = String(error);
  }
  expect(message).toMatch(/Secret found/i);
  expect(message).not.toContain(secret);
}

test("same random-looking bytes in z.txt and bundle.pin.json are refused in one commit", async () => {
  const w = makeWorld();
  try {
    const secret = runtimeRandomValue("settings-pin-duplicate");
    const payload = `${secret}\n`;
    w.enableSettings();
    writeText(join(w.deskRepo, "z.txt"), payload);
    writeText(join(w.deskRepo, PIN_PATH), payload);
    git(w.deskRepo, w.gitHome, ["add", "-A"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "dup"]);
    await expectSettingsRefused(w, undefined, secret);
  } finally {
    w.cleanup();
  }
});

test("random-looking bytes in a.txt renamed to bundle.pin.json are refused", async () => {
  const w = makeWorld();
  try {
    const secret = runtimeRandomValue("settings-pin-rename");
    const payload = `${secret}\n`;
    w.enableSettings();
    writeText(join(w.deskRepo, "a.txt"), payload);
    git(w.deskRepo, w.gitHome, ["add", "-A"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "add secret"]);
    git(w.deskRepo, w.gitHome, ["mv", "a.txt", PIN_PATH]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "rename to pin"]);
    await expectSettingsRefused(w, undefined, secret);
  } finally {
    w.cleanup();
  }
});

test("a real signed pin is sent at the folder root but sharing a subfolder is refused", async () => {
  const w = makeWorld();
  try {
    const pinJson = makeSignedPinJson();
    w.enableSettings();
    writeText(join(w.deskRepo, PIN_PATH), pinJson);
    git(w.deskRepo, w.gitHome, ["add", "-A"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "signed pin root"]);
    const rootReply = await w.askInProcess({}, (ex, sig) =>
      fetchSettingsBundle(ex, undefined, sig),
    );
    expect(rootReply.kind).toBe("bundle");

    const repo = join(w.work, "subpin-repo");
    const settingsDir = join(repo, "settings");
    mkdirSync(settingsDir, { recursive: true });
    writeText(join(settingsDir, "keep.md"), "ok\n");
    writeText(join(settingsDir, PIN_PATH), pinJson);
    git(repo, w.gitHome, ["init", "-b", "main"]);
    git(repo, w.gitHome, ["config", "user.name", "sub"]);
    git(repo, w.gitHome, ["config", "user.email", "sub@example.test"]);
    git(repo, w.gitHome, ["config", "commit.gpgsign", "false"]);
    git(repo, w.gitHome, ["add", "-A"]);
    git(repo, w.gitHome, ["commit", "-m", "signed pin sub"]);
    w.enableSettings(settingsDir);
    await expect(
      w.askInProcess({}, (ex, sig) => fetchSettingsBundle(ex, undefined, sig)),
    ).rejects.toThrow(SETTINGS_ERRORS["not-full"]);
  } finally {
    w.cleanup();
  }
});

test("incremental send refuses a secret full path whose blob the receiver already has", async () => {
  const w = makeWorld();
  try {
    const secretDir = ["API", "KEY=abcde"].join("_");
    const full = runtimeEnvPath(secretDir, "12345678.md");
    w.enableSettings();
    writeText(join(w.deskRepo, "plain.md"), "shared\n");
    git(w.deskRepo, w.gitHome, ["add", "-A"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "base"]);
    const have = git(w.deskRepo, w.gitHome, ["rev-parse", "HEAD"]).trim();

    writeText(join(w.deskRepo, full), "shared\n");
    git(w.deskRepo, w.gitHome, ["add", "-A"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "secret full path"]);
    setHostileLogConfig(w.deskRepo, w.gitHome, w.work);
    await expectSettingsRefused(w, have, secretDir);
  } finally {
    w.cleanup();
  }
});

test("renaming a folder so the full path matches a secret is refused", async () => {
  const w = makeWorld();
  try {
    const secretDir = ["API", "KEY=abcde"].join("_");
    runtimeEnvPath(secretDir, "1234caf\u00e9.md");
    w.enableSettings();
    writeText(join(w.deskRepo, "sub", "1234caf\u00e9.md"), "ok\n");
    git(w.deskRepo, w.gitHome, ["add", "-A"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "base"]);
    const have = git(w.deskRepo, w.gitHome, ["rev-parse", "HEAD"]).trim();

    git(w.deskRepo, w.gitHome, ["mv", "sub", secretDir]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "rename folder"]);
    setHostileLogConfig(w.deskRepo, w.gitHome, w.work);
    await expectSettingsRefused(w, have, secretDir);
  } finally {
    w.cleanup();
  }
});

test("merge commit refuses a secret full path and a reused pin blob with hostile git settings", async () => {
  const w = makeWorld();
  try {
    const secretDir = ["API", "KEY=abcde"].join("_");
    runtimeEnvPath(secretDir, "12345678.md");
    w.enableSettings();
    writeText(join(w.deskRepo, "base.md"), "shared\n");
    git(w.deskRepo, w.gitHome, ["add", "-A"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "base"]);
    const base = git(w.deskRepo, w.gitHome, ["rev-parse", "HEAD"]).trim();

    git(w.deskRepo, w.gitHome, ["checkout", "-b", "side-path", base]);
    writeText(join(w.deskRepo, "sub", "12345678.md"), "shared\n");
    git(w.deskRepo, w.gitHome, ["add", "-A"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "side clean"]);
    git(w.deskRepo, w.gitHome, ["checkout", "main"]);
    git(w.deskRepo, w.gitHome, [
      "merge",
      "--no-ff",
      "--no-commit",
      "side-path",
    ]);
    git(w.deskRepo, w.gitHome, ["mv", "sub", secretDir]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "merge path"]);
    setHostileLogConfig(w.deskRepo, w.gitHome, w.work);
    await expectSettingsRefused(w, base, secretDir);

    git(w.deskRepo, w.gitHome, ["reset", "--hard", base]);
    const secret = runtimeRandomValue("settings-merge-pin");
    const payload = `${secret}\n`;
    git(w.deskRepo, w.gitHome, ["checkout", "-b", "side-pin", base]);
    writeText(join(w.deskRepo, "a.txt"), payload);
    git(w.deskRepo, w.gitHome, ["add", "-A"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "side pin blob"]);
    git(w.deskRepo, w.gitHome, ["checkout", "main"]);
    git(w.deskRepo, w.gitHome, ["merge", "--no-ff", "--no-commit", "side-pin"]);
    git(w.deskRepo, w.gitHome, ["mv", "a.txt", PIN_PATH]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "merge pin rename"]);
    setHostileLogConfig(w.deskRepo, w.gitHome, w.work);
    await expectSettingsRefused(w, base, secret);
  } finally {
    w.cleanup();
  }
});

test("sender shares 1,000 small files across several commits with one cat-file batch", async () => {
  const w = makeWorld();
  try {
    w.enableSettings();
    let written = 0;
    for (let c = 0; c < 5; c++) {
      for (let j = 0; j < 200; j++) {
        writeText(
          join(
            w.deskRepo,
            `dir-${c % 4}`,
            `file-${String(written).padStart(4, "0")}.md`,
          ),
          `item ${written}\n`,
        );
        written++;
      }
      git(w.deskRepo, w.gitHome, ["add", "-A"]);
      git(w.deskRepo, w.gitHome, ["commit", "-m", `batch-${c}`]);
    }
    const headSha = git(w.deskRepo, w.gitHome, ["rev-parse", "HEAD"]).trim();
    const create = processes.createProcessPort;
    let totalCalls = 0;
    let batchCalls = 0;
    let perObjectCalls = 0;
    const spy = spyOn(processes, "createProcessPort").mockImplementation(
      (options) => {
        const port = create(options);
        return {
          ...port,
          run(command, args, settings) {
            totalCalls++;
            if (args.includes("--batch")) batchCalls++;
            if (
              args.includes("ls-tree") ||
              (args.includes("cat-file") &&
                (args.includes("blob") ||
                  args.includes("commit") ||
                  args.includes("tree")))
            )
              perObjectCalls++;
            return port.run(command, args, settings);
          },
        };
      },
    );
    try {
      const reply = await w.askInProcess({}, (ex, sig) =>
        fetchSettingsBundle(ex, w.seedSha, sig),
      );
      expect(reply.kind).toBe("bundle");
      if (reply.kind === "bundle") expect(reply.commit).toBe(headSha);
      expect(batchCalls).toBe(1);
      expect(perObjectCalls).toBe(0);
      expect(totalCalls).toBeLessThanOrEqual(20);
    } finally {
      spy.mockRestore();
    }
  } finally {
    w.cleanup();
  }
});

test("sender refuses a secret in the last object of the batch", async () => {
  const w = makeWorld();
  try {
    w.enableSettings();
    const secretPath = "notes/last-secret.md";
    writeText(join(w.deskRepo, secretPath), `${FAKE_TOKEN}\n`);
    git(w.deskRepo, w.gitHome, ["add", "-A"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "first-with-secret"]);
    const leakBlob = git(w.deskRepo, w.gitHome, [
      "rev-parse",
      `HEAD:${secretPath}`,
    ]).trim();
    writeText(join(w.deskRepo, secretPath), "cleaned\n");
    for (let i = 0; i < 40; i++) {
      writeText(join(w.deskRepo, `clean-${i}.md`), `clean ${i}\n`);
    }
    git(w.deskRepo, w.gitHome, ["add", "-A"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "later-clean"]);
    const create = processes.createProcessPort;
    let lastOid = "";
    const spy = spyOn(processes, "createProcessPort").mockImplementation(
      (options) => {
        const port = create(options);
        return {
          ...port,
          run(command, args, settings) {
            if (args.includes("--batch") && settings.stdin) {
              const oids = settings.stdin.trim().split("\n");
              lastOid = oids[oids.length - 1] ?? "";
            }
            return port.run(command, args, settings);
          },
        };
      },
    );
    try {
      await expectSettingsRefused(w, w.seedSha, FAKE_TOKEN);
      expect(lastOid).toBe(leakBlob);
    } finally {
      spy.mockRestore();
    }
  } finally {
    w.cleanup();
  }
});

test("sender handles empty objects, newlines, zero bytes, and exact and over-limit sizes", async () => {
  const w = makeWorld();
  try {
    w.enableSettings();
    writeFileSync(join(w.deskRepo, "empty.bin"), Buffer.alloc(0));
    writeFileSync(
      join(w.deskRepo, "newlines-and-nul.bin"),
      Buffer.from("line1\n\nline2\r\n\0\0clean\nline3\n"),
    );
    writeFileSync(
      join(w.deskRepo, "fake-header.bin"),
      Buffer.from(`${"a".repeat(40)} blob 0\n\0\nline\n`),
    );
    writeText(join(w.deskRepo, "with space.md"), "ok\n");
    const line = `${"a".repeat(79)}\n`;
    const exact = Buffer.from(
      line.repeat(Math.floor(SETTINGS_BUNDLE_BYTES / line.length)) +
        "a".repeat(SETTINGS_BUNDLE_BYTES % line.length),
    );
    expect(exact.length).toBe(SETTINGS_BUNDLE_BYTES);
    writeFileSync(join(w.deskRepo, "exact.bin"), exact);
    git(w.deskRepo, w.gitHome, ["add", "-A"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "edge-clean"]);
    const exactSha = git(w.deskRepo, w.gitHome, ["rev-parse", "HEAD"]).trim();

    const ok = await w.askInProcess({}, (ex, sig) =>
      fetchSettingsBundle(ex, w.seedSha, sig),
    );
    expect(ok.kind).toBe("bundle");
    if (ok.kind === "bundle") expect(ok.commit).toBe(exactSha);

    writeFileSync(
      join(w.deskRepo, "nul-secret.bin"),
      Buffer.from(`ok\n\0${FAKE_TOKEN}\n`),
    );
    git(w.deskRepo, w.gitHome, ["add", "nul-secret.bin"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "nul-secret"]);
    await expectSettingsRefused(w, exactSha, FAKE_TOKEN);

    git(w.deskRepo, w.gitHome, ["reset", "--hard", exactSha]);
    writeFileSync(
      join(w.deskRepo, "over.bin"),
      Buffer.alloc(SETTINGS_BUNDLE_BYTES + 1, 0x61),
    );
    git(w.deskRepo, w.gitHome, ["add", "over.bin"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "over-limit"]);
    await expect(
      w.askInProcess({}, (ex, sig) => fetchSettingsBundle(ex, exactSha, sig)),
    ).rejects.toThrow(/8 MiB/i);
  } finally {
    w.cleanup();
  }
});

test("sender fails when cat-file batch ends early, gives a wrong length, or corrupts framing", async () => {
  const w = makeWorld();
  try {
    w.enableSettings();
    writeText(join(w.deskRepo, "a.md"), "alpha\n");
    writeText(join(w.deskRepo, "b.md"), "beta\n");
    git(w.deskRepo, w.gitHome, ["add", "-A"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "batch-check-cases"]);
    const handle = answerSettingsBundle(w.deskDevice);
    const peer = {
      nodeId: "laptop",
      role: "worker" as const,
      publicKey: w.untrusted.publicKey,
    };
    const create = processes.createProcessPort;
    const runMutated = async (
      flag: "--batch" | "--batch-check",
      mutate: (raw: Buffer) => Buffer,
      splitBytes = 0,
    ) => {
      const spy = spyOn(processes, "createProcessPort").mockImplementation(
        (options) => {
          const port = create(options);
          return {
            ...port,
            async run(command, args, settings) {
              const isBatch =
                flag === "--batch"
                  ? args.includes("--batch")
                  : args.some((a) => a.startsWith("--batch-check"));
              if (!isBatch) return port.run(command, args, settings);
              const chunks: Buffer[] = [];
              const res = await port.run(command, args, {
                ...settings,
                observer: {
                  push(s, c) {
                    if (s === "stdout") chunks.push(Buffer.from(c));
                  },
                },
              });
              const out = mutate(Buffer.concat(chunks));
              if (splitBytes > 0) {
                for (let i = 0; i < out.length; i += splitBytes)
                  settings.observer?.push(
                    "stdout",
                    out.subarray(i, i + splitBytes),
                  );
              } else {
                settings.observer?.push("stdout", out);
              }
              return res;
            },
          };
        },
      );
      try {
        return decodeSettingsReply(
          await handle(
            encodeSettingsRequest(w.seedSha, 0),
            peer,
            new AbortController().signal,
          ),
        );
      } finally {
        spy.mockRestore();
      }
    };
    const rewriteFirstHeader = (raw: Buffer, delta: number) => {
      const nl = raw.indexOf(0x0a);
      const [oid, type, sz] = raw.subarray(0, nl).toString("latin1").split(" ");
      return Buffer.concat([
        Buffer.from(`${oid} ${type} ${Number(sz) + delta}\n`, "latin1"),
        raw.subarray(nl + 1),
      ]);
    };

    const splitOk = await runMutated("--batch", (raw) => raw, 1);
    expect(splitOk && "piece" in splitOk).toBe(true);

    const cases: readonly ((raw: Buffer) => Buffer)[] = [
      (raw) => raw.subarray(0, raw.length - 1),
      (raw) => raw.subarray(0, Math.floor(raw.length / 2)),
      (raw) => rewriteFirstHeader(raw, 1),
      (raw) => rewriteFirstHeader(raw, -1),
      (raw) => {
        const copy = Buffer.from(raw);
        copy[copy.length - 1] = 0x78;
        return copy;
      },
      (raw) => Buffer.concat([raw, Buffer.from("\n")]),
      (raw) => {
        const nl = raw.indexOf(0x0a);
        const oid = raw.subarray(0, nl).toString("latin1").split(" ")[0];
        return Buffer.concat([
          Buffer.from(`${oid} missing\n`, "latin1"),
          raw.subarray(nl + 1),
        ]);
      },
    ];
    for (const mutate of cases)
      expect(await runMutated("--batch", mutate)).toEqual({ error: "failed" });

    expect(
      await runMutated("--batch-check", (raw) =>
        raw.subarray(0, raw.length - 1),
      ),
    ).toEqual({ error: "failed" });
    expect(
      await runMutated("--batch-check", (raw) =>
        Buffer.concat([raw, raw.subarray(0, raw.indexOf(0x0a) + 1)]),
      ),
    ).toEqual({ error: "failed" });
    expect(
      await runMutated("--batch-check", (raw) => {
        const nl = raw.indexOf(0x0a);
        const [oid, type] = raw.subarray(0, nl).toString("latin1").split(" ");
        return Buffer.concat([
          Buffer.from(`${oid} ${type} 12abc\n`, "latin1"),
          raw.subarray(nl + 1),
        ]);
      }),
    ).toEqual({ error: "failed" });
  } finally {
    w.cleanup();
  }
});

for (const scenario of [
  "subfolder pin",
  "outside move",
  "pin copy",
  "deleted leak",
  "merge leak",
  "invalid UTF-8",
  "tree limit",
]) {
  test("snapshot walk: " + scenario, async () => {
    const w = makeWorld();
    try {
      const run = (...args: string[]) =>
        git(w.deskRepo, w.gitHome, args).trim();
      const commit = () => {
        run("add", "-A");
        run("commit", "-m", "snapshot");
        return run("rev-parse", "HEAD");
      };
      const put = (name: string, data = "safe") =>
        writeText(join(w.deskRepo, name), data);
      const folder = join(w.deskRepo, "settings");
      put("settings/keep");
      put("plain/12345678.md");
      const pin = makeSignedPinJson();
      if (scenario === "subfolder pin" || scenario === "pin copy")
        put(scenario === "pin copy" ? PIN_PATH : "settings/" + PIN_PATH, pin);
      const have = commit();
      w.enableSettings(scenario === "subfolder pin" ? folder : w.deskRepo);
      const dir = ["API", "KEY=abcde"].join("_");
      if (scenario === "pin copy") {
        put("other.txt", pin);
        commit();
      }
      if (scenario === "outside move") {
        run("mv", "plain", dir);
        commit();
      }
      if (scenario === "deleted leak" || scenario === "merge leak") {
        if (scenario === "merge leak") {
          run("checkout", "-b", "side");
          put("side");
          commit();
          run("checkout", "main");
          run("merge", "--no-ff", "--no-commit", "side");
        }
        put("leak", FAKE_TOKEN);
        const leak = commit();
        run("rm", "leak");
        const tip = commit();
        run("replace", leak, have);
        writeText(join(w.deskRepo, ".git/info/grafts"), tip + "\n");
      }
      if (scenario === "invalid UTF-8" || scenario === "tree limit") {
        const id = Buffer.from(run("rev-parse", "HEAD:settings/keep"), "hex");
        const entries =
          scenario === "tree limit"
            ? Array.from({ length: 17000 }, (_, i) =>
                Buffer.from(String(i).padStart(5, "0")),
              )
            : [
                Buffer.concat([
                  Buffer.from([255]),
                  Buffer.from(FAKE_TOKEN),
                  Buffer.from([254]),
                ]),
              ];
        const tree = join(w.work, "tree");
        writeFileSync(
          tree,
          Buffer.concat(
            entries.flatMap((name) => [
              Buffer.from("100644 "),
              name,
              Buffer.from([0]),
              id,
            ]),
          ),
        );
        let oid = run("hash-object", "-w", "-t", "tree", tree);
        if (scenario === "tree limit") {
          writeFileSync(
            tree,
            Buffer.concat(
              Array.from({ length: 6 }, (_, i) =>
                Buffer.concat([
                  Buffer.from("40000 d" + i + "\0"),
                  Buffer.from(oid, "hex"),
                ]),
              ),
            ),
          );
          oid = run("hash-object", "-w", "-t", "tree", tree);
        }
        run(
          "update-ref",
          "HEAD",
          run("commit-tree", oid, "-p", have, "-m", "raw names"),
        );
      }
      setHostileLogConfig(w.deskRepo, w.gitHome, w.work);
      run("config", "diff.relative", "true");
      run("config", "diff.external", "missing-diff");
      const fetch = (base?: string) =>
        w.askInProcess({}, (ex, sig) => fetchSettingsBundle(ex, base, sig));
      if (scenario === "subfolder pin")
        await expect(fetch()).rejects.toThrow(SETTINGS_ERRORS["not-full"]);
      else if (scenario === "tree limit")
        await expect(fetch(have)).rejects.toThrow(/history scan limits/);
      else
        await expectSettingsRefused(
          w,
          have,
          scenario === "outside move"
            ? dir
            : scenario === "pin copy"
              ? pin
              : FAKE_TOKEN,
        );
    } finally {
      w.cleanup();
    }
  });
}

for (const secretAt of [-1, 0, 2500]) {
  test(
    secretAt < 0
      ? "shares full and incremental long settings histories"
      : "refuses a secret in long settings history at commit " + (secretAt + 1),
    async () => {
      const w = makeWorld();
      try {
        w.enableSettings(w.deskRepo);
        const run = (...args: string[]) =>
          git(w.deskRepo, w.gitHome, args).trim();
        const commands: string[] = [];
        for (let i = 0; i < 5000; i++) {
          commands.push(
            "commit refs/heads/history",
            "committer Seed <seed@example.test> " + (1700000000 + i) + " +0000",
            "data 1",
            "x",
          );
          if (!i)
            for (let j = 0; j < 999; j++)
              commands.push(
                "M 100644 inline d" + (j % 49) + "/f" + j,
                "data 1",
                "x",
              );
          const value = i === secretAt ? FAKE_TOKEN : String(i);
          commands.push(
            "M 100644 inline a/b/c/file",
            "data " + value.length,
            value,
            "",
          );
        }
        git(
          w.deskRepo,
          w.gitHome,
          ["fast-import", "--quiet"],
          undefined,
          Buffer.from(commands.join("\n") + "\n"),
        );
        run("symbolic-ref", "HEAD", "refs/heads/history");
        const handle = answerSettingsBundle(w.deskDevice);
        const peer = {
          nodeId: "laptop",
          role: "worker" as const,
          publicKey: w.untrusted.publicKey,
        };
        const signal = new AbortController().signal;
        const exchange = async (req: Uint8Array) => handle(req, peer, signal);
        if (secretAt < 0) {
          for (const have of [undefined, run("rev-parse", "HEAD~4999")])
            expect(
              (await fetchSettingsBundle(exchange, have, signal)).kind,
            ).toBe("bundle");
        } else
          expect(
            decodeSettingsReply(await exchange(encodeSettingsRequest())),
          ).toEqual({
            error: "secret",
            files: ["a/b/c/file"],
          });
      } finally {
        w.cleanup();
      }
    },
  );
}

test("sender keeps prepared bundle through a transient settings location failure", async () => {
  const w = makeWorld();
  const handle = answerSettingsBundle(w.deskDevice);
  const peer = {
    nodeId: "laptop",
    role: "worker" as const,
    publicKey: w.untrusted.publicKey,
  };
  const sig = new AbortController().signal;
  const ask = async (
    have: string | undefined,
    off = 0,
    commit?: string,
    sum?: string,
  ) =>
    decodeSettingsReply(
      await handle(encodeSettingsRequest(have, off, commit, sum), peer, sig),
    );
  const create = processes.createProcessPort;
  let preparations = 0;
  let failLocationOnce = false;
  const spy = spyOn(processes, "createProcessPort").mockImplementation(
    (options) => {
      const port = create(options);
      return {
        ...port,
        run(command, args, settings) {
          if (args.includes("bundle") && args.includes("create")) {
            preparations++;
          }
          if (failLocationOnce && args.includes("--is-inside-work-tree")) {
            failLocationOnce = false;
            return Promise.reject(new Error("transient git failure"));
          }
          return port.run(command, args, settings);
        },
      };
    },
  );
  try {
    w.enableSettings();
    writeFileSync(join(w.deskRepo, "data.bin"), makeLargeBlob());
    git(w.deskRepo, w.gitHome, ["add", "data.bin"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "multi-part"]);
    const first = await ask(w.seedSha, 0);
    if (!first || !("piece" in first))
      throw new Error(`expected piece, got ${JSON.stringify(first)}`);
    expect(first.piece.length).toBeLessThan(first.size);
    expect(preparations).toBe(1);
    failLocationOnce = true;
    expect(
      await ask(w.seedSha, first.piece.length, first.commit, first.digest),
    ).toEqual({ error: "failed" });
    const parts = [first.piece];
    let offset = first.piece.length;
    while (offset < first.size) {
      const next = await ask(w.seedSha, offset, first.commit, first.digest);
      if (!next || !("piece" in next))
        throw new Error(`expected piece, got ${JSON.stringify(next)}`);
      expect(next.digest).toBe(first.digest);
      parts.push(next.piece);
      offset += next.piece.length;
    }
    expect(digest(Buffer.concat(parts))).toBe(first.digest);
    expect(preparations).toBe(1);
  } finally {
    spy.mockRestore();
    w.cleanup();
  }
}, 30_000);

test("sender clears prepared bundle when the settings folder is removed", async () => {
  const w = makeWorld();
  const handle = answerSettingsBundle(w.deskDevice);
  const peer = {
    nodeId: "laptop",
    role: "worker" as const,
    publicKey: w.untrusted.publicKey,
  };
  const sig = new AbortController().signal;
  const ask = async (
    have: string | undefined,
    off = 0,
    commit?: string,
    sum?: string,
  ) =>
    decodeSettingsReply(
      await handle(encodeSettingsRequest(have, off, commit, sum), peer, sig),
    );
  try {
    w.enableSettings();
    writeFileSync(join(w.deskRepo, "data.bin"), makeLargeBlob());
    git(w.deskRepo, w.gitHome, ["add", "data.bin"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "multi-part"]);
    const first = await ask(w.seedSha, 0);
    if (!first || !("piece" in first))
      throw new Error(`expected piece, got ${JSON.stringify(first)}`);
    const moved = join(w.work, "desk-repo-moved");
    renameSync(w.deskRepo, moved);
    expect(
      await ask(w.seedSha, first.piece.length, first.commit, first.digest),
    ).toEqual({ error: "not-full" });
    renameSync(moved, w.deskRepo);
    expect(
      await ask(w.seedSha, first.piece.length, first.commit, first.digest),
    ).toEqual({ error: "changed" });
  } finally {
    w.cleanup();
  }
}, 30_000);

test("sender clears prepared bundle when the settings folder becomes nested", async () => {
  const w = makeWorld();
  const handle = answerSettingsBundle(w.deskDevice);
  const peer = {
    nodeId: "laptop",
    role: "worker" as const,
    publicKey: w.untrusted.publicKey,
  };
  const sig = new AbortController().signal;
  const ask = async (
    have: string | undefined,
    off = 0,
    commit?: string,
    sum?: string,
  ) =>
    decodeSettingsReply(
      await handle(encodeSettingsRequest(have, off, commit, sum), peer, sig),
    );
  try {
    w.enableSettings();
    writeFileSync(join(w.deskRepo, "data.bin"), makeLargeBlob());
    git(w.deskRepo, w.gitHome, ["add", "data.bin"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "multi-part"]);
    const first = await ask(w.seedSha, 0);
    if (!first || !("piece" in first))
      throw new Error(`expected piece, got ${JSON.stringify(first)}`);
    const savedGit = join(w.work, "saved-git");
    const parentGit = join(dirname(w.deskRepo), ".git");
    renameSync(join(w.deskRepo, ".git"), savedGit);
    git(dirname(w.deskRepo), w.gitHome, ["init", "-b", "main"]);
    expect(
      await ask(w.seedSha, first.piece.length, first.commit, first.digest),
    ).toEqual({ error: "not-full" });
    rmSync(parentGit, { recursive: true, force: true });
    renameSync(savedGit, join(w.deskRepo, ".git"));
    expect(
      await ask(w.seedSha, first.piece.length, first.commit, first.digest),
    ).toEqual({ error: "changed" });
  } finally {
    w.cleanup();
  }
}, 30_000);

test("sender prepares concurrent first requests once and stops only when all callers cancel", async () => {
  const w = makeWorld();
  const handle = answerSettingsBundle(w.deskDevice);
  const peer = {
    nodeId: "laptop",
    role: "worker" as const,
    publicKey: w.untrusted.publicKey,
  };
  const create = processes.createProcessPort;
  let preparations = 0;
  let gate: (() => void) | undefined;
  let entered: (() => void) | undefined;
  let activeSignal: AbortSignal | undefined;
  const spy = spyOn(processes, "createProcessPort").mockImplementation(
    (options) => {
      const port = create(options);
      return {
        ...port,
        async run(command, args, settings) {
          if (args.includes("bundle") && args.includes("create")) {
            preparations++;
            activeSignal = settings.signal;
            entered?.();
            if (gate) {
              await new Promise<void>((resolve) => {
                const done = resolve;
                const onAbort = () => done();
                settings.signal?.addEventListener("abort", onAbort, {
                  once: true,
                });
                const release = gate!;
                gate = () => {
                  settings.signal?.removeEventListener("abort", onAbort);
                  release();
                  done();
                };
              });
            }
          }
          return port.run(command, args, settings);
        },
      };
    },
  );
  try {
    w.enableSettings();
    writeFileSync(join(w.deskRepo, "data.bin"), makeLargeBlob());
    git(w.deskRepo, w.gitHome, ["add", "data.bin"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "multi-part"]);

    const startedOne = new Promise<void>((resolve) => (entered = resolve));
    gate = () => {};
    const c1 = new AbortController();
    const c2 = new AbortController();
    const r1 = handle(encodeSettingsRequest(w.seedSha), peer, c1.signal);
    const r2 = handle(encodeSettingsRequest(w.seedSha), peer, c2.signal);
    await startedOne;
    c1.abort(new Error("caller 1 cancelled"));
    await expect(r1).rejects.toThrow("caller 1 cancelled");
    expect(activeSignal?.aborted).toBe(false);
    gate();
    const reply = decodeSettingsReply(await r2);
    expect(reply && "piece" in reply).toBe(true);
    expect(preparations).toBe(1);

    const startedTwo = new Promise<void>((resolve) => (entered = resolve));
    gate = () => {};
    const c3 = new AbortController();
    const c4 = new AbortController();
    const r3 = handle(encodeSettingsRequest(undefined), peer, c3.signal);
    const r4 = handle(encodeSettingsRequest(undefined), peer, c4.signal);
    await startedTwo;
    c3.abort(new Error("caller 3 cancelled"));
    await expect(r3).rejects.toThrow("caller 3 cancelled");
    expect(activeSignal?.aborted).toBe(false);
    c4.abort(new Error("caller 4 cancelled"));
    await expect(r4).rejects.toThrow("caller 4 cancelled");
    expect(activeSignal?.aborted).toBe(true);
    expect(preparations).toBe(2);
  } finally {
    gate?.();
    spy.mockRestore();
    w.cleanup();
  }
}, 30_000);

function frameReply(meta: object, body: Uint8Array = Buffer.alloc(0)): Buffer {
  return Buffer.concat([
    Buffer.from(`${settingsPrefix}${JSON.stringify(meta)}\n`),
    body,
  ]);
}

function connectTo(
  exchange: (req: Uint8Array, signal: AbortSignal) => Promise<Uint8Array>,
): DeviceConnection {
  return async (_device, _signal, use) => use({ exchange });
}

function makeRawBundle(
  repo: string,
  home: string,
  file: string,
  range: readonly string[],
): Buffer {
  git(repo, home, ["bundle", "create", file, ...range]);
  const raw = readFileSync(file);
  rmSync(file, { force: true });
  return raw;
}

function serveRawBundle(commit: string, branch: string, body: Buffer) {
  return connectTo(() =>
    Promise.resolve(
      frameReply(
        { commit, branch, digest: digest(body), size: body.length },
        body,
      ),
    ),
  );
}

test("mesh.settings-pull is human-only, CLI-only, and not an MCP tool", async () => {
  const entry = manifest.operations["mesh.settings-pull"];
  expect(entry.callers).toEqual(["human"]);
  expect(entry.foregroundOnly).toBe(true);
  expect(entry.cli).toBe("mesh.settings.pull");
  const candidates = Object.entries(manifest.operations).map(([op, d]) => ({
    ...candidate(op, d as McpCandidate["declaration"]),
    builtin: true,
    blockId: manifest.id,
    ...(op === "mesh.settings" ? { inputSchema } : {}),
    ...(op === "mesh.settings-pull" ? { inputSchema: pullInputSchema } : {}),
  }));
  expect(selectMcpTools(candidates).tools.map((t) => t.name)).toEqual([]);
  const [, human] = renderSkills(candidates)[0]!.text.split("## Human only");
  expect(human).toContain("`mesh.settings-pull`");
  const seen: string[] = [];
  const catalog = {
    list: () => candidates,
    invoke: (req: { op: string; input: unknown }) => {
      seen.push(`${req.op}:${JSON.stringify(req.input)}`);
      return Promise.resolve({
        ok: true as const,
        op: req.op,
        status: "OK" as const,
        result: {},
        warnings: [],
      });
    },
  };
  await runCli(catalog, ["mesh", "settings", "pull", "desk", "--path", "dir"], {
    caller: "human",
  });
  await runCli(catalog, ["mesh", "settings", "on"], { caller: "human" });
  expect(seen).toEqual([
    'mesh.settings-pull:{"name":"desk","path":"dir"}',
    'mesh.settings:{"mode":"on"}',
  ]);
}, 5_000);

test("settings pull fetches into an empty folder and never applies", async () => {
  const w = makeWorld();
  try {
    w.enableSettings();
    const handle = answerSettingsBundle(w.deskDevice);
    const peer = {
      nodeId: "laptop",
      role: "worker" as const,
      publicKey: w.untrusted.publicKey,
    };
    const dest = join(w.work, "pulled-empty");
    mkdirSync(dest);
    const result = await pullSettings(
      dest,
      "desk",
      new AbortController().signal,
      connectTo((req, sig) => handle(req, peer, sig)),
    );
    expect(result).toEqual({
      before: null,
      after: w.seedSha,
      changed: true,
      commit: w.seedSha,
      branch: "refs/heads/main",
      next: SETTINGS_NEXT_STEPS,
    });
    expect(git(dest, w.gitHome, ["rev-parse", "HEAD"]).trim()).toBe(w.seedSha);
    expect(existsSync(join(dest, "agent-config.yaml"))).toBe(true);
    expect(readdirSync(w.work).filter((n) => n.startsWith("run-"))).toEqual([]);
  } finally {
    w.cleanup();
  }
});

test("settings pull fast-forwards a clean folder and reports up to date on repeat", async () => {
  const w = makeWorld();
  try {
    w.enableSettings();
    const handle = answerSettingsBundle(w.deskDevice);
    const peer = {
      nodeId: "laptop",
      role: "worker" as const,
      publicKey: w.untrusted.publicKey,
    };
    const dest = join(w.work, "pulled-ff");
    await pullSettings(
      dest,
      "desk",
      new AbortController().signal,
      connectTo((req, sig) => handle(req, peer, sig)),
    );
    writeText(
      join(w.deskRepo, "instructions/shared/behavior.md"),
      "Updated.\n",
    );
    git(w.deskRepo, w.gitHome, ["add", "instructions/shared/behavior.md"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "update"]);
    const nextSha = git(w.deskRepo, w.gitHome, ["rev-parse", "HEAD"]).trim();

    const ff = await pullSettings(
      dest,
      "desk",
      new AbortController().signal,
      connectTo((req, sig) => handle(req, peer, sig)),
    );
    expect(ff).toEqual({
      before: w.seedSha,
      after: nextSha,
      changed: true,
      commit: nextSha,
      branch: "refs/heads/main",
      next: SETTINGS_NEXT_STEPS,
    });
    expect(git(dest, w.gitHome, ["rev-parse", "HEAD"]).trim()).toBe(nextSha);

    const same = await pullSettings(
      dest,
      "desk",
      new AbortController().signal,
      connectTo((req, sig) => handle(req, peer, sig)),
    );
    expect(same.changed).toBe(false);
    expect(same.after).toBe(nextSha);
  } finally {
    w.cleanup();
  }
});

test("settings pull refuses dirty folder, split history, and device with sharing off", async () => {
  const w = makeWorld();
  try {
    w.enableSettings(null);
    const handle = answerSettingsBundle(w.deskDevice);
    const peer = {
      nodeId: "laptop",
      role: "worker" as const,
      publicKey: w.untrusted.publicKey,
    };
    const dest = join(w.work, "pulled-refuse");
    await expect(
      pullSettings(
        dest,
        "desk",
        new AbortController().signal,
        connectTo((req, sig) => handle(req, peer, sig)),
      ),
    ).rejects.toThrow(/turned off/);
    expect(existsSync(dest)).toBe(false);

    w.enableSettings();
    await pullSettings(
      dest,
      "desk",
      new AbortController().signal,
      connectTo((req, sig) => handle(req, peer, sig)),
    );
    writeText(join(dest, "local.txt"), "dirty\n");
    await expect(
      pullSettings(
        dest,
        "desk",
        new AbortController().signal,
        connectTo((req, sig) => handle(req, peer, sig)),
      ),
    ).rejects.toThrow(/uncommitted changes/);
    rmSync(join(dest, "local.txt"));

    git(dest, w.gitHome, ["config", "user.name", "Laptop"]);
    git(dest, w.gitHome, ["config", "user.email", "laptop@example.test"]);
    git(dest, w.gitHome, ["config", "commit.gpgsign", "false"]);
    writeText(join(dest, "laptop.txt"), "local\n");
    git(dest, w.gitHome, ["add", "laptop.txt"]);
    git(dest, w.gitHome, ["commit", "-m", "laptop commit"]);
    const laptopHead = git(dest, w.gitHome, ["rev-parse", "HEAD"]).trim();

    writeText(join(w.deskRepo, "desk.txt"), "remote\n");
    git(w.deskRepo, w.gitHome, ["add", "desk.txt"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "desk commit"]);

    await expect(
      pullSettings(
        dest,
        "desk",
        new AbortController().signal,
        connectTo((req, sig) => handle(req, peer, sig)),
      ),
    ).rejects.toThrow(/split from this device/);
    expect(git(dest, w.gitHome, ["rev-parse", "HEAD"]).trim()).toBe(laptopHead);
  } finally {
    w.cleanup();
  }
});

test("settings pull refuses broken bundle, unexpected commit, oversized bundle, and unsafe or secret content", async () => {
  const w = makeWorld();
  try {
    const dest = join(w.work, "pulled-bad");
    const broken = Buffer.from("# v2 git bundle\n\nnot-a-pack");
    await expect(
      pullSettings(
        dest,
        "desk",
        new AbortController().signal,
        serveRawBundle(w.seedSha, "refs/heads/main", broken),
      ),
    ).rejects.toThrow(/invalid/);
    expect(existsSync(dest)).toBe(false);

    const good = makeRawBundle(w.deskRepo, w.gitHome, join(w.work, "g.b"), [
      "refs/heads/main",
    ]);
    const wrongCommit = "a".repeat(40);
    await expect(
      pullSettings(
        dest,
        "desk",
        new AbortController().signal,
        serveRawBundle(wrongCommit, "refs/heads/main", good),
      ),
    ).rejects.toThrow(/offered commit/);
    expect(existsSync(dest)).toBe(false);

    await expect(
      pullSettings(
        dest,
        "desk",
        new AbortController().signal,
        connectTo(() =>
          Promise.resolve(
            frameReply(
              {
                commit: w.seedSha,
                branch: "refs/heads/main",
                digest: digest(Buffer.from("x")),
                size: SETTINGS_BUNDLE_BYTES + 1,
              },
              Buffer.from("x"),
            ),
          ),
        ),
      ),
    ).rejects.toThrow(/8 MiB bundle limit/);
    expect(existsSync(dest)).toBe(false);

    const attrRepo = join(w.work, "attr-repo");
    git(w.work, w.gitHome, ["clone", w.deskRepo, attrRepo]);
    git(attrRepo, w.gitHome, ["config", "user.name", "Hostile"]);
    git(attrRepo, w.gitHome, ["config", "user.email", "h@example.test"]);
    git(attrRepo, w.gitHome, ["config", "commit.gpgsign", "false"]);
    writeText(join(attrRepo, ".gitattributes"), "* filter=evil\n");
    git(attrRepo, w.gitHome, ["add", ".gitattributes"]);
    git(attrRepo, w.gitHome, ["commit", "-m", "attr"]);
    const attrSha = git(attrRepo, w.gitHome, ["rev-parse", "HEAD"]).trim();
    const attrBundle = makeRawBundle(attrRepo, w.gitHome, join(w.work, "a.b"), [
      "refs/heads/main",
    ]);
    await expect(
      pullSettings(
        dest,
        "desk",
        new AbortController().signal,
        serveRawBundle(attrSha, "refs/heads/main", attrBundle),
      ),
    ).rejects.toThrow(/runs or follows/);
    expect(existsSync(dest)).toBe(false);

    const secretRepo = join(w.work, "secret-repo");
    git(w.work, w.gitHome, ["clone", w.deskRepo, secretRepo]);
    git(secretRepo, w.gitHome, ["config", "user.name", "Hostile"]);
    git(secretRepo, w.gitHome, ["config", "user.email", "h@example.test"]);
    git(secretRepo, w.gitHome, ["config", "commit.gpgsign", "false"]);
    writeText(join(secretRepo, "leak.txt"), `${FAKE_TOKEN}\n`);
    git(secretRepo, w.gitHome, ["add", "leak.txt"]);
    git(secretRepo, w.gitHome, ["commit", "-m", "leak"]);
    const secretSha = git(secretRepo, w.gitHome, ["rev-parse", "HEAD"]).trim();
    const secretBundle = makeRawBundle(
      secretRepo,
      w.gitHome,
      join(w.work, "s.b"),
      ["refs/heads/main"],
    );
    await expect(
      pullSettings(
        dest,
        "desk",
        new AbortController().signal,
        serveRawBundle(secretSha, "refs/heads/main", secretBundle),
      ),
    ).rejects.toThrow(/Secret found/);
    expect(existsSync(dest)).toBe(false);
    expect(readdirSync(w.work).filter((n) => n.startsWith("run-"))).toEqual([]);
  } finally {
    w.cleanup();
  }
});

test("interrupted settings pull leaves the folder untouched and leaves no temp directory", async () => {
  const w = makeWorld();
  try {
    w.enableSettings();
    writeFileSync(join(w.deskRepo, "data.bin"), makeLargeBlob());
    git(w.deskRepo, w.gitHome, ["add", "data.bin"]);
    git(w.deskRepo, w.gitHome, ["commit", "-m", "large"]);
    const handle = answerSettingsBundle(w.deskDevice);
    const peer = {
      nodeId: "laptop",
      role: "worker" as const,
      publicKey: w.untrusted.publicKey,
    };
    const dest = join(w.work, "pulled-abort");
    const control = new AbortController();
    let calls = 0;
    await expect(
      pullSettings(
        dest,
        "desk",
        control.signal,
        connectTo(async (req, sig) => {
          calls++;
          const reply = await handle(req, peer, sig);
          if (calls === 1) control.abort(new Error("stopped"));
          return reply;
        }),
      ),
    ).rejects.toThrow(/stopped/);
    expect(calls).toBe(1);
    expect(existsSync(dest)).toBe(false);
    expect(readdirSync(w.work).filter((n) => n.startsWith("run-"))).toEqual([]);
  } finally {
    w.cleanup();
  }
});
