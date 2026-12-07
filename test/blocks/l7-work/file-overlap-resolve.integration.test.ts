import { expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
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
import { pathToFileURL } from "node:url";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import { resolveFileOverlap } from "../../../src/blocks/work/file-overlap.ts";
import schema from "../../../src/blocks/work/schemas/config.json" with { type: "json" };
import { validateWithSchema } from "../../../src/contract/schema.ts";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import {
  advisoryProject,
  advisoryGitAvailable,
  laneBin,
  laneCli,
  laneCommands,
  laneGit,
  laneRepository,
} from "./lane-repository-fixture.ts";

const brief = ".worktrees/briefs/overlap.md";
const sharedFile = "src/ui/ask.rs";
const launch = (await import(
  new URL("../../../dist/src/adapters/process/run.js", import.meta.url).href
)) as typeof import("../../../src/adapters/process/run.ts");
const runProcess = launch.runProcess;
const advisoryGit = (args: readonly string[]) =>
  args[0] === "--no-replace-objects" || args[0] === "ls-remote";
const mapWarnings = (reply: object) =>
  (reply as Pick<ResultEnvelope, "warnings">).warnings.filter(({ code }) =>
    code.startsWith("WORK_FILE"),
  );
const expectUnprovedGit = (reply: object) =>
  expect(mapWarnings(reply)).toEqual([
    {
      code: "WORK_FILE_MAP_INCOMPLETE",
      message:
        "File overlap map incomplete (advisory Git process cost unavailable). Some overlap may be missing.",
    },
  ]);

const project = advisoryProject.bind(undefined, brief);
const planned = { title: "Shared file", expectedFiles: [sharedFile] };
const laneInput = (id: string) => ({ id, brief, branch: `feat/${id}` });
const hasIncompleteMap = (reply: object) =>
  mapWarnings(reply).some(({ code }) => code === "WORK_FILE_MAP_INCOMPLETE");

function observedCli(
  root: string,
  repo: string,
  args: string[],
  {
    failList = false,
    snapshot,
    now,
    grantChange,
  }: {
    failList?: boolean;
    snapshot?: { sha: string; config: string; ref?: string };
    now?: number;
    grantChange?: { id: string; regrant: boolean };
  } = {},
) {
  const capture = join(root, "processes.log");
  writeFileSync(capture, "");
  const moduleUrl = (source: string) =>
    `data:text/javascript,${encodeURIComponent(source)}`;
  const built = (module: string) =>
    new URL(`../../../dist/src/${module}.js`, import.meta.url).href;
  const run = built("adapters/process/run");
  const wrappedRun = moduleUrl(`
    export * from ${JSON.stringify(run)};
    import { runProcess as run } from ${JSON.stringify(run)};
    import { appendFileSync } from "node:fs";
    import { spawnSync } from "node:child_process";
    export async function runProcess(executable, args, ...tail) {
      appendFileSync(${JSON.stringify(capture)}, JSON.stringify(args) + "\\n");
      const snapshot = ${JSON.stringify(snapshot)};
      if (snapshot && args[0] === "--no-replace-objects") {
        const op = args[2];
        const stdout = op === "rev-parse" && args.at(-1) === (snapshot.ref ?? snapshot.sha) + "^{commit}"
          ? snapshot.sha + "\\n"
          : op === "ls-tree" && args.at(-1) === snapshot.sha
            ? "tracked\\0"
            : op === "cat-file" && args.at(-1) === snapshot.sha + ":.forge/config.yaml"
              ? snapshot.config : undefined;
        return { exitCode: stdout === undefined ? 1 : 0, stdout: stdout ?? "",
          stderr: "", signal: null, timedOut: false, truncated: false, durationMs: 0 };
      }
      const result = await run(executable, args, ...tail);
      const grantChange = ${JSON.stringify(grantChange)};
      if (grantChange && args[0] === "fetch" && result.exitCode === 0) {
        const invoke = (command, input) => {
          const child = spawnSync(process.execPath, [
            ${JSON.stringify(laneBin)}, "issue", command, "--input", JSON.stringify(input),
          ], { encoding: "utf8", windowsHide: true, timeout: 10000 });
          if (child.status !== 0 || !JSON.parse(child.stdout).ok)
            throw new Error("Fixture grant change failed: " + child.stdout + child.stderr);
        };
        invoke("release", { id: grantChange.id });
        if (grantChange.regrant) invoke("claim", { id: grantChange.id, ttlSeconds: 9 });
      }
      return result;
    }
  `);
  const resolver = built("adapters/process/resolve");
  const proof = moduleUrl(`
    export * from ${JSON.stringify(resolver)};
    export async function proveAdvisoryGit(executable) {
      return { executable, unchanged: () => true };
    }
  `);
  const hooks = moduleUrl(`
    import { registerHooks } from "node:module";
    if (${now !== undefined}) Date.now = () => ${now};
    if (${snapshot !== undefined})
      Object.defineProperty(performance, "now", { value: () => 0 });
    if (${failList}) {
      const { Runtime } = await import(${JSON.stringify(built("core/runtime/index"))});
      const invoke = Runtime.prototype.invoke;
      Runtime.prototype.invoke = function(request, ...rest) {
        if (request.op === "issue.list") throw new Error("Fixture issue store read failed");
        return invoke.call(this, request, ...rest);
      };
    }
    registerHooks({ resolve(specifier, context, next) {
      const found = next(specifier, context);
      const wrapped = ${JSON.stringify(wrappedRun)};
      const proof = ${JSON.stringify(proof)};
      if (${snapshot !== undefined} && found.url === ${JSON.stringify(resolver)} && context.parentURL !== proof)
        return { ...found, url: proof };
      return found.url === ${JSON.stringify(run)} && context.parentURL !== wrapped
        ? { ...found, url: wrapped } : found;
    } });
  `);
  const reply = laneCli(
    root,
    repo,
    args,
    "coordinator",
    { FORGE_DEVICE_ID: "lane-fixture" },
    ["--import", hooks],
  );
  const calls = readFileSync(capture, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
  return { reply, calls };
}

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
  await project(async ({ good }, repo, root) => {
    const first = String((await good("labissue.create", planned)).id);
    const second = String((await good("labissue.create", planned)).id);
    const claim = (id: string) =>
      laneCli(root, repo, ["labissue", "claim", id], "coordinator");
    expect(claim(first).ok).toBe(true);
    const result = claim(second);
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
  await project(async ({ good }, repo, root) => {
    const first = String((await good("issue.create", planned)).id);
    const second = String((await good("issue.create", planned)).id);
    const claim = (id: string) =>
      laneCli(root, repo, ["issue", "claim", id], "coordinator");
    expect(claim(first).ok).toBe(true);
    writeFileSync(join(repo, ".git", "forge-lanes.json"), "{");
    const result = claim(second);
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

test("advisory authority reads do not repeat prefix discovery per issue", async () => {
  await project(async ({ good }, repo, root) => {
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
    ).toHaveLength(1);
    expect(calls.length).toBeLessThanOrEqual(65);
    if (snapshot) expect(mapWarnings(reply)).toEqual([]);
  });
}, 30_000);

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
