import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

export const NO_BACKGROUND_WORKTREE_PRUNE = [
  "-c",
  "maintenance.auto=false",
] as const;

export type HistoryCommit = {
  name: string;
  message: string;
  parents: readonly string[];
  files: Readonly<Record<string, string>>;
};

const committer = "Selection Fixture <selection@example.invalid>";
const callTimeoutMs = 5000;
const firstStamp = 1_700_000_000;
const nullCommit = "0".repeat(40);

export function importHistory(
  cwd: string,
  commits: readonly HistoryCommit[],
  ref = "refs/forge/fixture",
): (name: string) => string {
  const marks = new Map<string, number>();
  const lines: string[] = [];
  commits.forEach((commit, index) => {
    const mark = index + 1;
    marks.set(commit.name, mark);
    lines.push(
      `commit ${ref}`,
      `mark :${mark}`,
      `committer ${committer} ${firstStamp + index} +0000`,
      `data ${Buffer.byteLength(commit.message, "utf8")}`,
      commit.message,
    );
    commit.parents.forEach((parent, position) => {
      const marked = marks.get(parent);
      const source = marked === undefined ? parent : `:${marked}`;
      lines.push(`${position === 0 ? "from" : "merge"} ${source}`);
    });
    if (commit.parents.length === 0) lines.push(`from ${nullCommit}`);
    lines.push("deleteall");
    for (const [path, text] of Object.entries(commit.files)) {
      lines.push(
        `M 100644 inline ${path}`,
        `data ${Buffer.byteLength(text, "utf8")}`,
        text,
      );
    }
    lines.push("");
  });
  const marksFile = join(cwd, ".git", "forge-fixture-marks");
  const result = spawnSync(
    "git",
    ["fast-import", "--quiet", "--force", `--export-marks=${marksFile}`],
    {
      cwd,
      encoding: "utf8",
      timeout: callTimeoutMs,
      windowsHide: true,
      input: lines.join("\n"),
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(String(result.stderr ?? "git fast-import failed"));
  const exported = readFileSync(marksFile, "utf8");
  rmSync(marksFile, { force: true });
  const nameOf = new Map([...marks].map(([name, mark]) => [mark, name]));
  const shas = new Map<string, string>();
  for (const line of exported.split("\n")) {
    const match = /^:(\d+) ([0-9a-f]{40})$/u.exec(line);
    const name = match ? nameOf.get(Number(match[1])) : undefined;
    if (match && name !== undefined) shas.set(name, match[2] ?? "");
  }
  return (name) => {
    const sha = shas.get(name);
    if (sha === undefined)
      throw new Error(`fast-import made no commit ${name}`);
    return sha;
  };
}
