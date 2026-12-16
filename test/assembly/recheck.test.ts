import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProcessPort } from "../../src/adapters/process/index.ts";
import {
  contextRecheckRecords,
  decisionRecheckRecords,
  extractCitedPaths,
  formatRecheckSection,
  parseGitLogDates,
  recheckRecords,
  type RecheckHint,
} from "../../src/assembly/recheck.ts";
import type {
  ProcessPort,
  ProcessResult,
  SpawnOptions,
} from "../../src/ports/process.ts";

setDefaultTimeout(30_000);

const completed = (
  stdout: string,
  exitCode: number | null = 0,
): ProcessResult => ({
  exitCode,
  signal: null,
  stdout,
  stderr: "",
  timedOut: false,
  truncated: false,
  durationMs: 1,
});

interface GitFake {
  readonly port: ProcessPort;
  readonly calls: readonly {
    readonly args: readonly string[];
    readonly options: SpawnOptions;
  }[];
}

function gitFake(options: {
  readonly shallow?: string;
  readonly diff?: string;
  readonly log?: string;
  readonly timedOut?: string;
}): GitFake {
  const calls: {
    readonly args: readonly string[];
    readonly options: SpawnOptions;
  }[] = [];
  return {
    calls,
    port: {
      capability: "forge.process/v1",
      resolve: () => ({ kind: "resolved", path: "/fake/git" }),
      run: (_executable, args, spawnOptions) => {
        calls.push({ args: [...args], options: spawnOptions });
        if (options.timedOut === args[0])
          return Promise.resolve({
            ...completed(""),
            timedOut: true,
            exitCode: null,
          });
        if (args[0] === "rev-parse")
          return Promise.resolve(completed(options.shallow ?? "false\n"));
        if (args[0] === "diff")
          return Promise.resolve(completed(options.diff ?? ""));
        if (args[0] === "log")
          return Promise.resolve(completed(options.log ?? ""));
        return Promise.resolve(completed("", 1));
      },
    },
  };
}

const executable = { kind: "resolved" as const, path: "/fake/git" };
const environment = { PATH: "/fake" };
const remainingMs = () => 4_000;

function logOutput(
  entries: readonly (readonly [string, readonly string[]])[],
): string {
  return entries
    .map(([date, paths]) => `\x1e${date}\x1e\n\n${paths.join("\n")}\n`)
    .join("");
}

test("extractCitedPaths accepts markdown and inline-code citations and ignores bare lookalikes", () => {
  const text = [
    "Bare src/bare.ts and `src/inline.ts:42` and [guide](src/link.ts#L10).",
    "[space](<dir with space/file one.ts>) [dash](-leading.ts) [encoded](dir%20with%20space/encoded.ts)",
    "`https://example.test/src/url.ts` `../outside.ts` `/absolute.ts` `C:/windows.ts`",
  ].join("\n");
  expect(extractCitedPaths(text)).toEqual([
    "src/inline.ts",
    "src/link.ts",
    "dir with space/file one.ts",
    "-leading.ts",
    "dir with space/encoded.ts",
  ]);
});

test("extractCitedPaths spells paths the way git prints them", () => {
  expect(
    extractCitedPaths("`./src/a.ts` `src//a.ts` [b](./src/./b.ts) `./`"),
  ).toEqual(["src/a.ts", "src/b.ts"]);
});

test("decisionRecheckRecords keeps adopted decisions naming the issue and inline file citations", () => {
  const records = decisionRecheckRecords(
    {
      decisions: [
        {
          id: "D-001",
          status: "adopted",
          updatedAt: "2026-01-02T00:00:00.000Z",
          title: {
            kind: "untrusted",
            source: "decision:D-001",
            text: "Use files",
          },
          evidence: ["forge-1", "see `src/a.ts`"],
          rawTrail: ["issue forge-1", "see `dir with space/file one.ts`"],
        },
        {
          id: "D-002",
          status: "proposed",
          updatedAt: "2026-01-02T00:00:00.000Z",
          title: {
            kind: "untrusted",
            source: "decision:D-002",
            text: "forge-1 `src/proposed.ts`",
          },
        },
        {
          id: "D-003",
          status: "adopted",
          updatedAt: "2026-01-02T00:00:00.000Z",
          title: {
            kind: "untrusted",
            source: "decision:D-003",
            text: "forge-2 `src/other.ts`",
          },
        },
      ],
    },
    "forge-1",
  );
  expect(records).toEqual([
    {
      name: "D-001",
      recordDate: "2026-01-02T00:00:00.000Z",
      paths: ["src/a.ts", "dir with space/file one.ts"],
    },
  ]);
});

test("decisionRecheckRecords prefers an adopted date over the updated date", () => {
  const records = decisionRecheckRecords(
    {
      decisions: [
        {
          id: "D-001",
          status: "adopted",
          updatedAt: "2026-01-02T00:00:00.000Z",
          adoptedAt: "2026-01-03T00:00:00.000Z",
          title: {
            kind: "untrusted",
            source: "decision:D-001",
            text: "forge-1",
          },
          evidence: ["see `src/a.ts`"],
        },
      ],
    },
    "forge-1",
  );
  expect(records[0]?.recordDate).toBe("2026-01-03T00:00:00.000Z");
});

test("contextRecheckRecords reads linked live docs and skips unlinked or denied docs", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-recheck-context-"));
  try {
    mkdirSync(join(root, "docs", "context"), { recursive: true });
    writeFileSync(
      join(root, "docs", "context", "guide.md"),
      [
        "---",
        "id: guide-a",
        "kind: doc",
        "title: Guide A",
        "status: active",
        "links: [forge-1]",
        "updated: 2026-01-01",
        "---",
        "See `src/a.ts`.",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "docs", "context", "unlinked.md"),
      [
        "---",
        "id: unlinked",
        "kind: doc",
        "title: Unlinked",
        "status: active",
        "links: [forge-2]",
        "updated: 2026-01-01",
        "---",
        "See `src/unlinked.ts`.",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "docs", "context", "denied.md"),
      [
        "---",
        "id: denied",
        "kind: doc",
        "title: Denied",
        "status: active",
        "classification: secret-denied",
        "links: [forge-1]",
        "updated: 2026-01-01",
        "---",
        "See `src/denied.ts`.",
        "",
      ].join("\n"),
    );
    expect(contextRecheckRecords(root, "forge-1")).toEqual([
      {
        name: "guide-a",
        recordDate: "2026-01-01",
        paths: ["src/a.ts"],
      },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseGitLogDates reads the newest date for paths with spaces and leading dashes", () => {
  const parsed = parseGitLogDates(
    logOutput([
      ["2026-01-03T00:00:00+00:00", ["new.ts"]],
      [
        "2026-01-02T00:00:00+00:00",
        ["dir with space/file one.ts", "new.ts", "old.ts"],
      ],
      ["2026-01-01T00:00:00+00:00", ["-leading.ts", "old.ts"]],
    ]),
  );
  expect(parsed?.get("dir with space/file one.ts")).toBe(
    "2026-01-02T00:00:00+00:00",
  );
  expect(parsed?.get("-leading.ts")).toBe("2026-01-01T00:00:00+00:00");
  expect(parsed?.get("new.ts")).toBe("2026-01-03T00:00:00+00:00");
  expect(parsed?.get("old.ts")).toBe("2026-01-02T00:00:00+00:00");
});

test("recheckRecords runs one bounded literal git log with the remaining deadline", async () => {
  const fake = gitFake({
    log: logOutput([
      [
        "2026-01-02T00:00:00+00:00",
        ["dir with space/file one.ts", "-leading.ts"],
      ],
    ]),
  });
  const outcome = await recheckRecords({
    root: "/project",
    records: [
      {
        name: "guide-a",
        recordDate: "2026-01-01T00:00:00.000Z",
        paths: ["dir with space/file one.ts", "-leading.ts"],
      },
    ],
    process: fake.port,
    executable,
    env: environment,
    remainingMs,
  });
  expect(outcome.kind).toBe("hints");
  const logCalls = fake.calls.filter((call) => call.args[0] === "log");
  expect(logCalls).toHaveLength(1);
  expect(logCalls[0]?.args).toEqual([
    "log",
    "-c",
    "-z",
    "--format=%x1e%cI%x1e",
    "--name-only",
    "--no-renames",
    "--",
    "-leading.ts",
    "dir with space/file one.ts",
  ]);
  expect(logCalls[0]?.options.timeoutMs).toBe(4_000);
  expect(logCalls[0]?.options.env.GIT_LITERAL_PATHSPECS).toBe("1");
  expect(logCalls[0]?.options.cwd).toBe("/project");
});

test("recheckRecords hints when a committed file changed after the record date", async () => {
  const fake = gitFake({
    log: logOutput([["2026-01-02T00:00:00+00:00", ["src/a.ts"]]]),
  });
  const outcome = await recheckRecords({
    root: "/project",
    records: [
      {
        name: "guide-a",
        recordDate: "2026-01-01T00:00:00.000Z",
        paths: ["src/a.ts"],
      },
    ],
    process: fake.port,
    executable,
    env: environment,
    remainingMs,
  });
  expect(outcome).toEqual({
    kind: "hints",
    hints: [
      {
        record: "guide-a",
        path: "src/a.ts",
        changedAt: "2026-01-02T00:00:00+00:00",
        recordDate: "2026-01-01T00:00:00.000Z",
      },
    ],
  });
});

test("recheckRecords treats a change in the record's second as suspect", async () => {
  const fake = gitFake({
    log: logOutput([["2026-01-02T00:00:00+00:00", ["src/a.ts"]]]),
  });
  const outcome = await recheckRecords({
    root: "/project",
    records: [
      {
        name: "guide-a",
        recordDate: "2026-01-02T00:00:00.999Z",
        paths: ["src/a.ts"],
      },
    ],
    process: fake.port,
    executable,
    env: environment,
    remainingMs,
  });
  expect(outcome.kind).toBe("hints");
});

test("recheckRecords ignores a tracked file whose last change predates the record", async () => {
  const fake = gitFake({
    log: logOutput([["2026-01-01T00:00:00+00:00", ["src/a.ts"]]]),
  });
  const outcome = await recheckRecords({
    root: "/project",
    records: [
      {
        name: "guide-a",
        recordDate: "2026-01-02T00:00:00.000Z",
        paths: ["src/a.ts"],
      },
    ],
    process: fake.port,
    executable,
    env: environment,
    remainingMs,
  });
  expect(outcome).toEqual({ kind: "unchanged" });
});

test("recheckRecords reports an uncommitted change or deletion without a date", async () => {
  const fake = gitFake({
    diff: "src/a.ts\0",
    log: logOutput([["2026-01-01T00:00:00+00:00", ["src/a.ts"]]]),
  });
  const outcome = await recheckRecords({
    root: "/project",
    records: [
      {
        name: "guide-a",
        recordDate: "2026-01-02T00:00:00.000Z",
        paths: ["src/a.ts"],
      },
    ],
    process: fake.port,
    executable,
    env: environment,
    remainingMs,
  });
  expect(outcome).toMatchObject({
    kind: "hints",
    hints: [{ path: "src/a.ts", changedAt: "in uncommitted work" }],
  });
});

test("recheckRecords reports rename and deletion commits for the cited path spellings", async () => {
  const fake = gitFake({
    log: logOutput([
      ["2026-01-03T00:00:00+00:00", ["new.ts"]],
      ["2026-01-02T00:00:00+00:00", ["new.ts", "old.ts"]],
    ]),
  });
  const outcome = await recheckRecords({
    root: "/project",
    records: [
      {
        name: "old",
        recordDate: "2026-01-01T00:00:00.000Z",
        paths: ["old.ts"],
      },
      {
        name: "new",
        recordDate: "2026-01-01T00:00:00.000Z",
        paths: ["new.ts"],
      },
    ],
    process: fake.port,
    executable,
    env: environment,
    remainingMs,
  });
  expect(outcome.kind).toBe("hints");
  if (outcome.kind !== "hints") throw new Error("expected hints");
  expect(
    outcome.hints.map((hint) => [hint.record, hint.path, hint.changedAt]),
  ).toEqual([
    ["old", "old.ts", "2026-01-02T00:00:00+00:00"],
    ["new", "new.ts", "2026-01-03T00:00:00+00:00"],
  ]);
});

test("recheckRecords ignores cited text that git has never tracked", async () => {
  const fake = gitFake({ log: "" });
  const outcome = await recheckRecords({
    root: "/project",
    records: [
      {
        name: "guide-a",
        recordDate: "2026-01-01T00:00:00.000Z",
        paths: ["src/untracked.ts"],
      },
    ],
    process: fake.port,
    executable,
    env: environment,
    remainingMs,
  });
  expect(outcome).toEqual({ kind: "unchanged" });
});

test("recheckRecords says unavailable without running git when the executable is missing", async () => {
  const fake = gitFake({});
  const outcome = await recheckRecords({
    root: "/project",
    records: [
      {
        name: "guide-a",
        recordDate: "2026-01-01T00:00:00.000Z",
        paths: ["src/a.ts"],
      },
    ],
    process: fake.port,
    executable: {
      kind: "unavailable",
      reason: "missing",
      remedy: "install git",
    },
    env: environment,
    remainingMs,
  });
  expect(outcome).toEqual({
    kind: "unavailable",
    reason: "git executable is unavailable",
  });
  expect(fake.calls).toHaveLength(0);
});

test("recheckRecords says unavailable for a shallow clone before any git log", async () => {
  const fake = gitFake({ shallow: "true\n" });
  const outcome = await recheckRecords({
    root: "/project",
    records: [
      {
        name: "guide-a",
        recordDate: "2026-01-01T00:00:00.000Z",
        paths: ["src/a.ts"],
      },
    ],
    process: fake.port,
    executable,
    env: environment,
    remainingMs,
  });
  expect(outcome).toEqual({
    kind: "unavailable",
    reason: "the clone is shallow",
  });
  expect(fake.calls.map((call) => call.args[0])).toEqual(["rev-parse"]);
});

test("recheckRecords says unavailable when git times out", async () => {
  const fake = gitFake({
    timedOut: "log",
    log: logOutput([["2026-01-02T00:00:00+00:00", ["src/a.ts"]]]),
  });
  const outcome = await recheckRecords({
    root: "/project",
    records: [
      {
        name: "guide-a",
        recordDate: "2026-01-01T00:00:00.000Z",
        paths: ["src/a.ts"],
      },
    ],
    process: fake.port,
    executable,
    env: environment,
    remainingMs,
  });
  expect(outcome).toEqual({ kind: "unavailable", reason: "git log timed out" });
});

test("recheckRecords reads real git for non-ASCII names and merge resolutions", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-recheck-git-"));
  const git = (date: string, ...args: string[]) =>
    spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    });
  const commit = (date: string, text: string) => {
    writeFileSync(join(root, "merged.ts"), text);
    expect(git(date, "commit", "-qam", text).status).toBe(0);
  };
  const before = "2026-01-01T00:00:00Z";
  const after = "2026-01-03T00:00:00Z";
  try {
    git(before, "init", "-q", "-b", "main");
    git(before, "config", "user.email", "recheck@example.test");
    git(before, "config", "user.name", "Recheck Test");
    writeFileSync(join(root, "merged.ts"), "base");
    git(before, "add", ".");
    git(before, "commit", "-qm", "base");
    git(before, "switch", "-qc", "side");
    commit(before, "side");
    git(before, "switch", "-q", "main");
    commit(before, "main");
    expect(git(after, "merge", "-q", "side").status).toBe(1);
    commit(after, "resolved");
    writeFileSync(join(root, "café.ts"), "new");
    git(after, "add", ".");
    expect(git(after, "commit", "-qm", "accent").status).toBe(0);
    const port = createProcessPort({
      supervision: {
        cleanupTimeoutMs: 1_000,
        pollIntervalMs: 25,
        drainTimeoutMs: 1_000,
        maxConcurrent: 1,
      },
    });
    const env = process.env as Record<string, string>;
    const outcome = await recheckRecords({
      root,
      records: [
        {
          name: "guide-a",
          recordDate: "2026-01-02T00:00:00Z",
          paths: ["merged.ts", "café.ts"],
        },
      ],
      process: port,
      executable: port.resolve("git", env),
      env,
      remainingMs: () => 20_000,
    });
    expect(outcome).toMatchObject({
      kind: "hints",
      hints: [{ path: "merged.ts" }, { path: "café.ts" }],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("formatRecheckSection shows at most five one-line hints and counts the rest", () => {
  const hints: RecheckHint[] = Array.from({ length: 7 }, (_, index) => ({
    record: `D-${index + 1}`,
    path: `src/file ${index + 1}.ts`,
    changedAt: "2026-01-02T00:00:00+00:00",
    recordDate: "2026-01-01",
  }));
  const section = formatRecheckSection({ kind: "hints", hints });
  expect(section).toBeDefined();
  const lines = section?.trimEnd().split("\n") ?? [];
  expect(lines[0]).toBe("## Recheck");
  expect(lines.filter((line) => line.startsWith("- "))).toHaveLength(5);
  expect(lines.every((line) => !line.includes("\r"))).toBe(true);
  expect(section).toContain(
    "D-1 — src/file 1.ts — changed 2026-01-02T00:00:00+00:00 — record 2026-01-01",
  );
  expect(section).toContain("_2 more recheck hints are not shown._");
});

test("formatRecheckSection distinguishes no citations, no changes and unavailable", () => {
  expect(formatRecheckSection({ kind: "empty" })).toBeUndefined();
  expect(formatRecheckSection({ kind: "unchanged" })).toBe(
    "## Recheck\n\n- No cited tracked files changed after their record dates.\n",
  );
  expect(
    formatRecheckSection({
      kind: "unavailable",
      reason: "the clone is shallow",
    }),
  ).toBe("## Recheck\n\n- Recheck unavailable: the clone is shallow.\n");
});
