import { expect, test, setDefaultTimeout } from "bun:test";
import { gitFailure } from "../../tools/check-admit.ts";
import type { ProcessResult } from "../../src/ports/process.ts";

setDefaultTimeout(5000);

function stream(head: string, tail = "", omitted = 0, complete = true) {
  return {
    head: Buffer.from(head).toString("base64"),
    tail: Buffer.from(tail).toString("base64"),
    encoding: "base64" as const,
    digest: "",
    totalBytes: Buffer.byteLength(head + tail) + omitted,
    complete,
  };
}

function failure(stderr: string, changes: Partial<ProcessResult> = {}) {
  return gitFailure(
    "worktree",
    {
      stderr,
      stdout: "",
      exitCode: 1,
      signal: null,
      timedOut: false,
      truncated: false,
      durationMs: 0,
      outputEvidence: { stdout: stream(""), stderr: stream(stderr) },
      ...changes,
    },
    ["C:\\Private Repo", "/tmp/Private Scratch"],
  );
}

test("empty or progress-only stderr explains the missing reason", () => {
  for (const text of [
    "",
    "Updating files:  90% (9/10)\rUpdating files: 100% (10/10), done.\n",
  ])
    expect(failure(text)).toContain(
      "no reason was visible in the captured output",
    );
});

test("shared drainage, termination and byte loss remain distinct", () => {
  const message = failure("ignored", {
    exitCode: null,
    signal: "SIGTERM",
    timedOut: true,
    truncated: true,
    outputEvidence: {
      stdout: stream("é", "界", 0, false),
      stderr: stream("head", "partial\rfirst\nsecond\r\nthird\rlast", 5, false),
    },
  });
  expect(message).toContain(
    "exit unavailable; signal SIGTERM; timeout; incomplete pipe drainage; stderr cut",
  );
  expect(message).not.toContain("stdout cut");
  expect(message).not.toMatch(/ignored|partial|first/);
  expect(message).toContain("second\\u000athird\\u000alast");
});

test("a cut stream uses only intact trailing lines or the only available fragment", () => {
  const diagnostic = (tail: string) =>
    failure("head" + tail, {
      truncated: true,
      outputEvidence: {
        stdout: stream("", "", 3),
        stderr: stream("head", tail, 1),
      },
    });
  expect(diagnostic("")).toContain("stdout cut; stderr cut; no reason");
  expect(diagnostic("fatal detail")).toContain("stderr cut; fatal detail");
  expect(diagnostic("fragment\rfatal detail")).toContain(
    "stderr cut; fatal detail",
  );
});

test("diagnostics mask secrets and roots, escape controls and omit oversized text", () => {
  const token = "ghp_" + "Ab3d".repeat(9);
  const message = failure(
    "error: C:\\Private Repo C:/Private Repo /tmp/Private Scratch " +
      token +
      "\u001b",
  );
  expect(message).not.toContain(token);
  expect(message).not.toContain("Private");
  expect(message).not.toContain("\u001b");
  expect(failure("private".repeat(20000))).toBe("git worktree failed: exit 1");
});
