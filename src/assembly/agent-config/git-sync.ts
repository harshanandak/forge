import { entryKind } from "../../adapters/fs/index.ts";
import { createProcessPort } from "../../adapters/process/index.ts";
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
  run(step: string, args: readonly string[]): Promise<ProcessResult>;
}

function userEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined) env[name] = value;
  return env;
}

export function gitRunner(root: string, timeoutMs: number): GitRunner {
  const env = userEnvironment();
  const port: ProcessPort = createProcessPort({ supervision: SUPERVISION });
  const git = port.resolve("git", env);
  if (git.kind !== "resolved")
    refuse("UNAVAILABLE", `git was not found on PATH: ${git.reason}`, {
      repair: git.remedy,
    });
  const resolved = git;
  return {
    async run(step, args) {
      try {
        return await port.run(resolved, args, {
          cwd: root,
          env,
          timeoutMs,
          maxOutputBytes: MAX_OUTPUT_BYTES,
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

export async function headSha(git: GitRunner): Promise<string> {
  const step = "rev-parse HEAD";
  const result = await git.run(step, ["rev-parse", "HEAD"]);
  mustSucceed(step, result);
  if (result.truncated) stepFailure(step, result);
  const sha = result.stdout.trim().split(/\r?\n/)[0] ?? "";
  if (!COMMIT_SHA.test(sha)) stepFailure(step, result);
  return sha;
}

export async function stagePaths(
  git: GitRunner,
  root: string,
  candidates: readonly string[],
): Promise<string[]> {
  const step = "ls-files";
  const result = await git.run(step, ["ls-files", "--", ...candidates]);
  mustSucceed(step, result);
  if (result.truncated) stepFailure(step, result);
  const tracked = new Set(
    result.stdout
      .split(/\r?\n/)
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
