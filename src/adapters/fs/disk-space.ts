import { statfs } from "node:fs/promises";
import type { BigIntStatsFs } from "node:fs";

export function diskSpace(path: string): Promise<BigIntStatsFs> {
  return statfs(path, { bigint: true });
}
