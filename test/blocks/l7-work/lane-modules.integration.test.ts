import { expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLaneModules } from "../../../src/blocks/work/lane-modules.ts";
import { childStdoutSync } from "./child-stdout-fixture.ts";

test("forced removal deletes the only copy of a submodule commit even after switching back to a pushed HEAD", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-module-"));
  const lane = join(root, "lane"),
    child = join(lane, "lib");
  function git(cwd: string, ...args: string[]) {
    const result = childStdoutSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "protocol.file.allow=always",
        ...args,
      ],
      { cwd },
    );
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  }
  try {
    git(root, "init", "-b", "main");
    git(root, "commit", "--allow-empty", "-m", "base");
    git(root, "clone", "--bare", ".", "remote.git");
    git(root, "submodule", "add", join(root, "remote.git"), "lib");
    git(root, "commit", "-am", "module");
    git(root, "worktree", "add", "--detach", lane);
    git(lane, "submodule", "update", "--init");
    const data = git(child, "rev-parse", "--absolute-git-dir");
    const pushed = git(child, "rev-parse", "HEAD");
    const common = join(root, ".git");
    const inspect = (retained = false) =>
      checkLaneModules(
        {
          list: (path) => readdirSync(join(common, path)),
          inspect: (path) =>
            existsSync(join(common, path))
              ? { regular: true, executable: false, size: 1 }
              : undefined,
          roots: { project: lane, common, git: root },
        },
        lane,
        retained ? "" : git(lane, "ls-files", "--stage", "-z"),
        retained ? "worktrees/lane/modules" : undefined,
        (args, cwd) => Promise.resolve(git(cwd, ...args)),
        (message) => {
          throw new Error(message);
        },
      );
    expect(await inspect()).toBe(true);
    expect(await inspect(true)).toBe(true);
    writeFileSync(join(child, "draft"), "work");
    await expect(inspect()).rejects.toThrow("untracked");
    git(child, "stash", "push", "-u");
    await expect(inspect()).rejects.toThrow("stash");
    git(child, "stash", "drop");
    git(child, "switch", "-c", "local");
    git(child, "commit", "--allow-empty", "-m", "only here");
    const local = git(child, "rev-parse", "HEAD");
    await expect(inspect()).rejects.toThrow("lib: push");
    git(child, "switch", "--detach", pushed);
    expect(git(lane, "status", "--porcelain")).toBe("");
    await expect(inspect()).rejects.toThrow("lib: push");
    await expect(inspect(true)).rejects.toThrow("lib: push");
    expect(git(child, "rev-parse", "local")).toBe(local);
    expect(existsSync(data)).toBe(true);
    git(root, "worktree", "remove", "--force", lane);
    expect(existsSync(data)).toBe(false);
    expect(() =>
      git(join(root, "remote.git"), "cat-file", "-e", local),
    ).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("nested modules report the exact checkout on local history or read failure", async () => {
  for (const unreadable of [true, false]) {
    const inspection = checkLaneModules(
      {
        list: () => [],
        inspect: () => undefined,
        roots: { project: "lane", common: "common", git: "git" },
      },
      "lane",
      "160000 abc 0\touter\0",
      undefined,
      (args, cwd) => {
        if (cwd === "lane/outer/inner" && args.includes("rev-list")) {
          if (unreadable) throw new Error("broken");
          return Promise.resolve("local");
        }
        return Promise.resolve(
          args.includes("ls-files") ? "H 160000 abc 0\tinner\0" : "",
        );
      },
      (message) => {
        throw new Error(message);
      },
    );
    await expect(inspection).rejects.toThrow(
      unreadable
        ? "outer/inner: cannot read submodule (rev-list failed)"
        : "outer/inner: push",
    );
  }
}, 30_000);
