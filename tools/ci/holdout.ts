import { spawnSync as spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  realFileProbe as probe,
  resolveExecutable as which,
} from "../../src/adapters/process/resolve.ts";
import { gitExecutable } from "../git-executable.ts";

export const EXIT_NOT_YET_PINNED = 3;
const DIR = "test/holdout";
const TEST_FILE = /\.(?:holdout|test)\.(?:ts|mjs)$/;
const OPTS = { shell: false, windowsHide: true, timeout: 30_000 };
const REPORTER =
  'const C=["cancelledByParent","testAborted","testTimeoutFailure"];export default async function*(s){for await(const e of s){const d=e.data;if(e.type==="test:pass"||e.type==="test:fail")yield JSON.stringify({t:e.type,f:d.file,s:d.details?.type==="suite",k:d.skip!==undefined,o:d.todo!==undefined,c:e.type==="test:fail"&&C.includes(d.details?.error?.failureType)})+"\\n";else if(e.type==="test:summary")yield JSON.stringify({t:e.type,f:d.file,ok:d.success,n:d.counts})+"\\n"}}';
const COUNT_KEYS = [
  "tests",
  "passed",
  "failed",
  "cancelled",
  "skipped",
  "todo",
  "suites",
] as const;
type CountKey = (typeof COUNT_KEYS)[number];
type Counts = Record<CountKey, number>;
const zeroCounts = (): Counts => ({
  tests: 0,
  passed: 0,
  failed: 0,
  cancelled: 0,
  skipped: 0,
  todo: 0,
  suites: 0,
});
const sameCounts = (a: Counts, b: Counts): boolean =>
  COUNT_KEYS.every((k) => a[k] === b[k]);
const addCounts = (dst: Counts, src: Counts): boolean => {
  for (const k of COUNT_KEYS) {
    const next = dst[k] + src[k];
    if (!Number.isSafeInteger(next)) return false;
    dst[k] = next;
  }
  return true;
};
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
const key = (s: string, p: string) =>
  process.platform === "win32" ? resolve(s, p).toLowerCase() : resolve(s, p);
const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const git = (args: string[], cwd: string): Buffer => {
  const r = spawn(gitExecutable(), args, { ...OPTS, cwd, maxBuffer: 32e6 });
  if (r.error || r.signal || r.status !== 0) throw new Error(args[0]);
  return r.stdout;
};

function readCounts(v: unknown): Counts | undefined {
  if (!isRec(v)) return;
  const out = zeroCounts();
  for (const k of COUNT_KEYS) {
    const n = v[k];
    if (!isInt(n)) return;
    out[k] = n;
  }
  return out;
}

export function checkHoldoutReport(
  stdout: string,
  suite: string,
  tests: readonly string[],
): { tests: number; reason: string; malformed?: boolean } {
  const body = stdout.replace(/\r?\n$/, "");
  if (!body)
    return { tests: 0, reason: "missing end summary", malformed: true };
  const files = new Map<string, Counts>();
  const events = new Map<string, Counts>();
  let end: { success: boolean; counts: Counts } | undefined;
  for (const line of body.split(/\r?\n/)) {
    if (end)
      return { tests: 0, reason: "trailing report line", malformed: true };
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return { tests: 0, reason: "unparseable report line", malformed: true };
    }
    if (!isRec(raw) || typeof raw.t !== "string")
      return { tests: 0, reason: "unparseable report line", malformed: true };
    if (raw.t === "test:pass" || raw.t === "test:fail") {
      if (
        typeof raw.f !== "string" ||
        !raw.f ||
        typeof raw.s !== "boolean" ||
        typeof raw.k !== "boolean" ||
        typeof raw.o !== "boolean" ||
        typeof raw.c !== "boolean" ||
        (raw.t === "test:pass" && raw.c)
      )
        return { tests: 0, reason: "unparseable report line", malformed: true };
      const k = key(suite, raw.f);
      let c = events.get(k);
      if (!c) {
        c = zeroCounts();
        events.set(k, c);
      }
      if (raw.s) c.suites++;
      else {
        if (raw.k) c.skipped++;
        else if (raw.o) c.todo++;
        else if (raw.c) c.cancelled++;
        else if (raw.t === "test:fail") c.failed++;
        else c.passed++;
        c.tests++;
      }
    } else if (raw.t === "test:summary") {
      const counts = readCounts(raw.n);
      if (typeof raw.ok !== "boolean" || !counts)
        return { tests: 0, reason: "unparseable report line", malformed: true };
      if (raw.f === undefined) end = { success: raw.ok, counts };
      else if (typeof raw.f === "string" && raw.f) {
        const k = key(suite, raw.f);
        if (files.has(k))
          return {
            tests: 0,
            reason: "duplicate file summary",
            malformed: true,
          };
        files.set(k, counts);
      } else
        return { tests: 0, reason: "unparseable report line", malformed: true };
    } else
      return { tests: 0, reason: "unparseable report line", malformed: true };
  }
  if (!end) return { tests: 0, reason: "missing end summary", malformed: true };
  const ran = [...files.values()].reduce((a, c) => a + c.tests, 0);
  const selected = new Set(tests.map((f) => key(suite, f)));
  const empty = tests.filter(
    (f) => (files.get(key(suite, f))?.tests ?? 0) <= 0,
  );
  if (empty.length > 0)
    return { tests: ran, reason: `no test ran: ${empty.join(", ")}` };
  if (
    files.size !== selected.size ||
    [...files.keys()].some((k) => !selected.has(k)) ||
    [...events.keys()].some((k) => !selected.has(k))
  )
    return { tests: ran, reason: "file mismatch" };
  const sum = zeroCounts();
  for (const [k, c] of files) {
    const ev = events.get(k);
    if (!ev || !sameCounts(c, ev) || !addCounts(sum, c))
      return { tests: ran, reason: "count mismatch" };
  }
  const total =
    end.counts.passed +
    end.counts.failed +
    end.counts.cancelled +
    end.counts.skipped +
    end.counts.todo;
  if (!sameCounts(sum, end.counts) || total !== end.counts.tests)
    return { tests: ran, reason: "count mismatch" };
  if (!end.success) return { tests: ran, reason: "run failed" };
  if (ran <= 0) return { tests: ran, reason: "no test ran" };
  if (end.counts.passed !== end.counts.tests)
    return { tests: ran, reason: "incomplete pass" };
  return { tests: ran, reason: "" };
}

function list(ref: string, cwd: string) {
  const raw = git(["ls-tree", "-rz", "--full-tree", ref, "--", DIR], cwd);
  const rows = raw.length ? raw.toString("utf8").split("\0") : [];
  if (rows.length && rows.pop() !== "") throw new Error("ls-tree");
  return rows
    .map((row) => {
      const m = /^100(?:644|755) blob ([0-9a-f]{40})\t([\s\S]+)$/.exec(row);
      const oid = m?.[1];
      const path = m?.[2];
      if (!oid || !path || path.includes("\\")) throw new Error(row);
      if (/(?:^|\/)\.{0,2}(?:\/|$)/.test(path)) throw new Error(row);
      return { oid, path };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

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
  try {
    git(["merge-base", "--is-ancestor", base, head], target);
  } catch {
    return fail(base, `holdout: ${base} not ancestor of ${head}`);
  }
  const baseFiles = list(base, target);
  if (!baseFiles.length) {
    const pinned = list(head, target).length > 0;
    const msg = pinned ? `not yet pinned (base=${base})` : `no ${DIR} files`;
    return fail(base, `holdout: ${msg}`, pinned ? EXIT_NOT_YET_PINNED : 1);
  }
  const bin = resolve(target, opts.binPath ?? "dist/bin/forge.js");
  if (!fs.existsSync(bin)) return fail(base, `holdout: CLI missing: ${bin}`);
  const work = fs.realpathSync(
    fs.mkdtempSync(join(tmpdir(), "forge-holdout-")),
  );
  const suite = join(work, "s");
  const reporter = join(work, "r.mjs");
  try {
    for (const n of ["s", "h", "d"])
      fs.mkdirSync(join(work, n), { recursive: true });
    const pkg = '{"type":"module","private":true}';
    fs.writeFileSync(join(suite, "package.json"), pkg);
    fs.writeFileSync(reporter, REPORTER);
    const files: HoldoutResult["files"] = [];
    const lines = [`base=${base}`];
    const tests: string[] = [];
    for (const { oid, path } of baseFiles) {
      const data = git(["cat-file", "blob", oid], target);
      const dest = join(suite, path);
      fs.mkdirSync(dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
      const sha256 = createHash("sha256").update(data).digest("hex");
      files.push({ path, sha256 });
      lines.push(`${sha256}  ${path}`);
      if (TEST_FILE.test(path)) tests.push(path);
    }
    if (!tests.length)
      return {
        ...fail(base, [...lines, "holdout: no test files"].join("\n")),
        files,
      };
    const env: Record<string, string> = {};
    const drop =
      "NODE_OPTIONS NODE_PATH BUN_OPTIONS BUN_CONFIG BUN_CONFIG_FILE";
    for (const [k, v] of Object.entries(process.env))
      if (v !== undefined && !drop.split(" ").includes(k)) env[k] = v;
    const homes =
      "HOME USERPROFILE XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME";
    for (const k of homes.split(" ")) env[k] = join(work, "h");
    Object.assign(env, { FORGE_BIN: bin, FORGE_DEVICE_ROOT: join(work, "d") });
    const node = which("node", env, process.platform, probe);
    if (node.kind !== "resolved") throw new Error(node.reason);
    const run = spawn(
      node.path,
      [
        "--test",
        "--test-isolation=process",
        `--test-reporter=${pathToFileURL(reporter).href}`,
        "--test-reporter-destination=stdout",
        "--test-reporter=tap",
        "--test-reporter-destination=stderr",
        ...tests,
      ],
      { ...OPTS, cwd: suite, env, encoding: "utf8", timeout: timeoutMs },
    );
    const checked = checkHoldoutReport(run.stdout ?? "", suite, tests);
    const ran = checked.tests;
    const reason =
      run.error?.message ||
      (run.signal && `signal ${run.signal}`) ||
      (run.status !== 0 && `exit ${String(run.status)}`) ||
      checked.reason ||
      "";
    const output = [...lines, `tests=${String(ran)}`];
    const raw = (
      checked.malformed
        ? `${run.stderr ?? ""}\n${run.stdout ?? ""}`
        : (run.stderr ?? "")
    ).trim();
    if (reason) output.push(`FAIL: ${reason}`, raw);
    const res = fail(base, output.join("\n"), reason ? 1 : 0);
    return { ...res, files, tests: ran };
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
