import { lstatSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as io from "../../adapters/fs/durable-io.ts";
import { nodeConfigFiles } from "../../adapters/fs/index.ts";
import { parseJsonWithUniqueNames } from "../../contract/json-unique-names.ts";
import * as sec from "../../contract/secrets.ts";
import { digest, refuse } from "../../core/trust/index.ts";
import { requireAgentConfig } from "../../registration.ts";
import type { DeviceConnection } from "../artifact-transfer/connect.ts";
import { MESSAGE_BYTES } from "../artifact-transfer/format.ts";
import {
  COMMIT_SHA,
  completedHead,
  gitRunner,
  isAncestor,
  probeGit,
  probeHead,
  runMutation,
  type GitRunner,
} from "./git-sync.ts";
import {
  createBatchParser,
  encodeSettingsRequest,
  HARDENED,
  parseTreeNames,
  SETTINGS_BUNDLE_BYTES,
  settingsLocation,
  settingsPrefix,
  signedCommitBodyLines,
  stripBundleComments,
} from "./settings-carrier.ts";

export const SETTINGS_NEXT_STEPS =
  "Run forge setup check, forge setup trust, and forge setup apply.";
const SAFE = [
  ...HARDENED,
  "-c",
  "core.symlinks=false",
  "-c",
  "transfer.fsckObjects=true",
  "-c",
  "fetch.fsckObjects=true",
];
const FILTER_RE = /^filter\.[\w.-]+\.(clean|smudge|process|required)$/;
const MSG = {
  invalid: "Received settings bundle is invalid.",
  verify: "Received settings bundle failed verification.",
  mismatch: "Received settings bundle does not match the offered commit.",
  secret: "Secret found in the received settings history.",
  unsafe: "Received settings contain content that Git runs or follows.",
  changed:
    "The settings folder changed while pulling. Nothing was changed. Run it again.",
  split:
    "Settings history has split from this device, so nothing was changed; review the other device's changes or pull into a new folder.",
};
export const SETTINGS_ERRORS: Readonly<Record<string, string>> = {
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

function decodeReply(bytes: Uint8Array) {
  if (bytes.length > MESSAGE_BYTES) return;
  const end = Buffer.from(bytes.subarray(0, 1024)).indexOf(10);
  const line =
    end < 0 ? "" : Buffer.from(bytes.subarray(0, end)).toString("utf8");
  if (!line.startsWith(settingsPrefix)) return;
  let raw: unknown;
  try {
    raw = parseJsonWithUniqueNames(line.slice(settingsPrefix.length));
  } catch {
    return;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const v = raw as Record<string, unknown>;
  const piece = bytes.subarray(end + 1);
  if (typeof v.error === "string") {
    if (!Object.hasOwn(SETTINGS_ERRORS, v.error)) return;
    const files = Array.isArray(v.files)
      ? v.files
          .filter((x): x is string => typeof x === "string")
          .slice(0, 10)
          .map(sec.redactPathSecrets)
      : [];
    return { error: v.error, files };
  }
  if (
    typeof v.commit !== "string" ||
    !COMMIT_SHA.test(v.commit) ||
    typeof v.branch !== "string" ||
    !/^refs\/heads\/[^\0\r\n ]+$/.test(v.branch)
  )
    return;
  if (v.same === true)
    return piece.length
      ? undefined
      : { same: true as const, commit: v.commit, branch: v.branch };
  if (
    typeof v.digest !== "string" ||
    !/^sha256:[0-9a-f]{64}$/.test(v.digest) ||
    typeof v.size !== "number" ||
    !Number.isSafeInteger(v.size) ||
    v.size <= 0 ||
    !piece.length
  )
    return;
  return {
    commit: v.commit,
    branch: v.branch,
    digest: v.digest,
    size: v.size,
    piece,
  };
}

export async function fetchSettingsBundle(
  exchange: (req: Uint8Array, signal: AbortSignal) => Promise<Uint8Array>,
  have: string | undefined,
  signal: AbortSignal,
): Promise<
  | { readonly kind: "same"; readonly commit: string; readonly branch: string }
  | {
      readonly kind: "bundle";
      readonly commit: string;
      readonly branch: string;
      readonly body: Buffer;
    }
> {
  let [offset, size] = [0, 0];
  let [commit, branch, sum]: (string | undefined)[] = [];
  const pieces: Uint8Array[] = [];
  for (;;) {
    signal.throwIfAborted();
    const raw: Uint8Array = await exchange(
      encodeSettingsRequest(have, offset, commit, sum),
      signal,
    ).catch(() => {
      signal.throwIfAborted();
      refuse("UNAVAILABLE", "Connection lost.");
    });
    const r = decodeReply(raw);
    if (!r) refuse("VERIFY_FAILED", "Invalid settings reply.");
    if ("error" in r) {
      const files = r.files ?? [];
      refuse(
        r.error === "too-large" ? "LIMIT_EXCEEDED" : "UNAVAILABLE",
        SETTINGS_ERRORS[r.error]! +
          (files.length ? `: ${files.join(", ")}` : ""),
      );
    }
    if ("same" in r) {
      if (!have || r.commit !== have)
        refuse("VERIFY_FAILED", "Invalid settings reply.");
      return { kind: "same" as const, commit: r.commit, branch: r.branch };
    }
    if (r.size > SETTINGS_BUNDLE_BYTES)
      refuse("LIMIT_EXCEEDED", SETTINGS_ERRORS["too-large"]!);
    if (!offset) ({ commit, branch, digest: sum, size } = r);
    else if (
      r.commit !== commit ||
      r.branch !== branch ||
      r.digest !== sum ||
      r.size !== size
    )
      refuse("VERIFY_FAILED", SETTINGS_ERRORS.changed!);
    if (offset + r.piece.length > size) refuse("VERIFY_FAILED", MSG.invalid);
    pieces.push(r.piece);
    offset += r.piece.length;
    if (offset < size) continue;
    const body = Buffer.concat(pieces);
    if (body.length !== size || digest(body) !== sum)
      refuse(
        "VERIFY_FAILED",
        "Received settings bundle digest does not match.",
      );
    return { kind: "bundle" as const, commit: commit, branch: branch, body };
  }
}

const ok = async (
  git: GitRunner,
  opts: readonly string[],
  args: readonly string[],
  msg: string,
  code: "VERIFY_FAILED" | "UNAVAILABLE" | "INPUT_CONFLICT" = "VERIFY_FAILED",
) => {
  const r = await git.run(args[0]!, [...opts, ...args]);
  if (r.timedOut || r.truncated || r.exitCode !== 0) refuse(code, msg);
  return r.stdout;
};

async function safeLocalOpts(base: GitRunner) {
  const f = await base
    .run("filters", [
      "config",
      "--null",
      "--name-only",
      "--get-regexp",
      "^filter\\..*\\.(clean|smudge|process|required)$",
    ])
    .catch(() => undefined);
  if (!f || f.timedOut || f.truncated || ![0, 1].includes(f.exitCode ?? -1))
    refuse("UNAVAILABLE", "Could not read Git filter settings.");
  const opts = [...SAFE];
  for (const k of f.stdout.split("\0").filter(Boolean)) {
    if (!FILTER_RE.test(k))
      refuse("UNAVAILABLE", "Could not read Git filter settings.");
    opts.push("-c", k + (k.endsWith(".required") ? "=false" : "="));
  }
  return opts;
}

async function scanReceived(
  dir: string,
  signal: AbortSignal,
  range: readonly string[],
  head: string,
) {
  const stop = new AbortController();
  const chunks: Buffer[] = [];
  let [len, over] = [0, false];
  const l = await gitRunner(
    dir,
    30_000,
    AbortSignal.any([signal, stop.signal]),
    true,
  )
    .run("rev-list", [...SAFE, "rev-list", ...range], undefined, {
      push: (s, c) => {
        if (s !== "stdout" || over) return;
        if ((len += c.byteLength) > SETTINGS_BUNDLE_BYTES) {
          over = true;
          chunks.length = 0;
          stop.abort();
        } else chunks.push(Buffer.from(c));
      },
    })
    .catch(() => ({ exitCode: null }));
  if (over) refuse("LIMIT_EXCEEDED", SETTINGS_ERRORS["too-large"]!);
  const commits = Buffer.concat(chunks).toString().trimEnd().split("\n");
  if (
    l.exitCode !== 0 ||
    commits[0] !== head ||
    commits.some((id) => !COMMIT_SHA.test(id))
  )
    refuse("VERIFY_FAILED", MSG.verify);
  let reason: "unsafe" | "secret" | "too-large" | undefined;
  let entries = 0;
  const halt = (why: "unsafe" | "secret" | "too-large") => (
    (reason = why),
    false
  );
  const runBatch = async (
    type: "commit" | "tree" | "blob",
    ids: string[],
    visit: (oid: string, body: Buffer) => boolean,
  ) => {
    for (let i = 0; i < ids.length; i += 4096) {
      const oids = ids.slice(i, i + 4096);
      const parser = createBatchParser(oids, type, visit);
      const input = ["info", "contents"]
        .map((c) => oids.map((id) => `${c} ${id}\n`).join(""))
        .join("");
      const ac = new AbortController();
      const r = await gitRunner(
        dir,
        30_000,
        AbortSignal.any([signal, ac.signal]),
        true,
      )
        .run("cat-file", [...SAFE, "cat-file", "--batch-command"], input, {
          push: (s, c) =>
            void (s === "stdout" && !parser.push(c) && ac.abort()),
        })
        .catch(() => undefined);
      if (!r || r.timedOut || r.exitCode !== 0 || !parser.done()) {
        const why = reason ?? parser.error();
        if (why === "too-large")
          refuse("LIMIT_EXCEEDED", SETTINGS_ERRORS["too-large"]!);
        refuse(
          "VERIFY_FAILED",
          why === "unsafe"
            ? MSG.unsafe
            : why === "secret"
              ? MSG.secret
              : MSG.verify,
        );
      }
    }
  };
  const { PIN_PATH, scanFileBytes } = requireAgentConfig();
  const blobs = new Map<string, string>();
  const visited = new Set<string>();
  let pending = new Map<string, string[]>();
  const enqueue = (oid: string, path: string) => {
    const key = `${oid}:${path}`;
    if (visited.has(key)) return true;
    if (visited.size >= 100_000) return halt("too-large");
    visited.add(key);
    pending.set(oid, [...(pending.get(oid) ?? []), path]);
    return true;
  };
  await runBatch("commit", commits, (oid, body) => {
    const rand = !body.includes(0);
    const parts = body.toString().replaceAll("\0", "").split("\n");
    const skip = rand ? signedCommitBodyLines(parts) : undefined;
    if (parts.some((t, i) => sec.secretShape(t, rand && !skip?.has(i))))
      return halt("secret");
    const tree = body.toString("latin1", 5, 5 + oid.length);
    return (
      body.toString("latin1", 0, 5) === "tree " &&
      body[5 + oid.length] === 10 &&
      COMMIT_SHA.test(tree) &&
      enqueue(tree, "")
    );
  });
  while (pending.size) {
    const level = pending;
    pending = new Map();
    await runBatch("tree", [...level.keys()], (oid, body) =>
      parseTreeNames(body, oid.length / 2, (mode, name, id) => {
        if (
          /^(120000|160000)$/.test(mode) ||
          !name ||
          /^\.{1,2}$|[\\/\0]/.test(name) ||
          /^\.git(?:modules|attributes|[ .]*)$/.test(name.toLowerCase())
        )
          return halt("unsafe");
        for (const folder of level.get(oid)!) {
          if (++entries > 2_097_152) return halt("too-large");
          const path = folder + name;
          if (sec.secretShape(path) || sec.secretShape(name))
            return halt("secret");
          if (mode === "40000" && !enqueue(id, path + "/")) return false;
          else if (
            mode !== "40000" &&
            (!blobs.has(id) ||
              (path !== PIN_PATH && blobs.get(id) === PIN_PATH))
          )
            blobs.set(id, path);
        }
        return true;
      }),
    );
  }
  await runBatch("blob", [...blobs.keys()], (oid, body) =>
    scanFileBytes(
      blobs.get(oid)! === PIN_PATH ? PIN_PATH : `/${blobs.get(oid)!}`,
      body,
    ).length
      ? halt("secret")
      : true,
  );
}

const isDir = (p: string) => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};
const clean = async (git: GitRunner, opts: readonly string[]) => {
  if (
    (
      await ok(
        git,
        opts,
        ["status", "--porcelain=v1", "--untracked-files=normal"],
        "Could not check the settings folder status.",
        "UNAVAILABLE",
      )
    ).trim()
  )
    refuse(
      "INPUT_CONFLICT",
      "The settings folder has uncommitted changes. Commit or stash them before pulling.",
    );
};

export async function pullSettings(
  targetPath: string,
  device: string,
  parent: AbortSignal,
  connect: DeviceConnection,
): Promise<{
  readonly before: string | null;
  readonly after: string;
  readonly changed: boolean;
  readonly commit: string;
  readonly branch: string;
  readonly next: string;
}> {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(300_000)]);
  const targetDir = resolve(targetPath);
  const done = (
    before: string | null,
    commit: string,
    branch: string,
    changed: boolean,
  ) => ({
    before,
    after: commit,
    changed,
    commit,
    branch,
    next: SETTINGS_NEXT_STEPS,
  });
  let exists = true;
  let empty: boolean;
  try {
    if (!lstatSync(targetDir).isDirectory())
      refuse("INPUT_INVALID", "Choose a folder for the settings repository.");
    empty = readdirSync(targetDir).length === 0;
  } catch (e) {
    if (io.errorCode(e) !== "ENOENT") throw e;
    if (!isDir(dirname(targetDir)))
      refuse("INPUT_INVALID", "The parent folder does not exist.");
    [exists, empty] = [false, true];
  }
  const isNew = !exists || empty;
  let before: string | null = null;
  if (!isNew) {
    const base = gitRunner(targetDir, 30_000, signal, true);
    const loc = await settingsLocation(base);
    if (loc === "nested")
      refuse(
        "INPUT_INVALID",
        "The settings folder is part of a larger Git repository. Make it its own Git repository.",
      );
    if (loc !== "root")
      refuse(
        "INPUT_INVALID",
        "Choose an empty folder or the root of a Git working tree.",
      );
    await clean(base, await safeLocalOpts(base));
    const head = await probeHead(probeGit(targetDir));
    if (!head.known)
      refuse("UNAVAILABLE", "Could not read HEAD in the settings folder.");
    before = head.sha;
  }
  const fetched = await connect(device, signal, (ch) =>
    fetchSettingsBundle(
      (req, s) => ch.exchange(req, s),
      before ?? undefined,
      signal,
    ),
  );
  if (fetched.kind === "same")
    return done(before, fetched.commit, fetched.branch, false);
  if (sec.secretShape(fetched.branch)) refuse("VERIFY_FAILED", MSG.secret);
  const stripped = stripBundleComments(fetched.body);
  if (!stripped || stripped.length > SETTINGS_BUNDLE_BYTES)
    refuse("VERIFY_FAILED", MSG.invalid);
  const temp = io.createPrivateRunDirectory(
    isNew ? dirname(targetDir) : tmpdir(),
  );
  try {
    nodeConfigFiles(temp, { strict: true }).write("b", stripped, undefined);
    const [bundle, q] = [join(temp, "b"), join(temp, "q.git")];
    io.createPrivateDirectory(q);
    const qGit = gitRunner(q, 30_000, signal, true);
    await ok(
      qGit,
      SAFE,
      ["init", "--bare", "--template="],
      "Could not prepare a temporary repository.",
      "UNAVAILABLE",
    );
    if (
      (
        await ok(
          qGit,
          SAFE,
          ["check-ref-format", "--normalize", fetched.branch],
          MSG.mismatch,
        )
      ).trim() !== fetched.branch
    )
      refuse("VERIFY_FAILED", MSG.mismatch);
    if (before !== null) {
      const obj = resolve(
        targetDir,
        (
          await ok(
            gitRunner(targetDir, 30_000, signal, true),
            SAFE,
            ["rev-parse", "--git-path", "objects"],
            "Could not read the settings repository.",
            "UNAVAILABLE",
          )
        ).trim(),
      ).replaceAll("\\", "/");
      io.writePrivateTextIfAbsent(
        join(q, "objects", "info", "alternates"),
        `${obj}\n`,
      );
    }
    const want = `${fetched.commit} ${fetched.branch}`;
    if (
      (
        await ok(qGit, SAFE, ["bundle", "list-heads", bundle], MSG.invalid)
      ).trim() !== want
    )
      refuse("VERIFY_FAILED", MSG.mismatch);
    await ok(qGit, SAFE, ["bundle", "verify", bundle], MSG.invalid);
    if (
      (
        await ok(qGit, SAFE, ["bundle", "unbundle", bundle], MSG.invalid)
      ).trim() !== want
    )
      refuse("VERIFY_FAILED", MSG.mismatch);
    await ok(
      qGit,
      SAFE,
      ["fsck", "--strict", "--no-dangling", "--no-progress"],
      MSG.verify,
    );
    if (before !== null) {
      if (fetched.commit === before)
        return done(before, before, fetched.branch, false);
      if (!(await isAncestor(qGit, before, fetched.commit)))
        refuse("INPUT_CONFLICT", MSG.split);
    }
    await scanReceived(
      q,
      signal,
      [fetched.commit, ...(before ? [`^${before}`] : [])],
      fetched.commit,
    );
    signal.throwIfAborted();
    if (!isNew) {
      const base = gitRunner(targetDir, 30_000, signal, true);
      const safe = await safeLocalOpts(base);
      await clean(base, safe);
      const cur = await probeHead(probeGit(targetDir));
      if (!cur.known || cur.sha !== before)
        refuse("INPUT_CONFLICT", MSG.changed);
      await ok(base, safe, ["bundle", "unbundle", bundle], MSG.invalid);
      if (before === null) {
        await ok(
          base,
          safe,
          ["read-tree", "-m", "-u", fetched.commit],
          "Could not fast-forward the settings folder because a local file is in the way or the history split.",
          "INPUT_CONFLICT",
        );
        await ok(
          base,
          safe,
          ["update-ref", "HEAD", fetched.commit],
          "Could not update HEAD in the settings folder.",
          "UNAVAILABLE",
        );
      } else {
        const settle = {
          step: "merge --ff-only",
          before,
          moved: "changed" as const,
          expected: { sha: fetched.commit },
        };
        const m = await runMutation(base, probeGit(targetDir), {
          ...settle,
          args: [
            ...safe,
            "merge",
            "--ff-only",
            "--no-overwrite-ignore",
            fetched.commit,
          ],
          signal,
        });
        if (m.exitCode !== 0)
          refuse(
            "INPUT_CONFLICT",
            "Could not fast-forward the settings folder because a local file is in the way or the history split.",
          );
        await completedHead(probeGit(targetDir), settle);
      }
      return done(before, fetched.commit, fetched.branch, true);
    }
    const stage = join(temp, "repo");
    io.createPrivateDirectory(stage);
    const sGit = gitRunner(stage, 30_000, signal, true);
    await ok(
      sGit,
      SAFE,
      ["init", "--template=", "-b", fetched.branch.slice("refs/heads/".length)],
      "Could not prepare the settings repository.",
      "UNAVAILABLE",
    );
    await ok(sGit, SAFE, ["bundle", "unbundle", bundle], MSG.invalid);
    await ok(
      sGit,
      SAFE,
      ["update-ref", fetched.branch, fetched.commit],
      "Could not set the settings branch.",
      "UNAVAILABLE",
    );
    await ok(
      sGit,
      SAFE,
      ["read-tree", "-m", "-u", fetched.commit],
      "Could not check out the settings files.",
      "UNAVAILABLE",
    );
    const staged = await probeHead(probeGit(stage));
    if (!staged.known || staged.sha !== fetched.commit)
      refuse("VERIFY_FAILED", MSG.verify);
    signal.throwIfAborted();
    if (!exists || process.platform !== "win32") {
      renameSync(stage, targetDir);
      io.syncParentDirectory(targetDir);
    } else {
      if (readdirSync(targetDir).length > 0)
        refuse("INPUT_CONFLICT", MSG.changed);
      const moved: string[] = [];
      try {
        for (const e of readdirSync(stage)) {
          signal.throwIfAborted();
          const dest = join(targetDir, e);
          renameSync(join(stage, e), dest);
          moved.push(dest);
        }
      } catch (err) {
        for (const d of moved) rmSync(d, { recursive: true, force: true });
        throw err;
      }
    }
    return done(before, fetched.commit, fetched.branch, true);
  } finally {
    io.removePrivateTreeNow(temp);
  }
}
