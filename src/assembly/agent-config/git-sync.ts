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
): GitRunner {
  const env = userEnvironment();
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
          maxOutputBytes: MAX_OUTPUT_BYTES,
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
  if (result.exitCode === 1) return { known: true, sha: null };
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

function headReport(
  head: HeadProbe,
  step: string,
  before: string | null,
  moved: "committed" | "changed",
  verb: string,
  extra: Readonly<Record<string, unknown>>,
): ForgeFailure {
  const observed = head.known
    ? {
        before,
        after: head.sha,
        [moved]: head.sha !== before,
        uncertain: false,
        ...extra,
      }
    : { before, uncertain: true, ...extra };
  const state = head.known
    ? `HEAD is ${head.sha !== before ? "moved" : "unchanged"}.`
    : "HEAD could not be read, so its state is uncertain.";
  return new ForgeFailure({
    code: "UNAVAILABLE",
    message: `git ${step} ${verb}; ${state}`,
    observed,
    retry: "never",
  });
}

export async function interruptedHead(
  probe: GitRunner,
  step: string,
  before: string | null,
  moved: "committed" | "changed",
  extra: Readonly<Record<string, unknown>> = {},
): Promise<ForgeFailure> {
  return headReport(
    await probeHead(probe),
    step,
    before,
    moved,
    "did not finish",
    extra,
  );
}

export async function completedHead(
  probe: GitRunner,
  step: string,
  before: string | null,
  moved: "committed" | "changed",
): Promise<string> {
  const head = await probeHead(probe);
  if (head.known && head.sha !== null) return head.sha;
  throw headReport(head, step, before, moved, "completed", {});
}

export async function runMutation(
  git: GitRunner,
  probe: GitRunner,
  step: string,
  args: readonly string[],
  before: string | null,
  moved: "committed" | "changed",
  extra: Readonly<Record<string, unknown>> = {},
): Promise<ProcessResult> {
  const result = await git.run(step, args).catch(() => undefined);
  if (result !== undefined && !wasInterrupted(result)) return result;
  throw await interruptedHead(probe, step, before, moved, extra);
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

export async function assertNoConfigFilters(
  git: GitRunner,
  paths: readonly string[],
): Promise<void> {
  const list = "ls-files";
  const files = await git.run(list, [
    list,
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    ...paths,
  ]);
  mustSucceed(list, files);
  if (files.truncated || files.stdout.includes("\uFFFD"))
    stepFailure(list, files);
  const step = "check-attr";
  const attrs = await git.run(
    step,
    [step, "--all", "-z", "--stdin"],
    files.stdout,
  );
  mustSucceed(step, attrs);
  const fields = attrs.stdout.split("\0");
  if (attrs.truncated || fields.pop() !== "" || fields.length % 3 !== 0)
    stepFailure(step, attrs);
  for (let i = 0; i < fields.length; i += 3) {
    if (fields[i + 1] !== "filter") continue;
    const driver = fields[i + 2]!;
    if (driver === "unset" || driver === "unspecified") continue;
    const name =
      /^[a-zA-Z0-9._-]{1,64}$/.test(driver) && !secretShape(driver)
        ? driver
        : "[redacted]";
    refuse(
      "INPUT_CONFLICT",
      `Git filter ${name} on a configuration path can change staged content. Remove the filter before pushing.`,
    );
  }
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
