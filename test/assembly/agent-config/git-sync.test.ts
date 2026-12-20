import { expect, setDefaultTimeout, test } from "bun:test";
import {
  assertNoConfigFilters,
  completedHead,
  type Expected,
  type GitRunner,
  interruptedHead,
  type Mutation,
  probeHead,
  runMutation,
} from "../../../src/assembly/agent-config/git-sync.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import type { ProcessResult } from "../../../src/ports/process.ts";

setDefaultTimeout(10_000);

const BEFORE = "a".repeat(40);
const AFTER = "b".repeat(40);
const FOREIGN = "c".repeat(40);
const TREE = "d".repeat(40);
const SUBJECT = "fix: sync";

const OK: ProcessResult = {
  exitCode: 0,
  signal: null,
  stdout: "",
  stderr: "",
  timedOut: false,
  truncated: false,
  durationMs: 0,
};

const KILLED: Partial<ProcessResult> = { exitCode: null, signal: "SIGKILL" };

type Reply = Partial<ProcessResult> | Error;

function fakeGit(
  replies: Readonly<Record<string, Reply>>,
  calls: string[] = [],
): GitRunner {
  return {
    run: (_step, args) => {
      const key = args[0] ?? "";
      calls.push(key);
      const reply = replies[args.join(" ")] ?? replies[key];
      if (reply === undefined)
        throw new Error(`fake git has no scripted reply for "${key}"`);
      return reply instanceof Error
        ? Promise.reject(reply)
        : Promise.resolve({ ...OK, ...reply });
    },
  };
}

const headIs = (sha: string): Reply => ({ stdout: `${sha}\n` });
const logOf = (parent: string, tree: string, subject: string): Reply => ({
  stdout: `${parent}\0${tree}\0${subject}`,
});
const ourCommit = logOf(BEFORE, TREE, SUBJECT);

const commitExpected: Expected = {
  parent: BEFORE,
  tree: TREE,
  subject: SUBJECT,
};

function mutation(overrides: Partial<Mutation>): Mutation {
  return {
    step: "commit",
    args: ["commit", "-m", SUBJECT],
    before: BEFORE,
    moved: "committed",
    expected: commitExpected,
    ...overrides,
  };
}

const pushMutation = (signal?: AbortSignal): Mutation =>
  mutation({
    step: "push",
    args: ["push"],
    signal,
    delivery: {
      unstarted: { pushed: false },
      started: { pushed: "unknown" },
    },
  });

async function failureOf(promise: Promise<unknown>): Promise<ForgeFailure> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ForgeFailure);
  return error as ForgeFailure;
}

test("an interrupted commit whose HEAD carries our parent, tree and subject reports committed", async () => {
  const git = fakeGit({
    "rev-parse": headIs(AFTER),
    log: ourCommit,
    commit: KILLED,
  });
  const failure = await failureOf(runMutation(git, git, mutation({})));
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: AFTER,
    committed: true,
    uncertain: false,
  });
});

test("an interrupted first commit in an unborn repository reports committed from a null before", async () => {
  const git = fakeGit({
    "rev-parse": headIs(AFTER),
    log: logOf("", TREE, SUBJECT),
    commit: KILLED,
  });
  const failure = await failureOf(
    runMutation(
      git,
      git,
      mutation({
        before: null,
        expected: { parent: null, tree: TREE, subject: SUBJECT },
      }),
    ),
  );
  expect(failure.error.observed).toEqual({
    before: null,
    after: AFTER,
    committed: true,
    uncertain: false,
  });
});

test("an unborn repository still unborn after an interrupted commit reports unchanged with a null after", async () => {
  const git = fakeGit({
    "rev-parse": { exitCode: 1 },
    "symbolic-ref": { stdout: "refs/heads/main\n" },
    "show-ref": { exitCode: 1 },
    commit: KILLED,
  });
  const failure = await failureOf(
    runMutation(
      git,
      git,
      mutation({
        before: null,
        expected: { parent: null, tree: TREE, subject: SUBJECT },
      }),
    ),
  );
  expect(failure.error.observed).toEqual({
    before: null,
    after: null,
    committed: false,
    uncertain: false,
  });
});

test("an interrupted commit that left HEAD where it was reports committed false", async () => {
  const git = fakeGit({ "rev-parse": headIs(BEFORE), commit: KILLED });
  const failure = await failureOf(runMutation(git, git, mutation({})));
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: BEFORE,
    committed: false,
    uncertain: false,
  });
});

test("a HEAD moved to a foreign parent is not attributed to our commit", async () => {
  const git = fakeGit({
    "rev-parse": headIs(AFTER),
    log: logOf(FOREIGN, TREE, SUBJECT),
    commit: KILLED,
  });
  const failure = await failureOf(runMutation(git, git, mutation({})));
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: AFTER,
    committed: "unknown",
    uncertain: true,
  });
});

test("a HEAD moved to a foreign subject is not attributed to our commit", async () => {
  const git = fakeGit({
    "rev-parse": headIs(AFTER),
    log: logOf(BEFORE, TREE, "someone else's commit"),
    commit: KILLED,
  });
  const failure = await failureOf(runMutation(git, git, mutation({})));
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: AFTER,
    committed: "unknown",
    uncertain: true,
  });
});

test("a HEAD move whose commit cannot be read is not attributed to our commit", async () => {
  const git = fakeGit({
    "rev-parse": headIs(AFTER),
    log: { exitCode: 128 },
    commit: KILLED,
  });
  const failure = await failureOf(runMutation(git, git, mutation({})));
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: AFTER,
    committed: "unknown",
    uncertain: true,
  });
});

test("a push killed mid-run reports delivery unknown beside the HEAD observation", async () => {
  const git = fakeGit({
    "rev-parse": headIs(AFTER),
    log: ourCommit,
    push: KILLED,
  });
  const failure = await failureOf(runMutation(git, git, pushMutation()));
  expect(failure.error.code).toBe("UNAVAILABLE");
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: AFTER,
    committed: true,
    uncertain: false,
    pushed: "unknown",
  });
});

test("a push whose invocation rejects after the commit reports delivery unknown", async () => {
  const git = fakeGit({
    "rev-parse": headIs(AFTER),
    log: ourCommit,
    push: new Error("git push could not start"),
  });
  const failure = await failureOf(runMutation(git, git, pushMutation()));
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: AFTER,
    committed: true,
    uncertain: false,
    pushed: "unknown",
  });
});

test("a push that never started because its signal was already aborted reports pushed false and does not invoke git", async () => {
  const calls: string[] = [];
  const controller = new AbortController();
  controller.abort();
  const git = fakeGit({ "rev-parse": headIs(BEFORE) }, calls);
  const failure = await failureOf(
    runMutation(git, git, pushMutation(controller.signal)),
  );
  expect(calls).not.toContain("push");
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: BEFORE,
    committed: false,
    uncertain: false,
    pushed: false,
  });
});

test("an unreadable HEAD ref is uncertain, not unborn", async () => {
  const git = fakeGit({
    "rev-parse": { exitCode: 1 },
    "symbolic-ref": { stdout: "refs/heads/main\n" },
    "show-ref": { exitCode: 128 },
  });
  expect(await probeHead(git)).toEqual({ known: false });
  const failure = await interruptedHead(git, mutation({}));
  expect(failure.error.observed).toEqual({ before: BEFORE, uncertain: true });
});

test("a HEAD that is not a named ref is uncertain, not unborn", async () => {
  const git = fakeGit({
    "rev-parse": { exitCode: 1 },
    "symbolic-ref": { exitCode: 1 },
  });
  expect(await probeHead(git)).toEqual({ known: false });
});

test("a proven unborn HEAD reads as a known null sha", async () => {
  const git = fakeGit({
    "rev-parse": { exitCode: 1 },
    "symbolic-ref": { stdout: "refs/heads/main\n" },
    "show-ref": { exitCode: 1 },
  });
  expect(await probeHead(git)).toEqual({ known: true, sha: null });
});

test("a killed HEAD probe after an interruption reports uncertain with the before sha", async () => {
  const git = fakeGit({ "rev-parse": KILLED, commit: KILLED });
  const failure = await failureOf(runMutation(git, git, mutation({})));
  expect(failure.error.observed).toEqual({ before: BEFORE, uncertain: true });
});

test("a timed-out HEAD probe after an interruption reports uncertain with the before sha", async () => {
  const git = fakeGit({
    "rev-parse": { exitCode: null, timedOut: true },
    commit: KILLED,
  });
  const failure = await failureOf(runMutation(git, git, mutation({})));
  expect(failure.error.observed).toEqual({ before: BEFORE, uncertain: true });
});

test("an interrupted fast-forward attributed by its target sha reports changed", async () => {
  const git = fakeGit({ "rev-parse": headIs(AFTER), merge: KILLED });
  const failure = await failureOf(
    runMutation(
      git,
      git,
      mutation({
        step: "merge --ff-only",
        args: ["merge", "--ff-only", AFTER],
        moved: "changed",
        expected: { sha: AFTER },
      }),
    ),
  );
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: AFTER,
    changed: true,
    uncertain: false,
  });
});

test("a foreign fast-forward is not attributed to the pull", async () => {
  const git = fakeGit({ "rev-parse": headIs(FOREIGN), merge: KILLED });
  const failure = await failureOf(
    runMutation(
      git,
      git,
      mutation({
        step: "merge --ff-only",
        args: ["merge", "--ff-only", AFTER],
        moved: "changed",
        expected: { sha: AFTER },
      }),
    ),
  );
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: FOREIGN,
    changed: "unknown",
    uncertain: true,
  });
});

test("a completed invocation returns its result unchanged", async () => {
  const git = fakeGit({ "rev-parse": headIs(AFTER), commit: OK });
  const result = await runMutation(git, git, mutation({}));
  expect(result.exitCode).toBe(0);
});

test("a completed invocation that fails returns its result for the caller to refuse", async () => {
  const git = fakeGit({ "rev-parse": headIs(BEFORE), commit: { exitCode: 1 } });
  const result = await runMutation(git, git, mutation({}));
  expect(result.exitCode).toBe(1);
});

test("a completed step returns the HEAD it left", async () => {
  const git = fakeGit({ "rev-parse": headIs(AFTER) });
  expect(await completedHead(git, mutation({ moved: "changed" }))).toBe(AFTER);
});

const CONFIG_FILE = "agent-config.yaml\0";

test("a named filter attribute is refused without probing git config", async () => {
  const calls: string[] = [];
  const git = fakeGit(
    {
      "ls-files": { stdout: CONFIG_FILE },
      "check-attr": { stdout: "agent-config.yaml\0filter\0scrub\0" },
    },
    calls,
  );
  const failure = await failureOf(
    assertNoConfigFilters(git, ["agent-config.yaml"], "pushing"),
  );
  expect(calls).not.toContain("config");
  expect(failure.error.code).toBe("INPUT_CONFLICT");
  expect(failure.error.message).toBe(
    "Git filter scrub on a configuration path can change staged content. Remove the filter before pushing.",
  );
});

test("a filter attribute reporting unset is refused when a driver of that name is configured", async () => {
  const git = fakeGit({
    "ls-files": { stdout: CONFIG_FILE },
    "check-attr": { stdout: "agent-config.yaml\0filter\0unset\0" },
    config: { stdout: "filter.unset.smudge cat\n" },
  });
  const failure = await failureOf(
    assertNoConfigFilters(git, ["agent-config.yaml"], "pulling"),
  );
  expect(failure.error.code).toBe("INPUT_CONFLICT");
  expect(failure.error.message).toBe(
    "Git filter unset on a configuration path can change checked-out content. Remove the filter before pulling.",
  );
});

test("a filter attribute reporting unset is allowed when no driver of that name is configured", async () => {
  const git = fakeGit({
    "ls-files": { stdout: CONFIG_FILE },
    "check-attr": { stdout: "agent-config.yaml\0filter\0unset\0" },
    config: { exitCode: 1 },
  });
  await assertNoConfigFilters(git, ["agent-config.yaml"], "pulling");
});

test("a filter set on the upstream tree is refused when the local tree is clean", async () => {
  const git = fakeGit({
    "ls-files": { stdout: CONFIG_FILE },
    "ls-tree": { stdout: CONFIG_FILE },
    "check-attr --all -z --stdin": { stdout: "" },
    "check-attr --source=TREE --all -z --stdin": {
      stdout: "agent-config.yaml\0filter\0scrub\0",
    },
  });
  const failure = await failureOf(
    assertNoConfigFilters(git, ["agent-config.yaml"], "pulling", "TREE"),
  );
  expect(failure.error.code).toBe("INPUT_CONFLICT");
});

test("a local-only path matched by an upstream attribute pattern is refused", async () => {
  const git = fakeGit({
    "ls-files": { stdout: "agent-config.yaml\0mcp/local.json\0" },
    "ls-tree": { stdout: CONFIG_FILE },
    "check-attr --all -z --stdin": { stdout: "" },
    "check-attr --source=TREE --all -z --stdin": {
      stdout:
        "agent-config.yaml\0filter\0unspecified\0mcp/local.json\0filter\0scrub\0",
    },
    config: { exitCode: 1 },
  });
  const failure = await failureOf(
    assertNoConfigFilters(git, ["agent-config.yaml", "mcp"], "pulling", "TREE"),
  );
  expect(failure.error.code).toBe("INPUT_CONFLICT");
});

test("a check-attr without --source support is refused instead of skipping the upstream check", async () => {
  const git = fakeGit({
    "ls-files": { stdout: CONFIG_FILE },
    "ls-tree": { stdout: CONFIG_FILE },
    "check-attr --all -z --stdin": { stdout: "" },
    "check-attr --source=TREE --all -z --stdin": { exitCode: 129 },
  });
  const failure = await failureOf(
    assertNoConfigFilters(git, ["agent-config.yaml"], "pulling", "TREE"),
  );
  expect(failure.error.code).toBe("UNAVAILABLE");
});

test("a completed step whose HEAD cannot be read is reported uncertain", async () => {
  const git = fakeGit({ "rev-parse": { exitCode: 128 } });
  const failure = await failureOf(completedHead(git, mutation({})));
  expect(failure.error.observed).toEqual({ before: BEFORE, uncertain: true });
});
