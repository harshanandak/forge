import { spawnSync as spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  realFileProbe,
  resolveExecutable,
} from "../../src/adapters/process/resolve.ts";
import { gitExecutable } from "../git-executable.ts";

export const EXIT_NOT_YET_PINNED = 3;
const DIR = "test/holdout";
const TEST_FILE = /\.(?:holdout|test)\.(?:ts|mjs)$/;
const OPTS = { shell: false, windowsHide: true, timeout: 30_000 };
const HOME_VARS =
  "HOME USERPROFILE XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME".split(" ");
const DROP =
  "NODE_OPTIONS NODE_PATH BUN_OPTIONS BUN_CONFIG BUN_CONFIG_FILE".split(" ");
const KEYS = [
  "tests",
  "passed",
  "failed",
  "cancelled",
  "skipped",
  "todo",
] as const;
const ISSUES = [
  ["skipped", "skipped"],
  ["todo", "todo"],
  ["cancelled", "cancelled"],
  ["failed", "fail"],
] as const;
const REPORTER =
  'export default async function*(s){for await(const e of s)if(e.type==="test:summary")yield JSON.stringify(e.data)+"\\n"}';
type Counts = Record<(typeof KEYS)[number], number>;
type Summary = { success: boolean; file?: string; counts: Counts };
type Report = {
  byFile: Map<string, Summary>;
  final?: Summary;
  invalid?: string;
};
const zero = (): Counts => ({
  tests: 0,
  passed: 0,
  failed: 0,
  cancelled: 0,
  skipped: 0,
  todo: 0,
});
const obj = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const fileKey = (suite: string, p: string) =>
  process.platform === "win32"
    ? resolve(suite, p).toLowerCase()
    : resolve(suite, p);

function parseReport(raw: string, suite: string): Report {
  const byFile = new Map<string, Summary>();
  let final: Summary | undefined;
  for (const line of raw.split(/\r?\n/).filter(Boolean)) {
    let data: unknown;
    try {
      data = JSON.parse(line);
    } catch {
      return { byFile, invalid: "invalid report" };
    }
    const r = obj(data),
      c = obj(r?.counts);
    if (
      !r ||
      !c ||
      typeof r.success !== "boolean" ||
      (r.file !== undefined && typeof r.file !== "string")
    )
      return { byFile, invalid: "invalid report" };
    const counts = zero();
    for (const k of KEYS) {
      const v = c[k];
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0)
        return { byFile, invalid: "invalid report" };
      counts[k] = v;
    }
    const s: Summary = {
      success: r.success,
      counts,
      ...(typeof r.file === "string" ? { file: r.file } : {}),
    };
    if (s.file === undefined) {
      if (final) return { byFile, invalid: "duplicate summary" };
      final = s;
    } else {
      const k = fileKey(suite, s.file);
      if (byFile.has(k)) return { byFile, invalid: "duplicate file summary" };
      byFile.set(k, s);
    }
  }
  return { byFile, ...(final ? { final } : {}) };
}
export type HoldoutResult = {
  exitCode: number;
  base: string;
  files: { path: string; sha256: string }[];
  tests: number;
  output: string;
};
const fail = (base: string, output: string, exitCode = 1): HoldoutResult => ({
  exitCode,
  base,
  files: [],
  tests: 0,
  output,
});

function git(args: string[], cwd: string): Buffer {
  const r = spawn(gitExecutable(), args, { ...OPTS, cwd, maxBuffer: 32e6 });
  if (r.error || r.signal || r.status !== 0) throw new Error(args[0]);
  return r.stdout;
}

function list(ref: string, cwd: string) {
  const raw = git(["ls-tree", "-rz", "--full-tree", ref, "--", DIR], cwd);
  const rows = raw.length ? raw.toString("utf8").split("\0") : [];
  if (rows.length && rows.pop() !== "") throw new Error("ls-tree");
  return rows
    .map((row) => {
      const m = /^100(?:644|755) blob ([0-9a-f]{40})\t([\s\S]+)$/.exec(row);
      const [oid, path] = [m?.[1], m?.[2]];
      const bad =
        !oid ||
        !path ||
        path.includes("\\") ||
        /(?:^|\/)\.{0,2}(?:\/|$)/.test(path);
      if (bad) throw new Error(`bad entry: ${row}`);
      return { oid, path };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

const envOf = (e: NodeJS.ProcessEnv) =>
  Object.fromEntries(
    Object.entries(e).filter((x): x is [string, string] => x[1] !== undefined),
  );

export function runHoldout(opts: {
  base: string;
  targetDir: string;
  binPath?: string;
  timeoutMs?: number;
}): HoldoutResult {
  const { base, targetDir, timeoutMs = 120_000 } = opts;
  const target = resolve(targetDir);
  if (!/^[0-9a-f]{40}$/.test(base) || !fs.existsSync(target))
    return fail(base, "holdout: invalid base or target");
  if (git(["cat-file", "-t", base], target).toString().trim() !== "commit")
    return fail(base, "holdout: not a commit");
  const head = git(["rev-parse", "--verify", "HEAD"], target).toString().trim();
  if (
    spawn(gitExecutable(), ["merge-base", "--is-ancestor", base, head], {
      ...OPTS,
      cwd: target,
    }).status !== 0
  )
    return fail(base, `holdout: ${base} not ancestor of ${head}`);
  const baseFiles = list(base, target);
  if (!baseFiles.length) {
    const pinned = list(head, target).length > 0;
    const msg = pinned
      ? `holdout: not yet pinned (base=${base})`
      : `holdout: no ${DIR} files`;
    return fail(base, msg, pinned ? EXIT_NOT_YET_PINNED : 1);
  }
  const bin = resolve(target, opts.binPath ?? "dist/bin/forge.js");
  if (!fs.existsSync(bin)) return fail(base, `holdout: CLI missing: ${bin}`);
  const work = fs.realpathSync(
    fs.mkdtempSync(join(tmpdir(), "forge-holdout-")),
  );
  try {
    const suite = join(work, "s"),
      home = join(work, "h"),
      device = join(work, "d"),
      reporter = join(work, "reporter.mjs"),
      report = join(work, "report.ndjson");
    for (const d of [suite, home, device]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(
      join(suite, "package.json"),
      '{"type":"module","private":true}',
    );
    fs.writeFileSync(reporter, REPORTER);
    const files: HoldoutResult["files"] = [];
    const lines = [`base=${base}`];
    const tests: string[] = [];
    for (const entry of baseFiles) {
      const data = git(["cat-file", "blob", entry.oid], target);
      const dest = join(suite, entry.path);
      fs.mkdirSync(dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
      const sha256 = createHash("sha256").update(data).digest("hex");
      files.push({ path: entry.path, sha256 });
      lines.push(`${sha256}  ${entry.path}`);
      if (TEST_FILE.test(entry.path)) tests.push(entry.path);
    }
    if (!tests.length)
      return {
        ...fail(base, [...lines, "holdout: no test files"].join("\n")),
        files,
      };
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FORGE_BIN: bin,
      FORGE_DEVICE_ROOT: device,
    };
    for (const k of HOME_VARS) env[k] = home;
    for (const k of DROP) delete env[k];
    const node = resolveExecutable(
      "node",
      envOf(env),
      process.platform,
      realFileProbe,
    );
    if (node.kind !== "resolved") throw new Error(node.reason);
    const run = spawn(
      node.path,
      [
        "--test",
        "--test-reporter=tap",
        "--test-reporter-destination=stdout",
        `--test-reporter=${pathToFileURL(reporter).href}`,
        `--test-reporter-destination=${report}`,
        ...tests,
      ],
      {
        ...OPTS,
        cwd: suite,
        env,
        encoding: "utf8",
        timeout: timeoutMs,
      },
    );
    const out = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
    const hasReport = fs.existsSync(report);
    const parsed = parseReport(
      hasReport ? fs.readFileSync(report, "utf8") : "",
      suite,
    );
    const totals = zero();
    const emptyFiles: string[] = [];
    for (const file of tests) {
      const s = parsed.byFile.get(fileKey(suite, file));
      if (!s || s.counts.tests <= 0) emptyFiles.push(file);
      if (!s) continue;
      for (const k of KEYS) totals[k] += s.counts[k];
    }
    const ran = totals.tests;
    const fc = parsed.final?.counts;
    const issues = ISSUES.map(([k, label]) => {
      const n = Math.max(totals[k], fc?.[k] ?? 0);
      return n > 0 && `${String(n)} ${label}`;
    });
    const bad = [
      run.error?.message,
      run.signal && `signal ${run.signal}`,
      run.status !== 0 && `exit ${String(run.status)}`,
      !hasReport && "missing report",
      parsed.invalid,
      hasReport && !parsed.invalid && !parsed.final && "missing summary",
      parsed.final &&
        !parsed.final.success &&
        (fc?.failed ?? 0) === 0 &&
        "run failed",
      hasReport &&
        !parsed.invalid &&
        emptyFiles.length > 0 &&
        `no test ran: ${emptyFiles.join(", ")}`,
      ...issues,
      fc && fc.tests !== ran && "incomplete summary",
      (totals.passed !== ran || (fc && fc.passed !== ran)) && "incomplete pass",
    ].filter(Boolean) as string[];
    lines.push(`tests=${String(ran)}`);
    const output = bad.length
      ? [...lines, `FAIL: ${bad.join("; ")}`, out.trim()].join("\n")
      : lines.join("\n");
    return { exitCode: bad.length ? 1 : 0, base, files, tests: ran, output };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [base = "", targetDir = "", ...rest] = process.argv.slice(2);
  const [b, t] = [rest.indexOf("--bin"), rest.indexOf("--timeout-ms")];
  const res = runHoldout({
    base,
    targetDir,
    ...(b >= 0 && rest[b + 1] ? { binPath: rest[b + 1]! } : {}),
    ...(t >= 0 && rest[t + 1] ? { timeoutMs: Number(rest[t + 1]) } : {}),
  });
  console.log(res.output);
  process.exitCode = res.exitCode;
}
