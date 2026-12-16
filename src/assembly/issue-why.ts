import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { ForgeFailure } from "../contract/failure.ts";
import { fenceUntrusted } from "../contract/untrusted.ts";
import type { UntrustedContent } from "../generated/types.ts";
import type { ProcessResult } from "../ports/process.ts";
import { issueIds, numberOf } from "./issue-ids.ts";
import { filterAttributeArgs, filteredPaths } from "./local-git.ts";

export type WhyGitResult = Pick<
  ProcessResult,
  "exitCode" | "stdout" | "stderr" | "timedOut" | "truncated"
>;

export interface IssueWhyDeps {
  readonly cloudBound: boolean;
  readonly realPath: (path: string) => string;
  readonly runGit: (
    args: readonly string[],
    cwd?: string,
  ) => Promise<WhyGitResult>;
  readonly issueShow?: (id: string) => Promise<unknown>;
  readonly issueLinks?: (url: string) => Promise<unknown>;
  readonly decisionList?: (input: {
    readonly status: "adopted";
  }) => Promise<unknown>;
}

type Rec = Readonly<Record<string, unknown>>;
type Status = "found" | "missing" | "unavailable";
type Flags = { truncated: boolean };

const shaPattern = /^[0-9a-f]{40}$/;
const zeroSha = "0".repeat(40);
const outputBytes = 4096;
const issueReads = 20;
const encoder = new TextEncoder();

const obj = (value: unknown): Rec | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Rec)
    : undefined;
const invalid = (message: string): never => {
  throw new ForgeFailure({ code: "INPUT_INVALID", message, retry: "never" });
};

export function parseWhyTarget(
  target: string,
): { readonly file: string; readonly line: number } | undefined {
  const match = /^(.*):([0-9]+)$/s.exec(target);
  if (match === null) return undefined;
  const file = match[1] ?? "";
  const line = Number(match[2]);
  return file === "" ||
    file.length > 4096 ||
    file.includes("\0") ||
    !Number.isSafeInteger(line) ||
    line < 1 ||
    line > 1_000_000
    ? undefined
    : { file, line };
}
function untrusted(
  flags: Flags,
  text: string,
  source: string,
  max: number,
): UntrustedContent {
  const clean = text
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  flags.truncated ||= [...clean].length > max;
  return fenceUntrusted([...clean].slice(0, max).join(""), source);
}

function below(root: string, file: string): string | undefined {
  const raw = relative(root, file);
  const path = raw.split(sep).join("/");
  return isAbsolute(raw) ||
    path === "" ||
    path === ".." ||
    path.startsWith("../")
    ? undefined
    : path;
}

function throughLinks(
  file: string,
  realPath: IssueWhyDeps["realPath"],
): string | undefined {
  try {
    return join(realPath(dirname(file)), basename(file));
  } catch {
    return undefined;
  }
}

function confined(
  repo: string,
  prefix: string,
  file: string,
  realPath: IssueWhyDeps["realPath"],
): string {
  const inside = below(repo, resolve(repo, prefix, file));
  if (inside !== undefined) return inside;
  const real = isAbsolute(file) ? throughLinks(file, realPath) : undefined;
  return (
    (real === undefined ? undefined : below(repo, real)) ??
    invalid("path is outside the repository")
  );
}

function base(file: string, line: number): Record<string, unknown> {
  const reason = "no commit traced";
  const characters = [...file];
  return {
    target: { file: characters.slice(0, 180).join(""), line },
    commit: { status: "unavailable", reason: "commit not traced" },
    pullRequest: { status: "unavailable", reason },
    issues: { status: "unavailable", reason, items: [] },
    decisions: { status: "unavailable", reason, items: [] },
    truncated: characters.length > 180,
  };
}

function finish(result: Record<string, unknown>, truncated: boolean) {
  result.truncated ||= truncated;
  const size = () => encoder.encode(JSON.stringify(result)).length;
  for (const key of ["decisions", "issues"]) {
    const items = obj(result[key])?.items;
    while (size() > outputBytes && Array.isArray(items) && items.length > 0) {
      items.pop();
      result.truncated = true;
    }
  }
  return result;
}

export function pullRequestUrl(
  origin: string,
  number: number,
): string | undefined {
  const match =
    /^(?:https?|ssh):\/\/(?:[^@/\s]+@)?([^@/:\s]+)(?::\d+)?\/([^/\s]+)\/([^/\s]+)$/.exec(
      origin,
    ) ?? /^(?:[^@/:\s]+@)?([^@/:\s]+):([^/\s]+)\/([^/\s]+)$/.exec(origin);
  const repository = match?.[3]?.replace(/\.git$/, "");
  return match === null || repository === undefined || repository === ""
    ? undefined
    : `https://${match[1]}/${match[2]}/${repository}/pull/${number}`;
}

async function linkedIssues(
  deps: IssueWhyDeps,
  git: (args: readonly string[]) => Promise<WhyGitResult>,
  pr: number | undefined,
): Promise<{ readonly ids: readonly string[]; readonly available: boolean }> {
  const none = { ids: [], available: true };
  if (pr === undefined || deps.cloudBound || deps.issueLinks === undefined)
    return none;
  const origin = await git(["config", "--get", "remote.origin.url"]);
  const url =
    failed(origin) || origin.truncated
      ? undefined
      : pullRequestUrl(origin.stdout.trim().replace(/\/$/, ""), pr);
  if (url === undefined) return none;
  try {
    const records = obj(await deps.issueLinks(url))?.records;
    if (!Array.isArray(records)) return { ids: [], available: false };
    return {
      ids: records.flatMap((record) => {
        const id = obj(obj(record)?.value)?.id;
        return typeof id === "string" ? [id] : [];
      }),
      available: true,
    };
  } catch {
    return { ids: [], available: false };
  }
}

const failed = (result: WhyGitResult) =>
  result.exitCode !== 0 || result.timedOut;

function parseBlame(stdout: string) {
  const sha = stdout.split(/\s+/, 1)[0] ?? "";
  if (!shaPattern.test(sha) && sha !== zeroSha) return undefined;
  let author: string | undefined;
  let seconds = Number.NaN;
  let subject: string | undefined;
  let boundary = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("author ")) author = line.slice(7);
    else if (line.startsWith("author-time ")) seconds = Number(line.slice(12));
    else if (line.startsWith("summary ")) subject = line.slice(8);
    else if (line === "boundary") boundary = true;
  }
  const date = new Date(seconds * 1000);
  if (
    author === undefined ||
    subject === undefined ||
    Number.isNaN(date.getTime())
  )
    return undefined;
  return {
    sha,
    author,
    subject,
    boundary,
    date: date.toISOString(),
  };
}

async function readIssue(
  deps: IssueWhyDeps,
  flags: Flags,
  id: string,
): Promise<Rec | undefined> {
  const absent = (status: Status, reason: string): Rec => ({
    id,
    status,
    reason,
    head: { status, reason },
  });
  if (deps.cloudBound || deps.issueShow === undefined)
    return absent(
      "unavailable",
      deps.cloudBound
        ? "cloud-bound: no network call"
        : "issue read not assembled",
    );
  let shown: Rec | undefined;
  try {
    shown = obj(await deps.issueShow(id));
  } catch (error) {
    const code = error instanceof ForgeFailure ? error.error.code : undefined;
    if (code === "INPUT_INVALID") return undefined;
    return code === "NOT_FOUND"
      ? absent("missing", "not in local store")
      : absent("unavailable", "issue read unavailable");
  }
  if (shown === undefined)
    return absent("unavailable", "issue record unreadable");
  const title = String(shown.title);
  const issueStatus = String(shown.status);
  return {
    id: typeof shown.id === "string" ? shown.id : id,
    status: "found",
    title: untrusted(flags, title, `issue ${id} title`, 100),
    issueStatus: [...issueStatus].slice(0, 40).join(""),
    head: {
      status: "missing",
      reason: "local record stores no Issue HEAD",
    },
  };
}

async function readDecisions(
  deps: IssueWhyDeps,
  flags: Flags,
  ids: readonly string[],
  read: (id: string) => Promise<Rec | undefined>,
): Promise<Rec> {
  const empty = (status: Status, reason: string): Rec => ({
    status,
    reason,
    items: [],
  });
  if (ids.length === 0) return empty("missing", "no issue id to match");
  if (deps.cloudBound || deps.decisionList === undefined)
    return empty(
      "unavailable",
      deps.cloudBound
        ? "cloud-bound: no network call"
        : "decisions not assembled",
    );
  let answer: Rec | undefined;
  try {
    answer = obj(await deps.decisionList({ status: "adopted" }));
  } catch {
    return empty("unavailable", "decision list unavailable");
  }
  if (!Array.isArray(answer?.decisions))
    return empty("unavailable", "decision list unreadable");
  const namesIssue = async (text: string) => {
    for (const named of issueIds(text)) {
      if (ids.includes(named)) return true;
      if (!ids.some((id) => numberOf(id) === numberOf(named))) continue;
      const resolved = (await read(named))?.id;
      if (ids.some((id) => id === resolved)) return true;
    }
    return false;
  };
  const found: Rec[] = [];
  for (const row of answer.decisions) {
    const decision = obj(row);
    if (decision?.status !== "adopted" || typeof decision.id !== "string")
      continue;
    const list = (value: unknown) =>
      Array.isArray(value) ? (value as unknown[]) : [];
    const text = [...list(decision.evidence), ...list(decision.rawTrail)];
    if (!(await namesIssue(text.join(" ")))) continue;
    const title = obj(decision.title)?.text;
    const name = typeof title === "string" ? title : decision.id;
    found.push({
      id: decision.id,
      status: "adopted",
      title: untrusted(flags, name, `decision ${decision.id}`, 100),
    });
  }
  if (answer.truncated === true) flags.truncated = true;
  if (found.length > 0) return { status: "found", items: found };
  return answer.truncated === true
    ? empty("unavailable", "decision list truncated before a match")
    : empty("missing", "no adopted decision names it");
}

export async function runIssueWhy(
  input: { target: string },
  deps: IssueWhyDeps,
): Promise<Record<string, unknown>> {
  const target = parseWhyTarget(input.target);
  if (target === undefined)
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message: "target must be <file>:<line>",
      retry: "never",
    });
  const stop = (file: string, reason: string, status: Status) => {
    const result = base(file, target.line);
    result.commit = { status, reason };
    return finish(result, false);
  };
  const top = await deps.runGit([
    "rev-parse",
    "--show-toplevel",
    "--is-shallow-repository",
    "--show-prefix",
  ]);
  const [repository = "", shallowText = "", ...prefixLines] =
    top.stdout.split(/\r?\n/);
  if (failed(top) || top.truncated || repository.trim() === "")
    return stop(
      target.file.split(/[\\/]/).at(-1) ?? "",
      "repository unavailable",
      "unavailable",
    );
  const repo = repository.trim();
  const prefix = prefixLines.join("\n").replace(/\n$/, "");
  const shallow = shallowText.trim() === "true";
  const path = confined(repo, prefix, target.file, deps.realPath);
  const missing = (reason: string) => stop(path, reason, "missing");
  const unavailable = (reason: string) => stop(path, reason, "unavailable");
  const git = (args: readonly string[]) => deps.runGit(args, repo);
  const tracked = await git(["ls-files", "-z", "--error-unmatch", "--", path]);
  if (
    failed(tracked) ||
    tracked.truncated ||
    !tracked.stdout.split("\0").includes(path)
  )
    return missing("file is untracked or absent from HEAD");
  const attributes = await git(filterAttributeArgs([path]));
  if (failed(attributes) || attributes.truncated)
    return unavailable("git attributes unavailable");
  if (filteredPaths(attributes.stdout).size > 0)
    return unavailable("file uses a git content filter");
  const range = `${target.line},${target.line}`;
  const blame = await git([
    "blame",
    "--no-textconv",
    "--porcelain",
    "-L",
    range,
    "--",
    path,
  ]);
  if (failed(blame) || blame.truncated) {
    const stderr = blame.stderr.toLowerCase();
    if (/has only [0-9]+ lines?|invalid line/.test(stderr))
      return missing("line past end of file");
    if (/directory/.test(stderr)) return missing("not a regular file");
    if (/no such path|not in head|cannot stat|did not match/.test(stderr))
      return missing("file is untracked or absent from HEAD");
    return stop(
      path,
      shallow ? "shallow clone: blame unavailable" : "git blame unavailable",
      shallow ? "missing" : "unavailable",
    );
  }
  const blamed = parseBlame(blame.stdout);
  if (blamed === undefined) return unavailable("blame output unreadable");
  if (blamed.sha === zeroSha) return missing("line is uncommitted");
  if (shallow && blamed.boundary) return missing("shallow clone boundary");
  const binary = await git([
    "grep",
    "-q",
    "-I",
    "-z",
    "-e",
    "",
    "HEAD",
    "--",
    path,
  ]);
  if (binary.exitCode === 1 && binary.stderr === "")
    return missing("file is binary");
  if (failed(binary) || binary.truncated)
    return unavailable("file type unavailable");
  const shown = await git(["log", "-1", "--format=%B", blamed.sha]);
  if (failed(shown) || shown.truncated)
    return stop(
      path,
      shallow ? "shallow clone: commit unavailable" : "commit unavailable",
      shallow ? "missing" : "unavailable",
    );
  const flags: Flags = { truncated: false };
  const prText = /(?:^|\s)\(#([1-9][0-9]*)\)\s*$/.exec(blamed.subject)?.[1];
  const pr = prText === undefined ? undefined : Number(prText);
  const result = base(path, target.line);
  result.commit = {
    status: "found",
    sha: blamed.sha,
    date: blamed.date,
    author: untrusted(flags, blamed.author, `git ${blamed.sha} author`, 80),
    subject: untrusted(flags, blamed.subject, `git ${blamed.sha} subject`, 180),
  };
  result.pullRequest =
    pr === undefined
      ? { status: "missing", reason: "no PR number in subject" }
      : { status: "found", number: pr };
  const reads = new Map<string, Rec | undefined>();
  const read = async (id: string) => {
    if (!reads.has(id)) {
      if (reads.size >= issueReads) {
        flags.truncated = true;
        return undefined;
      }
      reads.set(id, await readIssue(deps, flags, id));
    }
    return reads.get(id);
  };
  const byId = new Map<string, Rec>();
  const linked = await linkedIssues(deps, git, pr);
  const named = issueIds(`${blamed.subject}\n${shown.stdout}`);
  for (const id of new Set([...named, ...linked.ids])) {
    const item = await read(id);
    if (item !== undefined) byId.set(String(item.id), item);
  }
  const items = [...byId.values()];
  const status =
    (["found", "unavailable"] as const).find((value) =>
      items.some((item) => item.status === value),
    ) ?? "missing";
  result.issues = {
    status: items.length > 0 || linked.available ? status : "unavailable",
    ...(items.length > 0
      ? {}
      : {
          reason: linked.available
            ? "commit message names no issue"
            : "commit message names no issue; PR links unavailable",
        }),
    items,
  };
  result.decisions = await readDecisions(deps, flags, [...byId.keys()], read);
  return finish(result, flags.truncated);
}
