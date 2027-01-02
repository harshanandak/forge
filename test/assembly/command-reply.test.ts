import { expect, test } from "bun:test";
import { commandReply, scrubOutput } from "./command-reply.fixture.ts";
import { until } from "./remote-ssh-host.fixture.ts";

test("commandReply reports elapsed time and stdout size when provided", () => {
  expect(() =>
    commandReply(
      ["remote", "connect"],
      {
        status: null,
        signal: "SIGTERM",
        stdout: "partial",
        stderr: "",
        error: null,
      },
      10_002,
    ),
  ).toThrow("elapsedMs=10002ms stdoutBytes=7");
}, 1000);

test("commandReply keeps the existing format when elapsed time is omitted", () => {
  expect(() =>
    commandReply(["remote", "connect"], {
      status: null,
      signal: "SIGTERM",
      stdout: "",
      stderr: "",
      error: null,
    }),
  ).toThrow(/^remote connect status=null signal=SIGTERM stderr=$/);
}, 1000);

test("scrubOutput redacts tokens, replaces the temp folder, and bounds length", () => {
  const token = "fct_0123456789abcdef." + "A".repeat(43);
  const scrubbed = scrubOutput(
    `${"x".repeat(2000)}/tmp/work/file token=${token}`,
    "/tmp/work",
  );
  expect(scrubbed).not.toContain("/tmp/work");
  expect(scrubbed).not.toContain(token);
  expect(scrubbed).toContain("[dir]/file");
  expect(scrubbed).toContain("[redacted-token]");
  expect(scrubbed.length).toBeLessThanOrEqual(1500);
}, 1000);

test("until reports elapsed time when it times out", async () => {
  await expect(until("probe", () => false, 60)).rejects.toThrow(
    /^Timed out waiting: probe after \d+ms$/,
  );
}, 1000);
