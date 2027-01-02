import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as io from "../../adapters/fs/durable-io.ts";
import { entryKind, nodeConfigFiles } from "../../adapters/fs/index.ts";
import { parseJsonWithUniqueNames } from "../../contract/json-unique-names.ts";
import * as sec from "../../contract/secrets.ts";
import { digest } from "../../core/trust/index.ts";
import { MESSAGE_BYTES } from "../artifact-transfer/format.ts";
import type { MeshExchangeChannel } from "../mesh-exchange.ts";
import { COMMIT_SHA, gitRunner, type GitRunner } from "./git-sync.ts";
import {
  encodeSettingsRequest,
  HARDENED,
  localFilterOptions,
  scanHistory,
  SETTINGS_BUNDLE_BYTES,
  settingsPrefix,
  stripBundleComments,
} from "./settings-carrier.ts";

const SAFE = [
  ...HARDENED,
  "-c",
  "core.symlinks=false",
  "-c",
  "transfer.fsckObjects=true",
  "-c",
  "fetch.fsckObjects=true",
];
const BRANCH_REF = /^refs\/heads\/[^\0\r\n ]+$/;
const SHA256 = /^sha256:[0-9a-f]{64}$/;
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const MISMATCH = "Received settings bundle does not match the offered commit.";
const INVALID = "Received settings reply or bundle is invalid.";
const SECRET = "Secret found in the received settings history.";
const VERIFY = "Received settings bundle failed verification.";
const REPO = "Could not read or update the local settings repository.";
const SPLIT = "Settings history has split from the last accepted commit.";
const BIG = "Settings exceed the history scan or 8 MiB bundle limit.";
const TIMEOUT = "Timed out while receiving settings.";

export const SETTINGS_ERRORS: Readonly<Record<string, string>> = {
  off: "Settings sharing is turned off on that device.",
  invalid: "Invalid settings request.",
  "not-full": "The settings folder on that device is not a full Git clone.",
  detached: "The settings folder on that device is not on a committed branch.",
  "too-large": BIG,
  secret: "Secret found in the settings history to be sent.",
  changed: "The settings branch changed during the transfer.",
  failed: "Could not prepare the settings bundle on that device.",
};

const SCAN_ERRORS: Readonly<Record<string, string>> = {
  secret: SECRET,
  unsafe: "Received settings contain content that Git runs or follows.",
  "too-large": BIG,
};

export interface SettingsReceiveOptions {
  readonly repoDir: string;
  readonly have?: string | undefined;
  readonly lastAccepted?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

export type SettingsReceiveResult =
  | {
      ok: true;
      status: "accepted" | "unchanged";
      commit: string;
      branch: string;
    }
  | { ok: false; reason: string };

type Reply =
  | { error: string; files: string[] }
  | { same: true; commit: string; branch: string }
  | {
      commit: string;
      branch: string;
      digest: string;
      size: number;
      piece: Uint8Array;
    };

class Reject extends Error {}
const oneLine = (s: string) => s.replaceAll("\r\n", "\n").replace(/\n$/, "");
const hasKeys = (
  o: Record<string, unknown>,
  req: string[],
  opt: string[] = [],
) =>
  req.every((k) => Object.hasOwn(o, k)) &&
  Object.keys(o).every((k) => req.includes(k) || opt.includes(k));
const abortedMsg = (d: AbortSignal) =>
  d.aborted ? TIMEOUT : "Settings transfer was cancelled.";

export function decodeSettingsReply(bytes: Uint8Array): Reply | undefined {
  if (bytes.length > MESSAGE_BYTES) return undefined;
  const end = Buffer.from(
    bytes.subarray(0, Math.min(bytes.length, 1024)),
  ).indexOf(10);
  if (end < 0) return undefined;
  let parsed: unknown;
  try {
    const line = UTF8.decode(bytes.subarray(0, end));
    if (!line.startsWith(settingsPrefix)) return undefined;
    parsed = parseJsonWithUniqueNames(line.slice(settingsPrefix.length));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return undefined;
  const v = parsed as Record<string, unknown>;
  const piece = bytes.subarray(end + 1);
  if (typeof v.error === "string") {
    if (
      !hasKeys(v, ["error"], ["files"]) ||
      !Object.hasOwn(SETTINGS_ERRORS, v.error) ||
      piece.length
    )
      return undefined;
    if (v.files === undefined) return { error: v.error, files: [] };
    if (
      !Array.isArray(v.files) ||
      v.files.length > 10 ||
      !v.files.every((x) => typeof x === "string")
    )
      return undefined;
    return { error: v.error, files: v.files.map(sec.redactPathSecrets) };
  }
  const { commit, branch, digest: sum, size } = v;
  if (
    typeof commit !== "string" ||
    !COMMIT_SHA.test(commit) ||
    typeof branch !== "string" ||
    !BRANCH_REF.test(branch)
  )
    return undefined;
  if (v.same === true)
    return hasKeys(v, ["commit", "branch", "same"]) && !piece.length
      ? { same: true, commit, branch }
      : undefined;
  if (
    !hasKeys(v, ["commit", "branch", "digest", "size"]) ||
    typeof sum !== "string" ||
    !SHA256.test(sum) ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > SETTINGS_BUNDLE_BYTES ||
    piece.length <= 0 ||
    piece.length > size
  )
    return undefined;
  return { commit, branch, digest: sum, size, piece };
}

async function gitMust(
  git: GitRunner,
  opts: readonly string[],
  args: readonly string[],
  err: string,
  stop?: () => string | undefined,
) {
  const r = await git.run(args[0]!, [...opts, ...args]).catch(() => undefined);
  if (!r || r.timedOut || r.truncated || r.exitCode !== 0)
    throw new Reject(stop?.() ?? (r?.timedOut ? TIMEOUT : err));
  return oneLine(r.stdout);
}

async function hasCommit(git: GitRunner, opts: readonly string[], sha: string) {
  const r = await git
    .run("cat-file", [...opts, "cat-file", "-t", sha])
    .catch(() => undefined);
  if (
    !r ||
    r.timedOut ||
    r.truncated ||
    (r.exitCode !== 0 && r.exitCode !== 128)
  )
    throw new Reject(REPO);
  return r.exitCode === 0 && oneLine(r.stdout) === "commit";
}

const isAncestor = (
  git: GitRunner,
  opts: readonly string[],
  a: string,
  b: string,
) =>
  gitMust(git, opts, ["merge-base", "--is-ancestor", a, b], "").then(
    () => true,
    () => false,
  );

const exchangeAbort = (
  conn: Pick<MeshExchangeChannel, "exchange">,
  req: Uint8Array,
  signal: AbortSignal,
): Promise<Uint8Array> => {
  const why = () =>
    signal.reason instanceof Error ? signal.reason : new Error("aborted");
  if (signal.aborted) return Promise.reject(why());
  return new Promise((res, rej) => {
    const onAbort = () => rej(why());
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => conn.exchange(req, signal))
      .then(res, rej)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
};

async function receiveBundle(
  conn: Pick<MeshExchangeChannel, "exchange">,
  have: string | undefined,
  signal: AbortSignal,
  deadline: AbortSignal,
) {
  let [offset, size, count] = [0, 0, 0];
  let [commit, branch, sum]: Array<string | undefined> = [];
  const pieces: Uint8Array[] = [];
  for (;;) {
    if (signal.aborted) throw new Reject(abortedMsg(deadline));
    if (++count > 64)
      throw new Reject("The other device sent too many reply pieces.");
    let raw: Uint8Array;
    try {
      raw = await exchangeAbort(
        conn,
        encodeSettingsRequest(have, offset, commit, sum),
        signal,
      );
    } catch {
      throw new Reject(
        signal.aborted
          ? abortedMsg(deadline)
          : "Connection to the other device stopped during transfer.",
      );
    }
    const r = decodeSettingsReply(raw);
    if (!r) throw new Reject(INVALID);
    if ("error" in r)
      throw new Reject(
        r.files.length
          ? `${SETTINGS_ERRORS[r.error]!.replace(/\.$/, "")}: ${r.files.join(", ")}`
          : SETTINGS_ERRORS[r.error]!,
      );
    if ("same" in r) {
      if (have === undefined || r.commit !== have) throw new Reject(MISMATCH);
      if (sec.secretShape(r.branch)) throw new Reject(SECRET);
      return r;
    }
    if (!offset) ({ commit, branch, digest: sum, size } = r);
    else if (
      r.commit !== commit ||
      r.branch !== branch ||
      r.digest !== sum ||
      r.size !== size
    )
      throw new Reject("The settings offer changed during the transfer.");
    if (offset + r.piece.length > size) throw new Reject(BIG);
    pieces.push(r.piece);
    if ((offset += r.piece.length) < size) continue;
    const body = Buffer.concat(pieces);
    if (body.length !== size || digest(body) !== sum)
      throw new Reject("Received settings bundle digest does not match.");
    return { same: false as const, commit, branch, body };
  }
}

export async function fetchFromDevice(
  connection: Pick<MeshExchangeChannel, "exchange">,
  options: SettingsReceiveOptions,
): Promise<SettingsReceiveResult> {
  const { repoDir, have, lastAccepted, timeoutMs = 120_000 } = options;
  if (
    (have !== undefined && !COMMIT_SHA.test(have)) ||
    (lastAccepted !== undefined && !COMMIT_SHA.test(lastAccepted)) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 2_147_483_647
  )
    return {
      ok: false,
      reason: "Invalid commit identifier or timeout for settings transfer.",
    };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const deadline = ctrl.signal;
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline])
    : deadline;
  const stop = () => (signal.aborted ? abortedMsg(deadline) : undefined);
  let temp: string | undefined;
  try {
    const rec = await receiveBundle(connection, have, signal, deadline);
    const repoGit = gitRunner(repoDir, 30_000, signal, true);
    const repoOpts = await localFilterOptions(repoGit, SAFE);
    if (!repoOpts) throw new Reject(REPO);
    const repoMust = (a: readonly string[]) =>
      gitMust(repoGit, repoOpts, a, REPO, stop);
    if ("same" in rec && rec.same) {
      if (
        lastAccepted !== undefined &&
        !(await isAncestor(repoGit, repoOpts, lastAccepted, rec.commit))
      )
        throw new Reject(SPLIT);
      return {
        ok: true,
        status: "unchanged",
        commit: rec.commit,
        branch: rec.branch,
      };
    }
    if (sec.secretShape(rec.branch)) throw new Reject(SECRET);
    const stripped = stripBundleComments(rec.body);
    if (!stripped?.length || stripped.length > SETTINGS_BUNDLE_BYTES)
      throw new Reject(INVALID);
    temp = io.createPrivateRunDirectory(tmpdir());
    nodeConfigFiles(temp, { strict: true }).write("b", stripped, undefined);
    const [bundle, bare, clean] = [
      join(temp, "b"),
      join(temp, "q.git"),
      join(temp, "clean.bundle"),
    ];
    io.createPrivateDirectory(bare);
    const bareGit = gitRunner(bare, 30_000, signal, true);
    const bareMust = (a: readonly string[], err = VERIFY) =>
      gitMust(bareGit, SAFE, a, err, stop);
    await bareMust(
      ["init", "--bare", "--template="],
      "Could not prepare a temporary repository to check received settings.",
    );
    if (
      (await bareMust(
        ["check-ref-format", "--normalize", rec.branch],
        MISMATCH,
      )) !== rec.branch
    )
      throw new Reject(MISMATCH);
    if (have !== undefined || lastAccepted !== undefined) {
      const obj = await repoMust(["rev-parse", "--git-path", "objects"]);
      const info = join(bare, "objects", "info");
      if (entryKind(bare, "objects/info") === "missing")
        io.createPrivateDirectory(info);
      io.writePrivateTextIfAbsent(
        join(info, "alternates"),
        `${resolve(repoDir, obj).replaceAll("\\", "/")}\n`,
      );
    }
    const want = `${rec.commit} ${rec.branch}`;
    if ((await bareMust(["bundle", "list-heads", bundle], INVALID)) !== want)
      throw new Reject(MISMATCH);
    await bareMust(["bundle", "verify", bundle], INVALID);
    if ((await bareMust(["bundle", "unbundle", bundle], INVALID)) !== want)
      throw new Reject(MISMATCH);
    await bareMust(["fsck", "--strict", "--no-dangling", "--no-progress"]);
    if (
      lastAccepted !== undefined &&
      !(await isAncestor(bareGit, SAFE, lastAccepted, rec.commit))
    )
      throw new Reject(SPLIT);
    const hasLast =
      lastAccepted !== undefined &&
      (await hasCommit(repoGit, repoOpts, lastAccepted));
    const hasHave =
      have !== undefined && (await hasCommit(repoGit, repoOpts, have));
    const hasHead = await hasCommit(repoGit, repoOpts, rec.commit);
    if (!(lastAccepted === rec.commit && hasLast)) {
      const exclude = hasLast
        ? lastAccepted
        : hasHave &&
            have !== rec.commit &&
            (await isAncestor(bareGit, SAFE, have, rec.commit))
          ? have
          : undefined;
      const neg = exclude === undefined ? [] : [`^${exclude}`];
      const scan = await scanHistory({
        dir: bare,
        opts: SAFE,
        signal,
        range: [rec.commit, ...neg],
        head: rec.commit,
        rejectUnsafe: true,
      });
      if (scan) throw new Reject(SCAN_ERRORS[scan.error] ?? VERIFY);
      if (signal.aborted) throw new Reject(abortedMsg(deadline));
      if (!hasHead) {
        await bareMust(["update-ref", "--no-deref", rec.branch, rec.commit]);
        await bareMust(["bundle", "create", "-q", clean, rec.branch, ...neg]);
        if ((await repoMust(["bundle", "unbundle", clean])) !== want)
          throw new Reject(MISMATCH);
      }
    }
    return {
      ok: true,
      status:
        have !== undefined && rec.commit === have ? "unchanged" : "accepted",
      commit: rec.commit,
      branch: rec.branch,
    };
  } catch (error) {
    return {
      ok: false,
      reason:
        error instanceof Reject
          ? error.message
          : signal.aborted
            ? abortedMsg(deadline)
            : VERIFY,
    };
  } finally {
    clearTimeout(timer);
    if (temp !== undefined) io.removePrivateTreeNow(temp);
  }
}
