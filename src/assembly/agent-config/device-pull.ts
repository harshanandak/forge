import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  nodeConfigFiles,
  withTemporaryFolder,
} from "../../adapters/fs/index.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { refuse } from "../../core/trust/index.ts";
import { fastForward, folderProfile, requireBoundProfile } from "./commands.ts";
import {
  assertNoConfigFilters,
  headUnavailable,
  isolatedGit,
  mustSucceed,
  probeHead,
  stepFailure,
  type GitRunner,
} from "./git-sync.ts";
import { readDeviceTrust } from "./trust-store.ts";

export const MESSAGE_BYTES = 1_048_576;
export const TOTAL_BYTES = 16_777_216;
export const KNOWN_COMMITS = 256;
export const GIT_MS = 20_000;
const DOWNLOAD_MS = 120_000;
const HEADER_BYTES = 1024;
export const TEMPORARY = "forge-setup-transfer-";
const UNPACKED_BYTES = 67_108_864;

export const REFUSALS = {
  "not-allowed": "has not allowed this device to read this profile.",
  "wrong-profile": "keeps a different profile in its folder.",
  "no-history": "has no git history. Run `git init` and commit there.",
  "not-ready": "has a problem in its newest commit. Run `forge setup check`.",
  "too-large": "has more history to send than one pull may carry.",
  busy: "is answering too many downloads. Try again in two minutes.",
  restart: "no longer holds this download. Pull again.",
} as const;

export const FORMAT = "forge-setup/1";
export const COMMIT = "[0-9a-f]{40}|[0-9a-f]{64}";
const REPLY = new RegExp(
  `^${FORMAT} (?:refused (${Object.keys(REFUSALS).join("|")})|(${COMMIT}) (0|[1-9]\\d{0,14}) ([0-9a-f]{64}))$`,
);

export async function output(
  git: GitRunner,
  step: string,
  ...args: readonly string[]
): Promise<string> {
  const result = await git.run(step, [step, ...args]);
  if (result.truncated) stepFailure(step, result);
  mustSucceed(step, result);
  return result.stdout.trim();
}

export async function ownHead(
  git: GitRunner,
): Promise<string | null | undefined> {
  const prefix = await git.run("rev-parse", ["rev-parse", "--show-prefix"]);
  if (prefix.exitCode === 128 || prefix.stdout.trim() !== "") return undefined;
  const head = await probeHead(git);
  if (!head.known) throw headUnavailable("rev-parse HEAD");
  return head.sha;
}

export async function profileOfCommit(
  root: string,
  commit: string,
  action: "pushing" | "pulling",
  signal: AbortSignal,
): Promise<string> {
  const git = isolatedGit(root, GIT_MS, signal);
  const args = ["-r", "--format=%(objectsize)", commit];
  const sizes = await output(git, "ls-tree", ...args);
  let total = 0;
  for (const size of sizes.split("\n")) total += Number(size) || 0;
  if (total > UNPACKED_BYTES)
    refuse("LIMIT_EXCEEDED", "The configuration commit unpacks to too much.");
  await assertNoConfigFilters(git, ["."], action, commit);
  return withTemporaryFolder(TEMPORARY, async (tree) => {
    const checkout = isolatedGit(root, GIT_MS, signal, {
      GIT_INDEX_FILE: join(tree, `.index-${randomUUID()}`),
      GIT_WORK_TREE: tree,
    });
    const checkoutArgs = ["--reset", "-u", "--no-sparse-checkout", commit];
    await output(checkout, "read-tree", ...checkoutArgs);
    return folderProfile(tree);
  });
}

export interface DevicePull {
  readonly root: string;
  readonly deviceRoot: string;
  readonly device: string;
  readonly timeoutMs?: number;
  readonly exchange: (
    request: Uint8Array,
    signal: AbortSignal,
  ) => Promise<Uint8Array>;
}

const broken = (): never =>
  refuse(
    "ACCOUNT_INTEGRITY",
    "The other device sent data that does not match its description. The folder is unchanged.",
  );

export const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

async function download(
  exchange: DevicePull["exchange"],
  profile: string,
  have: readonly string[],
  signal: AbortSignal,
) {
  const pieces: Uint8Array[] = [];
  let first: string | undefined;
  let at = 0;
  for (;;) {
    const request = `${FORMAT} ${profile} ${at} ${have.join(",")}`;
    const reply = await exchange(Buffer.from(request), signal).catch(() =>
      refuse(
        "UNAVAILABLE",
        "The other device stopped answering. The folder is unchanged.",
      ),
    );
    signal.throwIfAborted();
    const end = reply.subarray(0, HEADER_BYTES).indexOf(10);
    const line = Buffer.from(reply.subarray(0, Math.max(end, 0))).toString();
    const [, refused, commit = "", length, digest] = REPLY.exec(line) ?? [];
    if (refused)
      refuse(
        "UNAVAILABLE",
        `The other device ${REFUSALS[refused as keyof typeof REFUSALS]} The folder here is unchanged.`,
      );
    const size = Number(length);
    if (size > TOTAL_BYTES)
      refuse("LIMIT_EXCEEDED", `The other device ${REFUSALS["too-large"]}`);
    const piece = reply.subarray(end + 1);
    first ??= line;
    at += piece.length;
    const stuck = piece.length === 0 && at < size;
    if (stuck || line !== first || reply.length > MESSAGE_BYTES)
      return broken();
    pieces.push(piece);
    if (at < size) continue;
    const bytes = Buffer.concat(pieces);
    return sha256(bytes) === digest ? { commit, bytes } : broken();
  }
}

async function fetchBundle(
  git: GitRunner,
  bytes: Uint8Array,
  commit: string,
  ref: string,
): Promise<void> {
  await withTemporaryFolder(TEMPORARY, async (folder) => {
    nodeConfigFiles(folder).createExclusive("bundle", bytes);
    const bundle = join(folder, "bundle");
    const args = ["--no-tags", "--no-write-fetch-head", bundle, `+HEAD:${ref}`];
    await output(git, "fetch", ...args);
  });
  if ((await output(git, "rev-parse", "--verify", ref)) !== commit) broken();
}

export async function pullFromDevice(
  { root, deviceRoot, device, exchange, timeoutMs = DOWNLOAD_MS }: DevicePull,
  signal: AbortSignal,
): Promise<object> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const git = isolatedGit(root, GIT_MS, limit);
  const probe = isolatedGit(root, GIT_MS);
  const name = /^[\w-]{1,64}$/.test(device)
    ? device
    : sha256(Buffer.from(device)).slice(0, 16);
  const ref = `refs/forge/setup/${name}`;
  let dropRef = false;
  try {
    const before = await ownHead(git);
    if (before === undefined)
      refuse(
        "CONTEXT_MISSING",
        "This configuration folder has no git history of its own. Run `git init` in it, then pull again.",
      );
    const bound = readDeviceTrust(deviceRoot)?.profile ?? "";
    const profile = before === null ? bound : folderProfile(root);
    requireBoundProfile(profile, deviceRoot);
    await assertNoConfigFilters(git, ["."], "pulling");
    if ((await output(git, "status", "--porcelain")) !== "")
      refuse(
        "INPUT_CONFLICT",
        "The configuration folder has uncommitted changes; commit or stash them before pulling.",
      );
    const recent = `--max-count=${KNOWN_COMMITS}`;
    const have =
      before === null
        ? []
        : (await output(git, "rev-list", recent, before)).split("\n");
    const { commit, bytes } = await download(exchange, profile, have, limit);
    if (bytes.length === 0) {
      if (!have.includes(commit)) broken();
      return { before, after: before, changed: false };
    }
    dropRef = true;
    await fetchBundle(git, bytes, commit, ref);
    if ((await profileOfCommit(root, commit, "pulling", limit)) !== profile)
      refuse(
        "INPUT_CONFLICT",
        "The other device's configuration belongs to a different profile.",
      );
    dropRef = false;
    return await fastForward(
      git,
      probe,
      before,
      commit,
      limit,
      `Both devices changed the configuration, so the folder is unchanged. Compare with \`git log --left-right --oneline HEAD...${ref}\`, then merge with \`git merge --allow-unrelated-histories ${ref}\`.`,
    );
  } catch (error) {
    const observed = error instanceof ForgeFailure && error.error.observed;
    if (!limit.aborted || observed) throw error;
    return refuse(
      "UNAVAILABLE",
      "The pull was cancelled or took too long. The folder is unchanged.",
    );
  } finally {
    if (dropRef) await probe.run("update-ref", ["update-ref", "-d", ref]);
  }
}
