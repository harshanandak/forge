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
type Executable = ReturnType<ProcessPort["resolve"]>;
const MAX_GIT_OUTPUT_BYTES = 1_048_576;
const DATE_PATTERN =
  /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;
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
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
const recheckRecord = (
  name: string,
  recordDate: string,
  paths: readonly string[],
): RecheckRecord => ({ name, recordDate, paths });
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
function verifiedDate(text: string): string | undefined {
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  const value = /^verified:\s*(.+?)\s*$/m.exec(header ?? "")?.[1];
  const date = value?.replace(/^['"]|['"]$/g, "");
  return date !== undefined && DATE_PATTERN.test(date) ? date : undefined;
}
export function contextRecheckRecords(
  projectRoot: string,
  issue: string,
): readonly RecheckRecord[] {
  const reader = createContextDocReader(projectRoot);
  const index = scanContextDocs(reader, CONTEXT_DOCS_ROOT, {
    maxFileBytes: 1_048_576,
  });
  return (index.byLink.get(issue) ?? []).flatMap((doc) => {
    const live = liveContextDoc(reader, `${CONTEXT_DOCS_ROOT}/${doc.path}`);
    if (
      live === undefined ||
      live.parsed.id !== doc.id ||
      live.parsed.kind !== doc.kind
    )
      return [];
    const paths = extractCitedPaths(live.parsed.body);
    return paths.length === 0
      ? []
      : [
          recheckRecord(
            doc.id,
            verifiedDate(live.text) ?? live.parsed.updated,
            paths,
          ),
        ];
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
    if (
      decision === undefined ||
      decision.status !== "adopted" ||
      typeof decision.id !== "string" ||
      typeof decision.updatedAt !== "string"
    )
      return [];
    const direct = strings(decision.evidence).flatMap((entry) => {
      const path = cleanCitation(entry);
      return path !== undefined && /[/.]/.test(path) ? [path] : [];
    });
    const paths = [
      ...new Set([...direct, ...extractCitedPaths(JSON.stringify(decision))]),
    ];
    if (paths.length === 0 || !namesIssue(JSON.stringify(decision), issue))
      return [];
    const verified =
      text(decision.verified) ??
      text(decision.adoptedAt) ??
      text(object(decision.approval)?.at);
    return [recheckRecord(decision.id, verified ?? decision.updatedAt, paths)];
  });
}
export function parseGitLogDates(
  output: string,
): ReadonlyMap<string, string> | undefined {
  const dates = new Map<string, string>();
  if (output.trim() === "") return dates;
  const parts = output.split("\x1e").slice(1);
  if (parts.length === 0 || parts.length % 2 !== 0) return undefined;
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
  readonly executable: Executable;
  readonly env: Readonly<Record<string, string>>;
  readonly remainingMs: () => number;
  readonly stat?: (path: string) => number | undefined;
  readonly signal?: AbortSignal;
}): Promise<RecheckOutcome> {
  const records = input.records.filter((record) => record.paths.length > 0);
  if (records.length === 0) return { kind: "empty" };
  if (input.executable.kind !== "resolved")
    return unavailable("git executable is unavailable");
  const env = Object.fromEntries(
    Object.entries(input.env).filter(([name]) => !/^GIT_/i.test(name)),
  );
  env.GIT_LITERAL_PATHSPECS = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  const executable = input.executable;
  const fail = (reason: string): never => {
    throw new Error(reason);
  };
  const git = async (
    label: "rev-parse" | "diff" | "log",
    args: readonly string[],
  ): Promise<string> => {
    const remaining = Math.floor(input.remainingMs());
    if (remaining <= 0) fail(`git ${label} timed out`);
    const result = await input.process
      .run(executable, args, {
        cwd: input.root,
        env,
        timeoutMs: remaining,
        maxOutputBytes: MAX_GIT_OUTPUT_BYTES,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      .catch(() => fail(`git ${label} is unavailable`));
    if (result.timedOut) fail(`git ${label} timed out`);
    if (result.truncated) fail(`git ${label} output is incomplete`);
    if (result.exitCode !== 0) fail(`git ${label} is unavailable`);
    return result.stdout;
  };
  try {
    const paths = [
      ...new Set(records.flatMap((record) => record.paths)),
    ].sort();
    const shallow = await git("rev-parse", [
      "rev-parse",
      "--is-shallow-repository",
    ]);
    if (shallow.trim() === "true") return unavailable("the clone is shallow");
    if (shallow.trim() !== "false")
      return unavailable("the clone depth is unknown");
    const spec = ["--", ...paths];
    const diff = await git("diff", [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      "HEAD",
      ...spec,
    ]);
    const log = await git("log", [
      "log",
      "--format=%x1e%cI%x1e",
      "--name-only",
      "--no-renames",
      ...spec,
    ]);
    const dates = parseGitLogDates(log);
    if (dates === undefined) return unavailable("git log output is unreadable");
    const dirty = new Set(diff.split("\0").filter((path) => path !== ""));
    const stat = input.stat ?? ((path: string) => fileMtime(input.root, path));
    const hints: RecheckHint[] = [];
    for (const record of records) {
      const recordMs = parseDateMs(record.recordDate);
      for (const path of record.paths) {
        let changedAt = dates.get(path);
        let changedMs =
          changedAt === undefined ? undefined : Date.parse(changedAt);
        if (dirty.has(path)) {
          const modified = stat(path);
          if (modified === undefined)
            return unavailable("uncommitted file metadata is unavailable");
          if (changedMs === undefined || modified > changedMs) {
            changedMs = modified;
            changedAt = new Date(modified).toISOString();
          }
        }
        if (
          changedAt !== undefined &&
          changedMs !== undefined &&
          Math.floor(changedMs / 1000) >=
            Math.floor((Number.isNaN(recordMs) ? 0 : recordMs) / 1000)
        )
          hints.push({
            record: record.name,
            path,
            changedAt,
            recordDate: record.recordDate,
          });
      }
    }
    return hints.length === 0
      ? { kind: "unchanged" }
      : { kind: "hints", hints };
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
