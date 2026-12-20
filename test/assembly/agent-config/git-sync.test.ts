import { expect, setDefaultTimeout, test } from "bun:test";
import {
  type GitRunner,
  settleHead,
} from "../../../src/assembly/agent-config/git-sync.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import type { ProcessResult } from "../../../src/ports/process.ts";

setDefaultTimeout(10_000);

const BEFORE = "a".repeat(40);
const AFTER = "b".repeat(40);

function headAt(result: Partial<ProcessResult>): GitRunner {
  return {
    run: async () => ({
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

async function failureOf(promise: Promise<unknown>): Promise<ForgeFailure> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ForgeFailure);
  return error as ForgeFailure;
}

test("an interrupted commit reports committed with the after sha", async () => {
  const failure = await failureOf(
    settleHead(readsSha(AFTER), "commit", BEFORE, "committed", "interrupted", {
      pushed: false,
    }),
  );
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: AFTER,
    committed: true,
    uncertain: false,
    pushed: false,
  });
});

test("an interrupted fast-forward reports changed with the after sha", async () => {
  const failure = await failureOf(
    settleHead(
      readsSha(AFTER),
      "merge --ff-only",
      BEFORE,
      "changed",
      "interrupted",
    ),
  );
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: AFTER,
    changed: true,
    uncertain: false,
  });
});

test("an interruption that left HEAD where it was reports committed false", async () => {
  const failure = await failureOf(
    settleHead(readsSha(BEFORE), "commit", BEFORE, "committed", "interrupted"),
  );
  expect(failure.error.observed).toEqual({
    before: BEFORE,
    after: BEFORE,
    committed: false,
    uncertain: false,
  });
});

test("a failed HEAD probe after an interruption reports uncertain with the before sha", async () => {
  const failure = await failureOf(
    settleHead(
      headAt({ exitCode: null, signal: "SIGKILL" }),
      "commit",
      BEFORE,
      "committed",
      "interrupted",
    ),
  );
  expect(failure.error.observed).toEqual({ before: BEFORE, uncertain: true });
});

test("a timed-out HEAD probe after an interruption reports uncertain with the before sha", async () => {
  const failure = await failureOf(
    settleHead(
      headAt({ exitCode: null, timedOut: true }),
      "merge --ff-only",
      BEFORE,
      "changed",
      "interrupted",
    ),
  );
  expect(failure.error.observed).toEqual({ before: BEFORE, uncertain: true });
});

test("a completed step returns the HEAD it left", async () => {
  expect(
    await settleHead(
      readsSha(AFTER),
      "merge --ff-only",
      BEFORE,
      "changed",
      "completed",
    ),
  ).toBe(AFTER);
});

test("a completed step whose HEAD cannot be read is reported uncertain", async () => {
  const failure = await failureOf(
    settleHead(
      headAt({ exitCode: 128 }),
      "commit",
      BEFORE,
      "committed",
      "completed",
    ),
  );
  expect(failure.error.observed).toEqual({ before: BEFORE, uncertain: true });
});
