import { expect, onTestFinished, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readMergeFiles } from "../../../src/blocks/work/merge-files.ts";
import type { ProcessResult } from "../../../src/ports/process.ts";
import { NO_BACKGROUND_WORKTREE_PRUNE } from "../../support/git-history.ts";
import { childStdoutSync } from "./child-stdout-fixture.ts";
import {
  advisoryProject,
  laneCommands,
  laneGit,
  laneRepository,
  pullFiles,
} from "./lane-repository-fixture.ts";

const processModule = (await import(
  new URL("../../../dist/src/adapters/process/run.js", import.meta.url).href
)) as typeof import("../../../src/adapters/process/run.ts");
const runProcess = processModule.runProcess;
const brief = ".worktrees/briefs/delivery.md";
const planned = ["future/**"];
const firstFiles = ["added", "deleted", "renamed", "tracked"];
const files = (item: Record<string, unknown>) => ({
  status: item.status,
  expectedFiles: item.expectedFiles,
  actualFiles: item.actualFiles,
  filesAt: item.filesAt,
});

function pushMain(repo: string, origin: string) {
  const git = (args: string[], timeout: number) => {
    try {
      return childStdoutSync(
        "git",
        [...NO_BACKGROUND_WORKTREE_PRUNE, ...args],
        {
          cwd: repo,
          env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
          timeout,
        },
      );
    } catch {
      return { status: null, signal: null, error: true, stdout: "" };
    }
  };
  const { status, signal, error } = git(["push", "origin", "main"], 10_000);
  if (status === 0 && !signal && !error) return;

  const main = "refs/heads/main";
  const tracking = "refs/remotes/origin/main";
  const local = join(repo, ".git");
  const ref = (dir: string, name: string) => {
    const result = git(["--git-dir", dir, "rev-parse", "--verify", name], 2000);
    const oid = result.stdout.trim();
    return result.status === 0 &&
      !result.error &&
      /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(oid)
      ? oid
      : "unavailable";
  };
  const bareLock = existsSync(join(origin, main + ".lock"));
  const trackingLock = existsSync(join(local, tracking + ".lock"));
  throw new Error(
    `git push origin main failed: status=${status} signal=${signal ?? null} childError=${Boolean(error)} ` +
      `local=${ref(local, main)} tracking=${ref(local, tracking)} bare=${ref(origin, main)} ` +
      `bareLock=${bareLock} trackingLock=${trackingLock}`,
  );
}

for (const outcome of [
  "failure after publication",
  "rejection",
  "success",
] as const)
  test(`merge fixture push preserves ${outcome}`, () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "forge-push-")));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const { repo, origin } = laneRepository(dir, brief);
    const before = laneGit(["rev-parse", "main"], repo);
    laneGit(["commit", "--allow-empty", "-m", "delivery"], repo);
    const local = laneGit(["rev-parse", "main"], repo);
    if (outcome === "failure after publication") {
      writeFileSync(
        join(repo, "receive-pack"),
        '#!/bin/sh\ngit receive-pack "$@" || exit 2\necho private-marker >&2\nexit 1\n',
        { mode: 0o755 },
      );
      laneGit(["config", "remote.origin.receivepack", "./receive-pack"], repo);
    } else if (outcome === "rejection") {
      writeFileSync(join(origin, "refs/heads/main.lock"), "held");
    }
    let failure: unknown;
    try {
      pushMain(repo, origin);
    } catch (error) {
      failure = error;
    }
    const bare = laneGit(["rev-parse", "main"], origin);
    const tracking = laneGit(["rev-parse", "origin/main"], repo);
    expect(bare).toBe(outcome === "rejection" ? before : local);
    if (outcome === "success") {
      expect(failure).toBeUndefined();
      expect(tracking).toBe(local);
    } else {
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe(
        `git push origin main failed: status=1 signal=null childError=false local=${local} tracking=${tracking} bare=${bare} bareLock=${outcome === "rejection"} trackingLock=false`,
      );
    }
  }, 30_000);

type Project = Awaited<ReturnType<typeof laneCommands>>;
function fixture(
  commands: Project,
  repo: string,
  root: string,
  origin: string,
) {
  const { call, good } = commands;
  const git = (args: string[], cwd = repo) => laneGit(args, cwd);
  const push = () => pushMain(repo, origin);
  const start = async (id: string, pr: number) => {
    const branch = `feat/delivery-${pr}`;
    const lane = await good("lane.start", { id, branch, brief });
    return { branch, worktree: String(lane.worktree) };
  };
  const pull = (
    pr: number,
    branch: string,
    head: string,
    merge: string | null,
  ) =>
    writeFileSync(
      join(root, "bin/pull.json"),
      JSON.stringify({
        state: merge === null ? "CLOSED" : "MERGED",
        headRefName: branch,
        baseRefName: "main",
        headRefOid: head,
        mergeCommit: merge === null ? null : { oid: merge },
        url: `https://github.com/example/project/pull/${pr}`,
      }),
    );
  const receipt = async () =>
    String((await good("check.run", { checks: ["acceptance"] })).id);
  const commit = (worktree: string, name: string) => {
    writeFileSync(join(worktree, name), name);
    git(["add", "--", name], worktree);
    git(["commit", "-m", name], worktree);
    return git(["rev-parse", "HEAD"], worktree);
  };
  const deliver = async (
    id: string,
    pr: number,
    method: "squash" | "merge" | "rebase",
  ) => {
    const { branch, worktree } = await start(id, pr);
    if (method === "squash") {
      git(["rm", "deleted"], worktree);
      git(["mv", "tracked", "renamed"], worktree);
      git(["commit", "-m", "Remove and rename files"], worktree);
    }
    const first = commit(worktree, pr === 1 ? "added" : "second");
    const head = method === "rebase" ? commit(worktree, "last") : first;
    if (method === "rebase") {
      commit(repo, "default-only");
      git(["cherry-pick", first, head]);
    } else if (method === "squash") {
      git(["merge", "--squash", branch]);
      git(["commit", "-m", "Deliver files"]);
    } else git(["merge", "--no-ff", "-m", "Deliver files", branch]);
    const merge = git(["rev-parse", "HEAD"]);
    push();
    pull(pr, branch, head, merge);
    return { merge, head, worktree, branch, receipt: await receipt() };
  };
  return { call, good, git, push, start, pull, deliver, commit, repo, receipt };
}

async function project(
  use: (f: ReturnType<typeof fixture>, id: string) => Promise<void>,
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "forge-delivery-")));
  let opening: Promise<Project> | undefined;
  let cleanup: Promise<void> | undefined;
  const dispose = () =>
    (cleanup ??= Promise.resolve(opening)
      .then((commands) => commands?.dispose())
      .finally(() => rmSync(dir, { recursive: true, force: true })));
  onTestFinished(dispose);
  try {
    const { repo, origin } = laneRepository(dir, brief, {
      ignore: ".forge/\n.worktrees/\n",
      base: "main",
      checkExit: 0,
    });
    pullFiles(dir);
    const commands = await (opening = laneCommands(dir, repo));
    const f = fixture(commands, repo, dir, origin);
    f.commit(repo, "deleted");
    f.push();
    const id = String(
      (
        await f.good("issue.create", {
          title: "Learn delivered files",
          expectedFiles: planned,
        })
      ).id,
    );
    await f.good("issue.claim", { id });
    await use(f, id);
  } finally {
    await dispose();
  }
}

test("aborting a fixture invocation stops its child and releases its supervisor slot before the next launch", async () => {
  const onlyGitReadsThisConfig = "extensions.forgeTest";
  await advisoryProject(brief, async ({ call, dispose }, repo, dir) => {
    laneGit(["config", onlyGitReadsThisConfig, "true"], repo);
    const config = join(repo, ".forge/config.yaml");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace("idPrefix: sample, ", ""),
    );
    const marker = join(dir, "child.pid");
    const emergency = new AbortController();
    let next: (() => ReturnType<typeof runProcess>) | undefined;
    const spy = spyOn(processModule, "runProcess").mockImplementation(
      (executable, args, options, platform, containment) => {
        if (args.join(" ") !== "config --get remote.origin.url")
          return runProcess(executable, args, options, platform, containment);
        next = () =>
          runProcess(
            executable,
            ["--version"],
            { ...options, signal: emergency.signal },
            platform,
            containment,
          );
        return runProcess(
          process.execPath,
          [
            "-e",
            `const fs = require("node:fs"); const marker = ${JSON.stringify(marker)}; fs.writeFileSync(marker + ".tmp", String(process.pid)); fs.renameSync(marker + ".tmp", marker); setInterval(() => {}, 1000);`,
          ],
          {
            ...options,
            timeoutMs: 60_000,
            signal: AbortSignal.any(
              options.signal
                ? [options.signal, emergency.signal]
                : [emergency.signal],
            ),
          },
          platform,
          containment,
        );
      },
    );
    const invocation = call("issue.list");
    try {
      const startup = AbortSignal.timeout(5000);
      while (!existsSync(marker))
        await delay(10, undefined, { signal: startup });
      const pid = Number(readFileSync(marker, "utf8"));
      expect(pid).toBeGreaterThan(0);
      const expired = Symbol("fixture deadline");
      expect(await Promise.race([invocation, delay(1, expired)])).toBe(expired);

      expect(
        await Promise.race([
          dispose(),
          delay(15_000, Symbol("fixture disposal deadline"), {
            signal: emergency.signal,
          }),
        ]),
      ).toBeUndefined();
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      expect(await next?.()).toMatchObject({ exitCode: 0 });
    } finally {
      emergency.abort();
      await Promise.allSettled([invocation]);
      spy.mockRestore();
    }
  });
}, 30_000);

test("local close learns a squash add/delete/rename and accumulates a two-parent delivery", async () => {
  await project(async ({ deliver, good }, id) => {
    const first = await deliver(id, 1, "squash");
    await good("lane.close", {
      id,
      pr: 1,
      receipt: first.receipt,
      keepOpen: true,
    });
    const open = files(await good("issue.show", { id }));
    const second = await deliver(id, 2, "merge");
    await good("lane.close", { id, pr: 2, receipt: second.receipt });
    const closed = await good("issue.show", { id });
    expect([open, files(closed)]).toEqual([
      {
        status: "open",
        expectedFiles: [...planned, ...firstFiles],
        actualFiles: firstFiles,
        filesAt: first.merge,
      },
      {
        status: "closed",
        expectedFiles: ["added", "deleted", "renamed", "second", "tracked"],
        actualFiles: ["added", "deleted", "renamed", "second", "tracked"],
        filesAt: second.merge,
      },
    ]);
    expect(closed.receipt).toBe(second.receipt);
    expect(existsSync(second.worktree)).toBe(false);
  });
}, 30_000);

test("local close refuses a two-commit rebase when the final commit omits the first commit's file", async () => {
  await project(async ({ call, deliver, good, git }, id) => {
    const delivery = await deliver(id, 2, "rebase");
    const { head, merge, receipt, worktree } = delivery;
    expect(git(["diff", "--name-only", head + "~2", head])).toBe(
      "last\nsecond",
    );
    expect(git(["diff", "--name-only", merge + "^", merge])).toBe("last");
    const before = await good("issue.show", { id });
    const reply = await call("lane.close", { id, pr: 2, receipt });
    expect(reply.error?.code).toBe("MERGE_FILES_UNVERIFIABLE");
    expect(reply.error?.message).toContain("does not cover the PR paths");
    expect(await good("issue.show", { id })).toEqual(before);
    expect(existsSync(worktree)).toBe(true);
  });
}, 30_000);

for (const fault of ["missing", "truncated"] as const)
  test(`local close keeps the issue and checkout when delivery evidence is ${fault}`, async () => {
    await project(async ({ call, deliver, good }, id) => {
      const delivery = await deliver(id, 2, "merge");
      const input = { id, pr: 2, receipt: delivery.receipt };
      const before = await good("issue.show", { id });
      const spy = spyOn(processModule, "runProcess").mockImplementation(
        async (...args) => {
          const result = await runProcess(...args);
          if (!args[1].includes("--name-only")) return result;
          return fault === "missing"
            ? { ...result, exitCode: 128 }
            : { ...result, truncated: true };
        },
      );
      try {
        const reply = await call("lane.close", input);
        expect(reply.error?.code).toBe("MERGE_FILES_UNVERIFIABLE");
        expect(await good("issue.show", { id })).toEqual(before);
        expect(existsSync(delivery.worktree)).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });
  }, 30_000);

test("local close rejects a bad receipt and resumes keep-open cleanup without relearning", async () => {
  await project(async ({ call, deliver, good }, id) => {
    const delivery = await deliver(id, 2, "merge");
    const input = { id, pr: 2, receipt: delivery.receipt, keepOpen: true };
    const before = await good("issue.show", { id });
    expect(
      (await call("lane.close", { ...input, receipt: "missing" })).error?.code,
    ).toBe("RECEIPT_INVALID");
    expect(await good("issue.show", { id })).toEqual(before);
    let removals = 0;
    const spy = spyOn(processModule, "runProcess").mockImplementation(
      async (...args) => {
        if (
          args[1][0] === "worktree" &&
          args[1][1] === "remove" &&
          ++removals === 1
        )
          return {
            exitCode: 1,
            stdout: "",
            stderr: "fixture interruption",
            signal: null,
            timedOut: false,
            truncated: false,
            durationMs: 0,
          };
        return runProcess(...args);
      },
    );
    try {
      expect((await call("lane.close", input)).error?.code).toBe(
        "INPUT_CONFLICT",
      );
      const learned = await good("issue.show", { id });
      expect(learned.actualFiles).toEqual(["second"]);
      await good("lane.close", input);
      expect(await good("issue.show", { id })).toEqual(learned);
      expect(await call("lane.close", input)).toMatchObject({
        error: { code: "CONTEXT_MISSING" },
      });
      expect(removals).toBe(2);
      expect(existsSync(delivery.worktree)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
}, 30_000);

test("local drop without a PR leaves file declarations alone", async () => {
  await project(async ({ start, good }, id) => {
    const lane = await start(id, 1);
    const before = files(await good("issue.show", { id }));
    await good("lane.close", { id, noPr: true, dropped: "fixture" });
    expect(files(await good("issue.show", { id }))).toEqual(before);
    expect(existsSync(lane.worktree)).toBe(false);
  });
}, 30_000);

type ProofFixture = ReturnType<typeof mergeProofFixture>;
type ProofOutcome = { paths: string[] } | { code: string; message: string };

function mergeProofFixture(options: {
  attribute?: string;
  base: string;
  pr: string;
  main: string;
  final: string;
  prAdded?: boolean;
  finalAdded?: boolean;
  finalExtra?: boolean;
  defaultDriver?: "evil" | "union";
  driver?: "evil" | "union" | "set";
  renameMain?: boolean;
}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-merge-proof-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  laneGit(["init", "-q", "--initial-branch=main", repo], root);
  writeFileSync(join(root, "gitconfig"), "");
  writeFileSync(join(root, "gitattributes"), "");
  laneGit(["config", "core.attributesFile", join(root, "gitattributes")], repo);
  laneGit(["config", "user.name", "Merge proof"], repo);
  laneGit(["config", "user.email", "merge-proof@example.test"], repo);
  const write = (name: string, text: string) =>
    writeFileSync(join(repo, name), text);
  if (options.attribute !== undefined)
    write(
      ".gitattributes",
      `${options.renameMain ? "renamed" : "tracked"} ${options.attribute}\n`,
    );
  write("tracked", options.base);
  laneGit(["add", "."], repo);
  laneGit(["commit", "-m", "base"], repo);
  laneGit(["checkout", "-qb", "pr"], repo);
  write("tracked", options.pr);
  if (options.prAdded) write("added", "added\n");
  laneGit(["add", "-A"], repo);
  laneGit(["commit", "-m", "pr"], repo);
  const head = laneGit(["rev-parse", "HEAD"], repo);
  laneGit(["checkout", "-q", "main"], repo);
  if (options.renameMain) {
    laneGit(["mv", "tracked", "renamed"], repo);
    write("renamed", options.main);
  } else write("tracked", options.main);
  laneGit(["add", "-A"], repo);
  laneGit(["commit", "--allow-empty", "-m", "main"], repo);
  write(options.renameMain ? "renamed" : "tracked", options.final);
  if (options.finalAdded) write("added", "added\n");
  if (options.finalExtra) write("extra", "extra\n");
  laneGit(["add", "-A"], repo);
  laneGit(["commit", "--allow-empty", "-m", "squash"], repo);
  const merge = laneGit(["rev-parse", "HEAD"], repo);
  if (options.defaultDriver)
    laneGit(["config", "merge.default", options.defaultDriver], repo);
  if (options.driver)
    laneGit(
      [
        "config",
        `merge.${options.driver}.driver`,
        "node -e \"require('fs').writeFileSync('../marker','ran');require('fs').writeFileSync(process.argv[1],'driver')\" \"%A\"",
      ],
      repo,
    );
  const evidence = (text: string) => ({
    head: Buffer.from(text).toString("base64"),
    tail: "",
    encoding: "base64" as const,
    totalBytes: Buffer.byteLength(text),
    digest: "",
    complete: true,
  });
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_ATTR_NOSYSTEM: "1",
  };
  const git = (args: string[], input?: string): Promise<ProcessResult> => {
    const child = childStdoutSync("git", args, {
      cwd: repo,
      env,
      input,
      timeout: 10_000,
    });
    return Promise.resolve({
      exitCode: child.status,
      signal: null,
      stdout: child.stdout,
      stderr: child.stderr,
      timedOut: false,
      truncated: false,
      durationMs: 0,
      outputEvidence: {
        stdout: evidence(child.stdout),
        stderr: evidence(child.stderr),
      },
    });
  };
  return { root, head, merge, git };
}

async function mergeProofOutcome(fixture: ProofFixture): Promise<ProofOutcome> {
  const refuse = (code: string, message: string): never => {
    throw Object.assign(new Error(message), { code });
  };
  try {
    return {
      paths: await readMergeFiles(
        fixture.git,
        fixture.merge,
        fixture.head,
        refuse,
      ),
    };
  } catch (error) {
    const failure = error as { code?: unknown; message?: unknown };
    return { code: String(failure.code), message: String(failure.message) };
  }
}

test("lane-close proof refuses merge.default=evil before it can run", async () => {
  const fixture = mergeProofFixture({
    defaultDriver: "evil",
    base: "base\n",
    pr: "feature\n",
    main: "main\n",
    final: "driver",
    driver: "evil",
  });
  const outcome = await mergeProofOutcome(fixture);
  expect(outcome).toMatchObject({ code: "INPUT_CONFLICT" });
  if ("code" in outcome) expect(outcome.message).toContain("merge.default");
  expect(existsSync(join(fixture.root, "marker"))).toBe(false);
}, 30_000);

test("lane-close proof allows merge.default=union", async () => {
  const outcome = await mergeProofOutcome(
    mergeProofFixture({
      defaultDriver: "union",
      base: "top\nmiddle\nbottom\n",
      pr: "feature\nmiddle\nbottom\n",
      main: "top\nmiddle\nmain\n",
      final: "feature\nmiddle\nmain\n",
    }),
  );
  expect(outcome).toEqual({ paths: ["tracked"] });
}, 30_000);

test("lane-close proof refuses merge=set with merge.set.driver before it can run", async () => {
  const fixture = mergeProofFixture({
    attribute: "merge=set",
    base: "base\n",
    pr: "feature\n",
    main: "main\n",
    final: "driver",
    driver: "set",
  });
  const outcome = await mergeProofOutcome(fixture);
  expect(outcome).toMatchObject({ code: "INPUT_CONFLICT" });
  if ("code" in outcome) expect(outcome.message).toContain("merge.set.driver");
  expect(existsSync(join(fixture.root, "marker"))).toBe(false);
}, 30_000);

for (const [path, renameMain] of [
  ["tracked", false],
  ["renamed", true],
] as const)
  test(`lane-close proof refuses merge=evil on ${path} without a configured driver`, async () => {
    const outcome = await mergeProofOutcome(
      mergeProofFixture({
        attribute: "merge=evil",
        base: "base\n",
        pr: "feature\n",
        main: "base\n",
        final: "feature\n",
        renameMain,
      }),
    );
    expect(outcome).toEqual({
      code: "INPUT_CONFLICT",
      message: `Custom merge driver attribute on "${path}" makes the lane-close proof unsafe`,
    });
  }, 30_000);

test("lane-close proof refuses a custom merge driver before it can run", async () => {
  const fixture = mergeProofFixture({
    attribute: "merge=evil",
    base: "base\n",
    pr: "feature\n",
    main: "main\n",
    final: "driver",
    driver: "evil",
  });
  const outcome = await mergeProofOutcome(fixture);
  expect(outcome).toMatchObject({ code: "INPUT_CONFLICT" });
  if ("code" in outcome) expect(outcome.message).toContain("merge.evil.driver");
  expect(existsSync(join(fixture.root, "marker"))).toBe(false);
}, 30_000);

test("lane-close proof refuses a custom driver on a rename destination", async () => {
  const fixture = mergeProofFixture({
    attribute: "merge=evil",
    base: "base\n",
    pr: "feature\n",
    main: "main\n",
    final: "driver",
    driver: "evil",
    renameMain: true,
  });
  const outcome = await mergeProofOutcome(fixture);
  expect(outcome).toMatchObject({ code: "INPUT_CONFLICT" });
  expect(existsSync(join(fixture.root, "marker"))).toBe(false);
}, 30_000);

test("lane-close proof refuses a configured driver behind a built-in name", async () => {
  const fixture = mergeProofFixture({
    attribute: "merge=union",
    base: "base\n",
    pr: "feature\n",
    main: "main\n",
    final: "driver",
    driver: "union",
  });
  const outcome = await mergeProofOutcome(fixture);
  expect(outcome).toMatchObject({ code: "INPUT_CONFLICT" });
  expect(existsSync(join(fixture.root, "marker"))).toBe(false);
}, 30_000);

test("lane-close proof allows the built-in union merge attribute", async () => {
  const outcome = await mergeProofOutcome(
    mergeProofFixture({
      attribute: "merge=union",
      base: "top\nmiddle\nbottom\n",
      pr: "feature\nmiddle\nbottom\n",
      main: "top\nmiddle\nmain\n",
      final: "feature\nmiddle\nmain\n",
    }),
  );
  expect(outcome).toEqual({ paths: ["tracked"] });
}, 30_000);

test("lane-close proof allows an unset merge attribute", async () => {
  const outcome = await mergeProofOutcome(
    mergeProofFixture({
      attribute: "-merge",
      base: "base\n",
      pr: "same\n",
      main: "same\n",
      final: "same\n",
      prAdded: true,
      finalAdded: true,
    }),
  );
  expect(outcome).toEqual({ paths: ["added"] });
}, 30_000);

test("lane-close proof accepts a PR change already on main", async () => {
  const outcome = await mergeProofOutcome(
    mergeProofFixture({
      base: "base\n",
      pr: "same\n",
      main: "same\n",
      final: "same\n",
      prAdded: true,
      finalAdded: true,
    }),
  );
  expect(outcome).toEqual({ paths: ["added"] });
}, 30_000);

test("lane-close proof refuses a squash missing a PR path", async () => {
  const outcome = await mergeProofOutcome(
    mergeProofFixture({
      base: "base\n",
      pr: "feature\n",
      main: "base\n",
      final: "feature\n",
      prAdded: true,
    }),
  );
  expect(outcome).toMatchObject({ code: "MERGE_FILES_UNVERIFIABLE" });
}, 30_000);

test("lane-close proof refuses a squash adding a non-PR path", async () => {
  const outcome = await mergeProofOutcome(
    mergeProofFixture({
      base: "base\n",
      pr: "feature\n",
      main: "base\n",
      final: "feature\n",
      finalExtra: true,
    }),
  );
  expect(outcome).toMatchObject({ code: "MERGE_FILES_UNVERIFIABLE" });
}, 30_000);

for (const [scenario, proven] of [
  ["overlapping squash", true],
  ["plain squash", true],
  ["extra change in merge", false],
  ["missing change", false],
  ["conflicting overlap", false],
  ["one-parent at head", false],
  ["two-parent merge", true],
] as const)
  test(`local close ${proven ? "learns" : "refuses"} ${scenario}`, async () => {
    await project(
      async ({ repo, git, push, good, call, start, pull, receipt }, id) => {
        const edit = (cwd: string, text: string) => {
          writeFileSync(join(cwd, "tracked"), text);
          git(["commit", "-am", "edit tracked"], cwd);
        };
        const base = "top\na\nb\nc\nd\ne\nbottom\n";
        edit(repo, base);
        push();
        const { worktree, branch } = await start(id, 1);
        const change = base.replace("top", "feature");
        edit(
          worktree,
          scenario === "missing change" ? change + "required\n" : change,
        );
        const head = git(["rev-parse", "HEAD"], worktree);
        if (scenario === "one-parent at head")
          git(["merge", "--ff-only", branch]);
        else if (scenario === "two-parent merge")
          git(["merge", "--no-ff", "-m", "delivery", branch]);
        else if (scenario === "conflicting overlap") {
          edit(repo, base.replace("top", "main"));
          edit(repo, change);
        } else {
          if (scenario === "overlapping squash")
            edit(repo, base.replace("bottom", "main"));
          git(["merge", "--squash", branch]);
          if (scenario === "extra change in merge")
            writeFileSync(join(repo, "tracked"), change + "extra\n");
          if (scenario === "missing change")
            writeFileSync(join(repo, "tracked"), change);
          git(["commit", "-am", "delivery"]);
        }
        const merge = git(["rev-parse", "HEAD"]);
        push();
        pull(1, branch, head, merge);
        const input = { id, pr: 1, receipt: await receipt() };
        const before = await good("issue.show", { id });
        if (proven) {
          await good("lane.close", input);
          expect(files(await good("issue.show", { id }))).toEqual({
            status: "closed",
            expectedFiles: ["tracked"],
            actualFiles: ["tracked"],
            filesAt: merge,
          });
        } else {
          expect((await call("lane.close", input)).error?.code).toBe(
            "MERGE_FILES_UNVERIFIABLE",
          );
          expect(await good("issue.show", { id })).toEqual(before);
          expect(existsSync(worktree)).toBe(true);
        }
      },
    );
  }, 30_000);
