import { chmodSync, statSync } from "node:fs";
import { join } from "node:path";
import { createCloneFiles } from "./clone-files.ts";

const MAX_BYTES = 1_048_576;

export function addMissingLine(root: string, path: string, line: string): void {
  const files = createCloneFiles({
    projectRoot: root,
    gitDirectory: root,
    commonDirectory: root,
    read: true,
    write: true,
    signal: new AbortController().signal,
  });
  const before = files.read(path, MAX_BYTES) ?? null;
  if (before?.split(/\r?\n/).includes(line)) return;
  const target = join(root, path);
  const mode = before === null ? 0o600 : statSync(target).mode & 0o777;
  if ((mode & 0o200) === 0) throw new Error("The file is read-only");
  const gap = !before || before.endsWith("\n") ? "" : "\n";
  files.write(path, `${before ?? ""}${gap}${line}\n`, { expected: before });
  chmodSync(target, mode);
}
