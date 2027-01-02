import { expect, test } from "bun:test";
import { nodeSensitive } from "../../tools/ci/node-sensitive.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { projectTemp } from "../support/project-temp.ts";
import { parse } from "yaml";
import {
  CHANGE_MANIFEST_MAX_BYTES,
  changedPaths,
  classifyChangeManifest,
  scopeOf,
} from "../../tools/ci/change-scope.ts";
import { assignShards } from "../../tools/ci/test-shards.ts";
import { subsystemScope } from "../../tools/ci/subsystem-scope.ts";
import { listRepoFiles } from "../structure/lib/repo.ts";

test("subsystem source, schema and generator paths stay in CI scope", () => {
  const files = listRepoFiles();
  for (const [subsystem, paths] of [
    ["cloud", /^(?:cloud|schemas|tools\/gen)\//],
    ["team", /^team\//],
  ] as const) {
    const inputs = files.filter((path) => paths.test(path));
    expect(inputs.length, subsystem).toBeGreaterThan(0);
    for (const input of inputs)
      expect(subsystemScope([input])[subsystem], input).toBe(true);
  }
}, 1_000);

test("subsystem scope selects suites from subsystem imports (forge-2462)", () => {
  expect(subsystemScope(null)).toEqual({ cloud: true, team: true });
  expect(subsystemScope([])).toEqual({ cloud: true, team: true });
  expect(subsystemScope(["docs/guide.md"])).toEqual({
    cloud: false,
    team: false,
  });
  expect(
    subsystemScope(["src/assembly/board/auth.ts", "test/assembly/board/a.ts"]),
  ).toEqual({ cloud: true, team: false });
  expect(subsystemScope(["test/assembly/board/a.ts"])).toEqual({
    cloud: false,
    team: false,
  });
  expect(subsystemScope(["src/core/state/index.ts"])).toEqual({
    cloud: true,
    team: false,
  });
  expect(subsystemScope(["team/directory.ts"])).toEqual({
    cloud: false,
    team: true,
  });
  expect(subsystemScope(["src/ports/identity.ts"])).toEqual({
    cloud: true,
    team: true,
  });
  expect(subsystemScope(["package.json"])).toEqual({
    cloud: true,
    team: true,
  });
  expect(subsystemScope(["tools/ci/test-shards.ts"])).toEqual({
    cloud: true,
    team: true,
  });
  for (const mixed of [
    ["cloud/a.ts", "src/adapters/store-sqlite/y.ts"],
    ["team/directory.ts", "test/structure/lib/repo.ts"],
    ["src/assembly/board/auth.ts", "src/x.ts"],
  ])
    expect(subsystemScope(mixed)).toEqual({
      cloud: true,
      team: true,
    });
  expect(subsystemScope(["src/a.ts"])).toEqual({
    cloud: true,
    team: true,
  });
}, 1_000);

test("the classifier self-test runs without CI diff environment variables", () => {
  const result = spawnSync(
    process.execPath,
    [resolve("tools/ci/change-scope.ts"), "--self-test"],
    {
      env: {},
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
    },
  );

  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("change-scope self-test passed");
}, 10_000);

test("the classifier self-test fails when a named policy case is wrong", () => {
  const work = mkdtempSync(join(projectTemp(), "forge-change-self-test-"));
  const tools = join(work, "tools");
  const ci = join(tools, "ci");
  try {
    mkdirSync(ci, { recursive: true });
    for (const name of [
      "affected-selection.ts",
      "change-scope.ts",
      "packed-scope.ts",
      "subsystem-scope.ts",
      "windows-risk.ts",
    ])
      writeFileSync(join(ci, name), readFileSync(resolve("tools/ci", name)));
    writeFileSync(
      join(tools, "git-executable.ts"),
      'export function gitExecutable() { throw new Error("Unexpected Git call"); }\n',
    );
    writeFileSync(
      join(ci, "change-scope-cases.ts"),
      'export const changeScopeCases = [{ name: "wrong docs expectation", paths: ["docs/guide.md"], scope: "full", requiredRisks: [] }];\n',
    );
    const result = spawnSync(
      process.execPath,
      [join(ci, "change-scope.ts"), "--self-test"],
      { env: {}, encoding: "utf8", timeout: 5_000, windowsHide: true },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Change-scope self-test failed: wrong docs expectation",
    );
    expect(result.stdout).toBe("");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}, 10_000);

test("the manifest binds the PR diff and synthetic merge diff to the tested commit", () => {
  const work = mkdtempSync(join(projectTemp(), "forge-change-manifest-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: work,
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    }).trim();
  const write = (path: string, content = "fixture\n") => {
    const file = join(work, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const commit = (message: string) => {
    git("add", ".");
    git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-b", "event-base");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    write("docs/initial.md");
    const emptySha = commit("empty source inventory");
    const empty = classifyChangeManifest(
      { event: "schedule", testedSha: emptySha },
      work,
    );
    expect(empty).toMatchObject({
      scope: "full",
      linuxMode: "all",
      linuxPacked: "all",
      tests: [],
    });
    expect(empty.reasons).toContain("source-inventory-empty");

    const shared = "tools/ci/windows-risk.ts";
    const sourceTests = [
      "field-reports/test/field.test.ts",
      "src/a.test.ts",
      "test/z test.test.ts",
    ];
    if (process.platform !== "win32")
      sourceTests.push("test/line\nbreak.test.ts", "test/tab\tinside.test.ts");
    for (const path of [
      ...sourceTests,
      shared,
      "test/base-only.test.ts",
      "test/.hidden/hidden.test.ts",
      "test/example/packed.integration.test.ts",
    ])
      write(path);
    const ancestor = commit("ancestor");

    git("checkout", "-b", "feature");
    write("docs/review.md");
    const docsHead = commit("documentation");
    const guardPath = "tools/checks/parallel-change.ts";
    write(guardPath);
    const headSha = commit("PR-side comment guard change");

    git("checkout", "event-base");
    git("rm", "test/base-only.test.ts");
    write("test/added-on-base.test.ts");
    write(shared, "updated on the base\n");
    write(guardPath);
    const baseSha = commit("base-only changes");
    const input = {
      event: "pull_request",
      baseSha,
      headSha,
      testedSha: headSha,
      commentGuardPaths: ["tools/checks"],
    };
    const docsInput = { ...input, headSha: docsHead, testedSha: docsHead };
    git("checkout", "--detach", docsHead);
    const docs = classifyChangeManifest(docsInput, work);
    expect(docs).toMatchObject({
      version: 1,
      scope: "docs",
      baseSha,
      headSha: docsHead,
      testedSha: docsHead,
      mergeBaseSha: ancestor,
      linuxMode: "all",
      linuxPacked: "none",
      windows: false,
      comment_guard: false,
      tests: [],
      reasons: ["documentation-only"],
    });
    expect(
      classifyChangeManifest({ ...docsInput, event: "merge_group" }, work),
    ).toMatchObject({
      scope: "full",
      linuxMode: "all",
      linuxPacked: "all",
      windows: false,
      comment_guard: false,
    });

    git("checkout", "event-base");
    git("merge", "--no-ff", "--no-commit", headSha);
    git("rm", shared);
    write("docs/merge-only.md");
    git("add", ".");
    git(
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${ancestor},test/vendor.test.ts`,
    );
    const sourceBlob = git("rev-parse", `${ancestor}:src/a.test.ts`);
    git(
      "update-index",
      "--add",
      "--cacheinfo",
      `120000,${sourceBlob},test/link.test.ts`,
    );
    git("commit", "-m", "synthetic merge");
    const testedSha = git("rev-parse", "HEAD");
    expect(git("diff", "--name-only", baseSha, testedSha)).not.toContain(
      guardPath,
    );
    const synthetic = { ...input, testedSha };
    const manifest = classifyChangeManifest(synthetic, work);
    expect(manifest).toMatchObject({
      version: 1,
      scope: "full",
      baseSha,
      headSha,
      testedSha,
      mergeBaseSha: ancestor,
      linuxMode: "all",
      linuxPacked: "all",
      windows: true,
      comment_guard: true,
      tests: [...sourceTests, "test/added-on-base.test.ts"].sort(),
      reasons: [
        "affected-selection-inactive",
        "comment-guard-risk",
        "windows-risk",
      ],
    });
    expect(classifyChangeManifest(synthetic, join(work, "docs"))).toEqual(
      manifest,
    );
    const { digest, ...payload } = manifest;
    expect(digest).toBe(
      createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
    );
    expect(digest).not.toBe(docs.digest);

    for (const invalid of [
      { testedSha: `${testedSha}\n` },
      { testedSha: headSha },
      { headSha: "--help" },
      { headSha: ancestor },
      { baseSha: "" },
      { baseSha: "1".repeat(40) },
      { baseSha: sourceBlob },
      { commentGuardPaths: [] },
      { commentGuardPaths: ["../tools/checks"] },
    ]) {
      expect(() =>
        classifyChangeManifest({ ...synthetic, ...invalid }, work),
      ).toThrow();
    }
    const emptyDiff = classifyChangeManifest(
      { ...synthetic, baseSha: testedSha, headSha: testedSha },
      work,
    );
    expect(emptyDiff).toMatchObject({
      scope: "full",
      linuxMode: "all",
      linuxPacked: "all",
      windows: false,
      comment_guard: false,
    });
    expect(emptyDiff.reasons).toEqual(["empty-diff"]);
    const small = classifyChangeManifest({ event: "push", testedSha }, work);
    const scheduled = classifyChangeManifest(
      { event: "schedule", testedSha },
      work,
    );
    for (const full of [small, scheduled]) {
      expect(full).toMatchObject({
        baseSha: null,
        headSha: testedSha,
        testedSha,
        mergeBaseSha: null,
        scope: "full",
        linuxMode: "all",
        linuxPacked: "all",
        windows: true,
        comment_guard: true,
      });
      expect(full.reasons).toEqual([
        "comment-guard-risk",
        "full-event",
        "windows-risk",
      ]);
    }

    const sizeOfEntry = (path: string) =>
      Buffer.byteLength(JSON.stringify(path)) + 1;
    const prefix = `test/${"é".repeat(60)}/${"x".repeat(55)}`;
    const paths: string[] = [];
    let remaining =
      CHANGE_MANIFEST_MAX_BYTES - Buffer.byteLength(JSON.stringify(small));
    const marker = "test/cap-.test.ts";
    const entryAt = (index: number) => `${prefix}/${index}.test.ts`;
    while (
      remaining - sizeOfEntry(entryAt(paths.length)) >=
      sizeOfEntry(marker)
    ) {
      const path = entryAt(paths.length);
      paths.push(path);
      remaining -= sizeOfEntry(path);
    }
    paths.push(
      `test/cap-${"x".repeat(remaining - sizeOfEntry(marker))}.test.ts`,
    );
    execFileSync("git", ["update-index", "-z", "--index-info"], {
      cwd: work,
      input: paths.map((path) => `100644 ${sourceBlob}\t${path}\0`).join(""),
      timeout: 10_000,
      windowsHide: true,
    });
    git("commit", "-qm", "source inventory at byte limit");
    const atLimit = classifyChangeManifest(
      { event: "push", testedSha: git("rev-parse", "HEAD") },
      work,
    );
    expect(Buffer.byteLength(JSON.stringify(atLimit))).toBe(
      CHANGE_MANIFEST_MAX_BYTES,
    );
    expect(atLimit.tests).toHaveLength(small.tests.length + paths.length);

    git(
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${sourceBlob},test/cap-excess.test.ts`,
    );
    git("commit", "-qm", "source inventory above byte limit");
    const oversized = classifyChangeManifest(
      { event: "push", testedSha: git("rev-parse", "HEAD") },
      work,
    );
    expect(oversized).toMatchObject({
      scope: "full",
      linuxMode: "all",
      linuxPacked: "all",
      tests: [],
    });
    expect(oversized.reasons).toContain("source-inventory-too-large");
    const { digest: oversizedDigest, ...oversizedPayload } = oversized;
    expect(oversizedDigest).toBe(
      createHash("sha256")
        .update(JSON.stringify(oversizedPayload))
        .digest("hex"),
    );

    const tree = git("rev-parse", `${baseSha}^{tree}`);
    const unrelated = git("commit-tree", tree, "-m", "unrelated");
    git("update-ref", "HEAD", testedSha);
    expect(() =>
      classifyChangeManifest({ ...synthetic, baseSha: unrelated }, work),
    ).toThrow();

    const crossBase = git(
      "commit-tree",
      tree,
      "-p",
      baseSha,
      "-p",
      headSha,
      "-m",
      "one merge",
    );
    const crossHead = git(
      "commit-tree",
      tree,
      "-p",
      headSha,
      "-p",
      baseSha,
      "-m",
      "other merge",
    );
    expect(
      git("merge-base", "--all", crossBase, crossHead).split("\n").sort(),
    ).toEqual([baseSha, headSha].sort());
    const crossTested = git(
      "commit-tree",
      tree,
      "-p",
      crossBase,
      "-p",
      crossHead,
      "-m",
      "tested merge",
    );
    git("update-ref", "HEAD", crossTested);
    const ambiguous = {
      ...input,
      baseSha: crossBase,
      headSha: crossHead,
      testedSha: crossTested,
    };
    const fallback = classifyChangeManifest(ambiguous, work);
    expect(fallback).toMatchObject({
      testedSha: crossTested,
      scope: "full",
      linuxMode: "all",
      linuxPacked: "all",
      windows: true,
      comment_guard: true,
      tests: [...sourceTests, "test/added-on-base.test.ts"].sort(),
    });
    expect(fallback.reasons).toContain("ambiguous-merge-base");
    write(".git/shallow", `${crossTested}\n`);
    expect(() => classifyChangeManifest(ambiguous, work)).toThrow(
      "Changes requires complete Git history",
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}, 30_000);

const quotes = "\"'`";
const readmeReference = new RegExp(
  `[${quotes}]([^${quotes}\\r\\n]*README\\.md)[${quotes}]`,
  "g",
);
const possibleReader = new RegExp(
  `\\breadFile(?:Sync)?\\s*\\(|\\bBun\\.file\\s*\\(|(?:from|import)\\s*[${quotes}][^${quotes}]*README\\.md`,
);

test("shard one reserves fixed work at the serial rate", () => {
  const allocate: (
    files: string[],
    timings: Record<string, number>,
    count: number,
    serial: ReadonlySet<string>,
    firstShardFixedMs: number,
  ) => string[][] = assignShards;
  const files = ["serial", "long-parallel", "short-parallel"];
  const timings = {
    serial: 4_000,
    "long-parallel": 8_000,
    "short-parallel": 7_000,
  };
  const serial = new Set(["serial"]);

  expect(allocate(files, timings, 2, serial, 2_000)).toEqual([
    ["long-parallel"],
    ["serial", "short-parallel"],
  ]);
  expect(assignShards(files, timings, 2, serial)).toEqual([
    ["serial"],
    ["long-parallel", "short-parallel"],
  ]);
}, 1000);

test("CI Gate warns above the documented 12-minute budget (720 seconds)", () => {
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  expect(workflow).toContain('if [ "$wall" -gt 720 ]; then');
  expect(workflow).toContain("budget: 12 minutes");
  expect(workflow).toContain("over the 12 minute budget");
  expect(readFileSync("CODING_STANDARDS.md", "utf8")).toContain(
    "PR CI budget: 12 minutes wall",
  );
}, 10_000);

test("the docs-only migration README has no non-fixture source readers", () => {
  const files = execFileSync("git", ["ls-files", "-z"], {
    encoding: "utf8",
    timeout: 10_000,
  }).split("\0");
  const documents = new Set<string>(
    files.filter((path) => path === posix.join("migrations", "README.md")),
  );
  const readers: string[] = [];
  for (const file of files.filter(
    (path) => /\.(?:ts|mjs)$/.test(path) && !path.includes("/fixtures/"),
  )) {
    const text = readFileSync(file, "utf8");
    if (!possibleReader.test(text)) continue;
    for (const match of text.matchAll(readmeReference)) {
      const reference = match[1]!;
      const target = reference.startsWith(".")
        ? posix.normalize(posix.join(posix.dirname(file), reference))
        : reference;
      if (documents.has(target)) readers.push(`${file}: ${reference}`);
    }
  }
  expect(readers).toEqual([]);
}, 10_000);

test("H2: a code-to-doc rename requires full CI through the real selector", () => {
  const work = mkdtempSync(join(projectTemp(), "forge-change-scope-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: work,
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
  try {
    git("init");
    mkdirSync(join(work, "src"));
    mkdirSync(join(work, "docs"));
    writeFileSync(join(work, "src/a.ts"), "export const value = 1;\n");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "base",
    );
    const base = git("rev-parse", "HEAD");
    git("mv", "src/a.ts", "docs/a.md");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "rename",
    );
    const head = git("rev-parse", "HEAD");
    expect(
      classifyChangeManifest(
        {
          event: "pull_request",
          baseSha: base,
          headSha: head,
          testedSha: head,
          commentGuardPaths: ["src/a.ts"],
        },
        work,
      ),
    ).toMatchObject({
      scope: "full",
      linuxMode: "all",
      linuxPacked: "all",
      comment_guard: true,
    });
    for (const [guardPaths, selected, event] of [
      ["other src", true, "pull_request"],
      ["src/a.ts", true, "merge_group"],
      ["src/a", false, "pull_request"],
      ["tools/checks", false, "pull_request"],
    ] as const) {
      const result = spawnSync(
        process.execPath,
        [resolve("tools/ci/change-scope.ts")],
        {
          cwd: work,
          env: {
            ...process.env,
            EVENT: event,
            BASE_SHA: base,
            HEAD_SHA: head,
            CI_BUILD_SHA: head,
            COMMENT_GUARD_PATHS: guardPaths,
          },
          encoding: "utf8",
          timeout: 10_000,
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe(
        `scope=full\nwindows=true\ncomment_guard=${selected}\ncloud=true\nteam=true\nnative=false\nnative_packages=false\npacked=false`,
      );
    }
    expect(changedPaths(base, head, work).sort()).toEqual([
      "docs/a.md",
      "src/a.ts",
    ]);
    expect(scopeOf(changedPaths(base, base, work))).toBe("full");
    for (const [event, ref, heavy] of [
      ["push", "refs/heads/main", true],
      ["workflow_dispatch", "refs/heads/main", true],
      ["workflow_dispatch", "refs/heads/dev", true],
      ["push", "refs/heads/dev", false],
    ] as const) {
      const result = spawnSync(
        process.execPath,
        [resolve("tools/ci/change-scope.ts")],
        {
          cwd: work,
          env: {
            ...process.env,
            EVENT: event,
            GITHUB_REF: ref,
            BASE_SHA: "",
            HEAD_SHA: "",
          },
          encoding: "utf8",
          timeout: 10_000,
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe(
        `scope=full\nwindows=${heavy}\ncomment_guard=true\ncloud=true\nteam=true\nnative=${heavy}\nnative_packages=true\npacked=${heavy}`,
      );
    }
    const invalid = spawnSync(
      process.execPath,
      [resolve("tools/ci/change-scope.ts")],
      {
        cwd: work,
        env: {
          ...process.env,
          EVENT: "pull_request",
          BASE_SHA: "not-a-revision",
          HEAD_SHA: head,
          COMMENT_GUARD_PATHS: "src",
        },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(invalid.status).not.toBe(0);
    expect(invalid.stdout).toBe("");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}, 30_000);

test("diverged histories retain a source patch shared by the base tip and PR head", () => {
  const work = mkdtempSync(join(projectTemp(), "forge-change-scope-diverged-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: work,
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
  const commit = (message: string) => {
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      message,
    );
    return git("rev-parse", "HEAD");
  };
  try {
    git("init");
    mkdirSync(join(work, "src"));
    mkdirSync(join(work, "docs"));
    writeFileSync(join(work, "src/a.ts"), "export const value = 1;\n");
    writeFileSync(join(work, "docs/guide.md"), "Original guide\n");
    const ancestor = commit("ancestor");
    git("checkout", "-b", "base");
    writeFileSync(join(work, "src/a.ts"), "export const value = 2;\n");
    const base = commit("base source patch");
    git("checkout", "-b", "feature", ancestor);
    writeFileSync(join(work, "src/a.ts"), "export const value = 2;\n");
    writeFileSync(join(work, "docs/guide.md"), "Updated guide\n");
    const head = commit("independent source patch and docs");
    expect(git("diff", "--no-renames", "--name-only", base, head)).toBe(
      "docs/guide.md",
    );
    const paths = changedPaths(base, head, work);
    expect(paths.sort()).toEqual(["docs/guide.md", "src/a.ts"]);
    expect(scopeOf(paths)).toBe("full");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}, 30_000);

test("CI cancels superseded dev pushes and preserves main pushes", () => {
  const { concurrency } = parse(
    readFileSync(resolve(".github/workflows/ci.yml"), "utf8"),
  ) as {
    concurrency: { group: string; "cancel-in-progress": string };
  };
  expect(concurrency.group).toBe(
    "${{ github.event_name == 'push' && github.ref == 'refs/heads/dev' && 'ci-dev-push' || github.event_name == 'push' && format('ci-{0}', github.ref_name) || format('ci-{0}', github.event_name == 'pull_request' && github.event.pull_request.number || github.run_id) }}",
  );
  expect(concurrency["cancel-in-progress"]).toBe(
    "${{ github.event_name != 'push' || github.ref == 'refs/heads/dev' }}",
  );
}, 1000);

function coverShards(count: number) {
  const root = resolve(import.meta.dir, "../..");
  const work = mkdtempSync(join(projectTemp(), "forge-test-shards-"));
  const files = execFileSync("git", ["ls-files", "--", "*.test.ts"], {
    cwd: root,
    encoding: "utf8",
  })
    .trim()
    .split(/\r?\n/);
  const serial = [
    "private-files",
    "private-repair",
    "state-acl-cli",
    "help-examples",
    "windows-spawn-speed",
    "vcs-git",
    "shared-store",
    "lane-run",
    "lane",
    "cli-speed",
    "scaffold",
    "protect",
    "schema",
  ];
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const expected = [
    files.filter((path) => !path.endsWith(".integration.test.ts")),
    files.filter(
      (path) =>
        path.endsWith(".integration.test.ts") &&
        !["packed", "debug-packed", ...serial].some((name) =>
          path.endsWith(`/${name}.integration.test.ts`),
        ),
    ),
    files.filter((path) =>
      serial.some((name) => path.endsWith(`/${name}.integration.test.ts`)),
    ),
  ];
  try {
    const runner = join(root, "tools/ci/test-shards.ts");
    writeFileSync(
      join(work, "package.json"),
      JSON.stringify({
        ...pkg,
        scripts: {
          ...pkg.scripts,
          build: "bun -e 'console.log(\"BUILD_ONCE\")'",
          prebuild: "",
          postbuild: "",
        },
      }),
    );
    for (const path of files) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(
        join(work, path),
        `import {test} from "bun:test"; test("file", () => console.log(${JSON.stringify(`SELECTED:${path}`)}), 1000);`,
      );
    }
    const timings = (
      existsSync(join(root, "test/timings.json"))
        ? JSON.parse(readFileSync(join(root, "test/timings.json"), "utf8"))
        : { files: {} }
    ) as { files: Record<string, number> };
    // New test paths have no measurements yet and must still be selected.
    for (const group of expected) delete timings.files[group[0]!];
    writeFileSync(join(work, "test/timings.json"), JSON.stringify(timings));
    for (const suite of ["test:unit", "test:integration"]) {
      const result = spawnSync(
        process.execPath,
        [runner, suite, "1/1", "--node26", "--list"],
        { cwd: work, encoding: "utf8", timeout: 10_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      const listed = result.stdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith("["))
        .flatMap((line) => JSON.parse(line) as string[]);
      const groups = suite === "test:unit" ? [expected[0]!] : expected.slice(1);
      expect(listed.sort()).toEqual(
        groups
          .flat()
          .filter((file) => file in nodeSensitive)
          .sort(),
      );
    }
    const selected: string[][] = [[], [], []];
    const paths = (text: string) =>
      [...text.matchAll(/^SELECTED:(.+)$/gm)].map((match) => match[1]!.trim());
    for (const shard of [
      "",
      ...Array.from({ length: count }, (_, i) => `${i + 1}/${count}`),
    ]) {
      const run = (script: string) => {
        const args = shard ? [runner, script, shard] : ["run", script];
        const result = spawnSync(process.execPath, args, {
          cwd: work,
          env: {
            ...process.env,
            FORGE_TEST_SHARD_ARG: shard ? `--shard=${shard}` : "",
            FORGE_TEST_TIMINGS_ARG: shard ? "--timings=test/timings.json" : "",
            FORGE_TEST_UPDATE_ARG: "",
          },
          encoding: "utf8",
          timeout: 60_000,
        });
        expect(
          result.status,
          `${script} ${shard}: ${result.stdout}\n${result.stderr}`,
        ).toBe(0);
        return `${result.stdout}\n${result.stderr}`;
      };
      const unit = run("test:unit");
      const integration = run("test:integration");
      expect(integration.match(/^BUILD_ONCE\r?$/gm)).toHaveLength(1);
      const groups = [
        paths(unit),
        paths(integration).filter((path) => expected[1]!.includes(path)),
        paths(integration).filter((path) => expected[2]!.includes(path)),
      ];
      expect(
        paths(integration).every(
          (path) => expected[1]!.includes(path) || expected[2]!.includes(path),
        ),
      ).toBe(true);
      if (!shard)
        expect(paths(integration).sort()).toEqual(
          [...expected[1]!, ...expected[2]!].sort(),
        );
      for (let index = 0; index < groups.length; index++) {
        if (!shard)
          expect(groups[index]!.sort()).toEqual(expected[index]!.toSorted());
        else selected[index]!.push(...groups[index]!);
      }
    }
    for (let index = 0; index < selected.length; index++) {
      expect(selected[index]!.toSorted()).toEqual(expected[index]!.toSorted());
      expect(new Set(selected[index]).size).toBe(expected[index]!.length);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
test.each([2, 3, 4, 8])(
  "%i shards cover every suite file exactly once",
  coverShards,
  120_000,
);

const shim = "/usr/bin:/bin";
const native = `XCODE/usr/bin:${shim}`;
const selected = "test/tools/test-shards.integration.test.ts";
const build = "bun run build";
const attempts = "Run test attempts";
const xcodeGitAction = "./.github/actions/xcode-git";

test.each([
  ["CI integration", "ci", "Integration tests", "macOS", "", [native]],
  ["CI unit", "ci", "Unit tests", "macOS", "", [shim]],
  ["CI Linux integration", "ci", "Integration tests", "Linux", "", [shim]],
  ["on-demand selected build", "tests", build, "macOS", selected, [native]],
  ["on-demand selected tests", "tests", attempts, "macOS", selected, [shim]],
  ["on-demand full suite", "tests", attempts, "macOS", "", [shim, native]],
  ["on-demand Linux full suite", "tests", attempts, "Linux", "", [shim, shim]],
] as const)(
  "native Git routing keeps the shim off macOS build paths: %s",
  (_name, workflow, stepName, runner, files, expected) => {
    type Step = { name?: string; run?: string; uses?: string; if?: string };
    const { jobs } = parse(
      readFileSync(`.github/workflows/${workflow}.yml`, "utf8"),
    ) as { jobs: Record<string, { steps: Step[] }> };
    const steps = jobs[workflow === "ci" ? "verify-main" : "tests"]!.steps;
    const stepIndex = steps.findIndex(
      ({ name, run }) => name === stepName || run?.trim().endsWith(stepName),
    );
    const step = steps[stepIndex];
    expect(step?.run).toBeDefined();
    const setup = steps
      .slice(0, stepIndex)
      .find(({ uses }) => uses === xcodeGitAction);
    let setupRun = "";
    if (setup) {
      expect(setup.if).toBe(
        workflow === "ci" ? "matrix.suite != 'pack'" : undefined,
      );
      const action = parse(
        readFileSync(join(xcodeGitAction, "action.yml"), "utf8"),
      ) as {
        runs: { steps: { shell: string; run: string }[] };
      };
      expect(action.runs.steps).toHaveLength(1);
      expect(action.runs.steps[0]!.shell).toBe("bash");
      setupRun = action.runs.steps[0]!.run;
    }
    const work = mkdtempSync(join(projectTemp(), "forge-macos-git-"));
    const bin = join(
      work,
      "Xcode test.app",
      "Contents",
      "Developer",
      "usr",
      "bin",
    );
    try {
      mkdirSync(bin, { recursive: true });
      const run = () => {
        writeFileSync(join(work, "workflow-env"), "");
        return spawnSync(
          "bash",
          [
            "-eo",
            "pipefail",
            "-c",
            [
              "export PATH=/usr/bin:/bin",
              'export DEVELOPER="$PWD/Xcode test.app/Contents/Developer"',
              'xcode-select() { printf "%s\n" "$DEVELOPER"; }',
              'bun() { printf "BUN_PATH=%s\n" "${PATH/#"$DEVELOPER"/XCODE}"; }',
              `(
${setupRun || ":"}
)`,
              'while IFS= read -r entry; do export "$entry"; done < "$GITHUB_ENV"',
              step!.run!,
            ].join("\n"),
          ],
          {
            cwd: work,
            env: {
              ...process.env,
              FORGE_CI_XCODE_GIT_PREFIX: "",
              GITHUB_ENV: "workflow-env",
              GITHUB_STEP_SUMMARY: "workflow-summary",
              GITHUB_WORKSPACE: ".",
              RUNNER_OS: runner,
              RUNNER_TEMP: ".",
              SHARD: "2/3",
              SUITE:
                stepName === "Unit tests" ? "test:unit" : "test:integration",
              TEST_FILES: files,
              TEST_NODE: "24",
              TEST_REPEAT: "1",
            },
            encoding: "utf8",
            timeout: 5_000,
            windowsHide: true,
          },
        );
      };
      writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      expect(
        [...result.stdout.matchAll(/^BUN_PATH=(.+)$/gm)].map(
          (match) => match[1],
        ),
      ).toEqual([...expected]);

      if (expected.some((path) => path === native)) {
        rmSync(join(bin, "git"));
        const missing = run();
        expect(missing.status, missing.stderr).toBe(1);
        expect(missing.stdout).toContain(
          "::error::The active Xcode toolchain has no runnable Git.",
        );
        expect(missing.stdout).not.toContain("BUN_PATH=");
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  },
  10_000,
);

test("Windows admission and the main matrices use their Changes selections", () => {
  const { jobs, env } = parse(
    readFileSync(".github/workflows/ci.yml", "utf8"),
  ) as {
    env: { COMMENT_GUARD_PATHS: string };
    jobs: Record<
      string,
      {
        needs: string | string[];
        if?: string;
        "runs-on"?: string;
        "timeout-minutes"?: number;
        strategy?: {
          matrix: {
            include: {
              os: string;
              node: string;
              suite: string;
              shard?: string;
            }[];
          };
        };
        steps: {
          name?: string;
          run?: string;
          with?: Record<string, unknown>;
        }[];
      }
    >;
  };
  const admission = jobs["comment-guard"]!;
  expect(admission.needs).toBe("changes");
  expect(admission.if).toBe(
    "needs.changes.outputs.comment_guard == 'true' && needs.changes.outputs.tier != 'quick'",
  );
  expect(admission["runs-on"]).toBe("windows-latest");
  expect(admission["timeout-minutes"]).toBe(20);
  expect(
    admission.steps.some((step) => step.with?.["node-version"] === "24"),
  ).toBe(true);
  expect(admission.steps.some((step) => step.with?.["fetch-depth"] === 0)).toBe(
    true,
  );
  const guard = admission.steps.find(
    (step) => step.name === "Admit comment guard on Windows",
  )!;
  expect(env.COMMENT_GUARD_PATHS.split(" ")).toEqual([
    "tools/checks",
    "tools/lint",
    "tools/git-executable.ts",
    "tools/bun-builtin.ts",
    "tools/bun-lint-version.json",
    "test/structure/no-comments.integration.test.ts",
    "test/support/project-temp.ts",
    "src/registration.ts",
    "package.json",
    "bun.lock",
    "bunfig.toml",
    ".forge/config.yaml",
  ]);
  expect(guard.run).toBe(
    [
      'read -ra paths <<< "$COMMENT_GUARD_PATHS"',
      "guards=()",
      'for path in "${paths[@]}"; do guards+=(--guard "$path"); done',
      'bun tools/check-admit.ts no-comments-regression test/structure/fixtures/no-comments-break.patch "${guards[@]}" 2>&1 | tee -a "$RUNNER_TEMP/ci-tests.log"',
      "",
    ].join("\n"),
  );
  expect(jobs["verify"]!["timeout-minutes"]).toBe(20);
  expect(
    jobs["verify"]!.steps.some((step) =>
      step.run?.includes("tools/check-admit.ts"),
    ),
  ).toBe(false);
  expect(jobs["ci-gate"]!.needs).toContain("comment-guard");
  expect(jobs["ci-gate"]!.needs).toContain("verify-node26");
  const node26 = jobs["verify-node26"]!;
  const mainJobsCondition = "needs.changes.outputs.main_jobs == 'true'";
  const node26Condition =
    "needs.changes.outputs.main_jobs == 'true' && github.event_name != 'push' || needs.changes.outputs.main_jobs == 'true' && github.ref != 'refs/heads/dev'";
  expect(node26.if).toBe(node26Condition);
  expect(node26.needs).toBe("changes");
  expect(node26["timeout-minutes"]).toBe(20);
  expect(node26.steps).toEqual(jobs["verify"]!.steps);
  const mainOnly = jobs["verify-main"]!;
  expect(mainOnly.if).toBe(mainJobsCondition);
  expect(jobs["speed-windows"]!.if).toBe(mainJobsCondition);
  expect(mainOnly["timeout-minutes"]).toBe(20);
  expect(mainOnly.steps).toEqual(jobs["verify"]!.steps);
  const fullMatrix = [
    ...jobs["verify"]!.strategy!.matrix.include,
    ...jobs["verify-windows"]!.strategy!.matrix.include,
    ...mainOnly.strategy!.matrix.include,
    ...jobs["verify-macos"]!.strategy!.matrix.include,
  ];
  const windows24 = fullMatrix.filter((leg) => leg.os === "windows-latest");
  expect(windows24).toEqual([
    { os: "windows-latest", node: "24", suite: "tests", shard: "1/4" },
    { os: "windows-latest", node: "24", suite: "tests", shard: "2/4" },
    { os: "windows-latest", node: "24", suite: "tests", shard: "3/4" },
    { os: "windows-latest", node: "24", suite: "tests", shard: "4/4" },
  ]);
  expect(node26.strategy!.matrix.include).toEqual([
    { os: "windows-latest", node: "26", suite: "tests", shard: "1/3" },
    { os: "windows-latest", node: "26", suite: "tests", shard: "2/3" },
    { os: "windows-latest", node: "26", suite: "tests", shard: "3/3" },
  ]);
  const packed = jobs["verify-packed"]!;
  expect(packed.needs).toEqual(["changes", "pack"]);
  expect(packed.steps).toEqual(jobs["verify"]!.steps);
  expect(packed.strategy!.matrix.include).toEqual(
    ["ubuntu-latest", "windows-latest"].flatMap((os) =>
      ["24", "26"].map((node) => ({ os, node, suite: "pack" })),
    ),
  );
  const packedMacos = jobs["verify-packed-macos"]!;
  expect(packedMacos.steps).toEqual(packed.steps);
  expect(packedMacos.strategy!.matrix.include).toEqual(
    ["24", "26"].map((node) => ({ os: "macos-latest", node, suite: "pack" })),
  );
  expect(
    fullMatrix.some((leg) => leg.os === "macos-latest" && leg.node === "26"),
  ).toBe(false);
}, 1000);

const tiers: Record<string, string> = {
  pull_request: "merge",
  push: "main",
  workflow_dispatch: "full",
};
const unselectedPr = {
  scope: "full",
  event: "pull_request",
  pack: "skipped",
  verify: "skipped",
  mainJobs: false,
  expected: 0,
};
const selectedPr = { ...unselectedPr, mainJobs: true };

test.each(
  [
    unselectedPr,
    selectedPr,
    { ...selectedPr, scope: "docs", verify: "skipped" },
    {
      ...selectedPr,
      scope: "docs",
      verify: "skipped",
      pack: "success",
      expected: 1,
    },
    ...["node26", "verifyMain", "speedWindows"].flatMap((job) => [
      ...["failure", "cancelled", "skipped"].map((result) => ({
        ...selectedPr,
        [job]: result,
        expected: 1,
      })),
      { ...unselectedPr, [job]: "success", expected: 1 },
    ]),
    {
      scope: "full",
      event: "push",
      pack: "skipped",
      verify: "success",
      expected: 0,
    },
    {
      scope: "full",
      event: "workflow_dispatch",
      pack: "success",
      verify: "success",
      expected: 0,
    },
    ...["failure", "cancelled", "skipped"].flatMap((node26) =>
      ["push", "workflow_dispatch"].map((event) => ({
        scope: "full",
        event,
        pack: event === "push" ? "skipped" : "success",
        verify: "success",
        node26,
        expected: 1,
      })),
    ),
    ...["failure", "cancelled", "success"].flatMap((result) => [
      {
        scope: "full",
        event: "pull_request",
        pack: "skipped",
        verify: result,
        expected: 1,
      },
    ]),
    ...["failure", "cancelled", "success"].flatMap((result) => [
      {
        scope: "full",
        event: "pull_request",
        pack: result,
        verify: "skipped",
        expected: 1,
      },
      {
        scope: "full",
        event: "push",
        pack: result,
        verify: "success",
        expected: 1,
      },
    ]),
    ...["failure", "cancelled", "skipped"].map((result) => ({
      scope: "full",
      event: "workflow_dispatch",
      pack: result,
      verify: "success",
      expected: 1,
    })),
    {
      scope: "docs",
      event: "pull_request",
      pack: "skipped",
      verify: "skipped",
      expected: 0,
    },
    ...["success", "failure", "cancelled"].flatMap((result) => [
      {
        scope: "docs",
        event: "pull_request",
        pack: "skipped",
        verify: result,
        expected: 1,
      },
      {
        scope: "docs",
        event: "pull_request",
        pack: result,
        verify: "skipped",
        expected: 1,
      },
    ]),
    {
      scope: "docs",
      event: "push",
      pack: "skipped",
      verify: "skipped",
      expected: 1,
    },
    ...["", "unknown", "linux"].map((scope) => ({
      scope,
      event: "pull_request",
      pack: "skipped",
      verify: "skipped",
      expected: 1,
    })),
    ...["failure", "cancelled", "skipped", ""].flatMap((changes) => [
      {
        changes,
        scope: "full",
        event: "pull_request",
        pack: "skipped",
        verify: "skipped",
        expected: 1,
      },
      {
        changes,
        scope: "docs",
        event: "pull_request",
        pack: "skipped",
        verify: "skipped",
        expected: 1,
      },
    ]),
    ...["failure", "cancelled", "skipped"].map((commentGuard) => ({
      scope: "full",
      event: "pull_request",
      pack: "skipped",
      verify: "skipped",
      commentGuard,
      expected: 1,
    })),
    ...["success", "failure", "cancelled"].map((commentGuard) => ({
      scope: "docs",
      event: "pull_request",
      pack: "skipped",
      verify: "skipped",
      commentGuard,
      expected: 1,
    })),
    ...["failure", "cancelled", "skipped"].map((speed) => ({
      scope: "full",
      event: "pull_request",
      pack: "skipped",
      verify: "skipped",
      speed,
      expected: 1,
    })),
    ...["success", "failure", "cancelled"].map((speed) => ({
      scope: "docs",
      event: "pull_request",
      pack: "skipped",
      verify: "skipped",
      speed,
      expected: 1,
    })),
    ...["skipped", "success", "failure", "cancelled"].map((commentGuard) => ({
      scope: "full",
      event: "pull_request",
      pack: "skipped",
      verify: "skipped",
      guardChanged: "false",
      commentGuard,
      expected: commentGuard === "skipped" ? 0 : 1,
    })),
  ].map((entry) => {
    const windowsChanged =
      entry.event !== "pull_request" || entry.scope === "full";
    const mainJobs =
      ("mainJobs" in entry ? entry.mainJobs : undefined) ??
      entry.event !== "pull_request";
    const mainResult = mainJobs ? "success" : "skipped";
    return {
      changes: "success",
      speed: entry.scope === "full" ? "success" : "skipped",
      commentGuard: windowsChanged ? "success" : "skipped",
      guardChanged: String(windowsChanged),
      mainJobs,
      node26: mainResult,
      verifyMain: mainResult,
      speedWindows: mainResult,
      windowsChanged,
      ...entry,
    };
  }),
)(
  "CI Gate enforces scope and required results: %j",
  ({
    scope,
    event,
    pack,
    verify,
    expected,
    changes,
    speed,
    commentGuard,
    guardChanged,
    mainJobs,
    node26,
    verifyMain,
    speedWindows,
    windowsChanged,
  }) => {
    const { jobs } = parse(
      readFileSync(resolve(".github/workflows/ci.yml"), "utf8"),
    ) as {
      jobs: Record<string, { needs: string[]; steps: { run: string }[] }>;
    };
    const gate = jobs["ci-gate"]!;
    expect(gate.needs).toContain("verify");
    expect(gate.needs).toContain("speed");
    expect(gate.needs).toContain("native");
    expect(gate.needs).toContain("native-packages");
    expect(gate.needs).toContain("verify-packed-macos");
    expect(gate.needs).toContain("native-packages-macos");
    const subsystemChanged = String(
      event !== "pull_request" || scope !== "docs",
    );
    const fullRun = event === "workflow_dispatch" ? "success" : "skipped";
    const result = spawnSync("bash", ["-c", gate.steps[0]!.run], {
      env: {
        ...process.env,
        EVENT: event,
        DRAFT: event === "pull_request" ? "false" : "",
        TIER: tiers[event],
        SCOPE: scope,
        MAIN_JOBS: String(mainJobs),
        STARTED: "",
        STRUCTURE: "success",
        STATIC: "success",
        PR_TITLE: event === "pull_request" ? "success" : "skipped",
        VERIFY: verify,
        VERIFY_PR:
          event === "pull_request" && scope === "full" ? "success" : "skipped",
        VERIFY_WINDOWS: windowsChanged ? "success" : "skipped",
        VERIFY_MAIN: verifyMain,
        VERIFY_MACOS: fullRun,
        VERIFY_PACKED: fullRun,
        VERIFY_PACKED_MACOS: fullRun,
        VERIFY_PACKED_PR: "skipped",
        VERIFY_NODE26: node26,
        NATIVE: event === "pull_request" ? "skipped" : "success",
        NATIVE_MACOS: fullRun,
        NATIVE_PACKAGES: fullRun,
        NATIVE_PACKAGES_MACOS: fullRun,
        MAC_ENABLED: "true",
        WINDOWS_CHANGED: String(windowsChanged),
        GUARD_CHANGED: guardChanged,
        CLOUD_CHANGED: subsystemChanged,
        TEAM_CHANGED: subsystemChanged,
        NATIVE_CHANGED: String(event !== "pull_request"),
        PACKED_CHANGED: String(event !== "pull_request"),
        PACK: pack,
        SERVE_CONFORMANCE: pack,
        SPEED: speed,
        SPEED_WINDOWS: speedWindows,
        COMMENT_GUARD: commentGuard,
        CHANGES: changes,
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.status, result.stdout + result.stderr).toBe(expected);
  },
  30_000,
);
