import type { ProcessResult } from "../../ports/process.ts";
import { normalizeFileDeclarations } from "./file-declarations.ts";

export const MERGE_FILE_OUTPUT_LIMIT = 262144;
type Git = (args: string[]) => Promise<ProcessResult>;
type Refuse = (code: string, message: string) => never;
type FileHistory = {
  expectedFiles?: readonly string[];
  actualFiles?: readonly string[];
  filesAt?: string;
};
export type LearnedFiles = Required<FileHistory>;

export async function readMergeFiles(
  run: Git,
  merge: string,
  head: string,
  refuse: Refuse,
): Promise<string[]> {
  const problem = (reason: string): never =>
    refuse(
      "MERGE_FILES_UNVERIFIABLE",
      `${reason}. Inspect the PR's merge and complete the local Git history before retrying`,
    );
  const git = async (args: string[]) => {
    const result = await run(["--no-replace-objects", ...args]);
    const output = result.outputEvidence;
    if (
      result.exitCode !== 0 ||
      result.timedOut ||
      result.truncated ||
      (args[0] === "merge-tree" && result.stderr !== "") ||
      !output?.stdout.complete ||
      !output.stderr.complete
    )
      return problem(`Git ${args[0]} did not return complete merge evidence`);
    if (args[0] === "diff" && result.stdout.includes("\uFFFD"))
      return problem(
        "Git diff contains an ambiguous UTF-8 replacement character",
      );
    return result.stdout;
  };
  const commit = await git(["cat-file", "commit", merge]);
  const boundary = commit.indexOf("\n\n");
  const parents = commit
    .slice(0, boundary)
    .split("\n")
    .filter((line) => line.startsWith("parent "))
    .map((line) => line.slice(7));
  const first = parents[0];
  if (
    boundary < 0 ||
    !first ||
    parents.some((parent) => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(parent)) ||
    parents.length > 2 ||
    (parents.length === 2 && parents[1] !== head)
  )
    return problem("The merge parents do not identify this PR's delivery");
  const diffPaths = async (from: string, to: string): Promise<string[]> => {
    const names = await git([
      "diff",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=none",
      "--no-relative",
      "--no-color",
      "--name-only",
      "--no-abbrev",
      "-z",
      from,
      to,
      "--",
    ]);
    if (names === "") return [];
    const paths = names.slice(0, -1).split("\0");
    if (!names.endsWith("\0") || paths.includes(""))
      return problem("Git returned a malformed NUL-delimited path list");
    return paths;
  };
  if (parents.length === 1) {
    if (head === merge)
      return problem(
        "A one-parent merge at the PR head may omit earlier commits",
      );
    const base = (await git(["merge-base", "--all", first, head])).replace(
      /\n$/,
      "",
    );
    const tree = commit.split("\n", 1)[0];
    if (
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) ||
      tree === undefined ||
      !/^tree (?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree) ||
      (await git([
        "merge-tree",
        "--write-tree",
        `--merge-base=${base}`,
        first,
        head,
      ])) !== `${tree.slice(5)}\n`
    )
      return problem("The one-parent merge does not prove the full PR delta");
    const paths = await diffPaths(first, merge);
    const expected = new Set(await diffPaths(base, head));
    if (
      paths.length !== expected.size ||
      paths.some((path) => !expected.delete(path))
    )
      return problem("The one-parent merge does not cover the PR paths");
    return paths;
  }
  return diffPaths(first, merge);
}

export function learnMergeFiles(
  previous: FileHistory,
  paths: readonly string[],
  merge: string,
  keepOpen: boolean,
  refuse: Refuse,
): LearnedFiles {
  const actualFiles = [
    ...new Set([...(previous.actualFiles ?? []), ...paths]),
  ].sort();
  const delivered = keepOpen ? [...paths].sort() : actualFiles;
  if (delivered.some((path) => /[*?]/.test(path)))
    return refuse(
      "MERGE_FILES_UNVERIFIABLE",
      "A delivered path contains characters reserved for expected-file patterns",
    );
  const expectedFiles = keepOpen
    ? [...new Set([...(previous.expectedFiles ?? []), ...delivered])]
    : delivered;
  const learned = { actualFiles, expectedFiles, filesAt: merge };
  const declarations = normalizeFileDeclarations(learned);
  if (!declarations.ok)
    return refuse("MERGE_FILES_UNVERIFIABLE", declarations.message);
  return learned;
}
