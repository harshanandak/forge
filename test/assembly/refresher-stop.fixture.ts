import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  asNativeFunction,
  windowsNativeFoundation,
} from "../../src/adapters/process/windows-job.ts";
import {
  processStartTime,
  whileWindowsIdIsHeld,
} from "../tools/owned-process.ts";
import { until } from "./remote-ssh-host.fixture.ts";

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_COMMAND_LINE_INFORMATION = 60;
const STATUS_INFO_LENGTH_MISMATCH = -1073741820;

let queryCommandLine: ((pid: number) => string | undefined) | undefined;

function windowsCommandLine(pid: number): string | undefined {
  if (!queryCommandLine) {
    const { koffi, kernel32, closeHandle } = windowsNativeFoundation();
    const ntdll = koffi.load("ntdll.dll") as {
      func(...definition: readonly unknown[]): unknown;
    };
    const handleType = koffi.pointer(koffi.opaque());
    const openProcess = asNativeFunction<
      readonly [number, number, number],
      bigint | null
    >(
      kernel32.func("__stdcall", "OpenProcess", handleType, [
        "uint32_t",
        "int",
        "uint32_t",
      ]),
    );
    const ntQuery = asNativeFunction<
      readonly [bigint, number, Buffer | null, number, number[]],
      number
    >(
      ntdll.func("__stdcall", "NtQueryInformationProcess", "int32_t", [
        handleType,
        "uint32_t",
        "void*",
        "uint32_t",
        koffi.out(koffi.pointer("uint32_t")),
      ]),
    );
    const headerSize = koffi.sizeof(handleType) * 2;
    queryCommandLine = (target: number) => {
      const handle = openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, target);
      if (!handle) return undefined;
      try {
        const needed = [0];
        const probe = ntQuery(
          handle,
          PROCESS_COMMAND_LINE_INFORMATION,
          null,
          0,
          needed,
        );
        const size = needed[0] ?? 0;
        if (probe !== STATUS_INFO_LENGTH_MISMATCH || size < headerSize)
          return undefined;
        const buffer = Buffer.alloc(size);
        const status = ntQuery(
          handle,
          PROCESS_COMMAND_LINE_INFORMATION,
          buffer,
          buffer.length,
          needed,
        );
        if (status !== 0) return undefined;
        const bytes = buffer.readUInt16LE(0);
        if (bytes % 2 !== 0 || headerSize + bytes > buffer.length)
          return undefined;
        return buffer
          .subarray(headerSize, headerSize + bytes)
          .toString("utf16le");
      } finally {
        closeHandle(handle);
      }
    };
  }
  return queryCommandLine(pid);
}

export function refresherOwner(lock: string) {
  if (!existsSync(lock)) return;
  return readdirSync(lock).find((name) =>
    /^owner-[1-9]\d*-[a-f0-9-]{36}$/.test(name),
  );
}

export async function stopRefresher(lock: string, owner?: string) {
  const markers = new Set(
    [owner, refresherOwner(lock)].filter((name) => name !== undefined),
  );

  if (!markers.size && existsSync(lock))
    throw new Error("Missing refresher owner");
  const results = await Promise.allSettled(
    [...markers].map((marker) => stopOwner(lock, marker)),
  );
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

async function stopOwner(lock: string, marker: string) {
  const pid = Number(marker.split("-")[1]);
  const gone = () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw error;
    }
  };
  if (!existsSync(join(lock, marker))) {
    await until("detached refresher exit", gone, 3000);
    return;
  }
  if (process.platform === "win32") {
    whileWindowsIdIsHeld(pid, () => {
      const started = processStartTime(pid)?.split(":")[1];
      const path = join(lock, marker);
      if (!started || !existsSync(path)) return false;
      const created = statSync(path, { bigint: true }).birthtimeNs;
      const epoch = 116444736000000000n;
      if ((BigInt(started) - epoch) * 100n > created) return false;
      const commandLine = windowsCommandLine(pid);
      return (
        commandLine !== undefined &&
        commandLine.includes(join("bin", "cloud-reply-refresher.js")) &&
        existsSync(path) &&
        !gone() &&
        process.kill(pid, "SIGKILL")
      );
    });
  } else if (!gone()) process.kill(pid, "SIGKILL");
  await until("detached refresher exit", gone, 3000);
}
