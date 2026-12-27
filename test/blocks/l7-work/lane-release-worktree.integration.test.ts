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
import { basename, join, sep } from "node:path";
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

type Commands = Awaited<ReturnType<typeof laneCommands>>;

async function withRelease(
  check: (
    fixture: ReturnType<typeof mergedFixture> & {
      sandbox: string;
      call: Commands["call"];
      observe: (
        fn: (arg: string, leave?: string) => void | Promise<void>,
      ) => void;
      good: Commands["good"];
      release: (
        path?: string,
        ...flags: string[]
      ) => ReturnType<Commands["cli"]>;
      refused: (reason: RegExp, path?: string) => Promise<void>;
      failRemoval: (
        mode: "registered" | "unregister" | "unconfirmed" | "",
      ) => void;
    },
  ) => Promise<void>,
  landed = true,
) {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "forge-release-")));
  let commands: Commands | undefined;
  try {
    const fixture = mergedFixture(sandbox);
    const { repo, git, worktree, merge } = fixture;
    if (landed) git("push", "origin", merge + ":refs/heads/main");
    const port = createProcessPort({
      supervision: {
        cleanupTimeoutMs: 5000,
        pollIntervalMs: 25,
        drainTimeoutMs: 250,
        maxConcurrent: 1,
      },
    });
    let observer:
      ((arg: string, leave?: string) => void | Promise<void>) | undefined;
    let failure = "";
    commands = await laneCommands(sandbox, repo, undefined, {
      ...port,
      async run(executable, args, options) {
        await observer?.(args.slice(0, 2).join(" "), options?.leaveDirectory);
        if (failure && args[0] === "worktree" && args[1] === "remove") {
          if (failure === "unregister") {
            rmSync(join(worktree, ".git"));
            git("worktree", "prune", "--expire", "now");
          }
          const result = await port.run(executable, ["--version"], options);
          if (failure === "unconfirmed" && result.supervision)
            return {
              ...result,
              exitCode: 1,
              supervision: { ...result.supervision, confirmed: false },
            };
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
      expect(reply.error?.message, JSON.stringify(reply)).toContain(
        basename(path),
      );
      expect(JSON.stringify(reply)).not.toContain(basename(sandbox));
      expect(reply.error?.message).toMatch(reason);
      expect(existsSync(path)).toBe(true);
    };
    await check({
      ...fixture,
      call: commands.call,
      observe: (fn) => {
        observer = fn;
      },
      sandbox,
      good,
      release,
      refused,
      failRemoval(mode) {
        failure = mode;
      },
    });
  } finally {
    await commands?.dispose();
    rmSync(sandbox, { recursive: true, force: true });
  }
}

test("release requires a squash landing on main and a merged PR in the same repository", async () => {
  await withRelease(async ({ git, merge, pull, refused }) => {
    await refused(/not on main/);
    git("push", "origin", merge + ":refs/heads/main");
    pull("OPEN");
    await refused(/MERGED/);
    pull("MERGED", "https://github.com/example/other");
    await refused(/MERGED/);
  }, false);
}, 30000);

test("release respects worktree and run locks", async () => {
  await withRelease(async ({ repo, git, worktree, refused }) => {
    git("worktree", "lock", worktree);
    await refused(/locked/);
    git("worktree", "unlock", worktree);
    const lock = join(repo, ".git", "forge-lane-task.lock");
    writeFileSync(lock, "busy");
    await refused(/run lock/);
  });
}, 30000);

test("release refuses modified and untracked files", async () => {
  await withRelease(async ({ tracked, local, worktree, refused }) => {
    writeFileSync(tracked, "dirty");
    await refused(/not clean/);
    local("restore", "tracked");
    writeFileSync(join(worktree, "new"), "new");
    await refused(/not clean/);
  });
}, 30000);

test("release refuses hidden index changes", async () => {
  await withRelease(async ({ local, refused }) => {
    for (const flag of ["skip-worktree", "assume-unchanged"]) {
      local("update-index", "--" + flag, "tracked");
      await refused(new RegExp(flag));
      local("update-index", "--no-" + flag, "tracked");
    }
  });
}, 30000);

test("release protects leased and outside worktrees", async () => {
  await withRelease(async ({ good, repo, git, head, sandbox, refused }) => {
    const { id } = await good("issue.create", { title: "Active lease" });
    await good("issue.claim", { id });
    const leased = join(repo, ".worktrees", String(id));
    git("worktree", "add", "-b", "leased", leased, head);
    await refused(/lease/, leased);
    const outside = join(sandbox, "outside");
    git("worktree", "add", "-b", "outside", outside, head);
    await refused(/\.worktrees/, outside);
  });
}, 30000);

test("release keeps a branch ahead of the PR", async () => {
  await withRelease(async ({ local, refused, git, branch }) => {
    local("commit", "--allow-empty", "-m", "extra");
    const extra = local("rev-parse", "HEAD");
    await refused(/kept feature/);
    expect(git("rev-parse", branch)).toBe(extra);
  });
}, 30000);

test("release requires consent to discard ignored files", async () => {
  await withRelease(async ({ git, branch, worktree, refused, release }) => {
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
  });
}, 30000);

test("release requires manual cleanup of a recreated folder", async () => {
  await withRelease(async ({ git, worktree, branch, refused }) => {
    git("worktree", "remove", worktree);
    git("branch", "-D", branch);
    mkdirSync(worktree);
    const manual =
      /no longer tracks.*worktree.*inspect.*delete.*yourself.*release again/i;
    await refused(manual);
  });
}, 30000);

test("release distinguishes registered and unregistered removal failures", async () => {
  await withRelease(
    async ({ git, worktree, branch, head, tracked, failRemoval, refused }) => {
      const manual =
        /no longer tracks.*worktree.*inspect.*delete.*yourself.*release again/i;
      git("worktree", "remove", worktree);
      git("worktree", "add", worktree, branch);
      const checkedOut = readFileSync(tracked);
      failRemoval("registered");
      await refused(/Retry forge lane release --worktree .* --pr 42/);
      failRemoval("unregister");
      await refused(manual);
      failRemoval("");
      await refused(manual);
      expect(readFileSync(tracked)).toEqual(checkedOut);
      expect(git("rev-parse", branch)).toBe(head);
    },
  );
}, 30000);

test("release checks the PR and path even for a missing worktree", async () => {
  await withRelease(
    async ({ git, worktree, pull, release, branch, head, sandbox }) => {
      git("worktree", "remove", worktree);
      pull("OPEN");
      expect((await release()).error?.message).toMatch(/MERGED/);
      expect(git("rev-parse", branch)).toBe(head);
      pull();
      expect((await release(join(sandbox, "missing"))).ok).toBe(false);
    },
  );
}, 30000);

test("release keeps a checked out or advanced branch after removal", async () => {
  await withRelease(
    async ({ local, git, worktree, repo, branch, head, release }) => {
      local("commit", "--allow-empty", "-m", "extra");
      const extra = local("rev-parse", "HEAD");
      local("reset", "--soft", head);
      git("worktree", "remove", worktree);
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
    },
  );
}, 30000);

test("release finishes missing worktree cleanup once", async () => {
  await withRelease(async ({ git, worktree, branch, release }) => {
    git("worktree", "remove", worktree);
    expect((await release(".worktrees/task")).result).toEqual({
      removed: true,
      worktree: ".worktrees/task",
    });
    expect(git("branch", "--list", branch)).toBe("");
    expect((await release()).result).toEqual({
      removed: false,
      worktree: ".worktrees/task",
    });
  });
}, 30000);

test("release retains a differently named branch at the same path", async () => {
  await withRelease(async ({ git, worktree, branch, head, release }) => {
    git("worktree", "remove", worktree);
    git("branch", "-D", branch);
    git("worktree", "add", "-b", "other", worktree, head);
    const other = await release(".worktrees/task");
    expect(other.ok, JSON.stringify(other)).toBe(true);
    expect(other.result).toMatchObject({ removed: true, keptBranch: "other" });
    expect(git("rev-parse", "other")).toBe(head);
  });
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
    expect(git("worktree", "list", "--porcelain")).toContain(
      sibling.split(sep).join("/"),
    );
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

test("release regression keeps absolute paths out of retries", async () => {
  await withRelease(
    async ({ release, failRemoval, sandbox, repo, worktree, git }) => {
      const target = join(repo, ".worktrees", "two words");
      git("worktree", "move", worktree, target);
      failRemoval("registered");
      const reply = await release(target);
      expect(reply.ok).toBe(false);
      expect(JSON.stringify(reply)).not.toContain(basename(sandbox));
      expect(JSON.stringify(reply.error)).toContain(
        '"--worktree",".worktrees/two words"',
      );
      expect(reply.error?.message).toContain(
        "--worktree '.worktrees/two words' --pr 42",
      );
      failRemoval("");
      expect((await release(".worktrees/two words")).ok).toBe(true);
    },
  );
}, 30000);

test("release regression fences claims during lookup and removal", async () => {
  await withRelease(
    async ({ good, call, observe, repo, git, worktree, release, pull }) => {
      const { id } = await good("issue.create", { title: "Race" });
      const target = join(repo, ".worktrees", String(id));
      git("worktree", "move", worktree, target);
      const claims: string[] = [];
      observe(async (arg) => {
        if (arg === "pr view" || arg === "worktree remove") {
          const claim = await call("issue.claim", { id }, "other");
          claims.push(claim.error?.message ?? "claimed");
        }
      });
      pull("OPEN");
      const failed = await release(target);
      expect(failed.error?.message, JSON.stringify(failed)).toContain("MERGED");
      expect(claims).toHaveLength(1);
      expect(claims[0]).toContain("cleanup");
      await good("issue.claim", { id }, "other");
      await good("issue.release", { id }, "other");
      pull();
      const result = await release(target);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(claims).toHaveLength(3);
      for (const message of claims) expect(message).toContain("cleanup");
      await good("issue.claim", { id }, "other");
    },
  );
}, 30000);

test("release regression tells the process port to leave the target", async () => {
  await withRelease(async ({ observe, release, worktree }) => {
    let directory: string | undefined;
    observe((arg, leave) => {
      if (arg === "worktree remove") directory = leave;
    });
    expect((await release()).ok).toBe(true);
    expect(directory?.split(sep).join("/")).toBe(worktree.split(sep).join("/"));
  });
}, 30000);

for (const stop of ["reported", "thrown"]) {
  test(`release keeps claims fenced while Git may still be removing: ${stop}`, async () => {
    await withRelease(
      async ({ good, call, observe, failRemoval, repo, git, ...rest }) => {
        const { id } = await good("issue.create", { title: "Unconfirmed" });
        const target = join(repo, ".worktrees", String(id));
        git("worktree", "move", rest.worktree, target);
        if (stop === "reported") failRemoval("unconfirmed");
        else
          observe((arg) => {
            if (arg === "worktree remove") throw new Error("stop unconfirmed");
          });
        const failed = await rest.release(target);
        expect(failed.ok, JSON.stringify(failed)).toBe(false);
        if (stop === "reported")
          expect(failed.error?.message).toContain("not confirmed");
        const claim = await call("issue.claim", { id }, "other");
        expect(claim.ok, JSON.stringify(claim)).toBe(false);
        expect(claim.error?.message).toContain("cleanup");
      },
    );
  }, 30000);
}
