import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_NOT_YET_PINNED, runHoldout } from "../../tools/ci/holdout.ts";
import { gitExecutable } from "../../tools/git-executable.ts";

setDefaultTimeout(30_000);
const BIN = "dist/bin/forge.js";
const GOOD = 'process.stdout.write("ok");';
const STRICT =
  'import a from "node:assert/strict";import {spawnSync} from "node:child_process";import {test} from "node:test";test("ok",{timeout:5000},()=>a.equal(spawnSync(process.execPath,[process.env.FORGE_BIN],{encoding:"utf8"}).stdout,"ok"));';

function withRepo(
  fn: (
    put: (r: string, d: string) => void,
    commit: (m: string) => string,
    git: (...a: string[]) => string,
    run: (b: string, t?: number) => ReturnType<typeof runHoldout>,
  ) => void,
): void {
  const dir = mkdtempSync(join(tmpdir(), "forge-holdout-repo-"));
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const r of ["AUTHOR", "COMMITTER"]) {
    env[`GIT_${r}_NAME`] = "T";
    env[`GIT_${r}_EMAIL`] = "t@e";
  }
  const git = (...a: string[]) =>
    spawnSync(gitExecutable(), a, {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true,
      env,
    }).stdout.trim();
  const put = (r: string, d: string) => {
    mkdirSync(join(dir, r, ".."), { recursive: true });
    writeFileSync(join(dir, r), d);
  };
  const commit = (m: string) => (
    git("add", "-A"),
    git("commit", "-m", m),
    git("rev-parse", "HEAD")
  );
  git("init", "-b", "main");
  try {
    fn(put, commit, git, (base, timeoutMs) =>
      runHoldout({ base, targetDir: dir, ...(timeoutMs ? { timeoutMs } : {}) }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("ignores weakened PR test and fails broken product", () =>
  withRepo((put, commit, _g, run) => {
    put(BIN, GOOD);
    put("test/holdout/s.holdout.ts", STRICT);
    const base = commit("base");
    const ok = run(base);
    expect(ok.exitCode).toBe(0);
    expect(ok.tests).toBe(1);
    expect(ok.output).toContain(`base=${base}`);
    expect(ok.output).toContain("  test/holdout/s.holdout.ts");
    put(BIN, 'process.stdout.write("no");');
    put(
      "test/holdout/s.holdout.ts",
      'import{test}from"node:test";test("w",{timeout:5000},()=>{});',
    );
    commit("weaken");
    expect(run(base).exitCode).toBe(1);
  }));

test("rejects missing, short, and non-ancestor bases", () =>
  withRepo((put, commit, git, run) => {
    put(BIN, GOOD);
    put("test/holdout/s.holdout.ts", STRICT);
    const base = commit("base");
    expect(run("").exitCode).toBe(1);
    expect(run(base.slice(0, 7)).exitCode).toBe(1);
    git("checkout", "--orphan", "other");
    put(BIN, GOOD);
    commit("other");
    expect(run(base).exitCode).toBe(1);
  }));

test("returns not-yet-pinned only when PR introduces holdout", () =>
  withRepo((put, commit, _g, run) => {
    put(BIN, GOOD);
    const base = commit("empty");
    expect(run(base).exitCode).toBe(1);
    put("test/holdout/s.holdout.ts", STRICT);
    commit("add");
    const r = run(base);
    expect(r.exitCode).toBe(EXIT_NOT_YET_PINNED);
    expect(r.output).toContain("not yet pinned");
  }));

test("fails on empty, skipped, or stopped runs", () =>
  withRepo((put, commit, _g, run) => {
    put(BIN, GOOD);
    const f = "test/holdout/c.holdout.ts";
    put(f, "export const x = 1;");
    expect(run(commit("e")).output).toContain("no test ran");
    put(f, 'import{test}from"node:test";test.skip("k",{timeout:5000},()=>{});');
    expect(run(commit("k")).output).toContain("skipped");
    put(
      f,
      'import{test}from"node:test";test("h",{timeout:5000},()=>new Promise(()=>{}));',
    );
    expect(run(commit("h"), 300).exitCode).toBe(1);
  }));
