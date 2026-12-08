import { cpSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

function excluded(seedRoot: string, source: string): boolean {
  const parts = relative(seedRoot, source).split(sep);
  if (parts.slice(-2).join("/") === ".forge/authority.lock") return true;
  if (parts.includes("device")) return true;
  return (parts.at(-1) ?? "").includes(".sqlite");
}

export function copySeededRoot(seedRoot: string, dest: string): void {
  for (const entry of readdirSync(seedRoot)) {
    const from = join(seedRoot, entry);
    if (excluded(seedRoot, from)) continue;
    cpSync(from, join(dest, entry), {
      recursive: true,
      filter: (source) => !excluded(seedRoot, source),
    });
  }
}
