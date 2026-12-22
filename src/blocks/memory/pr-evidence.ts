import type {
  ProcessResult,
  ResolvedExecutable,
  SpawnOptions,
} from "../../contract/author.ts";
import { GH_ENV } from "../../contract/github-env.ts";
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
export interface OpenPrFiles {
  readonly number: number;
  readonly url: string;
  readonly repository: string;
  readonly state: string;
  readonly head: string;
  readonly files: readonly ChangedFile[];
}
export interface PrReadArgs {
  readonly process: DocSyncProcess;
  readonly environment: DocSyncEnvironment;
  readonly ref: PullRef;
  readonly signal: AbortSignal;
  readonly deadline: number;
  readonly fail: Refuse;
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
  ...GH_ENV,
];
export const CLEARING_STATUSES: ReadonlySet<string> = new Set([
  "added",
  "modified",
  "renamed",
  "copied",
  "changed",
]);
const FILE_STATUSES = new Set([...CLEARING_STATUSES, "removed", "unchanged"]);

export type Refuse = (code: string, message: string) => never;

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

export function pullReference(pr: number | string, fail: Refuse): PullRef {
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
    fail("INPUT_INVALID", "pr must be a pull request number or https URL");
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
  fail: Refuse,
): Promise<ProcessResult> {
  const left = deadline - Date.now();
  if (left <= 0)
    fail("INVOCATION_TIMEOUT", "decision.doc-sync deadline expired");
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
    result.exitCode !== 0
  )
    fail("UNAVAILABLE", "Provider evidence could not be read; retry");
  return result;
}

function parsedJson(
  text: string,
  what: string,
  unreadable: (what: string) => never,
): Record<string, unknown> {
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

type PrContext = Awaited<ReturnType<typeof pinRepo>>;

async function pinRepo(args: PrReadArgs) {
  const { process: proc, environment, ref, signal, deadline, fail } = args;
  const unreadable = (what: string): never =>
    fail("UNAVAILABLE", `Provider returned ${what}`);
  const env = environment.select(DOC_SYNC_ENV);
  const missing = "Install gh and git and put them on PATH";
  const ghProbe = proc.resolve("gh", env);
  const gitProbe = proc.resolve("git", env);
  const gh =
    ghProbe.kind === "resolved" ? ghProbe : fail("UNAVAILABLE", missing);
  const git =
    gitProbe.kind === "resolved" ? gitProbe : fail("UNAVAILABLE", missing);
  const run = (exe: ResolvedExecutable, argv: readonly string[], max: number) =>
    runProvider(proc, exe, argv, env, signal, deadline, max, fail);
  const pinned =
    repositoryPin(
      (await run(git, ["config", "--get", "remote.origin.url"], 8192)).stdout,
    ) ?? unreadable("no repository in the project origin remote");
  if (ref.repository !== undefined && ref.repository !== pinned)
    fail(
      "INPUT_CONFLICT",
      `PR ${ref.repository} is not in the project repository ${pinned}`,
    );
  return { gh, pinned, run, unreadable, fail, number: ref.number };
}

function checkPrRow(row: Record<string, unknown>, ctx: PrContext) {
  const url = typeof row.url === "string" ? row.url : "";
  const state = String(row.state);
  if (!["OPEN", "CLOSED", "MERGED"].includes(state) || !url)
    ctx.unreadable("pull request data Forge cannot read");
  if (repositoryPin(url) !== ctx.pinned)
    ctx.fail(
      "INPUT_CONFLICT",
      `PR #${ctx.number} is not in the project repository ${ctx.pinned}`,
    );
  if (Number(/\/pull\/([0-9]+)$/.exec(url)?.[1]) !== ctx.number)
    ctx.unreadable("data for a different pull request");
  return { state, url };
}

async function readPrFiles(
  ctx: PrContext,
  fileCount: unknown,
): Promise<readonly ChangedFile[]> {
  if (
    typeof fileCount !== "number" ||
    !Number.isSafeInteger(fileCount) ||
    fileCount < 0
  )
    ctx.unreadable("no readable changed-file count");
  const [host, ...repoParts] = ctx.pinned.split("/");
  const listed = await ctx.run(
    ctx.gh,
    [
      "api",
      "--paginate",
      "--hostname",
      host!,
      "--jq",
      ".[] | {filename: .filename, status: .status, previous_filename: .previous_filename}",
      `repos/${repoParts.join("/")}/pulls/${ctx.number}/files?per_page=100`,
    ],
    4_000_000,
  );
  const files: ChangedFile[] = [];
  const seen = new Set<string>();
  for (const line of listed.stdout.split("\n")) {
    if (!line.trim()) continue;
    const e = parsedJson(
      line,
      "an unreadable changed-file entry",
      ctx.unreadable,
    );
    const filename = typeof e.filename === "string" ? e.filename : "";
    const status = typeof e.status === "string" ? e.status : "";
    const prev = e.previous_filename;
    if (
      !filename ||
      !FILE_STATUSES.has(status) ||
      (prev != null && typeof prev !== "string") ||
      seen.has(filename)
    )
      ctx.unreadable("an unreadable changed-file entry");
    seen.add(filename);
    files.push({ filename, status });
  }
  if (files.length !== (fileCount as number))
    ctx.fail(
      "UNAVAILABLE",
      `Provider changed-file list is incomplete: ${files.length} of ${fileCount as number}; nothing was cleared`,
    );
  return files;
}

export async function verifyMergedPr(
  args: PrReadArgs,
): Promise<{ evidence: PrEvidence; files: readonly ChangedFile[] }> {
  const ctx = await pinRepo(args);
  const { gh, pinned, run, unreadable, fail, number } = ctx;
  const repoView = parsedJson(
    (
      await run(
        gh,
        ["repo", "view", pinned, "--json", "defaultBranchRef"],
        8192,
      )
    ).stdout,
    "the repository default branch",
    unreadable,
  );
  const defaultBranch = (repoView.defaultBranchRef as { name?: unknown } | null)
    ?.name;
  const base =
    typeof defaultBranch === "string" && defaultBranch.length > 0
      ? defaultBranch
      : unreadable("no readable default branch name");
  const row = parsedJson(
    (
      await run(
        gh,
        [
          "pr",
          "view",
          String(number),
          "--repo",
          pinned,
          "--json",
          "state,baseRefName,mergedAt,mergeCommit,url,changedFiles",
        ],
        65536,
      )
    ).stdout,
    "pull request data Forge cannot read",
    unreadable,
  );
  const info = checkPrRow(row, ctx);
  if (info.state !== "MERGED")
    fail("PR_NOT_MERGED", `PR #${number} is ${info.state}`);
  if (row.baseRefName !== base)
    fail(
      "PR_NOT_MERGED",
      `PR #${number} merged into ${String(row.baseRefName)}, not ${base}`,
    );
  const mergeOid = (row.mergeCommit as { oid?: unknown } | null)?.oid;
  const mergedAt =
    typeof row.mergedAt === "string" ? Date.parse(row.mergedAt) : Number.NaN;
  if (
    typeof mergeOid !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(mergeOid) ||
    !Number.isFinite(mergedAt)
  )
    unreadable("no verifiable merge commit or merge time");
  const files = await readPrFiles(ctx, row.changedFiles);
  return {
    evidence: {
      number,
      url: info.url,
      repository: pinned,
      base,
      mergeCommit: mergeOid as string,
      mergedAt: row.mergedAt as string,
    },
    files,
  };
}

export async function readOpenPrFiles(
  args: PrReadArgs & { readonly expectHead?: string | undefined },
): Promise<OpenPrFiles> {
  const ctx = await pinRepo(args);
  const view = async (fields: string) => {
    const out = await ctx.run(
      ctx.gh,
      [
        "pr",
        "view",
        String(ctx.number),
        "--repo",
        ctx.pinned,
        "--json",
        fields,
      ],
      65536,
    );
    const row = parsedJson(
      out.stdout,
      "pull request data Forge cannot read",
      ctx.unreadable,
    );
    const info = checkPrRow(row, ctx);
    const rawHead = typeof row.headRefOid === "string" ? row.headRefOid : "";
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(rawHead))
      ctx.unreadable("pull request data Forge cannot read");
    return { row, ...info, head: rawHead.toLowerCase() };
  };
  const first = await view("state,headRefOid,url,changedFiles");
  if (
    args.expectHead !== undefined &&
    first.head !== args.expectHead.toLowerCase()
  )
    ctx.fail("HEAD_MOVED", `PR #${ctx.number} head moved`);
  const files = await readPrFiles(ctx, first.row.changedFiles);
  const after = await view("state,headRefOid,url");
  if (after.head !== first.head || after.state !== first.state)
    ctx.fail(
      "HEAD_MOVED",
      `PR #${ctx.number} head moved while files were read`,
    );
  return {
    number: ctx.number,
    repository: ctx.pinned,
    url: after.url,
    state: after.state,
    head: after.head,
    files,
  };
}
