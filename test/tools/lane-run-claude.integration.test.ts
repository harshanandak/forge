import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { laneRunFixtures } from "./lane-run-fixture.ts";

setDefaultTimeout(60_000);
let childLaunches = 0;
const {
  fixture,
  roleFixture,
  alive,
  claudeRole,
  sharedClaudeDirectory,
  cleanupEach,
  cleanupAll,
} = laneRunFixtures();
afterEach(cleanupEach);
afterAll(cleanupAll);
test("claude tester runs end to end with the same verdict, record and list shape", () => {
  const f = fixture(),
    lane = f.start();
  claudeRole(f, "tester");
  const result = f.run(["run", "one", "--role", "tester"]);
  expect(result.code).toBe(0);
  expect(result.output).toMatchObject({
    verdict: "completed",
    role: "tester",
    harness: "claude",
    model: "claude-sonnet-5-5",
    effort: "high",
    session: "claude-session",
    retries: 0,
    stoppedAfterReply: false,
    exit: 0,
  });
  const attempt = f.attempts()[0]!;
  expect(attempt.cwd).toBe(lane);
  expect(attempt.args).toEqual([
    "-p",
    "--model",
    "claude-sonnet-5-5",
    "--effort",
    "high",
    "--output-format",
    "stream-json",
    "--verbose",
    "--dangerously-skip-permissions",
  ]);
  expect(attempt.prompt).toBe(
    readFileSync(join(result.output.folder!, "brief.md"), "utf8"),
  );
  expect(readFileSync(result.output.reply!, "utf8")).toBe(
    "Verdict: PASS\nClaude final reply.",
  );
  expect(readFileSync(result.output.log!, "utf8")).toContain("fixture stderr");
  for (const name of ["start.txt", "end.txt"])
    expect(existsSync(join(result.output.folder!, name))).toBe(true);
  const record: unknown = JSON.parse(
    readFileSync(join(result.output.folder!, "run.json"), "utf8"),
  );
  expect(record).toMatchObject({
    harness: "claude",
    verdict: "completed",
    session: "claude-session",
    round: 1,
  });
  const list = f.run(["list"]).output as unknown as {
    lanes: { runs: unknown[] }[];
  };
  expect(list.lanes[0]!.runs).toEqual([record]);
});

test("interrupted Claude tester recovers its stream session before resuming", async () => {
  const f = roleFixture();
  claudeRole(f, "tester");
  const record = f.seed("tester", 1, "started"),
    file = join(record.reply, "..", "run.json");
  writeFileSync(
    file,
    JSON.stringify({ ...record, harness: "claude", end: null, session: null }),
  );
  writeFileSync(
    join(file, "..", "log.txt"),
    `${JSON.stringify({
      type: "system",
      subtype: "init",
      session_id: "interrupted-claude-session",
    })}\n`,
  );
  const result = await f.runRole("tester", ["--round-cap", "1"]);
  expect(result.code).toBe(0);
  expect(JSON.parse(readFileSync(file, "utf8")) as unknown).toMatchObject({
    verdict: "interrupted",
    session: "interrupted-claude-session",
  });
  const args = f.attempts()[0]!.args;
  expect(
    args.slice(args.indexOf("--resume"), args.indexOf("--resume") + 2),
  ).toEqual(["--resume", "interrupted-claude-session"]);
});

test("claude reviewer has only read tools and no MCP; builder skips permissions", () => {
  const f = fixture();
  f.start();
  claudeRole(f, "reviewer");
  expect(f.run(["run", "one", "--role", "reviewer"]).code).toBe(0);
  claudeRole(f, "builder");
  expect(f.run(["run", "one", "--role", "builder"]).code).toBe(0);
  const [review, build] = f.attempts();
  expect(review!.args).toContain("--permission-mode");
  expect(review!.args[review!.args.indexOf("--permission-mode") + 1]).toBe(
    "plan",
  );
  expect(review!.args[review!.args.indexOf("--tools") + 1]).toBe(
    "Read,Glob,Grep",
  );
  expect(review!.args).toContain("--strict-mcp-config");
  expect(review!.args).not.toContain("--dangerously-skip-permissions");
  expect(build!.args).toContain("--dangerously-skip-permissions");
  expect(build!.args).not.toContain("--permission-mode");
  expect(build!.args).not.toContain("--tools");
});

for (const mode of ["capacity", "rate-limit", "rate-event"])
  test(`claude ${mode} retries once and resumes the stream session`, async () => {
    const f = fixture(),
      lane = f.start();
    const result = await f.direct(lane, mode, undefined, "claude");
    expect(result.retries).toBe(1);
    expect(result.session).toBe("claude-session");
    expect(result.exit).toBe(0);
    expect(f.attempts()).toHaveLength(2);
    const retry = f.attempts()[1]!;
    expect(retry.args[retry.args.indexOf("--resume") + 1]).toBe(
      "claude-session",
    );
    expect(readFileSync(result.reply!, "utf8")).toContain("Verdict: PASS");
    expect(readFileSync(result.log!, "utf8")).toContain(
      mode === "rate-event" ? "rate_limit_event" : "is_error",
    );
  });

test.skipIf(process.platform !== "win32")(
  "claude resolves a native Windows executable before the shell shim",
  () => {
    const f = fixture();
    f.start();
    childLaunches++;
    const dir = sharedClaudeDirectory(f.root);
    const pathKey =
      Object.keys(f.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
    f.env[pathKey] = dir + delimiter + (f.env[pathKey] ?? "");
    claudeRole(f, "tester");
    const result = f.run(["run", "one", "--role", "tester"]);
    expect(result.code).toBe(0);
    expect(result.output.session).toBe("claude-session");
    expect(readFileSync(result.output.reply!, "utf8")).toContain(
      "Verdict: PASS",
    );
  },
);

test("claude reply grace stops a hanging process after the result event", async () => {
  const f = fixture(),
    lane = f.start();
  const result = await f.direct(lane, "hang", undefined, "claude");
  expect(result.stoppedAfterReply).toBe(true);
  expect(result.retries).toBe(0);
  expect(readFileSync(result.reply!, "utf8")).toBe(
    "Verdict: PASS\nClaude final reply.",
  );
  expect(alive(Number(readFileSync(join(f.root, "harness-pid"), "utf8")))).toBe(
    false,
  );
});

test("claude capacity stops at three retries and keeps the session and error log", async () => {
  const f = fixture(),
    lane = f.start();
  const result = await f.direct(lane, "limit", undefined, "claude");
  expect(result).toMatchObject({
    retries: 3,
    exit: 1,
    session: "claude-session",
    stoppedAfterReply: false,
  });
  expect(f.attempts()).toHaveLength(4);
  for (const attempt of f.attempts().slice(1))
    expect(attempt.args[attempt.args.indexOf("--resume") + 1]).toBe(
      "claude-session",
    );
  expect(existsSync(result.reply!)).toBe(false);
  expect(
    readFileSync(result.log!, "utf8").match(/overloaded_error/g),
  ).toHaveLength(4);
});

for (const mode of ["no-reply", "error-result"])
  test(`claude ${mode} never writes a successful reply`, () => {
    const f = fixture();
    f.start();
    claudeRole(f, "tester");
    writeFileSync(join(f.root, "mode"), mode);
    const result = f.run(["run", "one", "--role", "tester"]);
    expect(result.code).toBe(1);
    expect(result.output.verdict).toBe("failed");
    expect(result.output.retries).toBe(0);
    expect(existsSync(result.output.reply!)).toBe(false);
    expect(f.attempts()).toHaveLength(1);
  });

test("claude support still refuses gemini before writing any run folder", () => {
  const f = fixture();
  f.start();
  f.roles("gemini", "gemini");
  const result = f.run(["run", "one", "--role", "builder"]);
  expect(result.code).toBe(1);
  expect(result.output.verdict).toBe("refused");
  expect(result.output.next).toBe(
    "unsupported harness: gemini; configure codex or claude",
  );
  expect(result.output.folder).toBeNull();
  expect(existsSync(join(f.main, ".git", "forge-lane-runs"))).toBe(false);
  expect(f.attempts()).toEqual([]);
});
