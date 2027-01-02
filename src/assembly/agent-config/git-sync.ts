import { promisorConfigPattern } from "../../contract/git-config.ts";
import { createHash } from "node:crypto";
import { upstreamRecord } from "./trust-store.ts";
import { entryKind, realpath } from "../../adapters/fs/index.ts";
import { createProcessPort } from "../../adapters/process/index.ts";
import { GIT_LOCATION_VARIABLES } from "../../adapters/vcs-git/index.ts";
import { secretShape } from "../../contract/secrets.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { refuse } from "../../core/trust/index.ts";
import type {
  OutputObserver,
  ProcessPort,
  ProcessResult,
} from "../../ports/process.ts";

const SUPERVISION = {
  cleanupTimeoutMs: 5000,
  pollIntervalMs: 25,
  drainTimeoutMs: 250,
  maxConcurrent: 1,
};
const MAX_OUTPUT_BYTES = 65_536;
export const COMMIT_SHA: RegExp = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export interface GitRunner {
  run(
    step: string,
    args: readonly string[],
    stdin?: string,
    observer?: OutputObserver,
  ): Promise<ProcessResult>;
}

function userEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined && !GIT_LOCATION_VARIABLES.has(name.toUpperCase()))
      env[name] = value;
  return env;
}

const BYTE_EXACT_CHECKOUT = ["-c", "core.autocrlf=false"];

export function gitRunner(
  root: string,
  timeoutMs: number,
  signal?: AbortSignal,
  offlineObjects = false,
): GitRunner {
  const env = userEnvironment();
  if (offlineObjects) {
    env.GIT_NO_LAZY_FETCH = "1";
    env.GIT_GRAFT_FILE = "/dev/null";
  }
  const port: ProcessPort = createProcessPort({ supervision: SUPERVISION });
  const git = port.resolve("git", env);
  if (git.kind !== "resolved")
    refuse("UNAVAILABLE", `git was not found on PATH: ${git.reason}`, {
      repair: git.remedy,
    });
  const resolved = git;
  return {
    async run(step, args, stdin, observer) {
      try {
        return await port.run(resolved, [...BYTE_EXACT_CHECKOUT, ...args], {
          cwd: root,
          env,
          timeoutMs,
          maxOutputBytes: MAX_OUTPUT_BYTES,
          ...(stdin === undefined ? {} : { stdin }),
          ...(observer ? { observer } : {}),
          sensitive: true,
          ...(signal ? { signal } : {}),
        });
      } catch {
        throw new ForgeFailure({
          code: "UNAVAILABLE",
          message: `git ${step} could not start.`,
          retry: "never",
        });
      }
    },
  };
}

export async function readGit(
  root: string,
  timeoutMs: number,
  options: string[],
  signal?: AbortSignal,
): Promise<GitRunner> {
  const runner = gitRunner(root, timeoutMs, signal, true);
  options.push("--no-optional-locks", "-c", "core.fsmonitor=false");
  const git: GitRunner = {
    run: (step, args, input, observer) =>
      runner.run(step, [...options, ...args], input, observer),
  };
  const partial = await git.run("check partial clone", [
    "config",
    "--name-only",
    "--get-regexp",
    promisorConfigPattern,
  ]);
  if (
    partial.timedOut ||
    partial.truncated ||
    ![0, 1].includes(partial.exitCode ?? -1)
  )
    stepFailure("check partial clone", partial);
  if (partial.exitCode === 0) {
    const probe = await git.run("check lazy fetch support", [
      "--no-lazy-fetch",
      "--version",
    ]);
    if (probe.timedOut || probe.exitCode !== 0)
      refuse(
        "UNAVAILABLE",
        "Upgrade to Git 2.45 or later or use a full clone to read settings without fetching missing objects.",
      );
  }
  return git;
}

export async function syncStatus(
  root: string,
  applied: boolean,
  signal?: AbortSignal,
): Promise<string[]> {
  const unavailable = ["unavailable"];
  try {
    const options: string[] = [];
    const git = await readGit(root, 3000, options, signal);
    const filters = await git.run("list filter names", [
      "config",
      "--null",
      "--name-only",
      "--get-regexp",
      "^filter\\..*\\.(clean|process|required)$",
    ]);
    if (
      filters.timedOut ||
      filters.truncated ||
      ![0, 1].includes(filters.exitCode ?? -1)
    )
      return unavailable;
    for (const key of filters.stdout.split("\0").filter(Boolean)) {
      if (!/^filter\.[\w.-]+\.(clean|process|required)$/.test(key))
        return unavailable;
      options.push("-c", key + (key.endsWith(".required") ? "=false" : "="));
    }
    const result = await git.run("status", [
      "status",
      "--porcelain=v2",
      "--branch",
      "--ahead-behind",
      "--ignore-submodules=all",
      "--untracked-files=normal",
      "--no-renames",
    ]);
    if (result.timedOut || result.exitCode !== 0 || result.truncated)
      return unavailable;
    const counts = /^# branch\.ab \+(\d+) -(\d+)$/m.exec(result.stdout);
    const states: string[] = [];
    if (!counts) states.push("no upstream");
    else {
      const ahead = Number(counts[1]) > 0;
      const behind = Number(counts[2]) > 0;
      if (ahead && behind) states.push("split");
      else if (ahead) states.push("ahead");
      else if (behind) states.push("behind");
    }
    if (/^[12u?] /m.test(result.stdout)) states.push("uncommitted");
    else if (!applied && counts && Number(counts[1]) === 0)
      states.push("pulled, not applied");
    if (states.length === 0) states.push("up to date");
    return states;
  } catch {
    signal?.throwIfAborted();
    return unavailable;
  }
}

export function stepFailure(step: string, result: ProcessResult): never {
  const detail = result.timedOut
    ? "timed out"
    : result.exitCode === null
      ? "was killed"
      : `exited ${result.exitCode}`;
  throw new ForgeFailure({
    code: "UNAVAILABLE",
    message: `git ${step} failed (${detail}).`,
    retry: "never",
  });
}

export function mustSucceed(step: string, result: ProcessResult): void {
  if (result.timedOut || result.exitCode !== 0) stepFailure(step, result);
}

const PROBE_TIMEOUT_MS = 10_000;
const UNREADABLE: HeadProbe = { known: false };

export type HeadProbe =
  | { readonly known: true; readonly sha: string | null }
  | { readonly known: false };

export function probeGit(root: string): GitRunner {
  return gitRunner(root, PROBE_TIMEOUT_MS);
}

export function wasInterrupted(result: ProcessResult): boolean {
  return result.timedOut || result.exitCode === null;
}

export async function probeHead(git: GitRunner): Promise<HeadProbe> {
  const result = await git
    .run("rev-parse HEAD", ["rev-parse", "--verify", "-q", "HEAD"])
    .catch(() => undefined);
  if (
    result === undefined ||
    result.timedOut ||
    result.truncated ||
    result.exitCode === null
  )
    return UNREADABLE;
  if (result.exitCode === 1)
    return (await provenUnborn(git)) ? { known: true, sha: null } : UNREADABLE;
  const sha = result.stdout.trim();
  if (result.exitCode !== 0 || !COMMIT_SHA.test(sha)) return UNREADABLE;
  return { known: true, sha };
}

export function headUnavailable(step: string): ForgeFailure {
  return new ForgeFailure({
    code: "UNAVAILABLE",
    message: `git ${step} failed.`,
    retry: "never",
  });
}

type Extra = Readonly<Record<string, unknown>>;

export type Expected =
  | { readonly sha: string | null }
  | {
      readonly parent: string | null;
      readonly tree: string;
      readonly subject: string;
    };

export interface Settle {
  readonly step: string;
  readonly before: string | null;
  readonly moved: "committed" | "changed";
  readonly expected: Expected;
}

export interface Mutation extends Settle {
  readonly args: readonly string[];
  readonly signal?: AbortSignal | undefined;
  readonly delivery?: { readonly unstarted: Extra; readonly started: Extra };
}

async function provenUnborn(git: GitRunner): Promise<boolean> {
  const branch = await git
    .run("symbolic-ref", ["symbolic-ref", "-q", "HEAD"])
    .catch(() => undefined);
  if (branch === undefined || branch.timedOut || branch.exitCode !== 0)
    return false;
  const ref = branch.stdout.trim();
  if (!ref.startsWith("refs/")) return false;
  const absent = await git
    .run("show-ref", ["show-ref", "--verify", "-q", ref])
    .catch(() => undefined);
  return absent !== undefined && !absent.timedOut && absent.exitCode === 1;
}

export async function treeOf(git: GitRunner): Promise<string> {
  const step = "write-tree";
  const result = await git.run(step, ["write-tree"]);
  mustSucceed(step, result);
  const tree = result.stdout.trim();
  if (result.truncated || !COMMIT_SHA.test(tree)) stepFailure(step, result);
  return tree;
}

async function attributed(
  probe: GitRunner,
  expected: Expected,
  head: string,
): Promise<boolean> {
  if ("sha" in expected) return expected.sha === head;
  const result = await probe
    .run("log", ["log", "-1", "--format=%P%x00%T%x00%s", head])
    .catch(() => undefined);
  if (
    result === undefined ||
    result.timedOut ||
    result.exitCode !== 0 ||
    result.truncated
  )
    return false;
  const [parents = "", tree = "", subject = ""] = result.stdout.split("\0");
  const parentList = parents.trim() === "" ? [] : parents.trim().split(" ");
  const parentMatches =
    expected.parent === null
      ? parentList.length === 0
      : parentList.length === 1 && parentList[0] === expected.parent;
  return (
    parentMatches &&
    tree.trim() === expected.tree &&
    subject.trim() === expected.subject
  );
}

async function reportOf(
  probe: GitRunner,
  head: HeadProbe,
  settle: Settle,
  verb: string,
  extra: Extra,
): Promise<ForgeFailure> {
  if (!head.known)
    return new ForgeFailure({
      code: "UNAVAILABLE",
      message: `git ${settle.step} ${verb}; HEAD could not be read, so its state is uncertain.`,
      observed: { before: settle.before, uncertain: true, ...extra },
      retry: "never",
    });
  const moved = head.sha !== settle.before;
  const identified =
    !moved ||
    (head.sha !== null && (await attributed(probe, settle.expected, head.sha)));
  const state = !moved
    ? "unchanged"
    : identified
      ? "moved"
      : "moved to a commit this run cannot identify";
  return new ForgeFailure({
    code: "UNAVAILABLE",
    message: `git ${settle.step} ${verb}; HEAD is ${state}.`,
    observed: {
      before: settle.before,
      after: head.sha,
      [settle.moved]: identified ? moved : "unknown",
      uncertain: !identified,
      ...extra,
    },
    retry: "never",
  });
}

export async function interruptedHead(
  probe: GitRunner,
  settle: Settle,
  extra: Extra = {},
): Promise<ForgeFailure> {
  return reportOf(
    probe,
    await probeHead(probe),
    settle,
    "did not finish",
    extra,
  );
}

export async function completedHead(
  probe: GitRunner,
  settle: Settle,
): Promise<string> {
  const head = await probeHead(probe);
  if (head.known && head.sha !== null) return head.sha;
  throw await reportOf(probe, head, settle, "completed", {});
}

export async function runMutation(
  git: GitRunner,
  probe: GitRunner,
  mutation: Mutation,
): Promise<ProcessResult> {
  if (mutation.signal?.aborted)
    throw await interruptedHead(probe, mutation, mutation.delivery?.unstarted);
  const result = await git
    .run(mutation.step, mutation.args)
    .catch(() => undefined);
  if (result !== undefined && !wasInterrupted(result)) return result;
  throw await interruptedHead(probe, mutation, mutation.delivery?.started);
}

export async function commitSha(git: GitRunner, ref = "HEAD"): Promise<string> {
  const step = `rev-parse ${ref}`;
  const result = await git.run(step, ["rev-parse", ref]);
  mustSucceed(step, result);
  if (result.truncated) stepFailure(step, result);
  const sha = result.stdout.trim().split(/\r?\n/)[0] ?? "";
  if (!COMMIT_SHA.test(sha)) stepFailure(step, result);
  return sha;
}

export async function assertNoUnrelatedStagedPaths(
  git: GitRunner,
  candidates: readonly string[],
): Promise<void> {
  const step = "diff --cached --name-only";
  const result = await git.run(step, [
    "diff",
    "--cached",
    "--name-only",
    "--no-renames",
    "-z",
  ]);
  mustSucceed(step, result);
  if (result.truncated) stepFailure(step, result);
  const unrelated = result.stdout
    .split("\0")
    .filter((path) => path.length > 0)
    .filter(
      (path) =>
        !candidates.some(
          (candidate) => path === candidate || path.startsWith(`${candidate}/`),
        ),
    );
  if (unrelated.length > 0)
    refuse(
      "INPUT_CONFLICT",
      `Configuration repository has ${unrelated.length} unrelated staged file(s) outside the configuration paths; unstage them before pushing.`,
      { observed: { unrelatedStagedCount: unrelated.length } },
    );
}

async function filterDriverConfigured(
  git: GitRunner,
  driver: "unset" | "unspecified",
): Promise<boolean> {
  const step = "config --get-regexp";
  const result = await git.run(step, [
    "config",
    "--get-regexp",
    `^filter\\.${driver}\\.(clean|smudge|process)$`,
  ]);
  if (result.timedOut || (result.exitCode !== 0 && result.exitCode !== 1))
    stepFailure(step, result);
  return result.exitCode === 0;
}

async function listedConfigPaths(
  git: GitRunner,
  paths: readonly string[],
  source?: string,
): Promise<string[]> {
  const step = source === undefined ? "ls-files" : "ls-tree";
  const result = await git.run(step, [
    step,
    ...(source === undefined
      ? ["--cached", "--others", "--exclude-standard", "-z"]
      : ["-r", "-z", "--name-only", source]),
    "--",
    ...paths,
  ]);
  mustSucceed(step, result);
  if (result.truncated || result.stdout.includes("\uFFFD"))
    stepFailure(step, result);
  return result.stdout.split("\0").filter((path) => path.length > 0);
}

export async function refuseFilteredPaths(
  git: GitRunner,
  files: readonly string[],
  action: "pushing" | "pulling",
  source?: string,
): Promise<void> {
  const step = "check-attr";
  const attrs = await git.run(
    step,
    source === undefined
      ? [step, "--all", "-z", "--stdin"]
      : [step, `--source=${source}`, "--all", "-z", "--stdin"],
    files.map((path) => `${path}\0`).join(""),
  );
  if (source !== undefined && attrs.exitCode === 129)
    refuse(
      "UNAVAILABLE",
      "git check-attr --source requires git 2.40 or newer; refusing to pull without checking the upstream tree for filters.",
    );
  mustSucceed(step, attrs);
  const fields = attrs.stdout.split("\0");
  if (attrs.truncated || fields.pop() !== "" || fields.length % 3 !== 0)
    stepFailure(step, attrs);
  const probed = new Map<string, boolean>();
  for (let i = 0; i < fields.length; i += 3) {
    if (fields[i + 1] !== "filter") continue;
    const driver = fields[i + 2]!;
    if (driver === "unset" || driver === "unspecified") {
      let active = probed.get(driver);
      if (active === undefined) {
        active = await filterDriverConfigured(git, driver);
        probed.set(driver, active);
      }
      if (!active) continue;
    }
    const name =
      /^[a-zA-Z0-9._-]{1,64}$/.test(driver) && !secretShape(driver)
        ? driver
        : "[redacted]";
    refuse(
      "INPUT_CONFLICT",
      `Git filter ${name} on a configuration path can change ${action === "pushing" ? "staged" : "checked-out"} content. Remove the filter before ${action}.`,
    );
  }
}

export async function assertNoConfigFilters(
  git: GitRunner,
  paths: readonly string[],
  action: "pushing" | "pulling",
  source?: string,
): Promise<void> {
  const local = await listedConfigPaths(git, paths);
  await refuseFilteredPaths(git, local, action);
  if (source === undefined) return;
  const union = new Set(local);
  for (const path of await listedConfigPaths(git, paths, source))
    union.add(path);
  await refuseFilteredPaths(git, [...union], action, source);
}

export async function worktreeMatchesIndex(
  git: GitRunner,
  paths: readonly string[],
): Promise<boolean> {
  const step = "diff --quiet";
  const result = await git.run(step, ["diff", "--quiet", "--", ...paths]);
  if (result.timedOut || (result.exitCode !== 0 && result.exitCode !== 1))
    stepFailure(step, result);
  return result.exitCode === 0;
}

export async function unstagePaths(
  git: GitRunner,
  paths: readonly string[],
): Promise<void> {
  const step = "reset";
  mustSucceed(step, await git.run(step, ["reset", "-q", "--", ...paths]));
}

export async function stagePaths(
  git: GitRunner,
  root: string,
  candidates: readonly string[],
): Promise<string[]> {
  const step = "ls-files";
  const result = await git.run(step, ["ls-files", "-z", "--", ...candidates]);
  mustSucceed(step, result);
  if (result.truncated) stepFailure(step, result);
  const tracked = new Set(
    result.stdout
      .split("\0")
      .flatMap((path) =>
        candidates.filter(
          (candidate) => path === candidate || path.startsWith(`${candidate}/`),
        ),
      ),
  );
  return candidates.filter(
    (candidate) =>
      tracked.has(candidate) || entryKind(root, candidate) !== "missing",
  );
}

function upstreamRoot(root: string): string {
  try {
    return realpath(root);
  } catch {
    refuse(
      "UNAVAILABLE",
      "Cannot resolve the configuration root to check the accepted upstream commit.",
    );
  }
}

export function upstreamKey(
  root: string,
  remote: string,
  branch: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify([upstreamRoot(root), remote, branch]))
    .digest("hex");
}

async function branchSetting(git: GitRunner, args: string[]) {
  const step = args[0]!;
  const result = await git.run(step, args);
  mustSucceed(step, result);
  const value = result.stdout.replace(/\r?\n$/, "");
  if (result.truncated || !value || /[\r\n\uFFFD]/.test(value))
    stepFailure(step, result);
  return value;
}

export async function isAncestor(
  git: GitRunner,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const result = await git.run("merge-base", [
    "merge-base",
    "--is-ancestor",
    ancestor,
    descendant,
  ]);
  if (result.timedOut || (result.exitCode !== 0 && result.exitCode !== 1)) {
    const detail = result.timedOut
      ? "timed out"
      : result.exitCode === null
        ? "was killed"
        : `exited ${result.exitCode}`;
    refuse(
      "UNAVAILABLE",
      `Could not check git history for the accepted commit (${ancestor}): git merge-base ${detail}.`,
    );
  }
  return result.exitCode === 0;
}

async function optionalBranchSetting(git: GitRunner, args: string[]) {
  const step = args[0]!;
  const result = await git.run(step, args);
  if (!result.timedOut && result.exitCode === 1) return undefined;
  mustSucceed(step, result);
  const value = result.stdout.replace(/\r?\n$/, "");
  if (result.truncated || !value || /[\r\n\uFFFD]/.test(value))
    stepFailure(step, result);
  return value;
}

export async function fetchUpstream(
  git: GitRunner,
  root: string,
  deviceRoot: string,
  mode: "pull" | "push" | "preview" = "pull",
): Promise<{
  target: string | null;
  previous: string | undefined;
  remote: string;
  branch: string;
  accept: (commit: string) => Promise<void>;
  acceptLocked: (commit: string) => void;
}> {
  const pushing = mode === "push";
  const preview = mode === "preview";
  const step = "for-each-ref";
  const refs = await git.run(step, [
    step,
    "--format=%(HEAD)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)",
    "refs/heads",
  ]);
  mustSucceed(step, refs);
  if (refs.truncated || refs.stdout.includes("\uFFFD")) stepFailure(step, refs);
  const current =
    refs.stdout
      .split(/\r?\n/)
      .find((line) => line.startsWith("*\0"))
      ?.split("\0") ?? [];
  let [, remote, branch] = current;
  const tracking = current[3];
  const unborn = pushing && !remote ? await provenUnborn(git) : false;
  if (unborn) {
    const ref = await branchSetting(git, ["symbolic-ref", "HEAD"]);
    if (!ref.startsWith("refs/heads/"))
      refuse("INPUT_CONFLICT", "Expected a local branch for the first push.");
    const prefix = "branch." + ref.slice("refs/heads/".length);
    remote = await optionalBranchSetting(git, [
      "config",
      "--get-all",
      prefix + ".remote",
    ]);
    branch = await optionalBranchSetting(git, [
      "config",
      "--get-all",
      prefix + ".merge",
    ]);
  }
  if (!remote || !branch?.startsWith("refs/heads/"))
    refuse(
      "INPUT_CONFLICT",
      unborn
        ? "Configuration repository has no commit yet and no upstream branch is set."
        : "Configuration repository has no upstream branch set.",
      {
        repair: unborn
          ? "Make an initial commit, then run git push -u <remote> HEAD (or git branch --set-upstream-to <remote>/<branch> once that branch exists)."
          : "If the remote branch already exists, run git branch --set-upstream-to <remote>/<branch>. Otherwise, publish it with git push -u <remote> HEAD.",
      },
    );
  const key = upstreamKey(root, remote, branch);
  const { previous, accept, acceptLocked } = upstreamRecord(deviceRoot, key);
  if (pushing && !previous) {
    const listing = await git.run("ls-remote", [
      "ls-remote",
      "--refs",
      "--",
      remote,
      branch,
    ]);
    mustSucceed("ls-remote", listing);
    if (listing.truncated) stepFailure("ls-remote", listing);
    if (listing.stdout === "")
      return { target: null, previous, accept, acceptLocked, remote, branch };
  }
  if (preview && !tracking?.startsWith("refs/remotes/"))
    refuse(
      "INPUT_CONFLICT",
      "Set a remote tracking branch with git branch --set-upstream-to.",
    );
  const fetched = await git.run(
    "fetch",
    preview
      ? [
          "fetch",
          "--no-write-fetch-head",
          "--no-tags",
          "--no-prune",
          "--no-recurse-submodules",
          "--no-auto-maintenance",
          "--refmap=",
          "--",
          remote,
          `+${branch}:${tracking}`,
        ]
      : ["fetch", "--", remote, branch],
  );
  if (fetched.timedOut || fetched.exitCode !== 0)
    refuse(
      "UNAVAILABLE",
      "Cannot fetch the upstream branch. Check connectivity and verify that the branch still exists before retrying.",
    );
  const target = await commitSha(git, preview ? "@{upstream}" : "FETCH_HEAD");
  if (previous && !(await isAncestor(git, previous, target)))
    refuse(
      "INPUT_CONFLICT",
      `Upstream no longer proves ancestry from ${previous}. Inspect the history with git log and verify it with the owner. To accept a deliberate rewrite, use git clone into a new folder, review it and run forge setup pull there. Keep using the new path because the old path retains its accepted commit.`,
    );
  return { target, previous, accept, acceptLocked, remote, branch };
}
