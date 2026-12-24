import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processStartTime } from "../../src/adapters/process/resolve.ts";

export { processStartTime };

export const ownedRecord = (root: string, pid: number) =>
  join(root, `started-${pid}`);

export function own(root: string, pid: number, started: string | undefined) {
  writeFileSync(ownedRecord(root, pid), started ?? "");
}

export function unreadStartTimes(root: string) {
  return readdirSync(root)
    .map((name) => Number(/^started-(\d+)$/.exec(name)?.[1]))
    .filter((pid) => pid && !readFileSync(ownedRecord(root, pid), "utf8"));
}

export function killOwned(pid: number, started: string | undefined) {
  if (!started || processStartTime(pid) !== started) return false;
  try {
    return process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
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
