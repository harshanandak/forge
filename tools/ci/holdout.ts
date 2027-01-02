import { spawnSync as spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
  const work = fs.mkdtempSync(join(tmpdir(), "forge-holdout-"));
  try {
    const suite = join(work, "s"),
      home = join(work, "h"),
      device = join(work, "d");
    for (const d of [suite, home, device]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(
      join(suite, "package.json"),
      '{"type":"module","private":true}',
    );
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
    const run = spawn(node.path, ["--test", "--test-reporter=tap", ...tests], {
      ...OPTS,
      cwd: suite,
      env,
      encoding: "utf8",
      timeout: timeoutMs,
    });
    const out = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
    const tap = (k: string) =>
      Number(
        [...out.matchAll(new RegExp(`^# ${k} (\\d+)$`, "gm"))].at(-1)?.[1],
      );
    const ran = tap("tests") || 0;
    const issues = ["skipped", "todo", "cancelled", "fail"].map(
      (k) => tap(k) > 0 && `${String(tap(k))} ${k}`,
    );
    const bad = [
      run.error?.message,
      run.signal && `signal ${run.signal}`,
      run.status !== 0 && `exit ${String(run.status)}`,
      ran <= 0 && "no test ran",
      ...issues,
      tap("pass") !== ran && "incomplete pass",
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
