import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitExecutable } from "../../tools/git-executable.ts";
import { promote, requiredJobs } from "../../tools/workflows/promote.ts";

test("promotion binds full dispatch evidence and fast-forward to the observed main", () => {
  const cwd = mkdtempSync(join(tmpdir(), "promotion-"));
  const env = {
    ...process.env,
    HOME: cwd,
    FORGE_HOME: cwd,
    FORGE_DEVICE_ROOT: cwd,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args: string[]) =>
    execFileSync(gitExecutable(), args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  try {
    git("init", "--bare", "-b", "main", ".");
    git("config", "receive.denyNonFastForwards", "true");
    git("remote", "add", "origin", cwd);
    let serial = 0;
    const commit = (parent?: string) =>
      git(
        "-c",
        "user.name=test",
        "-c",
        "user.email=t@example.org",
        "commit-tree",
        git("mktree"),
        "-m",
        String(++serial),
        ...(parent ? ["-p", parent] : []),
      );
    const main = commit(),
      middle = commit(main),
      sha = commit(middle),
      other = commit();
    const set = (branch: string, id: string) =>
      git("update-ref", "refs/heads/" + branch, id);
    set("main", main);
    set("dev", sha);
    const run = {
      id: 42,
      run_attempt: 2,
      event: "workflow_dispatch",
      path: ".github/workflows/ci.yml",
      head_sha: sha,
      head_branch: "dev",
      status: "completed",
      conclusion: "success",
    };
    const job = {
      run_id: 42,
      run_attempt: 2,
      head_sha: sha,
      status: "completed",
      conclusion: "success",
    };
    const jobs = requiredJobs.map((name) => ({ ...job, name }));
    const api = (url: string): unknown => {
      if (url.includes("ci.yml/runs")) return { workflow_runs: [run] };
      expect(url).toContain("runs/42/attempts/2/jobs?");
      return {
        total_count: jobs.length,
        jobs: url.endsWith("&page=2") ? jobs.slice(100) : jobs.slice(0, 100),
      };
    };
    const check = (id = sha) => promote("check", id, git, api);
    expect(() => check("abc")).toThrow("40");
    expect(() => check(other)).toThrow("dev");
    set("main", other);
    expect(() => check()).toThrow("ancestor");
    set("main", main);
    check();
    expect(git("rev-parse", "main")).toBe(main);
    const skippedMatrix =
      "Verify affected (ubuntu-latest, Node 24, shard ${{ matrix.shard }})";
    jobs.push({ ...job, name: skippedMatrix, conclusion: "skipped" });
    check();
    jobs[jobs.length - 1] = {
      ...job,
      name: skippedMatrix,
      conclusion: "failure",
    };
    expect(() => check()).toThrow(skippedMatrix);
    jobs.pop();
    for (const patch of [
      { head_sha: other },
      { head_branch: "main" },
      { event: "push" },
      { path: "other.yml" },
      { status: "queued" },
      { conclusion: "failure" },
      { tier: "quick" },
    ]) {
      const saved = { ...run };
      Object.assign(run, patch);
      expect(() => check()).toThrow();
      Object.assign(run, saved);
      Reflect.deleteProperty(run, "tier");
    }
    const windows = "Verify (windows-latest, Node 24, tests, shard 4/4)";
    const index = jobs.findIndex(({ name }) => name === windows);
    expect(index).toBeGreaterThan(-1);
    const removed = jobs.splice(index, 1);
    expect(() => check()).toThrow(windows);
    jobs.splice(index, 0, ...removed);
    const node26Shards = [
      "Verify Node 26 (windows-latest, tests) 1/3",
      "Verify Node 26 (windows-latest, tests) 2/3",
      "Verify Node 26 (windows-latest, tests) 3/3",
    ];
    for (const shard of node26Shards) {
      const shardIndex = jobs.findIndex(({ name }) => name === shard);
      expect(shardIndex).toBeGreaterThan(-1);
      const removedShard = jobs.splice(shardIndex, 1);
      expect(() => check()).toThrow(shard);
      jobs.splice(shardIndex, 0, ...removedShard);
    }
    const gate = jobs.pop()!;
    expect(() => check()).toThrow(gate.name);
    jobs.push(gate);
    for (const patch of [
      { run_id: 43 },
      { run_attempt: 1 },
      { head_sha: other },
      { status: "in_progress" },
      { conclusion: "skipped" },
      { conclusion: "cancelled" },
      { conclusion: "failure" },
    ]) {
      Object.assign(gate, job, patch);
      expect(() => check()).toThrow(gate.name);
    }
    Object.assign(gate, job);
    while (jobs.length < 100)
      jobs.push({ ...job, name: "Extra " + jobs.length });
    jobs.push({ ...job, name: "Last", conclusion: "failure" });
    expect(() => check()).toThrow("Last");
    jobs.pop();
    const terminal = { stdin: true, stderr: true };
    expect(() =>
      promote("advance", sha, git, api, {
        env: { ...env, CODEX_THREAD_ID: "agent" },
        terminal,
      }),
    ).toThrow("attended");
    const person = {
      env: { HOME: cwd, FORGE_HOME: cwd, FORGE_DEVICE_ROOT: cwd },
      terminal,
    };
    expect(() =>
      promote(
        "advance",
        sha,
        (...args) => {
          if (args.includes("push")) {
            expect(args.join(" ")).not.toMatch(/force|\+/);
            set("main", other);
          }
          return git(...args);
        },
        api,
        person,
      ),
    ).toThrow("main moved");
    expect(git("rev-parse", "main")).toBe(other);
    set("main", main);
    promote("advance", sha, git, api, person);
    expect(git("rev-parse", "main")).toBe(sha);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);
