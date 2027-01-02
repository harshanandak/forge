import { readFileSync } from "node:fs";
import { parseArgs, stripVTControlCharacters } from "node:util";
import {
  redactDiagnosticPaths,
  rootedPaths,
} from "../../src/contract/rooted-paths.ts";
import { command } from "./ci-drain.ts";
import { parse } from "./ci-failures.ts";

type Log = { pr: number; log: string };
const usage =
  "Usage: bun tools/workflows/ci-failure-clusters.ts [--json] (--input file | pr:log ... | --repo owner/name)";
const tempSegment =
  /(?:[\\/]_?temp[\\/]|[\\/](?:private[\\/]|var[\\/])?tmp[\\/])/i;
const safeBase = /^[A-Za-z0-9._-]+\.[A-Za-z0-9]+$/;
const failurePathPatterns = rootedPaths(/[^\r\n]*?(?=:\d+\b|[\r\n]|$)/u);
const failedConclusion = (value: string | undefined) =>
  ["failure", "timed_out"].includes((value ?? "").toLowerCase());

function redactPath(raw: string): string {
  if (tempSegment.test(raw)) return "<tmp>";
  const slash = Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("\\"));
  const base = slash >= 0 ? raw.slice(slash + 1) : "";
  return safeBase.test(base) ? `[redacted]/${base}` : "[redacted]";
}

export function normalizeFailureSignature(line: string): string {
  let normalized = stripVTControlCharacters(line)
    .replace(/^.*?\b\d{4}-\d\d-\d\dT[\d:.]+Z\s+/, "")
    .replace(
      /^\s*(?:\[(?:runner|worker|shard)[^\]]*\]\s*|\[?\d\d:\d\d:\d\d(?:\.\d+)?\]?\s+|##\[error\]\s*)+/i,
      "",
    );
  for (const pattern of failurePathPatterns)
    normalized = normalized.replace(pattern, redactPath);
  return redactDiagnosticPaths(normalized)
    .replace(/\bpid[=:\s]+\d+\b/gi, "<pid>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|seconds?|minutes?)\b/gi, "<duration>")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function signatures(log: string) {
  const { names } = parse(log);
  if (names.size) return names;
  const failures = new Set<string>();
  for (const raw of log.split("\n")) {
    const line = normalizeFailureSignature(raw);
    if (
      /^(?:error: )?Process completed with exit code|^error: script .* exited with code/i.test(
        line,
      )
    )
      continue;
    if (
      /\b(?:\w*error|fatal|failed|failure|exception|panic|fail)\b/i.test(
        line,
      ) &&
      !/^\d+ fail/i.test(line)
    )
      failures.add(line);
  }
  return failures;
}

export function clusterPrFailures(logs: readonly Log[]) {
  const groups = new Map<string, Set<number>>();
  for (const { pr, log } of logs) {
    for (const failure of signatures(log)) {
      const signature = normalizeFailureSignature(failure);
      const prs = groups.get(signature) ?? new Set<number>();
      prs.add(pr);
      groups.set(signature, prs);
    }
  }
  return Array.from(groups, ([signature, ids]) => ({
    signature,
    prs: [...ids].sort((a, b) => a - b),
    status: ids.size > 1 ? "shared" : "isolated",
  })).sort(
    (a, b) =>
      b.prs.length - a.prs.length || a.signature.localeCompare(b.signature),
  );
}

function records(value: unknown): Log[] {
  if (
    !Array.isArray(value) ||
    !value.every(
      (row: unknown): row is Log =>
        typeof row === "object" &&
        row !== null &&
        "pr" in row &&
        typeof row.pr === "number" &&
        Number.isSafeInteger(row.pr) &&
        row.pr > 0 &&
        "log" in row &&
        typeof row.log === "string",
    )
  )
    throw new Error("Expected an array of {pr: positive integer, log: string}");
  return value;
}

export function live(repo: string, run = command) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(usage);
  const prs = JSON.parse(
    run("gh", [
      "pr",
      "list",
      "--repo",
      repo,
      "--state",
      "open",
      "--limit",
      "1000",
      "--json",
      "number,statusCheckRollup",
    ]),
  ) as {
    number: number;
    statusCheckRollup: { conclusion?: string; detailsUrl?: string }[];
  }[];
  if (prs.length >= 1000) throw new Error("INCOMPLETE: 1000 or more open PRs");
  const logs: Log[] = [];
  for (const pr of prs) {
    for (const check of pr.statusCheckRollup) {
      if (!failedConclusion(check.conclusion)) continue;
      const id = /\/actions\/runs\/\d+\/job\/(\d+)/.exec(
        check.detailsUrl ?? "",
      )?.[1];
      if (!id) throw new Error(`Missing Actions job for #${pr.number}`);
      const log = run("gh", [
        "run",
        "view",
        "--repo",
        repo,
        "--job",
        id,
        "--log-failed",
      ]);
      if (!log) throw new Error(`Missing failed log for job ${id}`);
      logs.push({ pr: pr.number, log });
    }
  }
  return logs;
}

function read(path: string) {
  return readFileSync(path === "-" ? 0 : path, "utf8");
}

export function main(
  args: string[],
  load = read,
  write: (line: string) => void = console.log,
): number {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        input: { type: "string" },
        repo: { type: "string" },
      },
    });
    if (
      Number(values.input !== undefined) +
        Number(values.repo !== undefined) +
        Number(positionals.length > 0) !==
      1
    )
      throw new Error(usage);
    const logs =
      values.repo !== undefined
        ? live(values.repo)
        : values.input !== undefined
          ? records(JSON.parse(load(values.input)))
          : records(
              positionals.map((arg) => {
                const match = /^([1-9]\d*):(.+)$/.exec(arg);
                if (!match) throw new Error(usage);
                return { pr: Number(match[1]), log: load(match[2]!) };
              }),
            );
    const clusters = clusterPrFailures(logs);
    if (values.json) write(JSON.stringify({ ok: true, clusters }));
    else {
      write("Status\tPRs\tSignature");
      for (const { status, prs, signature } of clusters)
        write(
          `${status}\t${prs.map((pr) => "#" + pr).join(",")}\t${signature.slice(0, 160)}`,
        );
    }
    return 0;
  } catch (error) {
    if (args.includes("--json"))
      write(JSON.stringify({ ok: false, error: String(error) }));
    else console.error(String(error));
    return 2;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
