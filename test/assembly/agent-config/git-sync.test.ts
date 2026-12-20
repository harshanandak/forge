import { expect, setDefaultTimeout, test } from "bun:test";
import {
  completedHead,
  type GitRunner,
  interruptedHead,
  runMutation,
} from "../../../src/assembly/agent-config/git-sync.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import type { ProcessResult } from "../../../src/ports/process.ts";

setDefaultTimeout(10_000);

const BEFORE = "a".repeat(40);
const AFTER = "b".repeat(40);

function headAt(result: Partial<ProcessResult>): GitRunner {
  return {
    run: () =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        truncated: false,
        durationMs: 0,
        ...result,
      }),
  };
}

const readsSha = (sha: string) => headAt({ stdout: `${sha}\n` });

const rejects: GitRunner = {
  run: () => Promise.reject(new Error("git could not start")),
};

async function failureOf(promise: Promise<unknown>): Promise<ForgeFailure> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ForgeFailure);
  return error as ForgeFailure;
}

test("an interrupted commit reports committed with the after sha", async () => {
  const failure = await interruptedHead(
    readsSha(AFTER),
    "commit",
    BEFORE,
    "committed",
    { pushed: false },
  );
  expect(failure).toBeInstanceOf(ForgeFailure);
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: AFTER,
    committed: true,
    uncertain: false,
    pushed: false,
  });
});

test("an interrupted fast-forward reports changed with the after sha", async () => {
  const failure = await interruptedHead(
    readsSha(AFTER),
    "merge --ff-only",
    BEFORE,
    "changed",
  );
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: AFTER,
    changed: true,
    uncertain: false,
  });
});

test("an interruption that left HEAD where it was reports committed false", async () => {
  const failure = await interruptedHead(
    readsSha(BEFORE),
    "commit",
    BEFORE,
    "committed",
  );
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: BEFORE,
    committed: false,
    uncertain: false,
  });
});

test("a failed HEAD probe after an interruption reports uncertain with the before sha", async () => {
  const failure = await interruptedHead(
    headAt({ exitCode: null, signal: "SIGKILL" }),
    "commit",
    BEFORE,
    "committed",
  );
  expect(failure.error.observed).toEqual({ before: BEFORE, uncertain: true });
});

test("a timed-out HEAD probe after an interruption reports uncertain with the before sha", async () => {
  const failure = await interruptedHead(
    headAt({ exitCode: null, timedOut: true }),
    "merge --ff-only",
    BEFORE,
    "changed",
  );
  expect(failure.error.observed).toEqual({ before: BEFORE, uncertain: true });
});

test("a rejected invocation after the commit reports committed with the after sha", async () => {
  const failure = await failureOf(
    runMutation(
      rejects,
      readsSha(AFTER),
      "push",
      ["push"],
      BEFORE,
      "committed",
      {
        pushed: false,
      },
    ),
  );
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: AFTER,
    committed: true,
    uncertain: false,
    pushed: false,
  });
});

test("a completed invocation returns its result unchanged", async () => {
  const result = await runMutation(
    readsSha(AFTER),
    readsSha(AFTER),
    "commit",
    ["commit", "-m", "m"],
    BEFORE,
    "committed",
  );
  expect(result.exitCode).toBe(0);
});

test("a completed step returns the HEAD it left", async () => {
  expect(
    await completedHead(readsSha(AFTER), "merge --ff-only", BEFORE, "changed"),
  ).toBe(AFTER);
});

test("a completed step whose HEAD cannot be read is reported uncertain", async () => {
  const failure = await failureOf(
    completedHead(headAt({ exitCode: 128 }), "commit", BEFORE, "committed"),
  );
  expect(failure.error.observed).toEqual({ before: BEFORE, uncertain: true });
});
