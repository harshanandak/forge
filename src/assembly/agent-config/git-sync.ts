import { entryKind } from "../../adapters/fs/index.ts";
import { createProcessPort } from "../../adapters/process/index.ts";
import { GIT_LOCATION_VARIABLES } from "../../adapters/vcs-git/index.ts";
import { secretShape } from "../../blocks/agent-config/secrets.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { refuse } from "../../core/trust/index.ts";
import type { ProcessPort, ProcessResult } from "../../ports/process.ts";

const SUPERVISION = {
  cleanupTimeoutMs: 5000,
  pollIntervalMs: 25,
  drainTimeoutMs: 250,
  maxConcurrent: 1,
};
const MAX_OUTPUT_BYTES = 65_536;
const COMMIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export interface GitRunner {
  run(
    step: string,
    args: readonly string[],
    stdin?: string,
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
  env: Readonly<Record<string, string>> = userEnvironment(),
  maxOutputBytes: number = MAX_OUTPUT_BYTES,
): GitRunner {
  const port: ProcessPort = createProcessPort({ supervision: SUPERVISION });
  const git = port.resolve("git", env);
  if (git.kind !== "resolved")
    refuse("UNAVAILABLE", `git was not found on PATH: ${git.reason}`, {
      repair: git.remedy,
    });
  const resolved = git;
  return {
    async run(step, args, stdin) {
      try {
        return await port.run(resolved, [...BYTE_EXACT_CHECKOUT, ...args], {
          cwd: root,
          env,
          timeoutMs,
          maxOutputBytes,
          ...(stdin === undefined ? {} : { stdin }),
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

const ISOLATED_CONFIG = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.alternateRefsCommand=true",
  "credential.helper=",
  "diff.external=",
  "merge.verifySignatures=false",
  "submodule.recurse=false",
  "fetch.fsckObjects=true",
  "maintenance.auto=false",
].flatMap((setting) => ["-c", setting]);

export function isolatedGit(
  root: string,
  timeoutMs: number,
  signal?: AbortSignal,
  location: Readonly<Record<string, string>> = {},
): GitRunner {
  const env = userEnvironment();
  for (const name of Object.keys(env))
    if (/^(?:GIT_|SSH_ASKPASS)/i.test(name)) Reflect.deleteProperty(env, name);
  Object.assign(env, location, {
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
  });
  const git = gitRunner(root, timeoutMs, signal, env, 4_194_304);
  return {
    run: (step, args, stdin) =>
      git.run(step, [...ISOLATED_CONFIG, ...args], stdin),
  };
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

export async function commitSha(
  git: GitRunner,
  ref: "HEAD" | "@{upstream}" = "HEAD",
): Promise<string> {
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

async function refuseFilteredPaths(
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
