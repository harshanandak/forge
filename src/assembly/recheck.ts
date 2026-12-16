import { statSync } from "node:fs";
import { join } from "node:path";
import {
  parseContextFrontmatter,
  scanContextDocs,
} from "../blocks/work/context-docs/index.ts";
import type { ProcessPort, SpawnOptions } from "../ports/process.ts";
import {
  CONTEXT_DOCS_ROOT,
  createContextDocReader,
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
type GitProcess = Pick<ProcessPort, "run">;

const MAX_GIT_OUTPUT_BYTES = 1_048_576;
const DATE_PATTERN =
  /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

function object(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function strings(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function cleanCitation(raw: string): string | undefined {
  let value = raw.trim();
  if (value.startsWith("<") && value.endsWith(">"))
    value = value.slice(1, -1);
  try {
    value = decodeURIComponent(value);
  } catch {
    return undefined;
  }
  value = value.split("#", 1)[0] ?? "";
  value = value.replace(/:\d+(?::\d+)?$/, "");
  if (
    value === "" ||
    /[\0-\x1f\x7f]/.test(value) ||
    value.startsWith("/") ||
    value.startsWith("\\\\") ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) ||
    value.split(/[\\/]/).includes("..")
  )
    return undefined;
  return value;
}

export function extractCitedPaths(text: string): readonly string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const citation =
    /`([^`\r\n]+)`|\[[^\]\r\n]*\]\((<[^>\r\n]+>|[^)\s]+)\)/g;
  for (const match of text.matchAll(citation)) {
    const value = cleanCitation(match[1] ?? match[2] ?? "");
    if (value !== undefined && !seen.has(value)) {
      seen.add(value);
      found.push(value);
    }
  }
  return found;
}

function verifiedDate(text: string): string | undefined {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  if (lines[0]?.trim() !== "---") return undefined;
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") return undefined;
    const match = /^verified:\s*(.+?)\s*$/.exec(line);
    if (match !== null) {
      const value = (match[1] ?? "").replace(/^['"]|['"]$/g, "");
      return DATE_PATTERN.test(value) ? value : undefined;
    }
  }
  return undefined;
}

export function contextRecheckRecords(
  projectRoot: string,
  issue: string,
): readonly RecheckRecord[] {
  const reader = createContextDocReader(projectRoot);
  const index = scanContextDocs(reader, CONTEXT_DOCS_ROOT, {
    maxFileBytes: 1_048_576,
  });
  const records: RecheckRecord[] = [];
  for (const doc of index.byLink.get(issue) ?? []) {
    const path = `${CONTEXT_DOCS_ROOT}/${doc.path}`;
    try {
      if (reader.isSymlink(path)) continue;
    } catch {
      continue;
    }
    const text = reader.read(path);
    if (text === undefined) continue;
    const parsed = parseContextFrontmatter(text);
    if (
      !parsed.ok ||
      parsed.value.classification === "secret-denied" ||
      parsed.value.id !== doc.id ||
      parsed.value.kind !== doc.kind
    )
      continue;
    const paths = extractCitedPaths(parsed.value.body);
    if (paths.length > 0)
      records.push({
        name: doc.id,
        recordDate: verifiedDate(text) ?? parsed.value.updated,
        paths,
      });
  }
  return records;
}

function untrustedText(value: unknown): string {
  const row = object(value);
  return typeof row?.text === "string" ? row.text : "";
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
  const records: RecheckRecord[] = [];
  for (const row of rows) {
    const decision = object(row);
    if (
      decision === undefined ||
      decision.status !== "adopted" ||
      typeof decision.id !== "string" ||
      typeof decision.updatedAt !== "string"
    )
      continue;
    const title = untrustedText(decision.title);
    const evidence = strings(decision.evidence);
    const rawTrail = strings(decision.rawTrail);
    const premises = strings(decision.premises);
    const assumptions = strings(decision.assumptions);
    const trigger =
      typeof decision.revisitTrigger === "string" ? decision.revisitTrigger : "";
    const prose = [title, ...evidence, ...rawTrail, ...premises, ...assumptions, trigger];
    if (!prose.some((text) => namesIssue(text, issue))) continue;
    const direct = evidence.flatMap((text) => {
      const value = cleanCitation(text);
      return value !== undefined && /[/.]/.test(value) ? [value] : [];
    });
    const paths = [
      ...new Set([...direct, ...prose.flatMap((text) => extractCitedPaths(text))]),
    ];
    if (paths.length === 0) continue;
    const approval = object(decision.approval);
    const verified =
      typeof decision.verified === "string"
        ? decision.verified
        : typeof decision.adoptedAt === "string"
          ? decision.adoptedAt
          : typeof approval?.at === "string"
            ? approval.at
            : undefined;
    records.push({
      name: decision.id,
      recordDate: verified ?? decision.updatedAt,
      paths,
    });
  }
  return records;
}

export function parseGitLogDates(
  output: string,
): ReadonlyMap<string, string> | undefined {
  const dates = new Map<string, string>();
  if (output.trim() === "") return dates;
  const entry = /\x1e([^\x1e\r\n]+)\x1e([\s\S]*?)(?=\x1e|$)/g;
  let matched = false;
  for (const match of output.matchAll(entry)) {
    matched = true;
    const date = match[1] ?? "";
    if (Number.isNaN(Date.parse(date))) return undefined;
    for (const path of (match[2] ?? "").split("\n")) {
      if (path === "") continue;
      const previous = dates.get(path);
      if (previous === undefined || Date.parse(date) > Date.parse(previous))
        dates.set(path, date);
    }
  }
  return matched ? dates : undefined;
}

function parseDateMs(value: string): number {
  const zoned =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(value)
      ? `${value}Z`
      : value;
  return Date.parse(zoned);
}

function sameOrAfter(changedMs: number, recordMs: number): boolean {
  return Math.floor(changedMs / 1000) >= Math.floor(recordMs / 1000);
}

function parseNullPaths(output: string): readonly string[] {
  return output.split("\0").filter((path) => path !== "");
}

export async function recheckRecords(input: {
  readonly root: string;
  readonly records: readonly RecheckRecord[];
  readonly process: GitProcess;
  readonly executable: Executable;
  readonly env: Readonly<Record<string, string>>;
  readonly remainingMs: () => number;
  readonly stat?: (path: string) => number | undefined;
  readonly signal?: AbortSignal;
}): Promise<RecheckOutcome> {
  const records = input.records.filter((record) => record.paths.length > 0);
  if (records.length === 0) return { kind: "empty" };
  if (input.executable.kind !== "resolved")
    return { kind: "unavailable", reason: "git executable is unavailable" };
  const executable = input.executable;
  const env = Object.fromEntries(
    Object.entries(input.env).filter(([name]) => !/^GIT_/i.test(name)),
  );
  env.GIT_LITERAL_PATHSPECS = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  const git = async (
    label: "rev-parse" | "diff" | "log",
    args: readonly string[],
  ): Promise<{ readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly reason: string }> => {
    const remaining = Math.floor(input.remainingMs());
    if (remaining <= 0)
      return { ok: false, reason: `git ${label} timed out` };
    try {
      const options: SpawnOptions = {
        cwd: input.root,
        env,
        timeoutMs: remaining,
        maxOutputBytes: MAX_GIT_OUTPUT_BYTES,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      };
      const result = await input.process.run(executable, args, options);
      if (result.timedOut)
        return { ok: false, reason: `git ${label} timed out` };
      if (result.truncated)
        return { ok: false, reason: `git ${label} output is incomplete` };
      if (result.exitCode !== 0)
        return { ok: false, reason: `git ${label} is unavailable` };
      return { ok: true, stdout: result.stdout };
    } catch {
      return { ok: false, reason: `git ${label} is unavailable` };
    }
  };
  const paths = [...new Set(records.flatMap((record) => record.paths))].sort();
  const shallow = await git("rev-parse", ["rev-parse", "--is-shallow-repository"]);
  if (!shallow.ok) return { kind: "unavailable", reason: shallow.reason };
  if (shallow.stdout.trim() === "true")
    return { kind: "unavailable", reason: "the clone is shallow" };
  if (shallow.stdout.trim() !== "false")
    return { kind: "unavailable", reason: "the clone depth is unknown" };
  const diff = await git("diff", [
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    "HEAD",
    "--",
    ...paths,
  ]);
  if (!diff.ok) return { kind: "unavailable", reason: diff.reason };
  const log = await git("log", [
    "log",
    "--format=%x1e%cI%x1e",
    "--name-only",
    "--no-renames",
    "--",
    ...paths,
  ]);
  if (!log.ok) return { kind: "unavailable", reason: log.reason };
  const dates = parseGitLogDates(log.stdout);
  if (dates === undefined)
    return { kind: "unavailable", reason: "git log output is unreadable" };
  const dirty = new Set(parseNullPaths(diff.stdout));
  const hints: RecheckHint[] = [];
  for (const record of records) {
    const recordMs = parseDateMs(record.recordDate);
    for (const path of record.paths) {
      let changedMs: number | undefined;
      let changedAt = dates.get(path);
      if (changedAt !== undefined) changedMs = Date.parse(changedAt);
      if (dirty.has(path)) {
        const stat =
          input.stat ??
          ((target: string) => {
            try {
              return statSync(join(input.root, target)).mtimeMs;
            } catch {
              return undefined;
            }
          });
        const modified = stat(path);
        if (modified === undefined)
          return {
            kind: "unavailable",
            reason: "uncommitted file metadata is unavailable",
          };
        if (changedMs === undefined || modified > changedMs) {
          changedMs = modified;
          changedAt = new Date(modified).toISOString();
        }
      }
      if (
        changedAt !== undefined &&
        changedMs !== undefined &&
        sameOrAfter(changedMs, Number.isNaN(recordMs) ? 0 : recordMs)
      )
        hints.push({
          record: record.name,
          path,
          changedAt,
          recordDate: record.recordDate,
        });
    }
  }
  return hints.length === 0 ? { kind: "unchanged" } : { kind: "hints", hints };
}

function oneLine(value: string): string {
  return value.replace(/\r\n|\r|\n/g, " ");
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
