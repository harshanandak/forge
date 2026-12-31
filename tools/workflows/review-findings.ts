import { win32 } from "node:path";
import {
  rootedPaths,
  redactDiagnosticPaths,
} from "../../src/contract/rooted-paths.ts";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { command } from "./ci-drain.ts";
import { parse as parseFailures } from "./ci-failures.ts";

const repo = "harshanandak/forge";
const query = `query($pr:Int!,$endCursor:String){
repository(owner:"harshanandak",name:"forge"){pullRequest(number:$pr){
headRefOid reviewThreads(first:100,after:$endCursor){
totalCount pageInfo{hasNextPage endCursor}
nodes{id path line originalLine isResolved isOutdated comments(first:1){nodes{author{login} body}}}
}}}}`;
type Thread = {
  id: string;
  path: string;
  line: number | null;
  originalLine: number | null;
  isResolved: boolean;
  isOutdated: boolean;
  comments: { nodes: { author: { login: string } | null; body: string }[] };
};
type Snapshot = {
  headRefOid: string;
  reviewThreads: {
    nodes: Thread[];
    totalCount: number;
    pageInfo: { hasNextPage: boolean };
  };
};
type Page = {
  errors?: unknown;
  data: { repository: { pullRequest: Snapshot } };
};
type Source = { name: string; text: string; outdated?: boolean };
type Finding = {
  path: string | null;
  line: number | null;
  severity: "blocking" | "later";
  confirmed: "ran" | "read" | "unknown";
  sources: Source[];
  near: number[];
  outdated?: boolean;
  originalLine?: number;
  test?: string;
};

function threads(pr: number, head: string, gh: (args: string[]) => string) {
  const pages = JSON.parse(
    gh([
      "api",
      "graphql",
      "--paginate",
      "--slurp",
      "-f",
      "query=" + query,
      "-F",
      "pr=" + pr,
    ]),
  ) as Page[];
  const all = new Map<string, Thread>();
  const count = pages[0]?.data.repository.pullRequest.reviewThreads.totalCount;
  for (const [i, page] of pages.entries()) {
    const { headRefOid, reviewThreads: r } = page.data.repository.pullRequest;
    if (headRefOid !== head) throw Error("PR head changed");
    if (
      page.errors ||
      r.totalCount !== count ||
      r.pageInfo.hasNextPage !== i + 1 < pages.length
    )
      throw Error("Incomplete GitHub response");
    for (const t of r.nodes) {
      if (!t.id || all.has(t.id) || typeof t.isResolved !== "boolean")
        throw Error("Invalid review thread");
      all.set(t.id, t);
    }
  }
  if (all.size !== count) throw Error("Incomplete thread list");
  return [...all.values()].filter((t) => !t.isResolved);
}

function repositoryPaths(git: (args: string[]) => string) {
  let files: Set<string> | undefined;
  function resolve(raw: string) {
    const path = raw.replaceAll("\\", "/").replace(/^file:\/\//i, "/");
    if (!/^(?:[a-z]:\/|\/|~\/)/i.test(path)) return path;
    files ??= new Set(git(["ls-files", "-z", "--full-name", ":/"]).split("\0"));
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      const suffix = path.slice(i + 1);
      if (suffix && files.has(suffix)) return suffix;
    }
    return null;
  }
  const patterns = rootedPaths(/[^\r\n]*?(?=:\d+\b|[\r\n]|$)/u);
  function clean(text: string) {
    let result = text.replace(/file:\/\//gi, "/");
    for (const pattern of patterns)
      result = result.replace(pattern, (raw) => resolve(raw) ?? "[redacted]");
    return redactDiagnosticPaths(result);
  }
  return { resolve, clean };
}
export function collect(
  args: string[],
  read: (file: string) => string,
  gh: (args: string[]) => string,
  now: () => string,
  git = (args: string[]) => command("git", args),
) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      head: { type: "string" },
      answer: { type: "string", multiple: true },
      "ci-log": { type: "string", multiple: true },
    },
  });
  const pr = Number(positionals[0]),
    head = values.head?.toLowerCase();
  if (
    positionals.length !== 1 ||
    !Number.isSafeInteger(pr) ||
    pr < 1 ||
    !head ||
    !/^[a-f0-9]{40}$/.test(head) ||
    !values.answer?.length
  )
    throw Error("Expected <pr> --head <40 hex> --answer <name>=<file>");
  const findings: Finding[] = [],
    unparsed: Source[] = [];
  const { resolve, clean } = repositoryPaths(git);
  function add(item: Finding) {
    for (const source of item.sources) source.text = clean(source.text);
    if (item.test) item.test = clean(item.test);
    if (item.path) {
      const path = resolve(item.path);
      if (!path) {
        unparsed.push(
          ...item.sources.map((source) => ({
            ...source,
            text: "[redacted] " + source.text,
          })),
        );
        return;
      }
      item.path = path;
    }
    const match = findings.find((f) =>
      item.test !== undefined
        ? item.test === f.test
        : item.line !== null && item.line === f.line && item.path === f.path,
    );
    if (match) {
      match.sources.push(...item.sources);
      if (item.severity === "blocking") match.severity = "blocking";
      if (item.confirmed === "ran" || match.confirmed === "unknown")
        match.confirmed = item.confirmed;
      if (item.outdated) match.outdated = true;
      return;
    }
    for (const [i, f] of findings.entries()) {
      if (
        item.line !== null &&
        f.line !== null &&
        item.path === f.path &&
        Math.abs(item.line - f.line) <= 3
      ) {
        item.near.push(i + 1);
        f.near.push(findings.length + 1);
      }
    }
    findings.push(item);
  }
  function load(file: string, label: string) {
    try {
      return read(file);
    } catch {
      throw Error("Cannot read " + label);
    }
  }
  const answers = values.answer.map((spec) => {
    const at = spec.indexOf("=");
    if (at < 1 || at === spec.length - 1)
      throw Error("Expected --answer <name>=<file>");
    const name = win32.basename(spec.slice(0, at));
    const lines = load(
      spec.slice(at + 1),
      "answer for " + name + " (" + win32.basename(spec.slice(at + 1)) + ")",
    )
      .trim()
      .split(/\r?\n/);
    const first = lines[0]!;
    const verdict = /^(APPROVE|REJECT)\b/.exec(first)?.[1] ?? null;
    const oid = verdict && first.match(/\b[a-f0-9]{40}\b/i)?.[0]?.toLowerCase();
    const stale = !!oid && oid !== head;
    if (verdict && oid && /^(APPROVE|REJECT)\s+[a-f0-9A-F]{40}$/.test(first))
      lines.shift();
    if (!stale)
      for (const text of lines) {
        if (!text.trim()) continue;
        const m =
          /^\s*-\s+\[(blocking|later)\]\s+([^|]+?)\s*\|\s*(.+)\|\s*(ran|read)\s*$/.exec(
            text,
          );
        const loc = m?.[2]?.match(/^(.+?):([1-9]\d*)(?:-([1-9]\d*))?$/);
        if (
          !m ||
          !m[3]?.trim() ||
          !loc ||
          !Number.isSafeInteger(Number(loc[2])) ||
          Number(loc[3]) < Number(loc[2])
        ) {
          unparsed.push({ name, text: clean(text) });
          continue;
        }
        add({
          path: loc[1]!.replaceAll("\\", "/"),
          line: Number(loc[2]),
          severity: m[1] === "blocking" ? "blocking" : "later",
          confirmed: m[4] === "ran" ? "ran" : "read",
          sources: [{ name, text: m[3].trim() }],
          near: [],
        });
      }
    return { name, verdict, stale };
  });
  for (const file of values["ci-log"] ?? []) {
    const name = win32.basename(file);
    parseFailures(load(file, "CI log " + name), (test, text, path) =>
      add({
        test: path
          ? (resolve(path) ?? "[redacted]") + test.slice(path.length)
          : test,
        path,
        line: null,
        severity: "blocking",
        confirmed: "ran",
        sources: [{ name, text }],
        near: [],
      }),
    );
  }
  for (const t of threads(pr, head, gh)) {
    const c = t.comments.nodes[0];
    const line = t.isOutdated ? t.line : (t.line ?? t.originalLine);
    if (
      !t.path ||
      typeof t.isOutdated !== "boolean" ||
      !c ||
      typeof c.body !== "string" ||
      (line !== null && !Number.isSafeInteger(line))
    )
      throw Error("Invalid GitHub thread");
    add({
      path: t.path,
      ...(line === null && t.originalLine !== null
        ? { originalLine: t.originalLine }
        : {}),
      line,
      severity: "blocking",
      confirmed: "unknown",
      outdated: t.isOutdated,
      sources: [
        {
          name: "github:" + (c.author?.login ?? t.id),
          text: c.body,
          outdated: t.isOutdated,
        },
      ],
      near: [],
    });
  }
  if (
    gh([
      "pr",
      "view",
      String(pr),
      "--repo",
      repo,
      "--json",
      "headRefOid",
      "--jq",
      ".headRefOid",
    ]) !== head
  )
    throw Error("PR head changed");
  return {
    schema: "forge.review-findings/1",
    repo,
    pr,
    head,
    answers,
    findings,
    unparsed,
    checkedAt: now(),
  };
}

if (import.meta.main) {
  try {
    console.log(
      JSON.stringify(
        collect(
          process.argv.slice(2),
          (file) => readFileSync(file, "utf8"),
          (args) => command("gh", args),
          () => new Date().toISOString(),
        ),
      ),
    );
  } catch (error) {
    console.error(
      error instanceof Error
        ? redactDiagnosticPaths(error.message)
        : "Cannot read review inputs",
    );
    process.exitCode = 2;
  }
}
