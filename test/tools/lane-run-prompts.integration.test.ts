import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { laneRunFixtures, script } from "./lane-run-fixture.ts";

setDefaultTimeout(60_000);
const { roleFixture, unknownRun, unknownRows, cleanupEach, cleanupAll } =
  laneRunFixtures();
afterEach(cleanupEach);
afterAll(cleanupAll);
test("tester round one uses its template, issue, contract, builder reply and durable metadata", async () => {
  const f = roleFixture();
  const builder = await f.runRole("builder");
  const result = await f.runRole("tester");
  expect(result.code).toBe(0);
  expect(f.prompt()).toContain("You are the local tester");
  expect(f.prompt()).toContain("This is test round 1.");
  expect(f.prompt()).toContain(builder.output.reply!.replaceAll("\\", "/"));
  expect(f.prompt()).toContain("Fixture issue title");
  expect(f.prompt()).toContain(readFileSync(f.brief, "utf8"));
  expect(f.prompt()).toContain("FORGE_CANARY_BUN_DIR");
  expect(f.prompt()).toContain("FORGE_GH_USER");
  expect(f.prompt()).not.toContain("bun run test:changed");
  expect(f.prompt()).toContain(
    "Run lint, format check, typecheck and build only",
  );
  expect(f.prompt()).toContain("CI is the test gate");
  expect(f.prompt()).toContain("run no test suites locally");
  expect(f.prompt()).toContain("spec's acceptance commands");
  expect(f.prompt()).not.toContain("Run what CI runs");
  expect(f.prompt()).not.toMatch(
    /Personal-Projects|harshanandak|\{\{[A-Z]+\}\}/,
  );
  expect(
    JSON.parse(readFileSync(join(result.output.folder!, "run.json"), "utf8")),
  ).toMatchObject({
    role: "tester",
    round: 1,
    model: "fixture-model",
    effort: "high",
    verdict: "completed",
    session: "fake-session",
    reply: result.output.reply,
  });
});

test("tester round two names previous tester and only the subsequent newest fix", async () => {
  const f = roleFixture();
  f.seed("builder", null);
  const previous = f.seed("tester", 1);
  const fix = f.seed("fixer", null);
  await f.runRole("tester");
  expect(f.prompt()).toContain(
    `This is test round 2. The previous report is ${previous.reply.replaceAll("\\", "/")} and the builder's fix reply is ${fix.reply.replaceAll("\\", "/")}.`,
  );
  expect(f.prompt()).toContain(
    "First re-run every earlier repro and say for each finding whether it is fixed. Then re-run the checks and look for regressions the fixes introduced. New findings are welcome.",
  );
});

test("third tester round refuses before launch, explicit caps permit three and reject bounds", async () => {
  const f = roleFixture();
  f.seed("tester", 1);
  f.seed("tester", 2);
  const result = await f.runRole("tester");
  expect(result.output.verdict).toBe("refused");
  expect(result.output.next).toBe(
    "Test round 3 exceeds the cap (2). Write a three-line threat model, then choose ship, simplify or park.",
  );
  expect(f.attempts()).toHaveLength(0);
  expect((await f.runRole("tester", ["--round-cap", "3"])).code).toBe(0);
  expect(f.prompt()).toContain("This is test round 3.");
  expect(f.prompt()).toContain(
    "No completed builder or fixer reply is available",
  );
  for (const cap of ["0", "11", "1.5"])
    expect(
      (await f.runRole("tester", ["--round-cap", cap])).output.next,
    ).toContain("integer from 1 to 10");
  expect(f.attempts()).toHaveLength(1);
});

test("review uses read-only template, exact lane diff and optional PR", async () => {
  const f = roleFixture();
  const laneDir = join(f.main, ".worktrees", "one");
  writeFileSync(join(laneDir, "review-change.txt"), "Lane change.");
  f.git(["add", "review-change.txt"], laneDir);
  f.git(
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      "lane change",
    ],
    laneDir,
  );
  writeFileSync(join(f.main, "upstream-change.txt"), "Upstream change.");
  f.git(["add", "upstream-change.txt"]);
  f.git([
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-m",
    "upstream change",
  ]);
  f.git(["push", "origin", "main"]);
  f.git(["fetch", "origin", "main"]);
  const result = await f.runRole("reviewer", ["--pr", "42"]);
  expect(result.code).toBe(0);
  expect(f.prompt()).toContain("You are an independent code reviewer.");
  const lane = f.git(["rev-parse", "--show-toplevel"], f.attempts()[0]!.cwd);
  const base = f.git(["merge-base", "origin/main", "HEAD"], lane);
  const head = f.git(["rev-parse", "HEAD"], lane);
  expect(base).not.toBe(head);
  expect(base).not.toBe(f.git(["rev-parse", "origin/main"], lane));
  expect(f.prompt()).toContain(`git diff ${base}...${head}`);
  expect(f.prompt()).toContain("PR #42");
  expect(f.prompt()).toContain("at most 300 words");
  expect(f.prompt()).toContain("act on (P0/P1), consider and noted");
  expect(f.prompt()).toContain(readFileSync(f.brief, "utf8"));
  expect(f.attempts()[0]!.args).toContain('sandbox_mode="read-only"');
  expect(f.attempts()[0]!.args).not.toContain(
    "--dangerously-bypass-approvals-and-sandbox",
  );
  for (const pr of ["0", "-1", "1.5"])
    expect((await f.runRole("reviewer", ["--pr", pr])).code).toBe(1);
  expect((await f.runRole("reviewer")).code).toBe(0);
  expect(f.prompt()).toContain("You are an independent code reviewer.");
  expect(f.prompt()).not.toContain("PR #");
});

test("failed and empty tester records do not count, explicit prompts override templates", async () => {
  const f = roleFixture();
  const builder = f.seed("builder", null);
  const failedFix = f.seed("fixer", null, "failed");
  const emptyFix = f.seed("fixer", null, "completed", "  ");
  f.seed("tester", 1, "failed");
  f.seed("tester", 1, "completed", "  ");
  for (const mode of ["empty", "fail"]) {
    writeFileSync(join(f.root, "mode"), mode);
    const failed = await f.runRole("tester");
    expect(failed.output.verdict).toBe("failed");
    const record = JSON.parse(
      readFileSync(join(failed.output.folder!, "run.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(record).toMatchObject({
      role: "tester",
      round: 1,
      verdict: "failed",
      session: "fake-session",
    });
    expect(record.end).toMatch(/^\d{4}-/);
  }
  writeFileSync(join(f.root, "mode"), "ok");
  await f.runRole("tester");
  expect(f.prompt()).toContain("This is test round 1.");
  expect(f.prompt()).toContain(builder.reply.replaceAll("\\", "/"));
  expect(f.prompt()).not.toContain(failedFix.reply.replaceAll("\\", "/"));
  expect(f.prompt()).not.toContain(emptyFix.reply.replaceAll("\\", "/"));
  const custom = join(f.root, "custom-role.md");
  writeFileSync(custom, "Exact tester override.\n");
  expect((await f.runRole("tester", ["--prompt", custom])).code).toBe(0);
  expect(f.prompt()).toBe("Exact tester override.\n");
});

test("list reports per-lane durable role, round, verdict and reply history", () => {
  const f = roleFixture();
  const record = f.seed("tester", 7);
  const result = f.run(["list"]);
  expect(result.output).toMatchObject({
    lanes: [
      {
        issue: "one",
        runs: [
          {
            role: "tester",
            round: 7,
            verdict: "completed",
            reply: record.reply,
          },
        ],
      },
    ],
  });
  const file = join(f.main, ".git/forge-lanes.json");
  const rows = JSON.parse(readFileSync(file, "utf8")) as object[];
  writeFileSync(
    file,
    JSON.stringify([{ ...rows[0], attempt: "attempt-1" }, ...rows]),
  );
  expect(
    (f.run(["list"]).output as unknown as { lanes: object[] }).lanes,
  ).toHaveLength(1);
  expect(f.run(["tier", "one"]).code).toBe(0);
  expect(f.run(["run", "one", "--role", "builder"]).code).toBe(0);
});

test("unknown history legacy-count fails closed, allows explicit cap and never invents prior replies", async () => {
  const f = roleFixture();
  const folders = [unknownRun(f, "old-builder"), unknownRun(f, "old-tester")];
  const refused = await f.runRole("tester");
  expect(refused.output.verdict).toBe("refused");
  expect(refused.output.next).toBe(
    "Test round 3 exceeds the cap (2). Write a three-line threat model, then choose ship, simplify or park.",
  );
  for (const folder of folders)
    expect(JSON.stringify(refused.output)).toContain(
      folder.replaceAll("\\", "\\\\"),
    );
  expect(f.attempts()).toHaveLength(0);
  expect(
    unknownRows(f)
      .map((run) => run.folder)
      .sort(),
  ).toEqual(folders.sort());
  const override = await f.runRole("tester", ["--round-cap", "3"]);
  expect(override.code).toBe(0);
  expect(f.prompt()).toContain("This is test round 3.");
  expect(f.prompt()).toContain(
    "No completed builder or fixer reply is available",
  );
  expect(f.prompt()).not.toContain("The previous report is");
  for (const folder of folders)
    expect(f.prompt()).not.toContain(
      join(folder, "reply.md").replaceAll("\\", "/"),
    );
});

test("unknown history truncated and unreadable records list without blocking other roles", async () => {
  const f = roleFixture();
  const truncated = unknownRun(f, "truncated", "{");
  const unreadable = unknownRun(f, "unreadable");
  mkdirSync(join(unreadable, "run.json"));
  expect(
    unknownRows(f)
      .map((run) => run.folder)
      .sort(),
  ).toEqual([truncated, unreadable].sort());
  for (const role of ["builder", "fixer", "reviewer"])
    expect((await f.runRole(role)).code).toBe(0);
  const refused = await f.runRole("tester");
  expect(refused.output.verdict).toBe("refused");
  expect(refused.output.next).toContain("Test round 3 exceeds the cap (2).");
  expect(f.attempts()).toHaveLength(3);
});

test("unknown history missing record counts alongside classified testers and custom prompts", async () => {
  const f = roleFixture();
  f.seed("tester", 1);
  const missing = unknownRun(f, "missing");
  const custom = join(f.root, "custom-unknown.md");
  writeFileSync(custom, "Exact unknown-history override.\n");
  const refused = await f.runRole("tester", ["--prompt", custom]);
  expect(refused.output.verdict).toBe("refused");
  expect(refused.output.next).toContain("Test round 3 exceeds the cap (2).");
  expect(unknownRows(f)).toEqual([{ role: "unknown", folder: missing }]);
  const override = await f.runRole("tester", [
    "--round-cap",
    "3",
    "--prompt",
    custom,
  ]);
  expect(override.code).toBe(0);
  expect(f.prompt()).toBe("Exact unknown-history override.\n");
  expect(
    JSON.parse(
      readFileSync(join(override.output.folder!, "run.json"), "utf8"),
    ) as Record<string, unknown>,
  ).toMatchObject({ role: "tester", round: 3 });
});

test("unknown history noninteger and missing tester rounds never classify as completed testers", async () => {
  const f = roleFixture();
  const rounds: unknown[] = [1.5, 0, 11, null, undefined, "1"];
  const folders = rounds.map((round) => {
    const record = f.seed("tester", 1);
    const folder = join(record.reply, "..");
    writeFileSync(
      join(folder, "run.json"),
      JSON.stringify({ ...record, round }),
    );
    return resolve(folder);
  });
  expect(
    unknownRows(f)
      .map((run) => run.folder)
      .sort(),
  ).toEqual(folders.sort());
  const refused = await f.runRole("tester");
  expect(refused.output.verdict).toBe("refused");
  expect(refused.output.next).toContain("Test round 7 exceeds the cap (2).");
  expect(f.attempts()).toHaveLength(0);
});

test("unknown history wrongrole rejects unknown roles and non-tester rounds", async () => {
  const f = roleFixture();
  const roles = ["builder", "fixer", "reviewer", "unrecognized"];
  const folders = roles.map((role) => {
    const record = f.seed(role, role === "unrecognized" ? null : 1);
    return resolve(record.reply, "..");
  });
  expect(
    unknownRows(f)
      .map((run) => run.folder)
      .sort(),
  ).toEqual(folders.sort());
  const allowed = await f.runRole("tester", ["--round-cap", "5"]);
  expect(allowed.code).toBe(0);
  expect(f.prompt()).toContain("This is test round 5.");
  expect(f.prompt()).toContain(
    "No completed builder or fixer reply is available",
  );
  expect(f.prompt()).not.toContain("The previous report is");
  for (const folder of folders)
    expect(f.prompt()).not.toContain(
      join(folder, "reply.md").replaceAll("\\", "/"),
    );
});

test("run records retain the old complete JSON when atomic publication is interrupted", () => {
  const f = roleFixture();
  const before = join(f.root, "before-publication.json");
  const helper = join(f.root, "interrupted-publish.ts");
  writeFileSync(
    helper,
    `import {mock} from 'bun:test';import fs from 'node:fs';const native={...fs};let injected=false;mock.module('node:fs',()=>({...native,renameSync:(from,to)=>{if(String(to).endsWith('run.json')&&native.existsSync(to)&&!injected){injected=true;native.writeFileSync(${JSON.stringify(before)},native.readFileSync(to));throw new Error('injected publication interruption');}return native.renameSync(from,to);}}));const {main}=await import(${JSON.stringify(script)});process.exitCode=await main();`,
  );
  const result = f.run(["run", "one", "--role", "builder"], f.caller, helper);
  expect(existsSync(before)).toBe(true);
  expect(
    JSON.parse(readFileSync(before, "utf8")) as Record<string, unknown>,
  ).toMatchObject({ verdict: "started", end: null });
  expect(result.code).toBe(1);
  expect(
    JSON.parse(
      readFileSync(join(result.output.folder!, "run.json"), "utf8"),
    ) as Record<string, unknown>,
  ).toMatchObject({ verdict: "failed" });
});
