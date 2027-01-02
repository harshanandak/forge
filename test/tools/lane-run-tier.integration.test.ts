import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { laneRunFixtures, template } from "./lane-run-fixture.ts";

setDefaultTimeout(60_000);
const {
  fixture,
  roleFixture,
  change,
  expectModel,
  weakenedPolicyFixture,
  cleanupEach,
  cleanupAll,
} = laneRunFixtures();
afterEach(cleanupEach);
afterAll(cleanupAll);
const shared = laneRunFixtures();
afterAll(async () => {
  await shared.cleanupEach();
  shared.cleanupAll();
});
type GroupState = {
  f: ReturnType<typeof fixture>;
  lane: string;
  mainHead: string;
  laneHead: string;
  registry: string;
};
function createGroup(): GroupState {
  const f = shared.fixture();
  const lane = f.start();
  const mainHead = f.git(["rev-parse", "HEAD"], f.main);
  const laneHead = f.git(["rev-parse", "HEAD"], lane);
  const registry = readFileSync(
    join(f.main, ".git", "forge-lanes.json"),
    "utf8",
  );
  return { f, lane, mainHead, laneHead, registry };
}
function resetGroup(state: GroupState, resetMain: boolean) {
  const { f, lane, mainHead, laneHead, registry } = state;
  if (resetMain) {
    f.git(["reset", "--hard", mainHead], f.main);
    f.git(["clean", "-fdx", "-e", ".worktrees"], f.main);
    f.git(["push", "--force", "origin", "main"], f.main);
    f.git(["update-ref", "refs/remotes/origin/main", mainHead], f.main);
  }
  f.git(["reset", "--hard", laneHead], lane);
  f.git(["clean", "-fdx"], lane);
  writeFileSync(join(f.main, ".git", "forge-lanes.json"), registry);
  rmSync(join(f.root, "attempts.jsonl"), { force: true });
}
let classificationGroup: GroupState | undefined;
let invalidPolicyGroup: GroupState | undefined;
for (const [files, tier, because, reviews] of [
  [[], "light", "no changes", ["tester", "github-codex"]],
  [["docs/guide.md"], "light", "docs/guide.md", ["tester", "github-codex"]],
  [["test/a.test.ts"], "light", "test/a.test.ts", ["tester", "github-codex"]],
  [
    ["tools/a.ts"],
    "code",
    "tools/a.ts",
    ["tester", "reviewer", "github-codex"],
  ],
  [
    ["src/core/trust/a.ts"],
    "security",
    "src/core/trust/a.ts",
    ["tester", "reviewer", "security-reviewer", "github-codex"],
  ],
  [
    ["docs/a.md", "tools/a.ts", "src/core/trust/z.ts", "src/core/trust/a.ts"],
    "security",
    "src/core/trust/a.ts",
    ["tester", "reviewer", "security-reviewer", "github-codex"],
  ],
] as const)
  test(`tier CLI classifies ${files.join(", ") || "no changes"} from the existing lane registry`, () => {
    classificationGroup ??= createGroup();
    resetGroup(classificationGroup, false);
    const { f } = classificationGroup;
    if (files.length) change(f, [...files]);
    const registry = JSON.parse(
      readFileSync(join(f.main, ".git", "forge-lanes.json"), "utf8"),
    ) as Record<string, unknown>[];
    expect(Object.hasOwn(registry[0]!, "tier")).toBe(false);
    const result = f.run(["tier", "one"]);
    expect(result.output as unknown).toEqual({
      tier,
      because,
      reviews: [...reviews],
    });
    expect(result.code).toBe(0);
    expect(f.attempts()).toEqual([]);
  });

test("tier CLI uses trusted origin/main policy and committed merge-base diff, including dotfiles", () => {
  const f = fixture();
  f.trust(
    `values:\n  lanes:\n    tiers:\n      security: ["docs/**", ".github/**"]\n      code: ["tools/**"]\n`,
  );
  const lane = f.start();
  change(f, ["docs/policy.md", "tools/a.ts", ".github/check.yml"]);
  writeFileSync(join(lane, "package.json"), "uncommitted security change");
  mkdirSync(join(f.main, ".github"));
  writeFileSync(join(f.main, ".github", "aaa.yml"), "Upstream.");
  f.git(["add", ".github/aaa.yml"]);
  f.git([
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-m",
    "upstream",
  ]);
  f.git(["push", "origin", "main"]);
  f.git(["fetch", "origin", "main"]);
  const result = f.run(["tier", "one"]);
  expect(result.output).toMatchObject({
    tier: "security",
    because: ".github/check.yml",
  });
  expect(result.code).toBe(0);
});

for (const policy of [
  "",
  "    tiers: {}\n",
  "    tiers: {security: [], code: [], typo: []}\n",
  "    tiers: {security: [42], code: []}\n",
  "    tiers: {security: ['[broken'], code: []}\n",
  "    tiers: {security: ['{broken'], code: []}\n",
  "    tiers: {security: [''], code: []}\n",
])
  test(`tier policy refusal prevents launch: ${policy.trim() || "missing tiers"}`, () => {
    invalidPolicyGroup ??= createGroup();
    resetGroup(invalidPolicyGroup, true);
    const { f } = invalidPolicyGroup;
    f.trust(`values:\n  lanes:\n${policy}`);
    const result = f.run(["run", "one", "--role", "builder"]);
    expect(result.output.verdict).toBe("refused");
    expect(result.code).toBe(1);
    expect(result.output.next).toContain("tiers");
    expect(f.attempts()).toEqual([]);
    const inspection = f.run(["tier", "one"]);
    expect(inspection.output.verdict).toBe("refused");
    expect(inspection.code).not.toBe(0);
  });

for (const [from, to, because] of [
  ["src/core/trust/access.ts", "docs/access.ts", "src/core/trust/access.ts"],
  ["docs/access.ts", "src/core/trust/access.ts", "src/core/trust/access.ts"],
] as const)
  test(`tier rename counts both endpoints: ${from} to ${to}`, () => {
    const f = fixture();
    change(f, [from], f.main);
    f.git(["push", "origin", "main"]);
    f.git(["fetch", "origin", "main"]);
    const lane = f.start();
    mkdirSync(resolve(lane, to, ".."), { recursive: true });
    f.git(["mv", from, to], lane);
    f.git(
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "-m",
        "rename fixture",
      ],
      lane,
    );
    const result = f.run(["tier", "one"]);
    expect(result.output).toMatchObject({ tier: "security", because });
    expect(result.code).toBe(0);
  });

test("tier ordinary edit keeps its security classification", () => {
  const f = fixture();
  change(f, ["src/core/trust/access.ts"], f.main);
  f.git(["push", "origin", "main"]);
  f.git(["fetch", "origin", "main"]);
  const lane = f.start();
  writeFileSync(join(lane, "src/core/trust/access.ts"), "Ordinary edit.\n");
  f.git(["add", "src/core/trust/access.ts"], lane);
  f.git(
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      "ordinary edit",
    ],
    lane,
  );
  const result = f.run(["tier", "one"]);
  expect(result.output).toMatchObject({
    tier: "security",
    because: "src/core/trust/access.ts",
  });
  expect(result.code).toBe(0);
});

test("tier ignores weakened local policy from main and lane invocation directories", () => {
  const f = weakenedPolicyFixture();
  const lane = f.lane;
  for (const cwd of [f.main, lane]) {
    const result = f.run(["tier", "one"], cwd);
    expect(result.output).toMatchObject({
      tier: "security",
      because: "src/core/trust/access.ts",
    });
    expect(result.code).toBe(0);
  }
});

test("tier reviewer uses trusted policy while preserving caller role model", async () => {
  const f = weakenedPolicyFixture();
  const reviewed = await f.runRole("reviewer");
  expect(reviewed.output).toMatchObject({
    tier: "security",
    model: "caller-review-model",
  });
  expect(f.prompt()).toContain(
    "Tier: security (because src/core/trust/access.ts).",
  );
  expect(f.prompt()).toContain("First write a three-line threat model");
  expectModel(f.attempts()[0]!, "caller-review-model");
  expect(reviewed.code).toBe(0);
});

for (const missing of ["origin/main", "trusted config"])
  test(`tier refuses missing ${missing} before launch`, () => {
    const f = fixture();
    f.start();
    if (missing === "origin/main")
      f.git(["update-ref", "-d", "refs/remotes/origin/main"]);
    else {
      f.git(["rm", ".forge/config.yaml"]);
      f.git([
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "-m",
        "remove trusted config",
      ]);
      f.git(["push", "origin", "main"]);
      f.git(["fetch", "origin", "main"]);
    }
    const result = f.run(["run", "one", "--role", "builder"]);
    expect(result.output.verdict).toBe("refused");
    expect(result.code).toBe(1);
    expect(f.attempts()).toEqual([]);
    const inspection = f.run(["tier", "one"]);
    expect(inspection.output.verdict).toBe("refused");
    expect(inspection.code).toBe(1);
  });

test("tier repository default policy makes a policy-only change security", () => {
  const f = fixture(
    readFileSync(
      resolve(import.meta.dirname, "../../.forge/config.yaml"),
      "utf8",
    ),
  );
  const lane = f.start();
  writeFileSync(
    join(lane, ".forge", "config.yaml"),
    `${readFileSync(join(lane, ".forge", "config.yaml"), "utf8")}\n# policy change\n`,
  );
  f.git(["add", ".forge/config.yaml"], lane);
  f.git(
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      "policy-only change",
    ],
    lane,
  );
  const result = f.run(["tier", "one"]);
  expect(result.output).toMatchObject({
    tier: "security",
    because: ".forge/config.yaml",
  });
  expect(result.code).toBe(0);
});

for (const role of ["tester", "reviewer"])
  test(`tier is in ${role} brief, verdict and durable record`, async () => {
    const f = roleFixture();
    change(f, ["src/core/trust/access.ts"]);
    const result = await f.runRole(role);
    const prompt = f.prompt();
    expect(prompt).toContain(
      "Tier: security (because src/core/trust/access.ts). Reviews: tester, reviewer, security-reviewer, github-codex.",
    );
    expect(result.output.tier).toBe("security");
    expect(
      JSON.parse(readFileSync(join(result.output.folder!, "run.json"), "utf8")),
    ).toMatchObject({ tier: "security" });
    expect(result.code).toBe(0);
    if (role === "reviewer") {
      expect(prompt).toContain("First write a three-line threat model");
      expect(prompt).toContain("threat, cause, out of scope");
      expect(prompt).toContain("Review against that threat model");
      expect(f.attempts()[0]!.args).toContain('sandbox_mode="read-only"');
    }
  });

test("tier run keeps complete builder and fixer prompts identical", async () => {
  const f = roleFixture();
  change(f, ["tools/changed.ts"]);
  const expected = [
    readFileSync(template, "utf8"),
    "\nIssue:\n",
    JSON.stringify({
      ok: true,
      result: {
        id: "one",
        title: "Fixture issue title",
        body: "Fixture issue body: implement the requested lane.",
      },
    }),
    "\nLane contract (takes precedence):\n",
    readFileSync(f.brief, "utf8"),
  ].join("\n");
  for (const role of ["builder", "fixer"]) {
    const result = await f.runRole(role);
    expect(f.prompt()).toBe(expected);
    expect(result.output.tier).toBe("code");
    expect(result.code).toBe(0);
    expect(existsSync(join(result.output.folder!, "run.json"))).toBe(true);
    const record = JSON.parse(
      readFileSync(join(result.output.folder!, "run.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(record.start).toMatch(/^\d{4}-/);
    expect(record.end).toMatch(/^\d{4}-/);
    expect(record.verdict).toBe("completed");
  }
});
