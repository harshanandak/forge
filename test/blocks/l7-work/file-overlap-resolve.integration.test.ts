import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveFileOverlap } from "../../../src/blocks/work/file-overlap.ts";
import schema from "../../../src/blocks/work/schemas/config.json" with { type: "json" };
import { validateWithSchema } from "../../../src/contract/schema.ts";
import {
  advisoryGitAvailable,
  advisoryProjects,
  laneCli,
  laneGit,
} from "./lane-repository-fixture.ts";
import {
  brief,
  expectUnprovedGit,
  hasIncompleteMap,
  laneInput,
  mapWarnings,
  observedCli,
  planned,
} from "./file-overlap-fixture.ts";

const overlap = advisoryProjects(brief);
const project = overlap.project;
beforeAll(async () => {
  await overlap.setup();
}, 30000);
afterAll(() => overlap.teardown(), 30000);

test("a successful lane replay sees a claim made after its original start", async () => {
  await project(async ({ call, good }) => {
    const first = String((await good("issue.create", planned)).id);
    const second = String((await good("issue.create", planned)).id);
    await good("issue.claim", { id: first });
    const original = await good("lane.start", laneInput(first));
    await good("issue.claim", { id: second });
    const replay = await call("lane.start", laneInput(first));
    expect(replay.ok).toBe(true);
    expect(replay.result.worktree).toBe(original.worktree);
    expect(hasIncompleteMap(replay)).toBe(true);
  });
}, 30_000);

test("advisory authority reads stay in the invoking renamed work instance", async () => {
  await project(async ({ call, good }, repo, root) => {
    const first = String((await good("labissue.create", planned)).id);
    const second = String((await good("labissue.create", planned)).id);
    expect((await call("labissue.claim", { id: first })).ok).toBe(true);
    const result = laneCli(
      root,
      repo,
      ["labissue", "claim", second],
      "coordinator",
    );
    expect(result.ok).toBe(true);
    if (!(await advisoryGitAvailable(repo))) {
      expectUnprovedGit(result);
      return;
    }
    expect(mapWarnings(result)[0]?.message ?? "").toContain(
      `overlaps ${first}`,
    );
  }, "  zlab:\n    source: {builtin: forge/work}\n    bind: {state: core}\n    rename: {issue: labissue, attempt: labattempt, lane: lablane}\n    config: {idPrefix: lab}\n");
}, 30_000);

test("a broken lane registry preserves claim overlap and reports incomplete evidence", async () => {
  await project(async ({ call, good }, repo, root) => {
    const first = String((await good("issue.create", planned)).id);
    const second = String((await good("issue.create", planned)).id);
    expect((await call("issue.claim", { id: first })).ok).toBe(true);
    writeFileSync(join(repo, ".git", "forge-lanes.json"), "{");
    const result = laneCli(
      root,
      repo,
      ["issue", "claim", second],
      "coordinator",
    );
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(hasIncompleteMap(result)).toBe(true);
    if (!(await advisoryGitAvailable(repo))) {
      expectUnprovedGit(result);
      return;
    }
    expect(mapWarnings(result).map(({ code }) => code)).toContain(
      "WORK_FILE_OVERLAP",
    );
  });
}, 30_000);

test("a failed holder read marks the successful claim incomplete", async () => {
  await project(async ({ good }, repo, root) => {
    const id = String((await good("issue.create", planned)).id);
    const { reply } = observedCli(root, repo, ["issue", "claim", id], {
      failList: true,
    });
    expect(reply.ok).toBe(true);
    expect(hasIncompleteMap(reply)).toBe(true);
  });
}, 30_000);

const ONLY_GIT_READS_THIS_CONFIG = ["extensions.forgeTest", "true"];

test.each([true, false])(
  "advisory authority reads do not repeat prefix discovery per issue (configured: %s)",
  async (configured) => {
    await project(async ({ good }, repo, root) => {
      laneGit(["config", ...ONLY_GIT_READS_THIS_CONFIG], repo);
      await good("issue.create", planned);
      const { LocalState } = (await import(
        new URL("../../../dist/src/assembly/state.js", import.meta.url).href
      )) as typeof import("../../../src/assembly/state.ts");
      const state = new LocalState(join(repo, ".forge", "state.sqlite"));
      try {
        const owner = await state.open(true);
        if (owner === undefined)
          throw new Error("Issue fixture store unavailable");
        const createdAt = new Date().toISOString();
        owner.putMany(
          "forge/work",
          Array.from({ length: 63 }, (_, i) => {
            const id = `work-${i + 2}`;
            return {
              key: `issue:${id}`,
              expectRevision: 0,
              value: {
                ...planned,
                id,
                prefix: "sample",
                status: "open",
                labels: [],
                dependsOn: [],
                createdAt,
              },
            };
          }),
          { kind: "human", id: "local-cli" },
        );
      } finally {
        await state.close();
      }
      if (!configured) {
        const config = join(repo, ".forge/config.yaml");
        writeFileSync(
          config,
          readFileSync(config, "utf8").replace("idPrefix: sample, ", ""),
        );
      }
      const ref = "refs/remotes/origin/HEAD";
      const snapshot =
        process.platform === "win32"
          ? {
              ref,
              sha: laneGit(["rev-parse", ref], repo),
              config: readFileSync(join(repo, ".forge/config.yaml"), "utf8"),
            }
          : undefined;
      const { reply, calls } = observedCli(
        root,
        repo,
        ["issue", "claim", "sample-64"],
        snapshot === undefined ? {} : { snapshot },
      );
      expect(reply.ok).toBe(true);
      expect(
        calls.filter((args) => args.includes("remote.origin.url")),
      ).toHaveLength(configured ? 0 : 1);
      expect(calls.length).toBeLessThanOrEqual(65);
      if (snapshot) expect(mapWarnings(reply)).toEqual([]);
    });
  },
  30_000,
);

const generatedRule = {
  glob: "src/generated/*.ts",
  regenerate: { argv: ["bun", "run", "gen"] },
};

test("disjoint literal declarations give a complete empty result", () => {
  expect(
    resolveFileOverlap({
      left: { expectedFiles: ["src/a.ts"] },
      right: { expectedFiles: ["src/b.ts"] },
      trackedPaths: ["src/a.ts", "src/b.ts"],
    }),
  ).toEqual({ complete: true, reasons: [], overlaps: [], generated: [] });
}, 5000);

test("globstar matches zero or many directories and retains both source declarations", () => {
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/**/*.ts"] },
    right: { expectedFiles: ["src/a/b.ts", "src/base.ts", "src/a/b/c.ts"] },
    trackedPaths: ["src/base.ts", "src/a/b/c.ts", "src/a/b.ts", "src/base.js"],
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps).toEqual(
    ["src/a/b.ts", "src/a/b/c.ts", "src/base.ts"].map((path) => ({
      path,
      leftPattern: "src/**/*.ts",
      rightPattern: path,
    })),
  );
}, 5000);

test("wildcard matching inspects offsets only in the required package", () => {
  const trackedPaths = Array.from(
    { length: 256 },
    (_, n) =>
      "packages/p" + String(n).padStart(3, "0") + "/src/components/index.ts",
  );
  const paths = new Set(trackedPaths);
  const examined = new Set<string>();
  const descriptor = Object.getOwnPropertyDescriptor(
    String.prototype,
    "codePointAt",
  ) as TypedPropertyDescriptor<string["codePointAt"]>;
  const codePointAt = descriptor.value!;
  String.prototype.codePointAt = function (this: string, index: number) {
    if (paths.has(this)) examined.add(this);
    return codePointAt.call(this, index);
  };
  try {
    const leftPattern = "**/p042/**/*.ts";
    const rightPattern = "**/p042/src/**/*.ts";
    const path = "packages/p042/src/components/index.ts";
    const result = resolveFileOverlap({
      left: { expectedFiles: [leftPattern] },
      right: { expectedFiles: [rightPattern] },
      trackedPaths,
    });
    expect(result.complete).toBe(true);
    expect(result.overlaps).toEqual([{ path, leftPattern, rightPattern }]);
    expect([...examined]).toEqual([path]);
  } finally {
    String.prototype.codePointAt = codePointAt;
  }
}, 5000);

test("single star stays within one path segment", () => {
  const paths = ["src/a.ts", "src/deep/b.ts"];
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/*.ts"] },
    right: { expectedFiles: paths },
    trackedPaths: paths,
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps.map(({ path }) => path)).toEqual(["src/a.ts"]);
}, 5000);

test("question mark matches one Unicode code point and cannot consume a separator", () => {
  const paths = ["src/a/z.ts", "src/abz.ts", "src/az.ts", "src/a😀z.ts"];
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/a?z.ts"] },
    right: { expectedFiles: paths },
    trackedPaths: paths,
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps.map(({ path }) => path)).toEqual([
    "src/abz.ts",
    "src/a😀z.ts",
  ]);
}, 5000);

test("a literal high surrogate cannot split a code point for question mark", () => {
  const pattern = "src/\uD83D?.ts";
  const path = "src/\uD83D\uDE00.ts";
  const result = resolveFileOverlap({
    left: { expectedFiles: [pattern] },
    right: { expectedFiles: [path] },
    trackedPaths: [path],
  });
  expect(result).toEqual({
    complete: false,
    reasons: [{ kind: "unmatched-pattern", side: "left", pattern }],
    overlaps: [],
    generated: [],
  });
}, 5000);

test("globstar can consume separators within a pattern segment", () => {
  const paths = ["src/az.ts", "src/a/deep/z.ts"];
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/a**z.ts"] },
    right: { expectedFiles: paths },
    trackedPaths: paths,
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps.map(({ path }) => path)).toEqual([
    "src/a/deep/z.ts",
    "src/az.ts",
  ]);
}, 5000);

test("case-sensitive paths distinguish both literals and glob matches", () => {
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/file.ts", "Src/*.ts"] },
    right: { expectedFiles: ["src/File.ts", "src/other.ts"] },
    trackedPaths: ["src/file.ts", "Src/file.ts", "src/File.ts", "src/other.ts"],
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps).toEqual([]);
}, 5000);

test("literal directories do not expand and slash-star names only immediate files", () => {
  const paths = ["src/.hidden file", "src/deep/nested file"] as const;
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src", "src/*"] },
    right: { expectedFiles: paths },
    trackedPaths: paths,
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps).toEqual([
    { path: paths[0], leftPattern: "src/*", rightPattern: paths[0] },
  ]);
}, 5000);

test("a literal future file can satisfy another issue's glob", () => {
  const result = resolveFileOverlap({
    left: { expectedFiles: ["**/*.ts"] },
    right: { expectedFiles: ["new file.ts"] },
    trackedPaths: [],
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps).toEqual([
    {
      path: "new file.ts",
      leftPattern: "**/*.ts",
      rightPattern: "new file.ts",
    },
  ]);
}, 5000);

test("a generated overlap is excluded and reported with its regeneration rule", () => {
  const path = "src/generated/types.ts";
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/**/*.ts"] },
    right: { expectedFiles: [path] },
    trackedPaths: [],
    generatedFiles: [
      generatedRule,
      { glob: path, regenerate: { argv: ["other-generator"] } },
    ],
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps).toEqual([]);
  expect(result.generated).toEqual([
    {
      path,
      leftPattern: "src/**/*.ts",
      rightPattern: path,
      rule: generatedRule,
    },
  ]);
}, 5000);

test("mixed overlaps keep handwritten files and classify learned paths", () => {
  const generated = "src/generated/types.ts";
  const handwritten = "src/handwritten.ts";
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/**/*.ts"], actualFiles: [handwritten] },
    right: { expectedFiles: [handwritten], actualFiles: [generated] },
    trackedPaths: [],
    generatedFiles: [generatedRule],
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps).toEqual([
    { path: handwritten, leftPattern: handwritten, rightPattern: handwritten },
  ]);
  expect(result.generated).toEqual([
    {
      path: generated,
      leftPattern: "src/**/*.ts",
      rightPattern: generated,
      rule: generatedRule,
    },
  ]);
}, 5000);

test("an unmatched pattern marks an empty overlap incomplete and names its side", () => {
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/*.ts"] },
    right: { expectedFiles: ["docs/*.md"] },
    trackedPaths: ["docs/readme.md", "src/sub/file.ts"],
  });
  expect(result.complete).toBe(false);
  expect(result.overlaps).toEqual([]);
  expect(result.reasons).toEqual([
    { kind: "unmatched-pattern", side: "left", pattern: "src/*.ts" },
  ]);
}, 5000);

test("a truncated tracked inventory marks even a known overlap incomplete", () => {
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/*.ts"] },
    right: { expectedFiles: ["src/a.ts"] },
    trackedPaths: ["src/a.ts"],
    trackedPathsTruncated: true,
  });
  expect(result.complete).toBe(false);
  expect(result.reasons).toEqual([{ kind: "tracked-paths-truncated" }]);
  expect(result.overlaps.map(({ path }) => path)).toEqual(["src/a.ts"]);
}, 5000);

test("omitted expected lists are unknown, while two explicit empty lists are complete", () => {
  const none = { expectedFiles: [] };
  expect(
    resolveFileOverlap({ left: none, right: none, trackedPaths: [] }),
  ).toEqual({ complete: true, reasons: [], overlaps: [], generated: [] });
  expect(
    resolveFileOverlap({ left: none, right: {}, trackedPaths: [] }),
  ).toEqual({
    complete: false,
    reasons: [{ kind: "undeclared", side: "right" }],
    overlaps: [],
    generated: [],
  });
}, 5000);

test("learned paths remain literal and available with an unknown expected list", () => {
  const result = resolveFileOverlap({
    left: { actualFiles: ["src/name?.ts"], filesAt: "a".repeat(40) },
    right: { expectedFiles: ["src/*.ts", "src/name1.ts"] },
    trackedPaths: ["src/name1.ts"],
  });
  expect(result.complete).toBe(false);
  expect(result.reasons).toEqual([{ kind: "undeclared", side: "left" }]);
  expect(result.overlaps).toEqual([
    {
      path: "src/name?.ts",
      leftPattern: "src/name?.ts",
      rightPattern: "src/*.ts",
    },
  ]);
}, 5000);

test("invalid issue declarations are incomplete and do not inject candidate paths", () => {
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/[bad].ts", "../outside.ts"] },
    right: { expectedFiles: ["**"] },
    trackedPaths: [],
  });
  expect(result.complete).toBe(false);
  expect(result.overlaps).toEqual([]);
  expect(result.reasons).toEqual([
    { kind: "invalid-declarations", side: "left" },
    { kind: "unmatched-pattern", side: "right", pattern: "**" },
  ]);
}, 5000);

test("generated file config accepts a bounded list of glob and argv pairs", () => {
  expect(validateWithSchema(schema, {})).toEqual([]);
  expect(validateWithSchema(schema, { generatedFiles: [] })).toEqual([]);
  expect(
    validateWithSchema(schema, {
      generatedFiles: [
        generatedRule,
        { ...generatedRule, glob: "src/**/file ?.json" },
        { ...generatedRule, glob: "src/.file" },
      ],
    }),
  ).toEqual([]);
}, 5000);

test("generated file config refuses malformed rules and unsupported paths", () => {
  const invalid = [
    generatedRule,
    [null],
    [{ glob: "src/gen.ts" }],
    [{ ...generatedRule, extra: true }],
    [generatedRule, generatedRule],
    Array.from({ length: 65 }, (_, i) => ({
      ...generatedRule,
      glob: "src/" + i + ".ts",
    })),
    ...[
      "",
      "/src/*.ts",
      "C:/src/*.ts",
      "./C:/src/*.ts",
      "!src/*.ts",
      "src/../file",
      "src/./file",
      "src//file",
      "src/",
      "src\\file",
      "src/[ab].ts",
      "src/{a,b}.ts",
      "src/***.ts",
      "src/\u2028***.ts",
      "src/\u2029***.ts",
      "src/\u0000file",
      "a".repeat(1025),
    ].map((glob) => [{ ...generatedRule, glob }]),
    ...[
      "bun run gen",
      {},
      { argv: [], shell: true },
      { argv: [] },
      { argv: [""] },
      { argv: ["bun", "a\u0000b"] },
      { argv: ["bun", 1] },
    ].map((regenerate) => [{ ...generatedRule, regenerate }]),
  ];
  const accepted = invalid.filter(
    (generatedFiles) =>
      validateWithSchema(schema, { generatedFiles }).length === 0,
  );
  expect(accepted).toEqual([]);
}, 5000);
