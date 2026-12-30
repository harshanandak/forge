import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processStartTime } from "../../src/adapters/process/resolve.ts";
import {
  asNativeFunction,
  windowsNativeFoundation,
} from "../../src/adapters/process/windows-job.ts";

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

export { processStartTime };

export const ownedRecord = (root: string, pid: number) =>
  join(root, `started-${pid}`);

export function own(root: string, pid: number, started: string | undefined) {
  writeFileSync(ownedRecord(root, pid), started ?? "");
}

export function unreadStartTimes(root: string, failures: unknown[]) {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names
    .map((name) => Number(/^started-(\d+)$/.exec(name)?.[1]))
    .filter((pid) => {
      if (!pid) return false;
      try {
        return !readFileSync(ownedRecord(root, pid), "utf8");
      } catch (error) {
        failures.push(error);
        return false;
      }
    });
}

export function whileWindowsIdIsHeld(pid: number, task: () => boolean) {
  const { koffi, kernel32, closeHandle } = windowsNativeFoundation();
  const openProcess = asNativeFunction<
    readonly [number, number, number],
    bigint | null
  >(
    kernel32.func("__stdcall", "OpenProcess", koffi.pointer(koffi.opaque()), [
      "uint32_t",
      "int",
      "uint32_t",
    ]),
  );
  const handle = openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) return false;
  try {
    return task();
  } finally {
    closeHandle(handle);
  }
}

export function killOwned(pid: number, started: string | undefined) {
  if (!started) return false;
  const kill = () => killIfStarted(pid, started);
  return process.platform === "win32"
    ? whileWindowsIdIsHeld(pid, kill)
    : kill();
}

function killIfStarted(pid: number, started: string) {
  if (processStartTime(pid) !== started) return false;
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

export function killWindowsTree(
  pid: number,
  owned: (pid: number) => boolean,
  terminate: () => boolean,
  hold = whileWindowsIdIsHeld,
) {
  return hold(pid, () => owned(pid) && terminate());
}
