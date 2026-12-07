import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function excluded(source: string): boolean {
  if (source.endsWith(".forge/authority.lock")) return true;
  if (source.includes("/device/") || source.endsWith("/device")) return true;
  const base = source.split("/").pop() ?? source;
  if (base.includes(".sqlite")) return true;
  return false;
}

export function copySeededRoot(seedRoot: string, prefix: string): string {
  const dest = mkdtempSync(join(tmpdir(), prefix));
  for (const entry of readdirSync(seedRoot)) {
    const from = join(seedRoot, entry);
    const to = join(dest, entry);
    if (excluded(from)) continue;
    cpSync(from, to, {
      recursive: true,
      filter: (source) => !excluded(source),
    });
  }
  return dest;
}
