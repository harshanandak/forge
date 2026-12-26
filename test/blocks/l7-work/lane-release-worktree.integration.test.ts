import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createProcessPort,
  laneCommands,
  laneGit,
  laneRepository,
  pullFiles,
} from "./lane-repository-fixture.ts";

function mergedFixture(sandbox: string) {
  const { repo, origin } = laneRepository(
    sandbox,
    ".worktrees/briefs/task.md",
    { base: "main", ignore: "secret\nnode_modules/\n" },
  );
  const git = (...args: string[]) => laneGit(args, repo);
  const url = "https://github.com/example/project";
  git("config", `url.${origin}.insteadOf`, url);
  git("remote", "set-url", "origin", url);
  const branch = "feature",
    worktree = join(repo, ".worktrees", "task");
  git("worktree", "add", "-b", branch, worktree);
  const local = (...args: string[]) => laneGit(args, worktree);
  const tracked = join(worktree, "tracked");
  writeFileSync(tracked, "feature\n");
  local("commit", "-am", "feature");
  const head = local("rev-parse", "HEAD");
  const merge = git(
    "commit-tree",
    head + "^{tree}",
    "-p",
    "main",
    "-m",
    "squash",
  );
  const pull = (state = "MERGED", repository = url) =>
    writeFileSync(
      join(sandbox, "bin", "pull.json"),
      JSON.stringify({
        state,
        headRefName: branch,
        headRefOid: head,
        baseRefName: "main",
        mergeCommit: { oid: merge },
        url: repository + "/pull/42",
      }),
    );
  pullFiles(sandbox);
  pull();
  return { repo, git, branch, worktree, local, tracked, head, merge, pull };
}

test("release verifies a squash landing and refuses unsafe unregistered worktrees", async () => {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "forge-release-")));
  let commands: Awaited<ReturnType<typeof laneCommands>> | undefined;
  try {
    const { repo, git, branch, worktree, local, tracked, head, merge, pull } =
      mergedFixture(sandbox);
    const port = createProcessPort({
      supervision: {
        cleanupTimeoutMs: 5000,
        pollIntervalMs: 25,
        drainTimeoutMs: 250,
        maxConcurrent: 1,
      },
    });
    let failure = "";
    commands = await laneCommands(sandbox, repo, undefined, {
      ...port,
      async run(executable, args, options) {
        if (failure && args[0] === "worktree" && args[1] === "remove") {
          if (failure === "unregister") {
            rmSync(join(worktree, ".git"));
            git("worktree", "prune", "--expire", "now");
          }
          const result = await port.run(executable, ["--version"], options);
          return { ...result, exitCode: 1 };
        }
        return port.run(executable, args, options);
      },
    });
    const { cli, good } = commands;
    const release = (path = worktree, ...flags: string[]) =>
      cli(["lane", "release", "--worktree", path, "--pr", "42", ...flags]);
    const refused = async (reason: RegExp, path = worktree) => {
      const reply = await release(path);
      expect(reply.ok, JSON.stringify(reply)).toBe(false);
      expect(reply.error?.message, JSON.stringify(reply)).toContain(path);
      expect(reply.error?.message).toMatch(reason);
      expect(existsSync(path)).toBe(true);
    };
    await refused(/not on main/);
    git("push", "origin", merge + ":refs/heads/main");
    pull("OPEN");
    await refused(/MERGED/);
    pull("MERGED", "https://github.com/example/other");
    await refused(/MERGED/);
    pull();
    git("worktree", "lock", worktree);
    await refused(/locked/);
    git("worktree", "unlock", worktree);
    const lock = join(repo, ".git", "forge-lane-task.lock");
    writeFileSync(lock, "busy");
    await refused(/run lock/);
    rmSync(lock);
    writeFileSync(tracked, "dirty");
    await refused(/not clean/);
    local("restore", "tracked");
    writeFileSync(join(worktree, "new"), "new");
    await refused(/not clean/);
    rmSync(join(worktree, "new"));
    for (const flag of ["skip-worktree", "assume-unchanged"]) {
      local("update-index", "--" + flag, "tracked");
      await refused(new RegExp(flag));
      local("update-index", "--no-" + flag, "tracked");
    }
    const { id } = await good("issue.create", { title: "Active lease" });
    await good("issue.claim", { id });
    const leased = join(repo, ".worktrees", String(id));
    git("worktree", "add", "-b", "leased", leased, head);
    await refused(/lease/, leased);
    const outside = join(sandbox, "outside");
    git("worktree", "add", "-b", "outside", outside, head);
    await refused(/\.worktrees/, outside);
    local("commit", "--allow-empty", "-m", "extra");
    const extra = local("rev-parse", "HEAD");
    await refused(/kept feature/);
    expect(git("rev-parse", branch)).toBe(extra);
    local("reset", "--soft", head);
    writeFileSync(join(worktree, "secret"), "private");
    await refused(/ignored/);
    const result = await release(worktree, "--discard-ignored");
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.result).toMatchObject({
      removed: true,
      worktree: ".worktrees/task",
    });
    expect(existsSync(worktree)).toBe(false);
    expect(git("branch", "--list", branch)).toBe("");
    mkdirSync(worktree);
    const manual =
      /no longer tracks.*worktree.*inspect.*delete.*yourself.*release again/i;
    await refused(manual);
    rmSync(worktree, { recursive: true });
    git("worktree", "add", "-b", branch, worktree, head);
    failure = "registered";
    await refused(/Retry forge lane release --worktree .* --pr 42/);
    failure = "unregister";
    await refused(manual);
    failure = "";
    await refused(manual);
    expect(readFileSync(tracked, "utf8")).toBe("feature\n");
    expect(git("rev-parse", branch)).toBe(head);
    rmSync(worktree, { recursive: true });

    pull("OPEN");
    expect((await release()).error?.message).toMatch(/MERGED/);
    expect(git("rev-parse", branch)).toBe(head);
    pull();
    expect((await release(join(sandbox, "missing"))).ok).toBe(false);
    const holder = join(repo, ".worktrees", "holder");
    git("worktree", "add", holder, branch);
    expect((await release()).result).toMatchObject({
      removed: false,
      keptBranch: branch,
    });
    git("worktree", "remove", holder);
    git("update-ref", "refs/heads/" + branch, extra, head);
    expect((await release()).result).toMatchObject({
      removed: false,
      keptBranch: branch,
    });
    expect(git("rev-parse", branch)).toBe(extra);
    git("update-ref", "refs/heads/" + branch, head, extra);
    expect((await release(".worktrees/task")).result).toEqual({
      removed: true,
      worktree: ".worktrees/task",
    });
    expect(git("branch", "--list", branch)).toBe("");
    expect((await release()).result).toEqual({
      removed: false,
      worktree: ".worktrees/task",
    });
    git("worktree", "add", "-b", "other", worktree, head);
    const other = await release(".worktrees/task");
    expect(other.ok, JSON.stringify(other)).toBe(true);
    expect(other.result).toMatchObject({ removed: true, keptBranch: "other" });
    expect(git("rev-parse", "other")).toBe(head);
  } finally {
    await commands?.dispose();
    rmSync(sandbox, { recursive: true, force: true });
  }
}, 30000);

async function releaseFixture(
  check: (fixture: {
    git: (...args: string[]) => string;
    worktree: string;
    release: () => ReturnType<Awaited<ReturnType<typeof laneCommands>>["cli"]>;
  }) => Promise<void>,
) {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "forge-release-")));
  let commands: Awaited<ReturnType<typeof laneCommands>> | undefined;
  try {
    const { repo, git, worktree, merge } = mergedFixture(sandbox);
    git("push", "origin", merge + ":refs/heads/main");
    commands = await laneCommands(sandbox, repo);
    const { cli } = commands;
    await check({
      git,
      worktree,
      release: () =>
        cli(["lane", "release", "--worktree", ".worktrees/task", "--pr", "42"]),
    });
  } finally {
    await commands?.dispose();
    rmSync(sandbox, { recursive: true, force: true });
  }
}

test("release clears only the missing merged worktree registration", async () => {
  await releaseFixture(async ({ git, worktree, release }) => {
    const sibling = worktree + "-other";
    git("worktree", "add", "-b", "other", sibling);
    rmSync(sibling, { recursive: true });
    rmSync(worktree, { recursive: true });
    const reply = await release();
    expect(reply.ok, JSON.stringify(reply)).toBe(true);
    expect(reply.result).toMatchObject({ removed: true });
    expect(git("worktree", "list", "--porcelain")).toContain(sibling);
    expect(git("branch", "--list", "feature")).toBe("");
  });
}, 30000);

test("release reports no removal when another checkout holds the branch", async () => {
  await releaseFixture(async ({ git, worktree, release }) => {
    git("worktree", "move", worktree, worktree + "-holder");
    expect((await release()).result).toMatchObject({
      removed: false,
      keptBranch: "feature",
    });
  });
}, 30000);

test("release suggests a complete command for discarded ignored files", async () => {
  await releaseFixture(async ({ worktree, release }) => {
    writeFileSync(join(worktree, "secret"), "private");
    const reply = await release();
    expect(reply.error?.message).toContain("ignored");
    expect(JSON.stringify(reply.error)).toContain(
      JSON.stringify([
        "forge",
        "lane",
        "release",
        "--worktree",
        ".worktrees/task",
        "--pr",
        "42",
        "--discard-ignored",
      ]),
    );
  });
}, 30000);
