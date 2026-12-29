import {
  laneBrief as text,
  processStartTime,
} from "./lane-repository-fixture.ts";
import {
  brief,
  call,
  configure,
  git,
  helper,
  issue,
  repo,
  setup,
  spawnedStart,
  start,
  teardown,
} from "./lane-start-fixture.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  symlinkSync,
  unlinkSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

beforeAll(setup, 30000);
afterAll(teardown, 30000);

test("lane CLI starts and shows a recorded worktree and deduplicates the issue", async () => {
  const id = await issue();
  const started = await start(id);
  expect(started.ok, JSON.stringify(started)).toBe(true);
  expect(started.result).toMatchObject({
    issue: id,
    branch: `feat/${id}`,
    base: git(["rev-parse", "HEAD"]),
  });
  expect((await call("lane.show", { id })).result).toMatchObject(
    started.result,
  );
  expect((await start(id)).result).toMatchObject(started.result);
  expect((await start(id, { branch: "feat/different" })).error?.code).toBe(
    "INPUT_CONFLICT",
  );
  const registry = JSON.parse(
    readFileSync(join(repo, ".git/forge-lanes.json"), "utf8"),
  ) as unknown[];
  expect(registry).toHaveLength(1);
  if (process.platform === "win32") {
    writeFileSync(
      join(repo, ".git/forge-lanes.json"),
      JSON.stringify([
        {
          ...started.result,
          worktree: String(started.result.worktree).toUpperCase(),
        },
      ]),
    );
    expect((await start(id)).ok).toBe(true);
  }
  expect(helper(["list"]).lanes.map((lane) => lane.issue)).toEqual([id]);
  expect(
    helper([
      "start",
      await issue(),
      "--branch",
      "feat/helper",
      "--brief",
      join(repo, brief),
      "--max",
      "1",
    ]).verdict,
  ).toBe("refused");
  expect(helper(["list"]).lanes.map((lane) => lane.issue)).toEqual([id]);
}, 30000);

test("legacy start resolves symlinks before parent segments and rejects aliases before creation", async () => {
  const id = await issue();
  const registry = join(repo, ".git/forge-lanes.json");
  const saved = existsSync(registry) ? readFileSync(registry, "utf8") : "[]";
  const lane = { issue: "work-99999", branch: "feat/other", brief };
  const link = join(repo, "alias");
  const root = join(repo, ".worktrees");
  symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir");
  try {
    if (process.platform !== "win32")
      symlinkSync(repo, join(root, "jump"), "dir");
    const aliases = [join(link, id), root + "/briefs/../" + id];
    if (process.platform === "win32")
      aliases.push(join(root, id).toUpperCase());
    for (const worktree of aliases) {
      writeFileSync(registry, JSON.stringify([{ ...lane, worktree }]));
      expect((await start(id)).error?.code).toBe("INPUT_CONFLICT");
    }
    writeFileSync(
      registry,
      JSON.stringify([
        { ...lane, worktree: join(link, "other") },
        ...(process.platform === "win32"
          ? []
          : [
              {
                ...lane,
                issue: "work-99998",
                branch: "feat/another",
                worktree: join(root, "jump") + "/../" + id,
              },
            ]),
      ]),
    );
    expect((await start(id)).ok).toBe(true);
    writeFileSync(
      registry,
      JSON.stringify([{ ...lane, worktree: join(link, id) }]),
    );
    expect((await start(id)).error?.code).toBe("INPUT_CONFLICT");
  } finally {
    if (process.platform !== "win32") unlinkSync(join(root, "jump"));
    unlinkSync(link);
    writeFileSync(registry, saved);
  }
}, 30000);

for (const kind of ["missing drive", "link loop"]) {
  test(`legacy start tolerates a recorded ${kind}`, async () => {
    const id = await issue();
    const registry = join(repo, ".git/forge-lanes.json");
    const saved = existsSync(registry) ? readFileSync(registry, "utf8") : "[]";
    const loop = join(repo, "loop");
    const drive = [..."ZYXWVUTSRQPONMLKJIHGFEDCBA"].find(
      (letter) => !existsSync(letter + ":/"),
    );
    const worktree = kind === "link loop" ? loop : `${drive}:/old-lane`;
    if (worktree === loop)
      symlinkSync(
        loop,
        loop,
        process.platform === "win32" ? "junction" : "dir",
      );
    try {
      const lane = {
        issue: "work-99999",
        branch: "feat/other",
        brief,
        worktree,
      };
      writeFileSync(registry, JSON.stringify([lane]));
      const result = await start(id);
      expect(result.ok, JSON.stringify(result)).toBe(true);
    } finally {
      if (worktree === loop) unlinkSync(loop);
      writeFileSync(registry, saved);
    }
  }, 30000);
}

test("lane CLI enforces the active lane cap", async () => {
  await configure(1);
  expect((await start(await issue())).error?.code).toBe("LIMIT_REACHED");
  await configure(3);
}, 30000);

test("lane CLI rejects missing paths and incomplete briefs", async () => {
  const id = await issue();
  expect(
    (await start(id, { brief: ".worktrees/briefs/missing.md" })).error?.code,
  ).toBe("INPUT_INVALID");
  writeFileSync(
    join(repo, ".worktrees/briefs/bad.md"),
    "## Goal\nOnly one section\n",
  );
  expect(
    (await start(id, { brief: ".worktrees/briefs/bad.md" })).error?.code,
  ).toBe("INPUT_INVALID");
  expect(git(["branch", "--list", `feat/${id}`])).toBe("");
}, 30000);

test("lane CLI refuses a closed issue", async () => {
  const id = await issue();
  expect((await call("issue.claim", { id })).ok).toBe(true);
  expect(
    (await call("issue.close", { id, withoutReceipt: "Acceptance fixture" }))
      .ok,
  ).toBe(true);
  expect((await start(id)).error?.code).toBe("INPUT_CONFLICT");
}, 30000);

test("lane CLI follows an origin master default", async () => {
  git(["branch", "master"]);
  git(["push", "origin", "master"]);
  git(["remote", "set-head", "origin", "master"]);
  const result = await start(await issue());
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(result.result.base).toBe(git(["rev-parse", "master"]));
  git(["remote", "set-head", "origin", "main"]);
}, 30000);

test("lane CLI uses FETCH_HEAD with a restricted refspec", async () => {
  git([
    "config",
    "remote.origin.fetch",
    "+refs/heads/master:refs/remotes/origin/master",
  ]);
  writeFileSync(join(repo, "tracked"), "new remote head\n");
  git(["commit", "-am", "advance"]);
  git(["push", "origin", "HEAD:main"]);
  const head = git(["rev-parse", "HEAD"]);
  git(["update-ref", "refs/remotes/origin/main", "HEAD~1"]);
  const result = await start(await issue());
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(result.result.base).toBe(head);
  expect(git(["rev-parse", "HEAD"], String(result.result.worktree))).toBe(head);
  git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
}, 30000);

test("lane CLI refuses a held registry lock without creating a branch", async () => {
  const id = await issue();
  const lock = join(repo, ".git/forge-lanes-registry.lock");
  writeFileSync(lock, "held", { flag: "wx" });
  try {
    const result = spawnedStart(id);
    expect(result.error?.code).toBe("INPUT_CONFLICT");
    expect(result.error?.message).toContain("forge-lanes-registry.lock");
    expect(git(["branch", "--list", `feat/${id}`])).toBe("");
  } finally {
    rmSync(lock);
  }
}, 30000);

// The publication lock injects failure after checkout, without changing the block.
test("lane CLI preserves and adopts work after registry publication fails", async () => {
  await configure(4);
  const id = await issue();
  const lock = join(repo, ".git/forge-lanes.json.lock");
  writeFileSync(lock, "held", { flag: "wx" });
  try {
    const failed = spawnedStart(id);
    expect(failed.error?.code).toBe("INPUT_CONFLICT");
    expect(failed.error?.message).toContain("Worktree preserved");
    expect(git(["branch", "--list", `feat/${id}`])).toContain(id);
    writeFileSync(join(repo, ".worktrees", id, "kept"), "user work");
  } finally {
    rmSync(lock);
  }
  const adopted = spawnedStart(id);
  expect(adopted.ok, JSON.stringify(adopted)).toBe(true);
  expect(
    readFileSync(join(String(adopted.result.worktree), "kept"), "utf8"),
  ).toBe("user work");
  expect((await call("lane.show", { id })).result).toMatchObject(
    adopted.result,
  );
}, 30000);

test("lane CLI refuses a recorded checkout on a different branch or detached HEAD", async () => {
  await configure(5);
  const id = await issue(),
    lane = await start(id);
  expect(lane.ok, JSON.stringify(lane)).toBe(true);
  const cwd = String(lane.result.worktree);
  git(["switch", "--detach"], cwd);
  expect((await start(id)).error?.code).toBe("INPUT_CONFLICT");
  git(["switch", "-c", "feat/other"], cwd);
  expect((await start(id)).error?.code).toBe("INPUT_CONFLICT");
  git(["switch", `feat/${id}`], cwd);
}, 30000);

test("lane CLI excludes a missing locked checkout from the active cap", async () => {
  const lanes = JSON.parse(
    readFileSync(join(repo, ".git/forge-lanes.json"), "utf8"),
  ) as { worktree: string }[];
  const missing = lanes.at(-1)!.worktree;
  git(["worktree", "lock", missing]);
  rmSync(missing, { recursive: true, force: true });
  expect(git(["worktree", "list", "--porcelain"])).toContain(missing);
  const result = await start(await issue());
  expect(result.ok, JSON.stringify(result)).toBe(true);
}, 30000);

test("lane fetch uses its own ref despite another fetch replacing FETCH_HEAD", async () => {
  const globals = globalThis as Record<string, unknown>,
    previous = globals.fail;
  globals.fail = (code: string, message: string) => {
    throw new Error(`${code}: ${message}`);
  };
  try {
    const operations = require("../../../src/blocks/work/entry.cts") as Record<
      string,
      (call: unknown) => Promise<{ base: string }>
    >;
    const recorded: string[][] = [];
    const branches = new Map<string, string>();
    let held = false,
      pinned: string | undefined,
      checkout: string | undefined;
    const services = {
      state: {
        acquire() {},
        lease() {},
        get: () => ({ value: { id: "work-1", status: "open", dependsOn: [] } }),
      },
      files: {
        root: "/project",
        reserveLane: () => ({ owned: () => false, abandon() {} }),
        canonicalDirectory: (path: string) => path,
        read: (path: string) =>
          path === "forge-lanes.json" ? undefined : text,
        write() {},
        // Only the registry lock matters here; the call's own ref lock does not.
        lock: ([name]: string[]) => {
          if (!name?.includes("registry")) return { release() {} };
          held = true;
          return {
            release: () => {
              held = false;
            },
          };
        },
      },
      environment: { platform: "linux", select: () => ({}) },
      crypto: { randomUUID: () => "invocation-1" },
      process: {
        resolve: () => ({ kind: "resolved", path: "git" }),
        run: (_git: unknown, args: string[]) => {
          recorded.push(args);
          let stdout = "";
          if (args[0] === "fetch") {
            expect(held).toBe(false);
            pinned = args[2]!.split(":")[1];
          }
          if (args[0] === "check-ref-format") stdout = "feat/test";
          if (args[0] === "rev-parse")
            stdout =
              args[2] === pinned + "^{commit}"
                ? "a".repeat(40)
                : "b".repeat(40);
          if (args[0] === "worktree" && args[1] === "list")
            stdout = "worktree /project\0branch refs/heads/main\0\0";
          if (args[0] === "branch") {
            const [name, start] = args
              .slice(1)
              .filter((arg) => !arg.startsWith("-"));
            if (name && start) branches.set(name, start);
          }
          if (args[0] === "worktree" && args[1] === "add")
            checkout = args.map((arg) => branches.get(arg)).find(Boolean);
          return Promise.resolve({
            exitCode: 0,
            stdout,
            stderr: "",
            timedOut: false,
            truncated: false,
          });
        },
      },
    };
    const result = await operations["lane.start"]!({
      input: { id: "work-1", branch: "feat/test", brief: "brief.md" },
      config: { lanes: { base: "main" } },
      services,
      signal: new AbortController().signal,
      deadline: Number.MAX_SAFE_INTEGER,
    });
    expect(result.base).toBe("a".repeat(40));
    expect(checkout).toBe(result.base);
    expect(recorded).toContainEqual([
      "update-ref",
      "-d",
      pinned!,
      "--no-deref",
    ]);
    expect(
      recorded.some((args) => args.some((arg) => arg.includes("FETCH_HEAD"))),
    ).toBe(false);
  } finally {
    if (previous === undefined) delete globals.fail;
    else globals.fail = previous;
  }
}, 30000);

test("lane CLI recovers a registry lock left by a dead helper owner", async () => {
  await configure(6);
  const source = resolve(
    import.meta.dirname,
    "../../../tools/lane-registry.ts",
  );
  const crashed = spawnSync(
    process.execPath,
    [
      "-e",
      `const {lockLaneRegistry}=require(${JSON.stringify(source)});lockLaneRegistry(${JSON.stringify(repo)},${JSON.stringify(join(repo, ".git"))});process.exit(0);`,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 10000 },
  );
  expect(crashed.status, crashed.stderr).toBe(0);
  const lock = join(repo, ".git/forge-lanes-registry.lock");
  const marker = readdirSync(lock)[0]!;
  const record = JSON.parse(readFileSync(join(lock, marker), "utf8")) as {
    startTime?: unknown;
  };
  expect(typeof record.startTime).toBe("string");
  expect(record.startTime).not.toBe("");
  const result = spawnedStart(await issue());
  expect(result.ok, JSON.stringify(result)).toBe(true);
}, 30000);

function currentStartTime(): string {
  const value = processStartTime(process.pid);
  expect(value).toBeDefined();
  return value!;
}

test("registry owner identity stays stable across caller timezones", () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = "EST5";
    const first = currentStartTime();
    process.env.TZ = "JST-9";
    expect(currentStartTime()).toBe(first);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}, 30000);

test.each([
  "matching",
  "different",
  "different format",
  "unparsable",
  "untagged",
])(
  "lane CLI checks a live registry owner's %s start time",
  async (identity) => {
    await configure(30);
    const id = await issue();
    const lock = join(repo, ".git/forge-lanes-registry.lock");
    const marker = `owner-${process.pid}-${randomUUID()}`;
    const startTime = currentStartTime();
    const separator = startTime.indexOf(":"),
      format = startTime.slice(0, separator),
      value = startTime.slice(separator + 1);
    const different =
      format === "darwin-lstart-utc-v1"
        ? `${format}:${new Date(Date.parse(value) - 60000).toISOString()}`
        : `${format}:${BigInt(value) + 1n}`;
    const stored =
      identity === "matching"
        ? startTime
        : identity === "different"
          ? different
          : identity === "different format"
            ? "other-format-v1:123"
            : identity === "untagged"
              ? value
              : `${format}:unparsable`;
    mkdirSync(lock);
    writeFileSync(
      join(lock, marker),
      JSON.stringify({
        startTime: stored,
      }),
    );
    try {
      const result = spawnedStart(id);
      if (identity !== "different") {
        expect(result.error?.code, JSON.stringify(result)).toBe(
          "INPUT_CONFLICT",
        );
        expect(git(["branch", "--list", `feat/${id}`])).toBe("");
        expect(result.error?.message).toContain("PID " + process.pid);
        expect(result.error?.message).toContain("forge lane start");
        expect(readdirSync(lock)).toEqual([marker]);
      } else {
        expect(result.ok, JSON.stringify(result)).toBe(true);
        expect(existsSync(lock)).toBe(false);
      }
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  },
  30000,
);

test("lane CLI reclaims a legacy registry marker with a dead PID", async () => {
  await configure(30);
  const deadPid = 2147483647;
  expect(() => process.kill(deadPid, 0)).toThrow(/ESRCH/);
  const lock = join(repo, ".git/forge-lanes-registry.lock");
  mkdirSync(lock);
  writeFileSync(join(lock, `owner-${deadPid}-${randomUUID()}`), "");
  try {
    const result = spawnedStart(await issue());
    expect(result.ok, JSON.stringify(result)).toBe(true);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}, 30000);

test("a failed post-checkout removes only the newly created lane and branch", async () => {
  await configure(50);
  const id = await issue(),
    path = join(repo, ".worktrees", id);
  const hook = join(repo, ".git/hooks/post-checkout");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755, flag: "wx" });
  try {
    const result = await start(id);
    expect(result.error?.message).toContain("worktree add");
    expect(existsSync(path)).toBe(false);
    expect(git(["branch", "--list", "feat/" + id])).toBe("");
  } finally {
    unlinkSync(hook);
  }
  git(["branch", "feat/" + id]);
  const original = git(["rev-parse", "feat/" + id]);
  expect((await start(id)).ok).toBe(false);
  expect(git(["rev-parse", "feat/" + id])).toBe(original);
  expect(existsSync(path)).toBe(false);
  mkdirSync(path);
  writeFileSync(join(path, "mine"), "keep");
  expect((await start(id, { branch: "feat/another-" + id })).ok).toBe(false);
  expect(readFileSync(join(path, "mine"), "utf8")).toBe("keep");
}, 30000);
