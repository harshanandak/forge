import { spawnSync as spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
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
  'export default async function*(s){const files=Object.create(null);let last=null,dup=false;for await(const e of s){if(e.type!=="test:summary")continue;const{file,success,counts}=e.data;if(file!==undefined){dup||=Object.hasOwn(files,file);files[file]=counts.tests}else{dup||=!!last;last={success,counts}}}if(last&&!dup)yield JSON.stringify({...last,files})}';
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

function readReport(path: string, suite: string) {
  try {
    const r: unknown = JSON.parse(fs.readFileSync(path, "utf8"));
    if (!isRec(r) || typeof r.success !== "boolean") return;
    if (!isRec(r.counts) || !isRec(r.files)) return;
    const { tests, passed } = r.counts;
    if (!isInt(tests) || !isInt(passed)) return;
    const files = new Map<string, number>();
    for (const [p, n] of Object.entries(r.files)) {
      const k = key(suite, p);
      if (!isInt(n) || files.has(k)) return;
      files.set(k, n);
    }
    return { ok: r.success, tests, passed, files };
  } catch {
    return;
  }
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
  const reportPath = join(work, `${randomUUID()}.json`);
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
        "--test-reporter=tap",
        "--test-reporter-destination=stdout",
        `--test-reporter=${pathToFileURL(reporter).href}`,
        `--test-reporter-destination=${reportPath}`,
        ...tests,
      ],
      { ...OPTS, cwd: suite, env, encoding: "utf8", timeout: timeoutMs },
    );
    const report = readReport(reportPath, suite);
    const ran = [...(report?.files.values() ?? [])].reduce((a, n) => a + n, 0);
    const empty = report
      ? tests.filter((f) => (report.files.get(key(suite, f)) ?? 0) <= 0)
      : [];
    const reason =
      run.error?.message ||
      (run.signal && `signal ${run.signal}`) ||
      (run.status !== 0 && `exit ${String(run.status)}`) ||
      (!report
        ? "invalid report"
        : (!report.ok && "run failed") ||
          (empty.length > 0 && `no test ran: ${empty.join(", ")}`) ||
          (ran <= 0 && "no test ran") ||
          (report.passed !== report.tests && "incomplete pass")) ||
      "";
    const output = [...lines, `tests=${String(ran)}`];
    const raw = `${run.stdout ?? ""}\n${run.stderr ?? ""}`.trim();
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
