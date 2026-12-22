import { ForgeFailure } from "../../contract/failure.ts";
import type {
  ProcessResult,
  ResolvedExecutable,
  SpawnOptions,
} from "../../contract/author.ts";
import type { Unavailable } from "../../generated/types.ts";

export interface PullRef {
  readonly number: number;
  readonly repository?: string | undefined;
}
export interface PrEvidence {
  readonly number: number;
  readonly url: string;
  readonly repository: string;
  readonly base: string;
  readonly mergeCommit: string;
  readonly mergedAt: string;
}
export interface ChangedFile {
  readonly filename: string;
  readonly status: string;
}
export interface DocSyncProcess {
  readonly cwd: string;
  resolve(
    executable: string,
    env: Readonly<Record<string, string>>,
  ): ResolvedExecutable | Unavailable;
  run(
    executable: ResolvedExecutable,
    args: readonly string[],
    options: SpawnOptions,
  ): Promise<ProcessResult>;
}
export interface DocSyncEnvironment {
  select(names: readonly string[]): Readonly<Record<string, string>>;
}

export const DOC_SYNC_ENV: readonly string[] = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "windir",
  "ComSpec",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "GH_TOKEN",
  "GH_HOST",
  "GH_ENTERPRISE_TOKEN",
];
export const CLEARING_STATUSES: ReadonlySet<string> = new Set([
  "added",
  "modified",
  "renamed",
  "copied",
  "changed",
]);
const FILE_STATUSES = new Set([...CLEARING_STATUSES, "removed", "unchanged"]);

function refuse(code: string, message: string): never {
  throw new ForgeFailure({ code, message, retry: "never" });
}
const unreadable = (what: string): never =>
  refuse("UNAVAILABLE", `Provider returned ${what}`);

export function repositoryPin(url: string): string | undefined {
  const text = url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  const https =
    /^https:\/\/(?:[^/@\s]+@)?([^/\s]+\/[^/\s]+\/[^/\s]+?)(?:\/pull\/\d+)?$/.exec(
      text,
    );
  if (https) return https[1]!.toLowerCase();
  const ssh =
    /^(?:git@|ssh:\/\/)(?:[^/@\s]+@)?([^/\s:]+)[:/]([^/\s]+\/[^/\s]+)$/.exec(
      text,
    );
  return ssh ? `${ssh[1]}/${ssh[2]}`.toLowerCase() : undefined;
}

export function pullReference(pr: number | string): PullRef {
  const text = String(pr);
  const number =
    typeof pr === "number"
      ? pr
      : Number(
          /^[0-9]+$/.test(text) ? text : /\/pull\/([0-9]+)\/?$/.exec(text)?.[1],
        );
  const repository = text.includes("/") ? repositoryPin(text) : undefined;
  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    (text.includes("/") && repository === undefined)
  )
    refuse("INPUT_INVALID", "pr must be a pull request number or https URL");
  return repository === undefined ? { number } : { number, repository };
}

async function runProvider(
  proc: DocSyncProcess,
  exe: ResolvedExecutable,
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
  signal: AbortSignal,
  deadline: number,
  maxOutputBytes: number,
  tolerateExit = false,
): Promise<ProcessResult> {
  const left = deadline - Date.now();
  if (left <= 0)
    refuse("INVOCATION_TIMEOUT", "decision.doc-sync deadline expired");
  const result = await proc.run(exe, argv, {
    cwd: proc.cwd,
    env,
    signal,
    timeoutMs: Math.min(20000, left),
    maxOutputBytes,
  });
  if (
    result.timedOut ||
    result.truncated ||
    result.signal !== null ||
    (!tolerateExit && result.exitCode !== 0)
  )
    refuse("UNAVAILABLE", "Provider evidence could not be read; retry");
  return result;
}

function parsedJson(text: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : unreadable(what);
}

export async function verifyMergedPr(args: {
  process: DocSyncProcess;
  environment: DocSyncEnvironment;
  ref: PullRef;
  signal: AbortSignal;
  deadline: number;
}): Promise<{ evidence: PrEvidence; files: readonly ChangedFile[] }> {
  const { process: proc, environment, ref, signal, deadline } = args;
  const env = environment.select(DOC_SYNC_ENV);
  const gh = proc.resolve("gh", env);
  const git = proc.resolve("git", env);
  if (gh.kind !== "resolved" || git.kind !== "resolved")
    refuse("UNAVAILABLE", "Install gh and git and put them on PATH");
  const run = (
    exe: ResolvedExecutable,
    argv: readonly string[],
    maxOutputBytes: number,
    tolerateExit = false,
  ) =>
    runProvider(
      proc,
      exe,
      argv,
      env,
      signal,
      deadline,
      maxOutputBytes,
      tolerateExit,
    );
  const pinned =
    repositoryPin(
      (await run(git, ["config", "--get", "remote.origin.url"], 8192)).stdout,
    ) ?? unreadable("no repository in the project origin remote");
  if (ref.repository !== undefined && ref.repository !== pinned)
    refuse(
      "INPUT_CONFLICT",
      `PR ${ref.repository} is not in the project repository ${pinned}`,
    );
  const head = await run(
    git,
    ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
    8192,
    true,
  );
  const base =
    head.exitCode === 0 ? head.stdout.trim().replace(/^origin\//, "") : "main";
  const row = parsedJson(
    (
      await run(
        gh,
        [
          "pr",
          "view",
          String(ref.number),
          "--repo",
          pinned,
          "--json",
          "state,baseRefName,mergedAt,mergeCommit,url,changedFiles",
        ],
        65536,
      )
    ).stdout,
    "pull request data Forge cannot read",
  );
  if (
    !["OPEN", "CLOSED", "MERGED"].includes(row.state as string) ||
    typeof row.url !== "string"
  )
    unreadable("pull request data Forge cannot read");
  if (repositoryPin(row.url as string) !== pinned)
    refuse(
      "INPUT_CONFLICT",
      `PR #${ref.number} is not in the project repository ${pinned}`,
    );
  if (Number(/\/pull\/([0-9]+)$/.exec(row.url as string)?.[1]) !== ref.number)
    unreadable("data for a different pull request");
  if (row.state !== "MERGED")
    refuse("PR_NOT_MERGED", `PR #${ref.number} is ${String(row.state)}`);
  if (row.baseRefName !== base)
    refuse(
      "PR_NOT_MERGED",
      `PR #${ref.number} merged into ${String(row.baseRefName)}, not ${base}`,
    );
  const mergeOid = (row.mergeCommit as { oid?: unknown } | null)?.oid;
  const mergedAt = Date.parse(row.mergedAt as string);
  if (
    typeof mergeOid !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(mergeOid) ||
    !Number.isFinite(mergedAt)
  )
    unreadable("no verifiable merge commit or merge time");
  const oid = mergeOid as string;
  if (
    typeof row.changedFiles !== "number" ||
    !Number.isSafeInteger(row.changedFiles) ||
    row.changedFiles < 0
  )
    unreadable("no readable changed-file count");
  const [host, ...repoParts] = pinned.split("/");
  const listed = await run(
    gh,
    [
      "api",
      "--paginate",
      "--slurp",
      "--hostname",
      host!,
      `repos/${repoParts.join("/")}/pulls/${ref.number}/files?per_page=100`,
    ],
    4_000_000,
  );
  let pages: unknown;
  try {
    pages = JSON.parse(listed.stdout);
  } catch {
    pages = undefined;
  }
  if (!Array.isArray(pages) || !pages.every(Array.isArray))
    unreadable("an unreadable changed-file list");
  const files: ChangedFile[] = [];
  for (const file of (pages as unknown[][]).flat()) {
    const entry = file as Record<string, unknown> | null;
    const filename = entry?.filename;
    const status = entry?.status;
    const previous = entry?.previous_filename;
    if (
      typeof filename !== "string" ||
      typeof status !== "string" ||
      !FILE_STATUSES.has(status) ||
      (previous !== undefined && typeof previous !== "string")
    )
      unreadable("an unreadable changed-file entry");
    files.push({ filename: filename as string, status: status as string });
  }
  const fileCount = row.changedFiles as number;
  if (files.length !== fileCount)
    refuse(
      "UNAVAILABLE",
      `Provider changed-file list is incomplete: ${files.length} of ${fileCount}; nothing was cleared`,
    );
  const evidence: PrEvidence = {
    number: ref.number,
    url: row.url as string,
    repository: pinned,
    base,
    mergeCommit: oid,
    mergedAt: row.mergedAt as string,
  };
  return { evidence, files };
}
