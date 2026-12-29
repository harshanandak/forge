import { lstatSync, readdirSync } from "node:fs";

export function sharedOrForeign(
  path: string,
  kind: "file" | "folder",
): boolean {
  if (!process.geteuid) return false;
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return false;
  return (
    !(kind === "file" ? entry.isFile() : entry.isDirectory()) ||
    entry.uid !== process.geteuid() ||
    (entry.mode & 0o077) !== 0
  );
}

export const emptyFolder = (path: string): boolean =>
  readdirSync(path).length === 0;
