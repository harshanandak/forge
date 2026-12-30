import { posix } from "node:path";
import { requireWorkReads } from "../registration.ts";
import type { ProcessPort } from "../ports/process.ts";
import {
  CONTEXT_DOCS_ROOT,
  createContextDocReader,
  liveContextDoc,
} from "./context-resources.ts";
import { issueIds } from "./issue-ids.ts";
import {
  filterAttributeArgs,
  filteredPaths,
  localGitEnv,
} from "./local-git.ts";
export interface RecheckRecord {
  readonly name: string;
  readonly recordDate: string;
  readonly paths: readonly string[];
}
export interface RecheckHint {
  readonly record: string;
  readonly path: string;
  readonly changedAt: string;
  readonly recordDate: string;
}
export type RecheckOutcome =
  | { readonly kind: "empty" }
  | { readonly kind: "unchanged" }
  | { readonly kind: "hints"; readonly hints: readonly RecheckHint[] }
  | { readonly kind: "unavailable"; readonly reason: string };
const UNCOMMITTED = "in uncommitted work";
const object = (value: unknown) =>
  typeof value === "object" && value !== null
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
const oneLine = (value: string) => value.replace(/\r\n|\r|\n/g, " ");
const unavailable = (reason: string): RecheckOutcome => ({
  kind: "unavailable",
  reason,
});
const text = (value: unknown) =>
  typeof value === "string" ? value : undefined;
const strings = (value: unknown): readonly string[] =>
  typeof value === "string"
    ? [value]
    : Object.values(object(value) ?? {}).flatMap(strings);
const LINE_SUFFIX = /(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)$/;
function linkTarget(raw: string): string {
  const target = raw.replace(/^<(.+)>$/, "$1").split("#", 1)[0] ?? "";
  try {
    return decodeURIComponent(target.replace(LINE_SUFFIX, ""));
  } catch {
    return "";
  }
}
function citedPath(value: string): string | undefined {
  const rejected =
    /^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/|\\\\)|\p{Cc}|(?:^|[\\/])\.\.(?:[\\/]|$)/u;
  if (value === "" || rejected.test(value)) return undefined;
  const normal = posix.normalize(value);
  return normal === "." || normal.endsWith("/") ? undefined : normal;
}
export function extractCitedPaths(text: string): readonly string[] {
  const found = new Set<string>();
  const citation =
    /`([^`\r\n]+)`|\[[^[\]\r\n]*\]\((<[^<>\r\n]+>|[^()\s]+)(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'))?[ \t]*\)/g;
  for (const match of text.matchAll(citation)) {
    const value = citedPath(
      match[1]?.trim().replace(LINE_SUFFIX, "") ?? linkTarget(match[2] ?? ""),
    );
    if (value !== undefined) found.add(value);
  }
  return [...found];
}
export const contextIssueIds = (projectRoot: string): readonly string[] => [
  ...requireWorkReads()
    .context.scanContextDocs(
      createContextDocReader(projectRoot),
      CONTEXT_DOCS_ROOT,
    )
    .byLink.keys(),
];
export const decisionIssueIds = (result: unknown): ReadonlySet<string> =>
  issueIds(strings(object(result)?.decisions).join("\n"));
export function contextRecheckRecords(
  projectRoot: string,
  issue: string | readonly string[],
): readonly RecheckRecord[] {
  const reader = createContextDocReader(projectRoot);
  const index = requireWorkReads().context.scanContextDocs(
    reader,
    CONTEXT_DOCS_ROOT,
  );
  const linked = new Map<string, (typeof index.docs)[number]>();
  for (const target of typeof issue === "string" ? [issue] : issue)
    for (const doc of index.byLink.get(target) ?? [])
      if (!linked.has(doc.id)) linked.set(doc.id, doc);
  return [...linked.values()]
    .sort(
      (a, b) =>
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    )
    .flatMap((doc) => {
      const live = liveContextDoc(reader, `${CONTEXT_DOCS_ROOT}/${doc.path}`);
      if (live === undefined) return [];
      if (live.parsed.id !== doc.id || live.parsed.kind !== doc.kind) return [];
      const paths = extractCitedPaths(live.parsed.body);
      if (paths.length === 0) return [];
      const recordDate = live.parsed.updated;
      return [{ name: doc.id, recordDate, paths }];
    });
}
function namesIssue(text: string, issue: string): boolean {
  const escaped = issue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `(^|[^A-Za-z0-9._-])${escaped}([^A-Za-z0-9._-]|$)`,
    "i",
  ).test(text);
}
export function decisionRecheckRecords(
  result: unknown,
  issue: string | readonly string[],
): readonly RecheckRecord[] {
  const rows = object(result)?.decisions;
  if (!Array.isArray(rows)) return [];
  const issues = typeof issue === "string" ? [issue] : issue;
  return rows.flatMap((row) => {
    const decision = object(row);
    const id = text(decision?.id);
    const updatedAt = text(decision?.updatedAt);
    if (
      decision === undefined ||
      decision.status !== "adopted" ||
      id === undefined ||
      updatedAt === undefined
    )
      return [];
    const prose = strings(decision).join("\n");
    const paths = extractCitedPaths(prose);
    if (
      paths.length === 0 ||
      !issues.some((target) => namesIssue(prose, target))
    )
      return [];
    const recordDate = text(decision.adoptedAt) ?? updatedAt;
    return [{ name: id, recordDate, paths }];
  });
}
export function parseGitLogDates(
  output: string,
): ReadonlyMap<string, string> | undefined {
  const dates = new Map<string, string>();
  if (output.trim() === "") return dates;
  const parts = output.split("\x1e").slice(1);
  if (parts.length % 2 !== 0 || !output.startsWith("\x1e")) return undefined;
  for (let index = 0; index < parts.length; index += 2) {
    const date = parts[index] ?? "";
    if (Number.isNaN(Date.parse(date))) return undefined;
    for (const path of (parts[index + 1] ?? "").split(/[\0\n]/)) {
      const seen = dates.get(path);
      if (path !== "" && (!seen || Date.parse(date) > Date.parse(seen)))
        dates.set(path, date);
    }
  }
  return dates;
}
function parseDateMs(value: string): number {
  return Date.parse(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(value)
      ? `${value}Z`
      : value,
  );
}
const seconds = (ms: number) => Math.floor(ms / 1000);
export async function recheckRecords(input: {
  readonly root: string;
  readonly records: readonly RecheckRecord[];
  readonly process: Pick<ProcessPort, "run">;
  readonly executable: ReturnType<ProcessPort["resolve"]>;
  readonly env: Readonly<Record<string, string>>;
  readonly remainingMs: () => number;
  readonly signal?: AbortSignal;
}): Promise<RecheckOutcome> {
  const records = input.records.filter((record) => record.paths.length > 0);
  if (records.length === 0) return { kind: "empty" };
  if (input.executable.kind !== "resolved")
    return unavailable("git executable is unavailable");
  const executable = input.executable;
  const env = localGitEnv(input.env);
  const fail = (reason: string): never => {
    throw new Error(reason);
  };
  const git = async (
    label: string,
    args: readonly string[],
  ): Promise<string> => {
    const remaining = Math.floor(input.remainingMs());
    if (remaining <= 0) fail(`git ${label} timed out`);
    const result = await input.process
      .run(executable, args, {
        cwd: input.root,
        env,
        timeoutMs: remaining,
        maxOutputBytes: 1_048_576,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      .catch(() => fail(`git ${label} is unavailable`));
    if (result.timedOut) fail(`git ${label} timed out`);
    if (result.truncated) fail(`git ${label} output is incomplete`);
    if (result.exitCode !== 0) fail(`git ${label} is unavailable`);
    return result.stdout;
  };
  try {
    const cited = records.flatMap((record) => record.paths);
    const paths = [...new Set(cited)].sort();
    const shallow = await git(
      "rev-parse",
      "rev-parse --is-shallow-repository".split(" "),
    );
    if (shallow.trim() === "true") return unavailable("the clone is shallow");
    if (shallow.trim() !== "false")
      return unavailable("the clone depth is unknown");
    const filtered = filteredPaths(
      await git("check-attr", filterAttributeArgs(paths)),
    );
    const comparable = paths.filter((path) => !filtered.has(path));
    const diff =
      comparable.length === 0
        ? ""
        : await git(
            "diff-index",
            "diff-index --numstat -z --relative --no-renames --no-ext-diff --no-textconv --ignore-submodules=dirty HEAD --"
              .split(" ")
              .concat(comparable),
          );
    const log = await git(
      "log",
      "log -c -z --format=%x1e%cI%x1e --name-only --relative --no-renames --"
        .split(" ")
        .concat(paths),
    );
    const dates = parseGitLogDates(log);
    if (dates === undefined) return unavailable("git log output is unreadable");
    const dirty = new Set(
      diff.split("\0").map((row) => row.split("\t").slice(2).join("\t")),
    );
    const hints: RecheckHint[] = [];
    for (const record of records) {
      const recordSeconds = seconds(parseDateMs(record.recordDate) || 0);
      const recordDate = record.recordDate;
      for (const path of record.paths) {
        const committed = dates.get(path);
        const changedAt = dirty.has(path) ? UNCOMMITTED : committed;
        if (
          changedAt === UNCOMMITTED ||
          (changedAt !== undefined &&
            seconds(Date.parse(changedAt)) >= recordSeconds)
        )
          hints.push({ record: record.name, path, changedAt, recordDate });
      }
    }
    if (hints.length === 0) return { kind: "unchanged" };
    return { kind: "hints", hints };
  } catch (error) {
    return unavailable(
      error instanceof Error ? error.message : "git evidence is unavailable",
    );
  }
}
export function formatRecheckSection(
  outcome: RecheckOutcome,
): string | undefined {
  if (outcome.kind === "empty") return undefined;
  if (outcome.kind === "unavailable")
    return `## Recheck\n\n- Recheck unavailable: ${oneLine(outcome.reason)}.\n`;
  if (outcome.kind === "unchanged")
    return "## Recheck\n\n- No cited tracked files changed after their record dates.\n";
  const lines = ["## Recheck", ""];
  for (const hint of outcome.hints.slice(0, 5))
    lines.push(
      `- ${oneLine(hint.record)} — ${oneLine(hint.path)} — changed ${oneLine(hint.changedAt)} — record ${oneLine(hint.recordDate)}`,
    );
  const rest = outcome.hints.length - 5;
  if (rest > 0) lines.push(`_${rest} more recheck hints are not shown._`);
  return `${lines.join("\n")}\n`;
}
