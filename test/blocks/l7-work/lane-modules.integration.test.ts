import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCloneFiles } from "../../../src/adapters/fs/clone-files.ts";
import { checkLaneModules } from "../../../src/blocks/work/lane-modules.ts";
import { childStdoutSync } from "./child-stdout-fixture.ts";

test("forced removal deletes the only copy of a submodule commit even after switching back to a pushed HEAD", async () => {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-module-")),
  );
  const lanes = join(root, ".worktrees");
  const lane = join(lanes, "lane"),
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
    git(
      root,
      "update-index",
      "--add",
      "--cacheinfo",
      "160000",
      git(root, "rev-parse", "HEAD"),
      "inner",
    );
    git(root, "commit", "-m", "nested module");
    git(root, "clone", "--bare", ".", "remote.git");
    git(root, "rm", "--cached", "inner");
    git(root, "submodule", "add", join(root, "remote.git"), "lib");
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");
    git(root, "add", ".gitignore");
    git(root, "commit", "-am", "module");
    git(root, "worktree", "add", "--detach", lane);
    const common = join(root, ".git");
    let histories = 0;
    const inspect = (retained = false) =>
      checkLaneModules(
        {
          ...createCloneFiles({
            projectRoot: lane,
            gitDirectory: common,
            commonDirectory: common,
            read: true,
            write: false,
            signal: new AbortController().signal,
          }),
          list: (path) => readdirSync(join(common, path)),
          inspect: (path) =>
            existsSync(join(common, path))
              ? { regular: true, executable: false, size: 1 }
              : undefined,
          roots: { project: lane, common, git: root },
        },
        lane,
        lanes,
        retained ? "" : git(lane, "ls-files", "--stage", "-z"),
        existsSync(join(common, "worktrees/lane/modules"))
          ? "worktrees/lane/modules"
          : undefined,
        (args, cwd) => {
          if (args.includes("rev-list")) histories++;
          return Promise.resolve(git(cwd, ...args));
        },
        (message) => {
          throw new Error(message);
        },
      );
    mkdirSync(join(lane, "node_modules"));
    writeFileSync(join(lane, "node_modules", "ignored"), "cache");
    expect(git(lane, "status", "--ignored", "--porcelain")).toContain(
      "!! node_modules/",
    );
    expect(await inspect()).toBe(true);
    writeFileSync(join(child, "draft"), "work");
    await expect(inspect()).rejects.toThrow("lib: cannot read");
    rmSync(child, { recursive: true });
    expect(await inspect()).toBe(true);
    git(lane, "submodule", "update", "--init");
    const data = git(child, "rev-parse", "--absolute-git-dir");
    const pushed = git(child, "rev-parse", "HEAD");
    expect(await inspect()).toBe(true);
    expect(await inspect(true)).toBe(true);
    git(lane, "submodule", "deinit", "-f", "lib");
    histories = 0;
    expect(await inspect()).toBe(true);
    expect(histories).toBe(1);
    git(lane, "submodule", "update", "--init");
    const nested = join(child, "inner", "draft");
    writeFileSync(nested, "work");
    await expect(inspect()).rejects.toThrow("lib/inner: cannot read");
    rmSync(nested);
    writeFileSync(join(child, "draft"), "work");
    await expect(inspect()).rejects.toThrow("untracked");
    git(child, "stash", "push", "-u");
    await expect(inspect()).rejects.toThrow("stash");
    git(lane, "submodule", "deinit", "-f", "lib");
    await expect(inspect()).rejects.toThrow("lib: move the submodule stash");
    git(lane, "submodule", "update", "--init");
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
    git(lane, "submodule", "deinit", "-f", "lib");
    await expect(inspect()).rejects.toThrow("lib: push");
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
    const options = new Set<string>();
    const inspection = checkLaneModules(
      {
        lane: () => "worktree",
        list: () => [],
        inspect: () => undefined,
        roots: { project: "lane", common: "common", git: "git" },
      },
      "lane",
      ".worktrees",
      "160000 abc 0\touter\0",
      undefined,
      (args, cwd) => {
        for (const arg of args) options.add(arg);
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
    expect(options.has("--no-lazy-fetch")).toBe(false);
  }
}, 30_000);

for (const scenario of ["tag", "old Git", "deinit", ".vendor/child"]) {
  test(`lane submodule inspection handles ${scenario}`, async () => {
    const root = realpathSync.native(
      mkdtempSync(join(tmpdir(), "forge-close-")),
    );
    const lanes = join(root, ".worktrees");
    const lane = join(lanes, "lane");
    const path = scenario.startsWith(".") ? scenario : "lib";
    const child = join(lane, path);
    const common = join(root, ".git");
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
        { cwd, timeout: 5000 },
      );
      if (result.status !== 0) throw new Error(result.stderr);
      return result.stdout.trim();
    }
    try {
      git(root, "init", "-b", "main");
      git(root, "commit", "--allow-empty", "-m", "base");
      git(root, "submodule", "add", root, path);
      git(root, "commit", "-am", "module");
      git(root, "worktree", "add", "--detach", lane);
      git(lane, "submodule", "update", "--init");
      const files = createCloneFiles({
        projectRoot: lane,
        gitDirectory: common,
        commonDirectory: common,
        read: true,
        write: false,
        signal: new AbortController().signal,
      });
      const inspect = () =>
        checkLaneModules(
          {
            ...files,
            roots: { project: lane, common, git: common },
          },
          lane,
          lanes,
          git(lane, "ls-files", "--stage", "-z"),
          "worktrees/lane/modules",
          (args, cwd) => {
            if (scenario === "old Git" && args.includes("--no-lazy-fetch"))
              throw new Error("unknown option");
            return Promise.resolve(git(cwd, ...args));
          },
          (message) => {
            throw new Error(message);
          },
        );
      if (scenario === "deinit") git(lane, "submodule", "deinit", "-f", path);
      expect(await inspect()).toBe(true);
      if (scenario === "old Git") {
        git(child, "config", "remote.origin.promisor", "true");
        await expect(inspect()).rejects.toThrow("Git 2.45");
      } else if (scenario === "tag" || scenario === "deinit") {
        if (scenario === "deinit") git(lane, "submodule", "update", "--init");
        git(child, "commit", "--allow-empty", "-m", "only here");
        git(child, "tag", "kept");
        git(child, "switch", "--detach", "HEAD^");
        if (scenario === "deinit") git(lane, "submodule", "deinit", "-f", path);
        await expect(inspect()).rejects.toThrow("remote branch");
      } else {
        for (const unsafe of [
          "../lib",
          "/lib",
          ".git/lib",
          "a/../lib",
          "C:/lib",
        ]) {
          expect(files.safeLanePath?.(unsafe, true)).toBe(false);
          expect(() => files.lane(lane, lanes, unsafe)).toThrow();
        }
        expect(files.safeLanePath?.(path)).toBe(false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
}
