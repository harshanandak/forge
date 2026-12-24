import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processStartTime } from "../../src/adapters/process/resolve.ts";

export { processStartTime };

export const ownedRecord = (root: string, pid: number) =>
  join(root, `started-${pid}`);

export function own(root: string, pid: number, started: string | undefined) {
  if (started) writeFileSync(ownedRecord(root, pid), started);
}

export function stillOwned(root: string, pid: number) {
  try {
    return (
      readFileSync(ownedRecord(root, pid), "utf8") === processStartTime(pid)
    );
  } catch {
    return false;
  }
}
