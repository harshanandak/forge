import { ProcessSpawnError } from "./errors.ts";
import { loadWindowsNative } from "./windows-native.ts";

const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1;
const JOB_OBJECT_BASIC_PROCESS_ID_LIST = 3;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const SYNCHRONIZE = 0x00100000;
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 258;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_MORE_DATA = 234;
const MAX_ASSOCIATED_PROCESSES = 4096;
const MAX_CLEANUP_TIMEOUT_MS = 60_000;
const MAX_POLL_INTERVAL_MS = 1_000;
/** A terminated job usually empties within a few ms, so the first checks come quickly. */
const EARLY_POLLS_MS = [1, 2, 4, 8];

type NativeFunction<Arguments extends readonly unknown[], Result> = (
  ...args: Arguments
) => Result;

export interface KoffiLibraryBoundary {
  func(...definition: readonly unknown[]): unknown;
}

export interface KoffiBoundary {
  load(path: string): unknown;
  opaque(name?: string): unknown;
  pointer(...definition: readonly unknown[]): unknown;
  struct(members: Readonly<Record<string, unknown>>): unknown;
  out(type: unknown): unknown;
  sizeof(type: unknown): number;
  alloc(type: unknown, length: number): bigint;
  free(pointer: bigint): void;
  encode(pointer: bigint, offset: number, type: unknown, value: unknown): void;
  decode(pointer: bigint, type: unknown): unknown;
}

interface NativeApi {
  readonly getProcessTimes: NativeFunction<
    readonly [bigint, Buffer, Buffer, Buffer, Buffer],
    number
  >;
  readonly createJobObject: NativeFunction<readonly [null, null], unknown>;
  readonly setInformationJobObject: NativeFunction<
    readonly [bigint, number, Readonly<Record<string, unknown>>, number],
    number
  >;
  readonly openProcess: NativeFunction<
    readonly [number, number, number],
    unknown
  >;
  readonly assignProcessToJobObject: NativeFunction<
    readonly [bigint, bigint],
    number
  >;
  readonly getCurrentProcess: NativeFunction<readonly [], bigint>;
  readonly isProcessInJob: NativeFunction<
    readonly [bigint, bigint, Buffer],
    number
  >;
  readonly queryInformationJobObject: NativeFunction<
    readonly [bigint, number, Buffer, number, null],
    number
  >;
  readonly terminateJobObject: NativeFunction<
    readonly [bigint, number],
    number
  >;
  readonly waitForSingleObject: NativeFunction<
    readonly [bigint, number],
    number
  >;
  readonly closeHandle: NativeFunction<readonly [bigint], number>;
  readonly getLastError: NativeFunction<readonly [], number>;
  readonly extendedLimitType: unknown;
  readonly extendedLimitSize: number;
  readonly koffi: KoffiBoundary;
  readonly kernel32: KoffiLibraryBoundary;
}

export interface WindowsJob {
  attach(pid: number): void;
  members(): readonly number[];
  /** Processes still running in the job, not counting ones that already exited. */
  activeCount(): number;
  /** How many times `stop` called TerminateJobObject. */
  terminations(): number;
  stop(): Promise<readonly number[]>;
  close(): void;
}

export interface WindowsJobOptions {
  readonly cleanupTimeoutMs: number;
  readonly pollIntervalMs: number;
}

function hasFunction(value: unknown, key: string): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    key in value &&
    typeof value[key as keyof typeof value] === "function"
  );
}

function asKoffi(value: unknown): KoffiBoundary {
  if (
    !hasFunction(value, "load") ||
    !hasFunction(value, "opaque") ||
    !hasFunction(value, "pointer") ||
    !hasFunction(value, "struct") ||
    !hasFunction(value, "out") ||
    !hasFunction(value, "sizeof") ||
    !hasFunction(value, "alloc") ||
    !hasFunction(value, "free") ||
    !hasFunction(value, "encode") ||
    !hasFunction(value, "decode")
  ) {
    throw new TypeError("Koffi did not expose its expected synchronous API.");
  }
  return value as KoffiBoundary;
}

function asLibrary(value: unknown): KoffiLibraryBoundary {
  if (!hasFunction(value, "func")) {
    throw new TypeError("Koffi could not load kernel32.dll.");
  }
  return value as KoffiLibraryBoundary;
}

export function asNativeFunction<Arguments extends readonly unknown[], Result>(
  value: unknown,
): NativeFunction<Arguments, Result> {
  if (typeof value !== "function") {
    throw new TypeError("Koffi could not bind a Windows API function.");
  }
  return value as NativeFunction<Arguments, Result>;
}

let nativeApi: NativeApi | undefined;

function loadNativeApi(): NativeApi {
  if (nativeApi !== undefined) return nativeApi;
  const koffi = asKoffi(loadWindowsNative());
  const kernel32 = asLibrary(koffi.load("kernel32.dll"));
  const handle = koffi.pointer(koffi.opaque());
  const basicLimit = koffi.struct({
    PerProcessUserTimeLimit: "int64_t",
    PerJobUserTimeLimit: "int64_t",
    LimitFlags: "uint32_t",
    MinimumWorkingSetSize: "uintptr_t",
    MaximumWorkingSetSize: "uintptr_t",
    ActiveProcessLimit: "uint32_t",
    Affinity: "uintptr_t",
    PriorityClass: "uint32_t",
    SchedulingClass: "uint32_t",
  });
  const ioCounters = koffi.struct({
    ReadOperationCount: "uint64_t",
    WriteOperationCount: "uint64_t",
    OtherOperationCount: "uint64_t",
    ReadTransferCount: "uint64_t",
    WriteTransferCount: "uint64_t",
    OtherTransferCount: "uint64_t",
  });
  const extendedLimitType = koffi.struct({
    BasicLimitInformation: basicLimit,
    IoInfo: ioCounters,
    ProcessMemoryLimit: "uintptr_t",
    JobMemoryLimit: "uintptr_t",
    PeakProcessMemoryUsed: "uintptr_t",
    PeakJobMemoryUsed: "uintptr_t",
  });
  const byteOutput = koffi.out(koffi.pointer("uint8_t"));

  nativeApi = {
    getProcessTimes: asNativeFunction(
      kernel32.func("__stdcall", "GetProcessTimes", "int", [
        handle,
        byteOutput,
        byteOutput,
        byteOutput,
        byteOutput,
      ]),
    ),
    createJobObject: asNativeFunction(
      kernel32.func("__stdcall", "CreateJobObjectW", handle, [
        "void *",
        "void *",
      ]),
    ),
    setInformationJobObject: asNativeFunction(
      kernel32.func("__stdcall", "SetInformationJobObject", "int", [
        handle,
        "int",
        koffi.pointer(extendedLimitType),
        "uint32_t",
      ]),
    ),
    openProcess: asNativeFunction(
      kernel32.func("__stdcall", "OpenProcess", handle, [
        "uint32_t",
        "int",
        "uint32_t",
      ]),
    ),
    assignProcessToJobObject: asNativeFunction(
      kernel32.func("__stdcall", "AssignProcessToJobObject", "int", [
        handle,
        handle,
      ]),
    ),
    getCurrentProcess: asNativeFunction(
      kernel32.func("__stdcall", "GetCurrentProcess", handle, []),
    ),
    isProcessInJob: asNativeFunction(
      kernel32.func("__stdcall", "IsProcessInJob", "int", [
        handle,
        handle,
        byteOutput,
      ]),
    ),
    queryInformationJobObject: asNativeFunction(
      kernel32.func("__stdcall", "QueryInformationJobObject", "int", [
        handle,
        "int",
        byteOutput,
        "uint32_t",
        "void *",
      ]),
    ),
    terminateJobObject: asNativeFunction(
      kernel32.func("__stdcall", "TerminateJobObject", "int", [
        handle,
        "uint32_t",
      ]),
    ),
    waitForSingleObject: asNativeFunction(
      kernel32.func("__stdcall", "WaitForSingleObject", "uint32_t", [
        handle,
        "uint32_t",
      ]),
    ),
    closeHandle: asNativeFunction(
      kernel32.func("__stdcall", "CloseHandle", "int", [handle]),
    ),
    getLastError: asNativeFunction(
      kernel32.func("__stdcall", "GetLastError", "uint32_t", []),
    ),
    extendedLimitType,
    extendedLimitSize: koffi.sizeof(extendedLimitType),
    koffi,
    kernel32,
  };
  return nativeApi;
}

/** The koffi handle, kernel32 library and shared helpers the launcher builds on. */
export function windowsNativeFoundation(): {
  readonly koffi: KoffiBoundary;
  readonly kernel32: KoffiLibraryBoundary;
  readonly closeHandle: (this: void, handle: bigint) => number;
  readonly lastError: (this: void) => number;
} {
  const api = loadNativeApi();
  return {
    koffi: api.koffi,
    kernel32: api.kernel32,
    closeHandle: (handle) => api.closeHandle(handle),
    lastError: () => api.getLastError(),
  };
}

const jobHandles = new WeakMap<WindowsJob, () => bigint>();

/** The raw job handle for a job opened here; it throws once the job is closed. */
export function windowsJobHandle(job: WindowsJob): bigint {
  const read = jobHandles.get(job);
  if (read === undefined) {
    throw new ProcessSpawnError(
      "CONTAINMENT_UNAVAILABLE",
      "The Windows Job Object was not opened by this adapter.",
    );
  }
  return read();
}

function isHandle(value: unknown): value is bigint {
  return typeof value === "bigint" && value !== 0n;
}

function startTime(api: Pick<NativeApi, "getProcessTimes">, handle: bigint) {
  const created = Buffer.alloc(8);
  const read = api.getProcessTimes(
    handle,
    created,
    Buffer.alloc(8),
    Buffer.alloc(8),
    Buffer.alloc(8),
  );
  return read === 0 ? undefined : created.readBigUInt64LE().toString();
}

/** Creation FILETIME identifies an owner even after Windows reuses its PID. */
export function windowsProcessStartTime(pid: number): string | undefined {
  const api = loadNativeApi();
  const handle = api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!isHandle(handle)) return undefined;
  try {
    return startTime(api, handle);
  } finally {
    api.closeHandle(handle);
  }
}

function nativeError(
  api: Pick<NativeApi, "getLastError">,
  operation: string,
): Error {
  return new Error(
    `${operation} failed with Windows error ${api.getLastError()}.`,
  );
}

const JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x0800;
const JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK = 0x1000;
const LIMIT_FLAGS_OFFSET = 16;

export function currentJobLimits(): {
  breakaway: boolean;
  killOnClose: boolean;
} {
  const api = loadNativeApi();
  const membership = Buffer.alloc(4);
  const known = api.isProcessInJob(api.getCurrentProcess(), 0n, membership);
  const inJob = known ? membership.readInt32LE() !== 0 : undefined;
  if (!inJob) return jobLimits(inJob, undefined);
  const limits = Buffer.alloc(api.extendedLimitSize);
  const queried = api.queryInformationJobObject(
    0n,
    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
    limits,
    limits.length,
    null,
  );
  return jobLimits(
    inJob,
    queried ? limits.readUInt32LE(LIMIT_FLAGS_OFFSET) : undefined,
  );
}

export function jobLimits(
  inJob: boolean | undefined,
  flags: number | undefined,
): { breakaway: boolean; killOnClose: boolean } {
  if (!inJob || flags === undefined)
    return { breakaway: false, killOnClose: inJob !== false };
  const inherited = (flags & JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK) === 0;
  return {
    breakaway: inherited && (flags & JOB_OBJECT_LIMIT_BREAKAWAY_OK) !== 0,
    killOnClose: (flags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) !== 0,
  };
}

function emptyExtendedLimits(): Readonly<Record<string, unknown>> {
  return {
    BasicLimitInformation: {
      PerProcessUserTimeLimit: 0,
      PerJobUserTimeLimit: 0,
      LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
      MinimumWorkingSetSize: 0,
      MaximumWorkingSetSize: 0,
      ActiveProcessLimit: 0,
      Affinity: 0,
      PriorityClass: 0,
      SchedulingClass: 0,
    },
    IoInfo: {
      ReadOperationCount: 0,
      WriteOperationCount: 0,
      OtherOperationCount: 0,
      ReadTransferCount: 0,
      WriteTransferCount: 0,
      OtherTransferCount: 0,
    },
    ProcessMemoryLimit: 0,
    JobMemoryLimit: 0,
    PeakProcessMemoryUsed: 0,
    PeakJobMemoryUsed: 0,
  };
}

/** The two native calls the PID snapshot uses; a test can supply a fake. */
export type JobIdQueryApi = Pick<
  NativeApi,
  "queryInformationJobObject" | "getLastError"
>;

/**
 * Snapshots the process IDs in a job. The buffer grows only when it was too small: the call fails
 * with ERROR_MORE_DATA or ERROR_INSUFFICIENT_BUFFER, or it succeeds with a full buffer that does
 * not hold every assigned process.
 *
 * A success is complete when the buffer has room to spare, or when it holds every assigned process
 * (`listed >= assigned`, such as exactly 4096 listable processes in a 4096 buffer).
 * `NumberOfAssignedProcesses` can still count a process that is exiting and no longer listable, so
 * `listed < assigned` with `listed < capacity` is not a reason to grow: the call had space for more
 * IDs and returned none. This drops no live process, because a running process is listable.
 * Terminating the job still ends the whole job either way.
 */
export function processIds(api: JobIdQueryApi, job: bigint): readonly number[] {
  const pointerBytes = process.arch === "ia32" ? 4 : 8;
  let capacity = 16;
  let last = "no query ran";
  while (capacity <= MAX_ASSOCIATED_PROCESSES) {
    const buffer = Buffer.alloc(8 + capacity * pointerBytes);
    const succeeded = api.queryInformationJobObject(
      job,
      JOB_OBJECT_BASIC_PROCESS_ID_LIST,
      buffer,
      buffer.length,
      null,
    );
    const assigned = buffer.readUInt32LE(0);
    const listed = buffer.readUInt32LE(4);
    if (succeeded !== 0 && (listed < capacity || listed >= assigned)) {
      const result: number[] = [];
      for (let index = 0; index < listed; index += 1) {
        const offset = 8 + index * pointerBytes;
        const pid =
          pointerBytes === 4
            ? buffer.readUInt32LE(offset)
            : Number(buffer.readBigUInt64LE(offset));
        if (Number.isSafeInteger(pid) && pid > 0) result.push(pid);
      }
      return result;
    }

    const error = succeeded === 0 ? api.getLastError() : 0;
    if (
      succeeded === 0 &&
      error !== ERROR_MORE_DATA &&
      error !== ERROR_INSUFFICIENT_BUFFER
    ) {
      throw new ProcessSpawnError(
        "TREE_KILL_FAILED",
        "Could not snapshot the contained process tree.",
        new Error(
          `QueryInformationJobObject failed with Windows error ${error}.`,
        ),
      );
    }
    last = `succeeded=${succeeded !== 0 ? 1 : 0}, assigned=${assigned}, listed=${listed}, capacity=${capacity}, windowsError=${error}`;
    const needed = Math.max(capacity + 1, assigned);
    if (needed > MAX_ASSOCIATED_PROCESSES) break;
    capacity = Math.min(
      MAX_ASSOCIATED_PROCESSES,
      Math.max(capacity * 2, needed),
    );
  }
  throw new ProcessSpawnError(
    "TREE_KILL_FAILED",
    `The contained process tree exceeds ${MAX_ASSOCIATED_PROCESSES} processes (${last}).`,
  );
}

function activeProcesses(api: NativeApi, job: bigint): number {
  const accounting = Buffer.alloc(48);
  if (
    api.queryInformationJobObject(
      job,
      JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
      accounting,
      accounting.length,
      null,
    ) === 0
  ) {
    throw new ProcessSpawnError(
      "TREE_KILL_FAILED",
      "Could not confirm that the contained process tree stopped.",
      nativeError(api, "QueryInformationJobObject"),
    );
  }
  // Four LARGE_INTEGERs and two DWORDs precede ActiveProcesses (not TotalProcesses).
  return accounting.readUInt32LE(40);
}

function terminateJob(api: NativeApi, job: bigint): void {
  if (api.terminateJobObject(job, 1) === 0) {
    throw new ProcessSpawnError(
      "TREE_KILL_FAILED",
      "Could not stop the contained process tree.",
      nativeError(api, "TerminateJobObject"),
    );
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** The native calls `waitForExit` uses; a test can supply a fake. */
export type ExitApi = Pick<
  NativeApi,
  | "openProcess"
  | "getProcessTimes"
  | "waitForSingleObject"
  | "closeHandle"
  | "getLastError"
>;

/** A process the caller killed. `started` is its creation time from before the kill, if known. */
export interface ExitTarget {
  readonly pid: number;
  readonly started?: string | undefined;
}

/** "signaled": the process object is signaled. "gone": no such process, or its PID was reused. */
export interface PidExit {
  readonly pid: number;
  readonly state: "signaled" | "gone" | "running";
}

/**
 * Waits until every killed process is really gone. A job's active count and an exit code change
 * before the dying process's handle table closes, and that table holds its working directory; a
 * process object is signaled only after. One deadline covers all targets. A process that no longer
 * exists, or whose creation time differs from `started` (its PID was reused), counts as gone and is
 * never waited on. `onStates` gets every target's final state, also when the deadline throws.
 */
export async function waitForExit(
  targets: readonly ExitTarget[],
  options: {
    readonly deadlineMs: number;
    readonly pollIntervalMs?: number;
    readonly onStates?: (states: readonly PidExit[]) => void;
  },
  api: ExitApi = loadNativeApi(),
): Promise<readonly PidExit[]> {
  const deadline = performance.now() + options.deadlineMs;
  const states = new Map<number, PidExit["state"]>();
  const open = new Map<number, bigint>();
  // Each pid is opened at most once, so a duplicate cannot overwrite (and leak) a handle.
  const unique = targets.filter(
    (target, index) =>
      targets.findIndex((other) => other.pid === target.pid) === index,
  );
  const report = (): readonly PidExit[] =>
    unique.map(({ pid }) => ({ pid, state: states.get(pid) ?? "running" }));
  try {
    for (const { pid, started } of unique) {
      const handle = api.openProcess(
        SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
        0,
        pid,
      );
      if (!isHandle(handle)) {
        if (api.getLastError() !== ERROR_INVALID_PARAMETER)
          throw new ProcessSpawnError(
            "TREE_KILL_FAILED",
            `Could not open process ${pid} to confirm it exited.`,
            nativeError(api, "OpenProcess"),
          );
        states.set(pid, "gone");
      } else if (started === undefined) open.set(pid, handle);
      else {
        const current = startTime(api, handle);
        if (current === undefined) {
          // A failed query proves nothing about PID reuse, so it is an error, not "gone".
          const failure = nativeError(api, "GetProcessTimes");
          api.closeHandle(handle);
          throw new ProcessSpawnError(
            "TREE_KILL_FAILED",
            `Could not read the start time of process ${pid} to confirm it is the one that was killed.`,
            failure,
          );
        }
        if (current === started) open.set(pid, handle);
        else {
          api.closeHandle(handle);
          states.set(pid, "gone");
        }
      }
    }
    for (;;) {
      for (const [pid, handle] of open) {
        const waited = api.waitForSingleObject(handle, 0);
        if (waited === WAIT_OBJECT_0) {
          api.closeHandle(handle);
          open.delete(pid);
          states.set(pid, "signaled");
        } else if (waited !== WAIT_TIMEOUT)
          throw new ProcessSpawnError(
            "TREE_KILL_FAILED",
            `Waiting for process ${pid} to exit failed.`,
            nativeError(api, "WaitForSingleObject"),
          );
      }
      if (open.size === 0) return report();
      const remaining = deadline - performance.now();
      if (remaining <= 0)
        throw new ProcessSpawnError(
          "TREE_KILL_FAILED",
          `Processes still running ${options.deadlineMs} ms after their job ended: ${[...open.keys()].join(", ")}.`,
        );
      await delay(Math.min(options.pollIntervalMs ?? 5, remaining));
    }
  } finally {
    for (const handle of open.values()) api.closeHandle(handle);
    options.onStates?.(report());
  }
}

/** Opens an unnamed Windows Job Object that owns every attached process and descendant. */
export function openWindowsJob(options: WindowsJobOptions): WindowsJob {
  if (process.platform !== "win32") {
    throw new ProcessSpawnError(
      "CONTAINMENT_UNAVAILABLE",
      "Windows Job Objects are unavailable on this platform.",
    );
  }
  if (
    !Number.isInteger(options.cleanupTimeoutMs) ||
    options.cleanupTimeoutMs <= 0 ||
    options.cleanupTimeoutMs > MAX_CLEANUP_TIMEOUT_MS ||
    !Number.isInteger(options.pollIntervalMs) ||
    options.pollIntervalMs <= 0 ||
    options.pollIntervalMs > MAX_POLL_INTERVAL_MS ||
    options.pollIntervalMs > options.cleanupTimeoutMs
  ) {
    throw new ProcessSpawnError(
      "INVALID_OPTIONS",
      "Windows containment cleanup requires a timeout from 1 to 60000 ms and a poll interval from 1 to 1000 ms that does not exceed the timeout.",
    );
  }

  let api: NativeApi;
  try {
    api = loadNativeApi();
  } catch (cause) {
    throw new ProcessSpawnError(
      "CONTAINMENT_UNAVAILABLE",
      "Windows Job Object support could not be loaded.",
      cause,
    );
  }

  const created = api.createJobObject(null, null);
  if (!isHandle(created)) {
    throw new ProcessSpawnError(
      "CONTAINMENT_UNAVAILABLE",
      "Could not create a Windows Job Object.",
      nativeError(api, "CreateJobObjectW"),
    );
  }

  let job: bigint | undefined = created;
  if (
    api.setInformationJobObject(
      job,
      JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
      emptyExtendedLimits(),
      api.extendedLimitSize,
    ) === 0
  ) {
    const cause = nativeError(api, "SetInformationJobObject");
    api.closeHandle(job);
    job = undefined;
    throw new ProcessSpawnError(
      "CONTAINMENT_UNAVAILABLE",
      "Could not enforce Windows process containment.",
      cause,
    );
  }

  let stopping: Promise<readonly number[]> | undefined;
  let terminated = 0;
  const currentJob = (): bigint => {
    if (job === undefined) {
      throw new ProcessSpawnError(
        "CONTAINMENT_UNAVAILABLE",
        "The Windows Job Object is closed.",
      );
    }
    return job;
  };

  const opened: WindowsJob = {
    attach(pid: number): void {
      if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff) {
        throw new ProcessSpawnError(
          "CONTAINMENT_UNAVAILABLE",
          "A valid process identifier is required for Windows containment.",
        );
      }
      const processHandle = api.openProcess(
        PROCESS_SET_QUOTA | PROCESS_TERMINATE,
        0,
        pid,
      );
      if (!isHandle(processHandle)) {
        throw new ProcessSpawnError(
          "CONTAINMENT_UNAVAILABLE",
          `Could not open process ${pid} for Windows containment.`,
          nativeError(api, "OpenProcess"),
        );
      }
      try {
        if (api.assignProcessToJobObject(currentJob(), processHandle) === 0) {
          throw new ProcessSpawnError(
            "CONTAINMENT_UNAVAILABLE",
            `Could not contain process ${pid} in a Windows Job Object.`,
            nativeError(api, "AssignProcessToJobObject"),
          );
        }
      } finally {
        api.closeHandle(processHandle);
      }
    },

    members(): readonly number[] {
      return processIds(api, currentJob());
    },

    activeCount(): number {
      return activeProcesses(api, currentJob());
    },

    terminations(): number {
      return terminated;
    },

    stop(): Promise<readonly number[]> {
      if (stopping !== undefined) return stopping;
      const handle = currentJob();
      stopping = (async (): Promise<readonly number[]> => {
        let stopped: readonly number[];
        try {
          stopped = processIds(api, handle);
        } catch (cause) {
          terminated += 1;
          terminateJob(api, handle);
          throw cause;
        }
        const targets = stopped.flatMap((pid) => {
          const started = windowsProcessStartTime(pid);
          return started === undefined ? [] : [{ pid, started }];
        });
        terminated += 1;
        terminateJob(api, handle);
        const deadline = performance.now() + options.cleanupTimeoutMs;
        let polls = 0;
        while (activeProcesses(api, handle) !== 0) {
          const remaining = deadline - performance.now();
          if (remaining <= 0) {
            throw new ProcessSpawnError(
              "TREE_KILL_FAILED",
              `The contained process tree did not stop within ${options.cleanupTimeoutMs} ms.`,
            );
          }
          // The configured interval stays the ceiling; early checks are never longer than it.
          const wait = EARLY_POLLS_MS[polls] ?? options.pollIntervalMs;
          polls += 1;
          await delay(Math.min(wait, options.pollIntervalMs, remaining));
        }
        await waitForExit(
          targets,
          {
            deadlineMs: Math.max(0, Math.round(deadline - performance.now())),
          },
          api,
        );
        return stopped;
      })();
      return stopping;
    },

    close(): void {
      if (job === undefined) return;
      const handle = job;
      if (api.closeHandle(handle) === 0) {
        throw new ProcessSpawnError(
          "TREE_KILL_FAILED",
          "Could not release the Windows Job Object.",
          nativeError(api, "CloseHandle"),
        );
      }
      job = undefined;
    },
  };
  jobHandles.set(opened, currentJob);
  return opened;
}
