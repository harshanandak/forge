import { statSync } from "node:fs";
import { join } from "node:path";
import { scanContextDocs } from "../blocks/work/context-docs/index.ts";
import type { ProcessPort } from "../ports/process.ts";
import {
  CONTEXT_DOCS_ROOT,
  createContextDocReader,
  liveContextDoc,
} from "./context-resources.ts";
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
const SAFE_ENV =
  /^(PATH|PATHEXT|SystemRoot|WINDIR|ComSpec|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA)$/i;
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
function cleanCitation(raw: string): string | undefined {
  let value = raw.trim().replace(/^<(.+)>$/, "$1");
  try {
    value = decodeURIComponent(value);
  } catch {
    return undefined;
  }
  value = (value.split("#", 1)[0] ?? "").replace(/:\d+(?::\d+)?$/, "");
  const rejected =
    /^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/|\\\\)|[\0-\x1f\x7f]|(?:^|[\\/])\.\.(?:[\\/]|$)/;
  return value === "" || rejected.test(value) ? undefined : value;
}
export function extractCitedPaths(text: string): readonly string[] {
  const found: string[] = [];
  const citation = /`([^`\r\n]+)`|\[[^\]\r\n]*\]\((<[^>\r\n]+>|[^)\s]+)\)/g;
  for (const match of text.matchAll(citation)) {
    const value = cleanCitation(match[1] ?? match[2] ?? "");
    if (value !== undefined && !found.includes(value)) found.push(value);
  }
  return found;
}
export function contextRecheckRecords(
  projectRoot: string,
  issue: string,
): readonly RecheckRecord[] {
  const reader = createContextDocReader(projectRoot);
  const index = scanContextDocs(reader, CONTEXT_DOCS_ROOT);
  return (index.byLink.get(issue) ?? []).flatMap((doc) => {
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
  return new RegExp(`(^|[^A-Za-z0-9._-])${escaped}([^A-Za-z0-9._-]|$)`).test(
    text,
  );
}
export function decisionRecheckRecords(
  result: unknown,
  issue: string,
): readonly RecheckRecord[] {
  const rows = object(result)?.decisions;
  if (!Array.isArray(rows)) return [];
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
    const serialized = JSON.stringify(decision);
    const paths = extractCitedPaths(serialized);
    if (paths.length === 0 || !namesIssue(serialized, issue)) return [];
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
    for (const path of (parts[index + 1] ?? "").split("\n")) {
      if (path !== "" && !dates.has(path)) dates.set(path, date);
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
const fileMtime = (root: string, path: string) => {
  try {
    return statSync(join(root, path)).mtimeMs;
  } catch {
    return undefined;
  }
};
export async function recheckRecords(input: {
  readonly root: string;
  readonly records: readonly RecheckRecord[];
  readonly process: Pick<ProcessPort, "run">;
  readonly executable: ReturnType<ProcessPort["resolve"]>;
  readonly env: Readonly<Record<string, string>>;
  readonly remainingMs: () => number;
  readonly stat?: (path: string) => number | undefined;
  readonly signal?: AbortSignal;
}): Promise<RecheckOutcome> {
  const records = input.records.filter((record) => record.paths.length > 0);
  if (records.length === 0) return { kind: "empty" };
  if (input.executable.kind !== "resolved")
    return unavailable("git executable is unavailable");
  const executable = input.executable;
  const env = Object.fromEntries(
    Object.entries(input.env).filter(([name]) => SAFE_ENV.test(name)),
  );
  env.GIT_LITERAL_PATHSPECS = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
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
    const diff = await git(
      "diff",
      "diff --name-only -z --no-renames HEAD --".split(" ").concat(paths),
    );
    const log = await git(
      "log",
      "log --format=%x1e%cI%x1e --name-only --no-renames --"
        .split(" ")
        .concat(paths),
    );
    const dates = parseGitLogDates(log);
    if (dates === undefined) return unavailable("git log output is unreadable");
    const dirty = new Set(diff.split("\0").filter((path) => path !== ""));
    const stat = input.stat ?? ((path: string) => fileMtime(input.root, path));
    const hints: RecheckHint[] = [];
    for (const record of records) {
      const recordSeconds = seconds(parseDateMs(record.recordDate) || 0);
      const recordDate = record.recordDate;
      for (const path of record.paths) {
        let changedAt = dates.get(path);
        let changedMs = changedAt === undefined ? 0 : Date.parse(changedAt);
        if (dirty.has(path)) {
          const modified = stat(path);
          if (modified === undefined)
            return unavailable("uncommitted file metadata is unavailable");
          if (changedMs === 0 || modified > changedMs) {
            changedMs = modified;
            changedAt = new Date(modified).toISOString();
          }
        }
        if (changedAt !== undefined && seconds(changedMs) >= recordSeconds)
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
