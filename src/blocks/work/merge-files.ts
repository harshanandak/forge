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
      !output?.stdout.complete ||
      !output.stderr.complete
    )
      return problem(`Git ${args[0]} did not return complete merge evidence`);
    const bytes = Buffer.from(output.stdout.head, "base64");
    if (bytes.length !== output.stdout.totalBytes)
      return problem("Git merge evidence exceeded the output limit");
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes,
      );
    } catch {
      return problem("Git merge evidence contains invalid UTF-8");
    }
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
  const diff = (format: string, from: string, to: string) =>
    git([
      "diff",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=none",
      "--no-relative",
      "--no-color",
      format,
      "--no-abbrev",
      "-z",
      from,
      to,
      "--",
    ]);
  if (parents.length === 1) {
    if (head === merge)
      return problem(
        "A one-parent merge at the PR head may omit earlier commits",
      );
    const base = (await git(["merge-base", "--all", first, head])).trim();
    if (
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) ||
      (await diff("--raw", base, head)) !== (await diff("--raw", first, merge))
    )
      return problem("The one-parent merge does not prove the full PR delta");
  }
  const names = await diff("--name-only", first, merge);
  if (names === "") return [];
  const paths = names.slice(0, -1).split("\0");
  if (!names.endsWith("\0") || paths.includes(""))
    return problem("Git returned a malformed NUL-delimited path list");
  if (paths.some((path) => /[*?]/.test(path)))
    return problem(
      "A delivered path contains characters reserved for expected-file patterns",
    );
  return paths;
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
  const expectedFiles = keepOpen
    ? [...new Set([...(previous.expectedFiles ?? []), ...actualFiles])]
    : actualFiles;
  const learned = { actualFiles, expectedFiles, filesAt: merge };
  const declarations = normalizeFileDeclarations(learned);
  if (!declarations.ok)
    return refuse("MERGE_FILES_UNVERIFIABLE", declarations.message);
  return learned;
}
