import { comparisonBase } from "../../tools/checks/comparison-base.ts";
import { gitExecutable } from "../../tools/git-executable.ts";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  listRepoFiles,
  readRepoFiles,
  repoRoot,
  type SourceFile,
} from "./lib/repo.ts";
import { discoveryHints } from "../../src/generated/core-discovery.ts";

const files = listRepoFiles();
const names = readRepoFiles(
  files.filter((path) => /^src\/blocks\/[^/]+\/forge\.block\.json$/.test(path)),
).flatMap(({ text }) => {
  const { id, operations } = JSON.parse(text) as {
    id: string;
    operations: Record<string, unknown>;
  };
  return [
    id,
    ...Object.keys(operations).flatMap((op) => [
      op,
      "forge " + op.replaceAll(".", " "),
    ]),
  ];
});
const literals = [
  ...new Set([
    ...names,
    "/blocks/check/config/commands",
    "blocks?.check",
    "issue:work-",
    "note/",
    "note0",
    "forge/accounts.gitconfig",
  ]),
].sort((a, b) => b.length - a.length);
const pattern = new RegExp(
  "(?<![\\w-])(?:" +
    literals
      .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|") +
    ")(?![\\w-])",
  "g",
);
const source = (path: string) =>
  /^src\/(core|surface|ports|adapters)\//.test(path) &&
  !path.includes("/test/") &&
  !path.endsWith(".test.ts") &&
  /\.[cm]?ts$/.test(path);

function counts(inputs: readonly SourceFile[]) {
  const totals: Record<string, number> = {
    core: 0,
    surface: 0,
    ports: 0,
    adapters: 0,
  };
  for (const { path, text } of inputs) {
    const folder = path.split("/")[1]!;
    const normalized = text.replaceAll("\\/", "/").replaceAll("\\.", ".");
    totals[folder] = totals[folder]! + (normalized.match(pattern)?.length ?? 0);
  }
  return totals;
}

function git(...args: string[]) {
  return execFileSync(gitExecutable(), args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

const current = readRepoFiles(files.filter(source));
const now = counts(current);

test("single-block names match the host folder inventory", () => {
  expect(now).toEqual({ core: 1, surface: 0, ports: 0, adapters: 13 });
}, 5000);

test.skipIf(
  process.env.GITHUB_JOB !== "structure" &&
    git("rev-parse", "--is-shallow-repository").trim() === "true",
)(
  "single-block names can only decline in each host folder",
  () => {
    const base = git(
      "merge-base",
      "HEAD",
      comparisonBase({ cwd: repoRoot }),
    ).trim();
    const previous = new Set(
      git("ls-tree", "-r", "--name-only", base).split("\n").filter(source),
    );
    const changed = new Set(
      git("diff", "--name-only", "--no-renames", base)
        .split("\n")
        .filter(source),
    );
    const before = counts([
      ...current.filter(({ path }) => previous.has(path) && !changed.has(path)),
      ...[...changed]
        .filter((path) => previous.has(path))
        .map((path) => ({ path, text: git("show", base + ":" + path) })),
    ]);
    for (const [folder, count] of Object.entries(now))
      expect(count).toBeLessThanOrEqual(before[folder]!);
  },
  30_000,
);

test("the inventory recognizes ids, operations, config keys, CLI examples and escaped file names", () => {
  expect(
    counts([
      {
        path: "src/core/planted.ts",
        text: String.raw`"forge/memory" "memory.search" "/blocks/check/config/commands" forge issue release forge\/accounts\.gitconfig`,
      },
    ]).core,
  ).toBe(5);
}, 5000);

test("all relayed approval forms keep the owner prompt, including paged restore", () => {
  expect(
    discoveryHints
      .find((hint) => hint.id === "forge/memory")
      ?.relayed?.slice()
      .sort(),
  ).toEqual([
    "decision.adopt",
    "decision.supersede",
    "memory.accept",
    "memory.forget",
    "memory.reject",
    "memory.restore",
  ]);
}, 5000);
