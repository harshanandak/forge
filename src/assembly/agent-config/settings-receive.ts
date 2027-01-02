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
  type HistoryScanError,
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
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const HEADER_BYTES = 1024;
const MAX_REPLY_PIECES = 64;
const DEFAULT_TIMEOUT_MS = 120_000;
const GIT_TIMEOUT_MS = 30_000;
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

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

const MSG = {
  invalid: "Received settings reply or bundle is invalid.",
  lost: "Connection to the other device stopped during transfer.",
  timeout: "Timed out while receiving settings from the other device.",
  aborted: "Settings transfer was cancelled.",
  oversize: "Received settings exceed the 8 MiB bundle limit.",
  endless: "The other device sent too many reply pieces.",
  changed: "The settings offer changed during the transfer.",
  digest: "Received settings bundle digest does not match.",
  mismatch: "Received settings bundle does not match the offered commit.",
  verify: "Received settings bundle failed verification.",
  split: "Settings history has split from the last accepted commit.",
  secret: "Secret found in the received settings history.",
  unsafe: "Received settings contain content that Git runs or follows.",
  repo: "Could not read or update the local settings repository.",
  temp: "Could not prepare a temporary repository to check received settings.",
  badInput: "Invalid commit identifier or timeout for settings transfer.",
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
      readonly ok: true;
      readonly status: "accepted" | "unchanged";
      readonly commit: string;
      readonly branch: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

type SettingsReply =
  | { readonly error: string; readonly files: string[] }
  | { readonly same: true; readonly commit: string; readonly branch: string }
  | {
      readonly commit: string;
      readonly branch: string;
      readonly digest: string;
      readonly size: number;
      readonly piece: Uint8Array;
    };

function hasExactKeys(
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(record);
  if (!required.every((key) => Object.hasOwn(record, key))) return false;
  return keys.every((key) => required.includes(key) || optional.includes(key));
}

export function decodeSettingsReply(
  bytes: Uint8Array,
): SettingsReply | undefined {
  if (bytes.length > MESSAGE_BYTES) return undefined;
  const end = Buffer.from(
    bytes.subarray(0, Math.min(bytes.length, HEADER_BYTES)),
  ).indexOf(10);
  if (end < 0) return undefined;
  let line: string;
  try {
    line = UTF8_FATAL.decode(bytes.subarray(0, end));
  } catch {
    return undefined;
  }
  if (!line.startsWith(settingsPrefix)) return undefined;
  let parsed: unknown;
  try {
    parsed = parseJsonWithUniqueNames(line.slice(settingsPrefix.length));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return undefined;
  const value = parsed as Record<string, unknown>;
  const piece = bytes.subarray(end + 1);
  if (typeof value.error === "string") {
    if (
      !hasExactKeys(value, ["error"], ["files"]) ||
      !Object.hasOwn(SETTINGS_ERRORS, value.error) ||
      piece.length !== 0
    )
      return undefined;
    let files: string[] = [];
    if (value.files !== undefined) {
      if (
        !Array.isArray(value.files) ||
        value.files.length > 10 ||
        !value.files.every((entry) => typeof entry === "string")
      )
        return undefined;
      files = value.files.map(sec.redactPathSecrets);
    }
    return { error: value.error, files };
  }
  if (
    typeof value.commit !== "string" ||
    !COMMIT_SHA.test(value.commit) ||
    typeof value.branch !== "string" ||
    !BRANCH_REF.test(value.branch)
  )
    return undefined;
  if (value.same === true) {
    if (
      !hasExactKeys(value, ["commit", "branch", "same"]) ||
      piece.length !== 0
    )
      return undefined;
    return { same: true, commit: value.commit, branch: value.branch };
  }
  if (
    !hasExactKeys(value, ["commit", "branch", "digest", "size"]) ||
    typeof value.digest !== "string" ||
    !SHA256_DIGEST.test(value.digest) ||
    typeof value.size !== "number" ||
    !Number.isSafeInteger(value.size) ||
    value.size <= 0 ||
    value.size > SETTINGS_BUNDLE_BYTES ||
    piece.length <= 0 ||
    piece.length > value.size
  )
    return undefined;
  return {
    commit: value.commit,
    branch: value.branch,
    digest: value.digest,
    size: value.size,
    piece,
  };
}

const normalizeLine = (stdout: string): string =>
  stdout.replaceAll("\r\n", "\n").replace(/\n$/, "");

async function runGitOk(
  git: GitRunner,
  opts: readonly string[],
  args: readonly string[],
  reason: string,
): Promise<
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly reason: string }
> {
  const result = await git
    .run(args[0]!, [...opts, ...args])
    .catch(() => undefined);
  if (!result || result.timedOut || result.truncated || result.exitCode !== 0)
    return { ok: false, reason };
  return { ok: true, stdout: result.stdout };
}

async function checkAncestor(
  git: GitRunner,
  opts: readonly string[],
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const result = await git
    .run("merge-base", [
      ...opts,
      "merge-base",
      "--is-ancestor",
      ancestor,
      descendant,
    ])
    .catch(() => undefined);
  return result !== undefined && !result.timedOut && result.exitCode === 0;
}

function scanReason(error: HistoryScanError): string {
  if (error === "secret") return MSG.secret;
  if (error === "unsafe") return MSG.unsafe;
  if (error === "too-large") return MSG.oversize;
  return MSG.verify;
}

async function exchangeWithAbort(
  connection: Pick<MeshExchangeChannel, "exchange">,
  request: Uint8Array,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (signal.aborted)
    throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
  return new Promise<Uint8Array>((resolvePromise, rejectPromise) => {
    const onAbort = () =>
      rejectPromise(
        signal.reason instanceof Error ? signal.reason : new Error("aborted"),
      );
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => connection.exchange(request, signal))
      .then(resolvePromise, rejectPromise)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function receiveBundle(
  connection: Pick<MeshExchangeChannel, "exchange">,
  have: string | undefined,
  signal: AbortSignal,
  deadline: AbortSignal,
): Promise<
  | {
      readonly ok: true;
      readonly kind: "same";
      readonly commit: string;
      readonly branch: string;
    }
  | {
      readonly ok: true;
      readonly kind: "bundle";
      readonly commit: string;
      readonly branch: string;
      readonly body: Buffer;
    }
  | { readonly ok: false; readonly reason: string }
> {
  let offset = 0;
  let size = 0;
  let count = 0;
  let commit: string | undefined;
  let branch: string | undefined;
  let bundleDigest: string | undefined;
  const pieces: Uint8Array[] = [];
  for (;;) {
    if (signal.aborted)
      return {
        ok: false,
        reason: deadline.aborted ? MSG.timeout : MSG.aborted,
      };
    if (++count > MAX_REPLY_PIECES) return { ok: false, reason: MSG.endless };
    let raw: Uint8Array;
    try {
      raw = await exchangeWithAbort(
        connection,
        encodeSettingsRequest(have, offset, commit, bundleDigest),
        signal,
      );
    } catch {
      if (deadline.aborted) return { ok: false, reason: MSG.timeout };
      if (signal.aborted) return { ok: false, reason: MSG.aborted };
      return { ok: false, reason: MSG.lost };
    }
    const reply = decodeSettingsReply(raw);
    if (!reply) return { ok: false, reason: MSG.invalid };
    if ("error" in reply) {
      const files = reply.files.length ? `: ${reply.files.join(", ")}` : "";
      return { ok: false, reason: `${SETTINGS_ERRORS[reply.error]!}${files}` };
    }
    if ("same" in reply) {
      if (have === undefined || reply.commit !== have)
        return { ok: false, reason: MSG.mismatch };
      if (sec.secretShape(reply.branch))
        return { ok: false, reason: MSG.secret };
      return {
        ok: true,
        kind: "same",
        commit: reply.commit,
        branch: reply.branch,
      };
    }
    if (offset === 0) {
      ({ commit, branch, digest: bundleDigest, size } = reply);
    } else if (
      reply.commit !== commit ||
      reply.branch !== branch ||
      reply.digest !== bundleDigest ||
      reply.size !== size
    ) {
      return { ok: false, reason: MSG.changed };
    }
    if (offset + reply.piece.length > size)
      return { ok: false, reason: MSG.oversize };
    pieces.push(reply.piece);
    offset += reply.piece.length;
    if (offset < size) continue;
    const body = Buffer.concat(pieces);
    if (body.length !== size || digest(body) !== bundleDigest)
      return { ok: false, reason: MSG.digest };
    return {
      ok: true,
      kind: "bundle",
      commit,
      branch,
      body,
    };
  }
}

export async function fetchFromDevice(
  connection: Pick<MeshExchangeChannel, "exchange">,
  options: SettingsReceiveOptions,
): Promise<SettingsReceiveResult> {
  const {
    repoDir,
    have,
    lastAccepted,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;
  if (
    (have !== undefined && !COMMIT_SHA.test(have)) ||
    (lastAccepted !== undefined && !COMMIT_SHA.test(lastAccepted)) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0
  )
    return { ok: false, reason: MSG.badInput };
  const deadlineController = new AbortController();
  const timer = setTimeout(() => deadlineController.abort(), timeoutMs);
  const deadline = deadlineController.signal;
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline])
    : deadline;
  const aborted = () => ({
    ok: false as const,
    reason: deadline.aborted ? MSG.timeout : MSG.aborted,
  });
  let temp: string | undefined;
  try {
    const received = await receiveBundle(connection, have, signal, deadline);
    if (!received.ok) return received;
    const repoBase = gitRunner(repoDir, GIT_TIMEOUT_MS, signal, true);
    const repoOpts = await localFilterOptions(repoBase, SAFE);
    if (!repoOpts) return { ok: false, reason: MSG.repo };
    if (received.kind === "same") {
      if (
        lastAccepted !== undefined &&
        !(await checkAncestor(
          repoBase,
          repoOpts,
          lastAccepted,
          received.commit,
        ))
      )
        return { ok: false, reason: MSG.split };
      return {
        ok: true,
        status: "unchanged",
        commit: received.commit,
        branch: received.branch,
      };
    }
    if (sec.secretShape(received.branch))
      return { ok: false, reason: MSG.secret };
    const stripped = stripBundleComments(received.body);
    if (
      !stripped ||
      stripped.length === 0 ||
      stripped.length > SETTINGS_BUNDLE_BYTES
    )
      return { ok: false, reason: MSG.invalid };
    temp = io.createPrivateRunDirectory(tmpdir());
    nodeConfigFiles(temp, { strict: true }).write("b", stripped, undefined);
    const bundle = join(temp, "b");
    const bare = join(temp, "q.git");
    io.createPrivateDirectory(bare);
    const bareGit = gitRunner(bare, GIT_TIMEOUT_MS, signal, true);
    const init = await runGitOk(
      bareGit,
      SAFE,
      ["init", "--bare", "--template="],
      MSG.temp,
    );
    if (!init.ok) return init;
    const norm = await runGitOk(
      bareGit,
      SAFE,
      ["check-ref-format", "--normalize", received.branch],
      MSG.mismatch,
    );
    if (!norm.ok || normalizeLine(norm.stdout) !== received.branch)
      return { ok: false, reason: MSG.mismatch };
    if (have !== undefined || lastAccepted !== undefined) {
      const objPath = await runGitOk(
        repoBase,
        repoOpts,
        ["rev-parse", "--git-path", "objects"],
        MSG.repo,
      );
      if (!objPath.ok) return objPath;
      const infoDir = join(bare, "objects", "info");
      if (entryKind(bare, "objects/info") === "missing")
        io.createPrivateDirectory(infoDir);
      const objectsDir = resolve(
        repoDir,
        normalizeLine(objPath.stdout),
      ).replaceAll("\\", "/");
      io.writePrivateTextIfAbsent(
        join(infoDir, "alternates"),
        `${objectsDir}\n`,
      );
    }
    const want = `${received.commit} ${received.branch}`;
    const heads = await runGitOk(
      bareGit,
      SAFE,
      ["bundle", "list-heads", bundle],
      MSG.invalid,
    );
    if (!heads.ok) return heads;
    if (normalizeLine(heads.stdout) !== want)
      return { ok: false, reason: MSG.mismatch };
    const verified = await runGitOk(
      bareGit,
      SAFE,
      ["bundle", "verify", bundle],
      MSG.invalid,
    );
    if (!verified.ok) return verified;
    const unbundled = await runGitOk(
      bareGit,
      SAFE,
      ["bundle", "unbundle", bundle],
      MSG.invalid,
    );
    if (!unbundled.ok) return unbundled;
    if (normalizeLine(unbundled.stdout) !== want)
      return { ok: false, reason: MSG.mismatch };
    const fscked = await runGitOk(
      bareGit,
      SAFE,
      ["fsck", "--strict", "--no-dangling", "--no-progress"],
      MSG.verify,
    );
    if (!fscked.ok) return fscked;
    if (
      lastAccepted !== undefined &&
      !(await checkAncestor(bareGit, SAFE, lastAccepted, received.commit))
    )
      return { ok: false, reason: MSG.split };
    if (lastAccepted === undefined || lastAccepted !== received.commit) {
      let range: string[] = [received.commit];
      if (lastAccepted !== undefined)
        range = [received.commit, `^${lastAccepted}`];
      else if (
        have !== undefined &&
        have !== received.commit &&
        (await checkAncestor(bareGit, SAFE, have, received.commit))
      )
        range = [received.commit, `^${have}`];
      const scanned = await scanHistory({
        dir: bare,
        opts: SAFE,
        signal,
        range,
        head: received.commit,
        rejectUnsafe: true,
      });
      if (scanned) return { ok: false, reason: scanReason(scanned.error) };
    }
    if (signal.aborted) return aborted();
    const imported = await runGitOk(
      repoBase,
      repoOpts,
      ["bundle", "unbundle", bundle],
      MSG.repo,
    );
    if (!imported.ok) return imported;
    if (normalizeLine(imported.stdout) !== want)
      return { ok: false, reason: MSG.mismatch };
    return {
      ok: true,
      status:
        have !== undefined && received.commit === have
          ? "unchanged"
          : "accepted",
      commit: received.commit,
      branch: received.branch,
    };
  } catch {
    return signal.aborted ? aborted() : { ok: false, reason: MSG.verify };
  } finally {
    clearTimeout(timer);
    if (temp !== undefined) io.removePrivateTreeNow(temp);
  }
}
