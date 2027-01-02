import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  asNativeFunction,
  windowsNativeFoundation,
} from "../../src/adapters/process/windows-job.ts";

const TH32CS_SNAPPROCESS = 0x2;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_COMMAND_LINE_INFORMATION = 60;
const ENTRY_SIZE_64 = 568;
const INVALID_HANDLE = 0xffffffffffffffffn;
const ERROR_ACCESS_DENIED = 5;
const ERROR_NO_MORE_FILES = 18;
const ERROR_INVALID_PARAMETER = 87;
const STATUS_INFO_LENGTH_MISMATCH = 0xc0000004;
const STATUS_BUFFER_OVERFLOW = 0x80000005;
const STATUS_BUFFER_TOO_SMALL = 0xc0000023;
const STATUS_INVALID_CID = 0xc000000b;
const STATUS_ACCESS_DENIED = 0xc0000022;
const STATUS_PROCESS_IS_TERMINATING = 0xc000010a;

interface WindowsProcessApi {
  readonly snapshot: (flags: number, pid: number) => bigint | null;
  readonly first: (handle: bigint, entry: Buffer) => number;
  readonly next: (handle: bigint, entry: Buffer) => number;
  readonly open: (
    access: number,
    inherit: number,
    pid: number,
  ) => bigint | null;
  readonly query: (
    handle: bigint,
    infoClass: number,
    buffer: Buffer,
    length: number,
    returned: Buffer,
  ) => number;
  readonly close: (handle: bigint) => number;
  readonly lastError: () => number;
}

let cachedWindowsApi: WindowsProcessApi | undefined;

function windowsProcessApi(): WindowsProcessApi {
  if (cachedWindowsApi) return cachedWindowsApi;
  const { koffi, kernel32, closeHandle, lastError } = windowsNativeFoundation();
  const ntdll = koffi.load("ntdll.dll") as {
    func(...definition: readonly unknown[]): unknown;
  };
  const handle = koffi.pointer(koffi.opaque());
  const buf = koffi.pointer("uint8_t");
  const out = koffi.out(buf);
  cachedWindowsApi = {
    snapshot: asNativeFunction(
      kernel32.func("__stdcall", "CreateToolhelp32Snapshot", handle, [
        "uint32_t",
        "uint32_t",
      ]),
    ),
    first: asNativeFunction(
      kernel32.func("__stdcall", "Process32FirstW", "int", [handle, buf]),
    ),
    next: asNativeFunction(
      kernel32.func("__stdcall", "Process32NextW", "int", [handle, buf]),
    ),
    open: asNativeFunction(
      kernel32.func("__stdcall", "OpenProcess", handle, [
        "uint32_t",
        "int",
        "uint32_t",
      ]),
    ),
    query: asNativeFunction(
      ntdll.func("__stdcall", "NtQueryInformationProcess", "uint32_t", [
        handle,
        "int",
        out,
        "uint32_t",
        out,
      ]),
    ),
    close: closeHandle,
    lastError,
  };
  return cachedWindowsApi;
}

function readCommandLine(
  api: WindowsProcessApi,
  pid: number,
): string | undefined {
  const handle = api.open(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) {
    const code = api.lastError();
    if (code === ERROR_INVALID_PARAMETER || code === ERROR_ACCESS_DENIED)
      return undefined;
    throw new Error(`OpenProcess(${pid}) failed with Win32 error ${code}`);
  }
  try {
    const needed = Buffer.alloc(4);
    let buffer = Buffer.alloc(1024);
    for (let attempt = 0; attempt < 3; attempt++) {
      const status = api.query(
        handle,
        PROCESS_COMMAND_LINE_INFORMATION,
        buffer,
        buffer.length,
        needed,
      );
      if (status === 0) {
        const length = buffer.readUInt16LE(0);
        if (length === 0) return "";
        if (16 + length > buffer.length)
          throw new Error(`Command line buffer truncated for pid ${pid}`);
        return buffer.subarray(16, 16 + length).toString("utf16le");
      }
      if (
        status === STATUS_INFO_LENGTH_MISMATCH ||
        status === STATUS_BUFFER_OVERFLOW ||
        status === STATUS_BUFFER_TOO_SMALL
      ) {
        buffer = Buffer.alloc(
          Math.max(needed.readUInt32LE(0), buffer.length * 2),
        );
        continue;
      }
      if (
        status === STATUS_PROCESS_IS_TERMINATING ||
        status === STATUS_INVALID_CID ||
        status === STATUS_ACCESS_DENIED
      )
        return undefined;
      throw new Error(
        `NtQueryInformationProcess(${pid}) failed with NTSTATUS 0x${status.toString(16)}`,
      );
    }
    throw new Error(`Command line for pid ${pid} kept growing`);
  } finally {
    api.close(handle);
  }
}

function windowsNodeCommandLines(): string[] {
  const api = windowsProcessApi();
  const snap = api.snapshot(TH32CS_SNAPPROCESS, 0);
  if (!snap || snap === INVALID_HANDLE)
    throw new Error(
      `CreateToolhelp32Snapshot failed with Win32 error ${api.lastError()}`,
    );
  const lines: string[] = [];
  const entry = Buffer.alloc(ENTRY_SIZE_64);
  entry.writeUInt32LE(ENTRY_SIZE_64, 0);
  try {
    let ok = api.first(snap, entry);
    if (!ok)
      throw new Error(
        `Process32FirstW failed with Win32 error ${api.lastError()}`,
      );
    while (ok) {
      const pid = entry.readUInt32LE(8);
      const raw = entry.subarray(44).toString("utf16le");
      const end = raw.indexOf("\0");
      const name = end === -1 ? raw : raw.slice(0, end);
      if (pid > 4 && name.toLowerCase() === "node.exe") {
        const line = readCommandLine(api, pid);
        if (line !== undefined) lines.push(line);
      }
      ok = api.next(snap, entry);
    }
    const code = api.lastError();
    if (code !== ERROR_NO_MORE_FILES)
      throw new Error(`Process32NextW failed with Win32 error ${code}`);
  } finally {
    api.close(snap);
  }
  return lines;
}

export function processes(folder: string) {
  if (process.platform === "win32") {
    const escaped = JSON.stringify(folder).slice(1, -1);
    return windowsNodeCommandLines().filter(
      (line) => line.includes(folder) || line.includes(escaped),
    );
  }
  return execFileSync("ps", ["-eww", "-o", "pid=,stat=,args="], {
    encoding: "utf8",
    timeout: 3000,
  })
    .split("\n")
    .filter((line) => line.includes(folder) && !/^\s*\d+\s+Z/.test(line));
}
export const probePid = (pid: number) =>
  process.platform === "win32" ? pid : -pid;
export const packedCommand = (bin: string): [string, ...string[]] => [
  "node",
  process.platform === "win32" && !bin.endsWith(".js")
    ? join(
        dirname(bin),
        "..",
        "@southbrick",
        "forge",
        "dist",
        "bin",
        "forge.js",
      )
    : bin,
];
export const isolatedHome = (root: string) => ({
  HOME: root,
  TMPDIR: root,
  USERPROFILE: root,
  TEMP: root,
  TMP: root,
  PATH: process.env.PATH,
});
