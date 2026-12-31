import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitExecutable } from "../../tools/git-executable.ts";
import { comparisonBase } from "../../tools/checks/comparison-base.ts";

test("a dev pull request excludes the main-only file and dev's prior work", () => {
  const cwd = mkdtempSync(join(tmpdir(), "comparison-"));
  try {
    const git = (...args: string[]) =>
      execFileSync(gitExecutable(), args, { cwd, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    const commit = (name: string) => {
      writeFileSync(join(cwd, name), name);
      git("add", name);
      git("commit", "-qm", name);
    };
    commit("common");
    commit("main-only");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "-q", "--detach", "HEAD^");
    commit("dev-only");
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
    commit("mine");
    const event = join(cwd, "event.json");
    writeFileSync(
      event,
      JSON.stringify({ pull_request: { base: { ref: "dev" } } }),
    );
    const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: event };
    const base = comparisonBase({ cwd, env });
    expect(git("diff", "--name-only", base + "...HEAD")).toBe("mine");
    expect(comparisonBase({ cwd, env: {} })).toBe("refs/remotes/origin/main");
    expect(comparisonBase({ cwd, env: { GITHUB_BASE_REF: "main" } })).toBe(
      "refs/remotes/origin/main",
    );
    expect(comparisonBase({ cwd, env, explicit: "HEAD^" })).toBe("HEAD^");
    expect(comparisonBase({ cwd, env: {}, apiBranch: () => "dev" })).toBe(base);
    expect(comparisonBase({ cwd, env: { GITHUB_EVENT_PATH: event } })).toBe(
      base,
    );
    const queue = { ...env, GITHUB_EVENT_NAME: "merge_group" };
    for (const branch of ["dev", "main"]) {
      writeFileSync(
        event,
        JSON.stringify({ merge_group: { base_ref: "refs/heads/" + branch } }),
      );
      expect(comparisonBase({ cwd, env: queue })).toBe(
        "refs/remotes/origin/" + branch,
      );
    }
    for (const base_ref of [undefined, "dev", "refs/heads/../main"]) {
      writeFileSync(event, JSON.stringify({ merge_group: { base_ref } }));
      expect(() => comparisonBase({ cwd, env: queue })).toThrow();
    }
    for (const branch of ["HEAD", "alias"])
      git("symbolic-ref", "refs/remotes/origin/" + branch, base);
    for (const branch of ["--output=x", "-x"])
      git("update-ref", "refs/remotes/origin/" + branch, "HEAD");
    for (const branch of ["HEAD", "alias", "--output=x", "-x", "../main", ""])
      expect(() =>
        comparisonBase({ cwd, env: {}, apiBranch: () => branch }),
      ).toThrow();
    writeFileSync(event, "{}");
    expect(() => comparisonBase({ cwd, env })).toThrow();
    expect(() =>
      comparisonBase({ cwd, env: { GITHUB_BASE_REF: "unknown" } }),
    ).toThrow();
    expect(() =>
      comparisonBase({ cwd, env: {}, apiBranch: () => undefined }),
    ).toThrow();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15000);
