import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as processes from "../../../src/adapters/process/index.ts";
import { GIT_LOCATION_VARIABLES } from "../../../src/adapters/vcs-git/index.ts";
import {
  answerSettingsBundle,
  SETTINGS_BUNDLE_BYTES,
  SETTINGS_SCAN_BYTES,
  settingsPrefix,
} from "../../../src/assembly/agent-config/settings-carrier.ts";
import {
  decodeSettingsReply,
  fetchFromDevice,
  type SettingsReceiveResult,
} from "../../../src/assembly/agent-config/settings-receive.ts";
import { MESSAGE_BYTES } from "../../../src/assembly/artifact-transfer/format.ts";
import { writeMeshNodeConfig } from "../../../src/assembly/mesh-config.ts";
import { digest } from "../../../src/core/trust/index.ts";

setDefaultTimeout(60_000);

const FAKE_TOKEN = ["gh", "p_", "AbCdEfGhIjKlMnOpQrStUvWxYz", "012345"].join(
  "",
);
const BRANCH = "refs/heads/main";

function gitEnv(home: string, extraEnv?: Record<string, string>) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    ...extraEnv,
  };
  for (const key of Object.keys(env))
    if (GIT_LOCATION_VARIABLES.has(key.toUpperCase()))
      Reflect.deleteProperty(env, key);
  return env;
}

function runGit(
  cwd: string,
  home: string,
  args: readonly string[],
  extraEnv?: Record<string, string>,
  stdin?: Buffer,
): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: gitEnv(home, extraEnv),
    stdin,
    windowsHide: true,
  });
  if (result.exitCode !== 0)
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr.toString()}`,
    );
  return result.stdout.toString();
}

function catFileExists(cwd: string, home: string, oid: string): boolean {
  const result = Bun.spawnSync(["git", "cat-file", "-e", oid], {
    cwd,
    env: gitEnv(home),
    windowsHide: true,
  });
  return result.exitCode === 0;
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function frame(meta: object, body: Uint8Array = Buffer.alloc(0)): Buffer {
  return Buffer.concat([
    Buffer.from(`${settingsPrefix}${JSON.stringify(meta)}\n`),
    body,
  ]);
}

function makeRawBundle(
  repo: string,
  home: string,
  file: string,
  range: readonly string[],
): Buffer {
  runGit(repo, home, ["bundle", "create", file, ...range]);
  const bytes = readFileSync(file);
  rmSync(file, { force: true });
  return bytes;
}

function makeBundleWithExtraObjects(
  repo: string,
  home: string,
  prereq: string,
  head: string,
  branch: string,
  oids: readonly string[],
): Buffer {
  const result = Bun.spawnSync(["git", "pack-objects", "--stdout"], {
    cwd: repo,
    env: gitEnv(home),
    stdin: Buffer.from(`${oids.join("\n")}\n`),
    windowsHide: true,
  });
  if (result.exitCode !== 0)
    throw new Error(`git pack-objects failed: ${result.stderr.toString()}`);
  const header = Buffer.from(
    `# v2 git bundle\n-${prereq} base\n${head} ${branch}\n\n`,
    "latin1",
  );
  return Buffer.concat([header, result.stdout]);
}

function serveBundle(
  commit: string,
  branch: string,
  body: Buffer,
  chunkSize = MESSAGE_BYTES - 1024,
) {
  const sum = digest(body);
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    exchange: (request: Uint8Array): Promise<Uint8Array> => {
      calls++;
      const parts = Buffer.from(request)
        .toString("utf8")
        .slice(settingsPrefix.length)
        .split(" ");
      const off = Number(parts[1]);
      return Promise.resolve(
        frame(
          { commit, branch, digest: sum, size: body.length },
          body.subarray(off, off + chunkSize),
        ),
      );
    },
  };
}

function repoSnapshot(repo: string, home: string) {
  const refs = runGit(repo, home, ["show-ref"]);
  const head = runGit(repo, home, ["symbolic-ref", "-q", "HEAD"]).trim();
  const objects = runGit(repo, home, [
    "cat-file",
    "--batch-all-objects",
    "--batch-check=%(objectname)",
  ])
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
  const packDir = join(repo, ".git", "objects", "pack");
  const packs = existsSync(packDir) ? readdirSync(packDir).sort() : [];
  return { refs, objects, packs, head };
}

function tempRunDirs(): Set<string> {
  return new Set(
    readdirSync(tmpdir()).filter((name) => name.startsWith("run-")),
  );
}

function makeWorld() {
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-settings-receive-")),
  );
  const gitHome = join(work, "git-home");
  const sender = join(work, "sender");
  const receiver = join(work, "receiver");
  const bundleFile = join(work, "out.bundle");
  mkdirSync(gitHome);
  mkdirSync(sender);
  mkdirSync(receiver);
  const initRepo = (dir: string) => {
    runGit(dir, gitHome, ["init", "-b", "main"]);
    runGit(dir, gitHome, ["config", "user.name", "Test"]);
    runGit(dir, gitHome, ["config", "user.email", "test@example.test"]);
    runGit(dir, gitHome, ["config", "commit.gpgsign", "false"]);
  };
  initRepo(sender);
  writeText(join(sender, "instructions/behavior.md"), "Be direct.\n");
  runGit(sender, gitHome, ["add", "."]);
  runGit(sender, gitHome, ["commit", "-m", "seed"]);
  const seedSha = runGit(sender, gitHome, ["rev-parse", "HEAD"]).trim();
  const seedBundle = makeRawBundle(sender, gitHome, bundleFile, ["main"]);

  initRepo(receiver);
  writeFileSync(bundleFile, seedBundle);
  runGit(receiver, gitHome, ["bundle", "unbundle", bundleFile]);
  rmSync(bundleFile, { force: true });
  runGit(receiver, gitHome, ["update-ref", BRANCH, seedSha]);

  const commitFile = (
    path: string,
    contents: string | Buffer,
    message = "update",
    extraEnv?: Record<string, string>,
  ) => {
    const full = join(sender, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, contents);
    runGit(sender, gitHome, ["add", path]);
    runGit(sender, gitHome, ["commit", "-m", message], extraEnv);
    return runGit(sender, gitHome, ["rev-parse", "HEAD"]).trim();
  };

  const makeTree = (entryLine: string) =>
    runGit(
      sender,
      gitHome,
      ["mktree"],
      undefined,
      Buffer.from(`${entryLine}\n`),
    ).trim();

  const commitTree = (
    entryLine: string,
    parent = seedSha,
    message = "tree",
  ) => {
    const tree = makeTree(entryLine);
    const sha = runGit(sender, gitHome, [
      "commit-tree",
      tree,
      "-p",
      parent,
      "-m",
      message,
    ]).trim();
    runGit(sender, gitHome, ["update-ref", BRANCH, sha]);
    return sha;
  };

  const makeBlob = (text: string) =>
    runGit(
      sender,
      gitHome,
      ["hash-object", "-w", "--stdin"],
      undefined,
      Buffer.from(text),
    ).trim();

  const checkRefused = async (
    exchange: (req: Uint8Array, signal: AbortSignal) => Promise<Uint8Array>,
    opts: {
      have?: string;
      lastAccepted?: string;
      timeoutMs?: number;
      pattern: RegExp;
    },
  ): Promise<SettingsReceiveResult> => {
    const beforeRepo = repoSnapshot(receiver, gitHome);
    const beforeTemp = tempRunDirs();
    const result = await fetchFromDevice(
      { exchange },
      {
        repoDir: receiver,
        ...(opts.have === undefined ? {} : { have: opts.have }),
        ...(opts.lastAccepted === undefined
          ? {}
          : { lastAccepted: opts.lastAccepted }),
        ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(opts.pattern);
      expect(result.reason).not.toContain(FAKE_TOKEN);
    }
    expect(repoSnapshot(receiver, gitHome)).toEqual(beforeRepo);
    expect(tempRunDirs()).toEqual(beforeTemp);
    return result;
  };

  return {
    work,
    gitHome,
    sender,
    receiver,
    seedSha,
    bundleFile,
    commitFile,
    makeTree,
    commitTree,
    makeBlob,
    bundle: (range: readonly string[] = ["main", `^${seedSha}`]) =>
      makeRawBundle(sender, gitHome, bundleFile, range),
    checkRefused,
    cleanup: () => rmSync(work, { recursive: true, force: true }),
  };
}

test("accepts good single-piece and multi-piece transfers without moving branches", async () => {
  const w = makeWorld();
  try {
    const next = w.commitFile("instructions/note.md", "hello\n", "add note");
    const bundle = w.bundle();
    const beforeRefs = runGit(w.receiver, w.gitHome, ["show-ref"]);
    const beforeTemp = tempRunDirs();
    const server = serveBundle(next, BRANCH, bundle, 64);
    const result = await fetchFromDevice(server, {
      repoDir: w.receiver,
      have: w.seedSha,
      lastAccepted: w.seedSha,
    });
    expect(result).toEqual({
      ok: true,
      status: "accepted",
      commit: next,
      branch: BRANCH,
    });
    expect(server.calls).toBeGreaterThan(1);
    expect(runGit(w.receiver, w.gitHome, ["show-ref"])).toBe(beforeRefs);
    expect(runGit(w.receiver, w.gitHome, ["cat-file", "-t", next]).trim()).toBe(
      "commit",
    );
    expect(tempRunDirs()).toEqual(beforeTemp);
  } finally {
    w.cleanup();
  }
});

test("drops unreferenced secret blob and commit packed next to a clean commit", async () => {
  const w = makeWorld();
  try {
    const clean = w.commitFile("instructions/clean.md", "safe\n", "clean");
    const cleanObjects = runGit(w.sender, w.gitHome, [
      "rev-list",
      "--objects",
      "--no-object-names",
      clean,
      `^${w.seedSha}`,
    ])
      .split(/\r?\n/)
      .filter(Boolean);
    const secretBlob = w.makeBlob(`${FAKE_TOKEN}\n`);
    const secretTree = w.makeTree(`100644 blob ${secretBlob}\tsecret.txt`);
    const secretCommit = runGit(w.sender, w.gitHome, [
      "commit-tree",
      secretTree,
      "-p",
      w.seedSha,
      "-m",
      "unreferenced",
    ]).trim();
    const evilBundle = makeBundleWithExtraObjects(
      w.sender,
      w.gitHome,
      w.seedSha,
      clean,
      BRANCH,
      [...cleanObjects, secretBlob, secretTree, secretCommit],
    );
    const beforeRefs = runGit(w.receiver, w.gitHome, ["show-ref"]);
    const result = await fetchFromDevice(
      serveBundle(clean, BRANCH, evilBundle),
      {
        repoDir: w.receiver,
        have: w.seedSha,
        lastAccepted: w.seedSha,
      },
    );
    expect(result).toEqual({
      ok: true,
      status: "accepted",
      commit: clean,
      branch: BRANCH,
    });
    expect(catFileExists(w.receiver, w.gitHome, clean)).toBe(true);
    expect(catFileExists(w.receiver, w.gitHome, secretBlob)).toBe(false);
    expect(catFileExists(w.receiver, w.gitHome, secretTree)).toBe(false);
    expect(catFileExists(w.receiver, w.gitHome, secretCommit)).toBe(false);
    expect(runGit(w.receiver, w.gitHome, ["show-ref"])).toBe(beforeRefs);
  } finally {
    w.cleanup();
  }
});

test("accepts unchanged reply and round-trips through answerSettingsBundle", async () => {
  const w = makeWorld();
  try {
    const deviceRoot = join(w.work, "device");
    const peerKey = generateKeyPairSync("ed25519");
    writeMeshNodeConfig(deviceRoot, {
      v: 1,
      enabled: true,
      nodeId: "desk",
      role: "hub",
      settings: w.sender,
      peers: [
        {
          nodeId: "laptop",
          role: "worker",
          publicKeyPem: peerKey.publicKey
            .export({ format: "pem", type: "spki" })
            .toString(),
        },
      ],
    });
    const handler = answerSettingsBundle(deviceRoot);
    const peer = {
      nodeId: "laptop",
      role: "worker" as const,
      publicKey: peerKey.publicKey,
    };
    const same = await fetchFromDevice(
      { exchange: (req, sig) => Promise.resolve(handler(req, peer, sig)) },
      { repoDir: w.receiver, have: w.seedSha, lastAccepted: w.seedSha },
    );
    expect(same).toEqual({
      ok: true,
      status: "unchanged",
      commit: w.seedSha,
      branch: BRANCH,
    });

    const next = w.commitFile("instructions/shared.md", "updated\n");
    const beforeRefs = runGit(w.receiver, w.gitHome, ["show-ref"]);
    const pulled = await fetchFromDevice(
      { exchange: (req, sig) => Promise.resolve(handler(req, peer, sig)) },
      { repoDir: w.receiver, have: w.seedSha, lastAccepted: w.seedSha },
    );
    expect(pulled).toEqual({
      ok: true,
      status: "accepted",
      commit: next,
      branch: BRANCH,
    });
    expect(runGit(w.receiver, w.gitHome, ["show-ref"])).toBe(beforeRefs);
  } finally {
    w.cleanup();
  }
});

test("refuses secrets in blobs, older commits, commit messages, author, committer, paths, and branch names", async () => {
  const w = makeWorld();
  try {
    const blobLeak = w.commitFile("instructions/old.md", `${FAKE_TOKEN}\n`);
    const cleaned = w.commitFile("instructions/old.md", "clean\n");
    await w.checkRefused(serveBundle(cleaned, BRANCH, w.bundle()).exchange, {
      have: w.seedSha,
      lastAccepted: w.seedSha,
      pattern: /secret/i,
    });
    expect(blobLeak).not.toBe(cleaned);

    runGit(w.sender, w.gitHome, ["reset", "--hard", w.seedSha]);
    const msgLeak = w.commitFile("instructions/m.md", "ok\n", FAKE_TOKEN);
    await w.checkRefused(serveBundle(msgLeak, BRANCH, w.bundle()).exchange, {
      have: w.seedSha,
      lastAccepted: w.seedSha,
      pattern: /secret/i,
    });

    runGit(w.sender, w.gitHome, ["reset", "--hard", w.seedSha]);
    const authorLeak = w.commitFile("instructions/a.md", "ok\n", "ok", {
      GIT_AUTHOR_NAME: FAKE_TOKEN,
    });
    await w.checkRefused(serveBundle(authorLeak, BRANCH, w.bundle()).exchange, {
      have: w.seedSha,
      lastAccepted: w.seedSha,
      pattern: /secret/i,
    });

    runGit(w.sender, w.gitHome, ["reset", "--hard", w.seedSha]);
    const committerLeak = w.commitFile("instructions/c.md", "ok\n", "ok", {
      GIT_COMMITTER_NAME: FAKE_TOKEN,
    });
    await w.checkRefused(
      serveBundle(committerLeak, BRANCH, w.bundle()).exchange,
      {
        have: w.seedSha,
        lastAccepted: w.seedSha,
        pattern: /secret/i,
      },
    );

    runGit(w.sender, w.gitHome, ["reset", "--hard", w.seedSha]);
    const pathLeak = w.commitFile(`instructions/${FAKE_TOKEN}.md`, "ok\n");
    await w.checkRefused(serveBundle(pathLeak, BRANCH, w.bundle()).exchange, {
      have: w.seedSha,
      lastAccepted: w.seedSha,
      pattern: /secret/i,
    });

    runGit(w.sender, w.gitHome, ["reset", "--hard", w.seedSha]);
    const secretBranch = `refs/heads/${FAKE_TOKEN}`;
    const ok = w.commitFile("instructions/b.md", "ok\n");
    runGit(w.sender, w.gitHome, ["branch", "-f", FAKE_TOKEN, ok]);
    await w.checkRefused(
      serveBundle(ok, secretBranch, w.bundle([secretBranch, `^${w.seedSha}`]))
        .exchange,
      {
        have: w.seedSha,
        lastAccepted: w.seedSha,
        pattern: /secret/i,
      },
    );
  } finally {
    w.cleanup();
  }
});

test("refuses top-level and nested symlinks, submodules, Git control files, and strange tree names", async () => {
  const w = makeWorld();
  try {
    const targetBlob = w.makeBlob("target");
    const cases: string[] = [
      `120000 blob ${targetBlob}\tlink`,
      `160000 commit ${w.seedSha}\tsub`,
      `100644 blob ${targetBlob}\t.gitmodules`,
      `100644 blob ${targetBlob}\t.gitattributes`,
      `100644 blob ${targetBlob}\t.lfsconfig`,
      `100644 blob ${targetBlob}\t.GIT`,
      `100644 blob ${targetBlob}\t.git.`,
      `100644 blob ${targetBlob}\tnote `,
      `100644 blob ${targetBlob}\tnote.`,
      `100644 blob ${targetBlob}\ta:b`,
      `100644 blob ${targetBlob}\ta\x01b`,
      `040000 tree ${w.makeTree(`120000 blob ${targetBlob}\tlink`)}\tnested`,
      `040000 tree ${w.makeTree(`160000 commit ${w.seedSha}\tsub`)}\tnested`,
      `040000 tree ${w.makeTree(`100644 blob ${targetBlob}\t.GIT`)}\tnested`,
    ];
    for (const line of cases) {
      runGit(w.sender, w.gitHome, ["update-ref", BRANCH, w.seedSha]);
      const badSha = w.commitTree(line, w.seedSha);
      await w.checkRefused(serveBundle(badSha, BRANCH, w.bundle()).exchange, {
        have: w.seedSha,
        lastAccepted: w.seedSha,
        pattern: /runs or follows|failed verification|invalid/i,
      });
    }
  } finally {
    w.cleanup();
  }
});

test("refuses split history, wrong commit, wrong branch, and bundles with extra refs", async () => {
  const w = makeWorld();
  try {
    const orphan = runGit(w.sender, w.gitHome, [
      "commit-tree",
      runGit(w.sender, w.gitHome, ["rev-parse", "HEAD^{tree}"]).trim(),
      "-m",
      "orphan",
    ]).trim();
    runGit(w.sender, w.gitHome, ["update-ref", BRANCH, orphan]);
    await w.checkRefused(
      serveBundle(orphan, BRANCH, w.bundle(["main"])).exchange,
      {
        lastAccepted: w.seedSha,
        pattern: /split/i,
      },
    );

    runGit(w.sender, w.gitHome, ["update-ref", BRANCH, w.seedSha]);
    const next = w.commitFile("instructions/x.md", "ok\n");
    const inc = w.bundle();
    const fakeSha = next.startsWith("0")
      ? `1${next.slice(1)}`
      : `0${next.slice(1)}`;
    await w.checkRefused(serveBundle(fakeSha, BRANCH, inc).exchange, {
      have: w.seedSha,
      lastAccepted: w.seedSha,
      pattern: /does not match/i,
    });
    await w.checkRefused(serveBundle(next, "refs/heads/other", inc).exchange, {
      have: w.seedSha,
      lastAccepted: w.seedSha,
      pattern: /does not match/i,
    });

    runGit(w.sender, w.gitHome, ["branch", "extra", next]);
    const twoRefs = w.bundle(["main", "extra", `^${w.seedSha}`]);
    await w.checkRefused(serveBundle(next, BRANCH, twoRefs).exchange, {
      have: w.seedSha,
      lastAccepted: w.seedSha,
      pattern: /does not match/i,
    });

    runGit(w.sender, w.gitHome, ["tag", "v1", next]);
    const withTag = w.bundle(["main", "v1", `^${w.seedSha}`]);
    await w.checkRefused(serveBundle(next, BRANCH, withTag).exchange, {
      have: w.seedSha,
      lastAccepted: w.seedSha,
      pattern: /does not match/i,
    });

    await w.checkRefused(
      () =>
        Promise.resolve(frame({ same: true, commit: fakeSha, branch: BRANCH })),
      { have: w.seedSha, pattern: /does not match/i },
    );
    await w.checkRefused(
      () =>
        Promise.resolve(
          frame({ same: true, commit: w.seedSha, branch: BRANCH }),
        ),
      { pattern: /does not match/i },
    );
  } finally {
    w.cleanup();
  }
});

test("refuses oversized, endless, stalled, truncated, bad-timeout, and invalid replies", async () => {
  const w = makeWorld();
  try {
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, 2_147_483_648]) {
      await w.checkRefused(() => Promise.reject(new Error("should not call")), {
        have: w.seedSha,
        timeoutMs,
        pattern: /invalid commit identifier or timeout/i,
      });
    }

    const next = w.commitFile("instructions/y.md", "0123456789".repeat(20));
    const inc = w.bundle();
    const sum = digest(inc);

    await w.checkRefused(
      () => Promise.resolve(Buffer.alloc(MESSAGE_BYTES + 1)),
      { have: w.seedSha, pattern: /invalid/i },
    );
    await w.checkRefused(
      () =>
        Promise.resolve(
          frame(
            {
              commit: next,
              branch: BRANCH,
              digest: sum,
              size: SETTINGS_BUNDLE_BYTES + 1,
            },
            Buffer.from("x"),
          ),
        ),
      { have: w.seedSha, pattern: /invalid/i },
    );
    await w.checkRefused(
      () =>
        Promise.resolve(
          frame(
            { commit: next, branch: BRANCH, digest: sum, size: 10 },
            Buffer.alloc(11),
          ),
        ),
      { have: w.seedSha, pattern: /invalid/i },
    );
    await w.checkRefused(
      () =>
        Promise.resolve(
          frame(
            { commit: next, branch: BRANCH, digest: sum, size: 10 },
            Buffer.alloc(0),
          ),
        ),
      { have: w.seedSha, pattern: /invalid/i },
    );
    await w.checkRefused(serveBundle(next, BRANCH, inc, 1).exchange, {
      have: w.seedSha,
      pattern: /too many/i,
    });
    await w.checkRefused(() => new Promise<Uint8Array>(() => {}), {
      have: w.seedSha,
      timeoutMs: 80,
      pattern: /timed out/i,
    });

    const server = serveBundle(next, BRANCH, inc, 64);
    await w.checkRefused(
      (req) =>
        server.calls >= 1
          ? Promise.reject(new Error("cut"))
          : server.exchange(req),
      { have: w.seedSha, pattern: /stopped/i },
    );

    const tampered = Buffer.from(inc);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    await w.checkRefused(
      () =>
        Promise.resolve(
          frame(
            {
              commit: next,
              branch: BRANCH,
              digest: sum,
              size: tampered.length,
            },
            tampered,
          ),
        ),
      { have: w.seedSha, pattern: /digest/i },
    );

    let swap = 0;
    await w.checkRefused(
      () => {
        swap++;
        return Promise.resolve(
          frame(
            {
              commit: swap === 1 ? next : w.seedSha,
              branch: BRANCH,
              digest: sum,
              size: inc.length,
            },
            inc.subarray(0, 64),
          ),
        );
      },
      { have: w.seedSha, pattern: /changed/i },
    );

    await w.checkRefused(
      () =>
        Promise.resolve(
          frame(
            {
              commit: next,
              branch: BRANCH,
              digest: digest(Buffer.from("not a bundle")),
              size: 12,
            },
            Buffer.from("not a bundle"),
          ),
        ),
      { have: w.seedSha, pattern: /invalid/i },
    );

    const dup = Buffer.from(
      `${settingsPrefix}{"error":"off","error":"failed"}\n`,
    );
    expect(decodeSettingsReply(dup)).toBeUndefined();
    const extra = Buffer.from(
      `${settingsPrefix}${JSON.stringify({ same: true, commit: w.seedSha, branch: BRANCH, extra: 1 })}\n`,
    );
    expect(decodeSettingsReply(extra)).toBeUndefined();
    const errWithBody = frame({ error: "off" }, Buffer.from("junk"));
    expect(decodeSettingsReply(errWithBody)).toBeUndefined();
    const badUtf8 = Buffer.concat([
      Buffer.from(settingsPrefix),
      Buffer.from([0xff, 0xfe, 0x0a]),
    ]);
    expect(decodeSettingsReply(badUtf8)).toBeUndefined();
  } finally {
    w.cleanup();
  }
});

test("refuses received history over total uncompressed scan limit and accepts just under it", async () => {
  const w = makeWorld();
  try {
    const count = 16;
    const blobSize = Math.floor(SETTINGS_SCAN_BYTES / count) - 1024;
    const buf = Buffer.alloc(blobSize);
    const entries: string[] = [];
    for (let i = 0; i < count; i++) {
      buf[blobSize - 1] = i + 1;
      const oid = runGit(
        w.sender,
        w.gitHome,
        ["hash-object", "-w", "--stdin"],
        undefined,
        buf,
      ).trim();
      entries.push(`100644 blob ${oid}\tb${i}.bin`);
    }
    const extraBuf = Buffer.alloc(16 * 1024 + 1024);
    const extraOid = runGit(
      w.sender,
      w.gitHome,
      ["hash-object", "-w", "--stdin"],
      undefined,
      extraBuf,
    ).trim();
    const commitEntries = (lines: string[], message: string) => {
      const tree = runGit(
        w.sender,
        w.gitHome,
        ["mktree"],
        undefined,
        Buffer.from(`${lines.join("\n")}\n`),
      ).trim();
      const sha = runGit(w.sender, w.gitHome, [
        "commit-tree",
        tree,
        "-p",
        w.seedSha,
        "-m",
        message,
      ]).trim();
      runGit(w.sender, w.gitHome, ["update-ref", BRANCH, sha]);
      return sha;
    };

    const overSha = commitEntries(
      [...entries, `100644 blob ${extraOid}\textra.bin`],
      "over-scan-limit",
    );
    const overBundle = w.bundle();
    expect(overBundle.length).toBeLessThan(256 * 1024);
    await w.checkRefused(serveBundle(overSha, BRANCH, overBundle).exchange, {
      have: w.seedSha,
      lastAccepted: w.seedSha,
      pattern: /history scan/i,
    });

    const underSha = commitEntries(entries, "under-scan-limit");
    const underBundle = w.bundle();
    expect(underBundle.length).toBeLessThan(256 * 1024);
    const beforeRefs = runGit(w.receiver, w.gitHome, ["show-ref"]);
    const accepted = await fetchFromDevice(
      serveBundle(underSha, BRANCH, underBundle),
      {
        repoDir: w.receiver,
        have: w.seedSha,
        lastAccepted: w.seedSha,
      },
    );
    expect(accepted).toEqual({
      ok: true,
      status: "accepted",
      commit: underSha,
      branch: BRANCH,
    });
    expect(runGit(w.receiver, w.gitHome, ["show-ref"])).toBe(beforeRefs);
  } finally {
    w.cleanup();
  }
});

test("reports timeout or cancellation when git bundle unbundle is interrupted during import", async () => {
  const w = makeWorld();
  try {
    const next = w.commitFile("instructions/import.md", "hello\n", "import");
    const bundle = w.bundle();
    const create = processes.createProcessPort;
    const runCase = async (cancel: boolean) => {
      const controller = new AbortController();
      let intercepted = false;
      const beforeRepo = repoSnapshot(w.receiver, w.gitHome);
      const beforeTemp = tempRunDirs();
      const spy = spyOn(processes, "createProcessPort").mockImplementation(
        (options) => {
          const port = create(options);
          return {
            ...port,
            run(command, args, settings) {
              if (
                settings.cwd === w.receiver &&
                args.includes("bundle") &&
                args.includes("unbundle")
              ) {
                intercepted = true;
                if (cancel) controller.abort();
                return Promise.resolve({
                  exitCode: null,
                  signal: "SIGKILL",
                  stdout: "",
                  stderr: "",
                  timedOut: !cancel,
                  truncated: false,
                  durationMs: 0,
                });
              }
              return port.run(command, args, settings);
            },
          };
        },
      );
      try {
        const result = await fetchFromDevice(
          serveBundle(next, BRANCH, bundle),
          {
            repoDir: w.receiver,
            have: w.seedSha,
            lastAccepted: w.seedSha,
            signal: controller.signal,
          },
        );
        expect(intercepted).toBe(true);
        expect(result).toEqual({
          ok: false,
          reason: cancel
            ? "Settings transfer was cancelled."
            : "Timed out while receiving settings.",
        });
        expect(repoSnapshot(w.receiver, w.gitHome)).toEqual(beforeRepo);
        expect(tempRunDirs()).toEqual(beforeTemp);
      } finally {
        spy.mockRestore();
      }
    };
    await runCase(false);
    await runCase(true);
  } finally {
    w.cleanup();
  }
});
