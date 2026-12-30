import { resolutionSystemRoot } from "./resolve.ts";
import { win32 } from "node:path";
import { ProcessSpawnError } from "./errors.ts";
import type { SpawnPlan } from "./plan.ts";
import {
  asNativeFunction,
  currentJobLimits,
  windowsJobHandle,
  windowsNativeFoundation,
  type KoffiBoundary,
  type WindowsJob,
} from "./windows-job.ts";

const PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x00020002;
const PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x0002000d;
const EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
const CREATE_UNICODE_ENVIRONMENT = 0x00000400;
const CREATE_NO_WINDOW = 0x08000000;
const CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
const ERROR_ACCESS_DENIED = 5;
const DETACHED_PROCESS = 0x00000008;
const CREATE_NEW_PROCESS_GROUP = 0x00000200;
const STARTF_USESHOWWINDOW = 0x00000001;
const STARTF_USESTDHANDLES = 0x00000100;
const SW_HIDE = 0;
const SW_SHOWDEFAULT = 10;
const WINDOWS_HIDE_DEFAULT = true;
const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const FILE_SHARE_READ_WRITE = 0x00000003;
const OPEN_EXISTING = 3;
const FILE_ATTRIBUTE_NORMAL = 0x00000080;
const HANDLE_FLAG_INHERIT = 0x00000001;
const ERROR_INSUFFICIENT_BUFFER = 122;
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 258;
const ZERO_WAIT_MILLISECONDS = 0;
const LIBUV_ERRNO_FOR_WINDOWS_ERROR: Readonly<Record<number, string>> = {
  2: "ENOENT",
  3: "ENOENT",
  15: "ENOENT",
  53: "ENOENT",
  123: "ENOENT",
  161: "ENOENT",
  267: "ENOENT",
  5: "EPERM",
  740: "EACCES",
  998: "EACCES",
  1920: "EACCES",
  8: "ENOMEM",
  14: "ENOMEM",
  87: "EINVAL",
  206: "ENAMETOOLONG",
};
const MAX_COMMAND_LINE_UNITS = 32766;
const LIBUV_REQUIRED_VARIABLES = [
  "HOMEDRIVE",
  "HOMEPATH",
  "LOGONSERVER",
  "PATH",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "TEMP",
  "USERDOMAIN",
  "USERNAME",
  "USERPROFILE",
  "WINDIR",
];

export interface LaunchOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly windowsHide?: boolean;
  readonly pipes?: {
    readonly stdin?: string;
    readonly stdout?: string;
    readonly stderr?: string;
    /**
     * Written on each pipe's client end before the command starts. The host accepts a connection
     * only after it reads this, so another client that reaches the pipe first is never mistaken for
     * the command's own end.
     */
    readonly nonce?: Buffer;
  };
}

export interface LaunchedProcess {
  readonly pid: number;
  readonly processHandle: bigint;
}

type Pointer = bigint | null;

interface LaunchApi {
  readonly initializeAttributeList: (
    list: Pointer,
    count: number,
    flags: number,
    size: bigint,
  ) => number;
  readonly updateAttribute: (
    list: bigint,
    flags: number,
    attribute: number,
    value: bigint,
    size: number,
    previous: null,
    returned: null,
  ) => number;
  readonly deleteAttributeList: (list: bigint) => void;
  readonly createFile: (
    name: string,
    access: number,
    share: number,
    security: Readonly<Record<string, unknown>>,
    disposition: number,
    attributes: number,
    template: null,
  ) => unknown;
  readonly createProcess: (
    application: string,
    commandLine: Buffer,
    processSecurity: null,
    threadSecurity: null,
    inherit: number,
    flags: number,
    environment: Buffer,
    cwd: string,
    startup: Readonly<Record<string, unknown>>,
    information: Record<string, unknown>,
  ) => number;
  readonly koffi: KoffiBoundary;
  readonly startupSize: number;
  readonly securitySize: number;
  readonly pointerBytes: number;
  readonly waitForSingleObject: (
    handle: bigint,
    milliseconds: number,
  ) => number;
  readonly writeFile: (
    handle: bigint,
    data: Buffer,
    size: number,
    written: Buffer,
    overlapped: null,
  ) => number;
  readonly getExitCodeProcess: (handle: bigint, code: Buffer) => number;
  readonly getNamedPipeServerProcessId: (
    handle: bigint,
    processId: Buffer,
  ) => number;
  readonly getSystemDirectory: (buffer: Buffer, size: number) => number;
  readonly setHandleInformation: (
    handle: bigint,
    mask: number,
    flags: number,
  ) => number;
  readonly isProcessInJob: (
    process: bigint,
    job: null,
    result: Buffer,
  ) => number;
  readonly closeHandle: (handle: bigint) => number;
  readonly lastError: () => number;
}

let launchApi: LaunchApi | undefined;

function loadLaunchApi(): LaunchApi {
  if (launchApi !== undefined) return launchApi;
  const { koffi, kernel32, closeHandle, lastError } = windowsNativeFoundation();
  const security = koffi.struct({
    nLength: "uint32_t",
    lpSecurityDescriptor: "void *",
    bInheritHandle: "int",
  });
  const startupInfo = koffi.struct({
    cb: "uint32_t",
    lpReserved: "void *",
    lpDesktop: "void *",
    lpTitle: "void *",
    dwX: "uint32_t",
    dwY: "uint32_t",
    dwXSize: "uint32_t",
    dwYSize: "uint32_t",
    dwXCountChars: "uint32_t",
    dwYCountChars: "uint32_t",
    dwFillAttribute: "uint32_t",
    dwFlags: "uint32_t",
    wShowWindow: "uint16_t",
    cbReserved2: "uint16_t",
    lpReserved2: "void *",
    hStdInput: "void *",
    hStdOutput: "void *",
    hStdError: "void *",
    lpAttributeList: "void *",
  });
  const processInformation = koffi.struct({
    hProcess: "void *",
    hThread: "void *",
    dwProcessId: "uint32_t",
    dwThreadId: "uint32_t",
  });
  launchApi = {
    initializeAttributeList: asNativeFunction(
      kernel32.func("__stdcall", "InitializeProcThreadAttributeList", "int", [
        "void *",
        "uint32_t",
        "uint32_t",
        "void *",
      ]),
    ),
    updateAttribute: asNativeFunction(
      kernel32.func("__stdcall", "UpdateProcThreadAttribute", "int", [
        "void *",
        "uint32_t",
        "uintptr_t",
        "void *",
        "uintptr_t",
        "void *",
        "void *",
      ]),
    ),
    deleteAttributeList: asNativeFunction(
      kernel32.func("__stdcall", "DeleteProcThreadAttributeList", "void", [
        "void *",
      ]),
    ),
    createFile: asNativeFunction(
      kernel32.func("__stdcall", "CreateFileW", "void *", [
        "str16",
        "uint32_t",
        "uint32_t",
        koffi.pointer(security),
        "uint32_t",
        "uint32_t",
        "void *",
      ]),
    ),
    createProcess: asNativeFunction(
      kernel32.func("__stdcall", "CreateProcessW", "int", [
        "str16",
        "void *",
        "void *",
        "void *",
        "int",
        "uint32_t",
        "void *",
        "str16",
        koffi.pointer(startupInfo),
        koffi.out(koffi.pointer(processInformation)),
      ]),
    ),
    waitForSingleObject: asNativeFunction(
      kernel32.func("__stdcall", "WaitForSingleObject", "uint32_t", [
        "void *",
        "uint32_t",
      ]),
    ),
    writeFile: asNativeFunction(
      kernel32.func("__stdcall", "WriteFile", "int", [
        "void *",
        "void *",
        "uint32_t",
        koffi.out(koffi.pointer("uint8_t")),
        "void *",
      ]),
    ),
    getExitCodeProcess: asNativeFunction(
      kernel32.func("__stdcall", "GetExitCodeProcess", "int", [
        "void *",
        koffi.out(koffi.pointer("uint8_t")),
      ]),
    ),
    koffi,
    startupSize: koffi.sizeof(startupInfo),
    securitySize: koffi.sizeof(security),
    pointerBytes: koffi.sizeof("void *"),
    getNamedPipeServerProcessId: asNativeFunction(
      kernel32.func("__stdcall", "GetNamedPipeServerProcessId", "int", [
        "void *",
        koffi.out(koffi.pointer("uint8_t")),
      ]),
    ),
    getSystemDirectory: asNativeFunction(
      kernel32.func("__stdcall", "GetSystemDirectoryW", "uint32_t", [
        koffi.out(koffi.pointer("uint8_t")),
        "uint32_t",
      ]),
    ),
    setHandleInformation: asNativeFunction(
      kernel32.func("__stdcall", "SetHandleInformation", "int", [
        "void *",
        "uint32_t",
        "uint32_t",
      ]),
    ),
    isProcessInJob: asNativeFunction(
      kernel32.func("__stdcall", "IsProcessInJob", "int", [
        "void *",
        "void *",
        "void *",
      ]),
    ),
    closeHandle,
    lastError,
  };
  return launchApi;
}

function refuse(message: string): never {
  throw new ProcessSpawnError("INVALID_OPTIONS", message);
}

function isHandle(value: unknown, pointerBytes: number): value is bigint {
  return (
    typeof value === "bigint" &&
    value > 0n &&
    value !== (1n << BigInt(pointerBytes * 8)) - 1n
  );
}

export function hidesCommandWindow(windowsHide: boolean | undefined): boolean {
  return windowsHide ?? WINDOWS_HIDE_DEFAULT;
}

export function quoteWindowsArgument(source: string): string {
  if (source.length === 0) return '""';
  if (!/[ \t"]/.test(source)) return source;
  if (!/["\\]/.test(source)) return `"${source}"`;
  let reversed = "";
  let quoteHit = true;
  for (let index = source.length; index > 0; index -= 1) {
    const unit = source.charAt(index - 1);
    reversed += unit;
    if (quoteHit && unit === "\\") reversed += "\\";
    else if (unit === '"') {
      quoteHit = true;
      reversed += "\\";
    } else quoteHit = false;
  }
  return `"${reversed.split("").reverse().join("")}"`;
}

export function buildWindowsCommandLine(plan: SpawnPlan): string {
  const parts = [plan.file, ...plan.args].map((part) => part.toWellFormed());
  return plan.windowsVerbatimArguments
    ? parts.join(" ")
    : parts.map(quoteWindowsArgument).join(" ");
}

function upperName(name: string): string {
  return Array.from(name, (unit) => {
    const upper = unit.toUpperCase();
    return upper.length === unit.length ? upper : unit;
  }).join("");
}

function minimalHostEnvironment(): Record<string, string> {
  return { SystemRoot: resolutionSystemRoot() ?? "C:/Windows" };
}

export function buildWindowsEnvironmentBlock(
  env: Readonly<Record<string, string>>,
  parent: Readonly<
    Record<string, string | undefined>
  > = minimalHostEnvironment(),
): Buffer {
  const entries = new Map<string, string>();
  const sawName = new Set<string>();
  for (const name of Object.keys(env).sort()) {
    const folded = name.toUpperCase();
    if (sawName.has(folded)) continue;
    sawName.add(folded);
    const value = env[name] as string;
    if (name === "" || name.includes("=") || name.includes("\0"))
      refuse(
        "An environment name must not be empty or hold an equals sign or a NUL.",
      );
    if (value.includes("\0")) refuse("An environment value holds a NUL.");
    entries.set(`${name}=${value}`.toWellFormed(), upperName(name));
  }
  const present = new Set(entries.values());
  for (const name of LIBUV_REQUIRED_VARIABLES) {
    if (present.has(name)) continue;
    const key = Object.keys(parent).find((k) => upperName(k) === name);
    const value = key === undefined ? undefined : parent[key];
    if (value !== undefined) {
      entries.set(`${name}=${value}`.toWellFormed(), name);
    }
  }
  const sorted = [...entries].sort(([, a], [, b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const text = sorted.map(([entry]) => `${entry}\0`).join("");
  return Buffer.from(`${text}\0${sorted.length === 0 ? "\0" : ""}`, "utf16le");
}

const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/])/;

function hostSystemCommandInterpreter(): string | undefined {
  const root = process.env.SystemRoot;
  return root !== undefined && ABSOLUTE.test(root)
    ? win32.join(root, "System32", "cmd.exe")
    : undefined;
}

function trustedSystemCommandInterpreter(): string | undefined {
  try {
    const buffer = Buffer.alloc(520);
    const length = loadLaunchApi().getSystemDirectory(buffer, 260);
    if (length > 0 && length < 260) {
      const directory = buffer.toString("utf16le", 0, length * 2);
      if (ABSOLUTE.test(directory)) return win32.join(directory, "cmd.exe");
    }
  } catch {
    return hostSystemCommandInterpreter();
  }
  return hostSystemCommandInterpreter();
}

function absoluteApplication(file: string): string {
  if (file.includes("\0")) refuse("The program path holds a NUL.");
  const resolved =
    file.toLowerCase() === "cmd.exe"
      ? (trustedSystemCommandInterpreter() ?? file)
      : file;
  if (!ABSOLUTE.test(resolved))
    refuse(
      `Refusing to launch "${file}": the program path must be absolute so Windows never searches the working directory.`,
    );
  return resolved;
}

/**
 * Another process of the same user can create one more instance of a listed pipe name and win the
 * client's connect. Only this process hosts the pipes it hands out, so a server with any other
 * process id is refused before a single byte, the nonce included, is written to it.
 */
function requireOwnPipeServer(api: LaunchApi, handle: bigint): void {
  const server = Buffer.alloc(4);
  const known = api.getNamedPipeServerProcessId(handle, server) !== 0;
  const error = known ? 0 : api.lastError();
  if (known && server.readUInt32LE(0) === process.pid) return;
  api.closeHandle(handle);
  throw new ProcessSpawnError(
    "SPAWN_FAILED",
    "A pipe for the command's standard handles is not served by this process.",
    new Error(
      known
        ? `The pipe is served by process ${server.readUInt32LE(0)}.`
        : `GetNamedPipeServerProcessId failed with Windows error ${error}.`,
    ),
  );
}

function openStdio(
  api: LaunchApi,
  name: string,
  write: boolean,
  nonce?: Buffer,
): bigint {
  const identify = nonce !== undefined && name !== "NUL";
  const handle = api.createFile(
    name,
    write ? GENERIC_WRITE : GENERIC_READ | (identify ? GENERIC_WRITE : 0),
    FILE_SHARE_READ_WRITE,
    {
      nLength: api.securitySize,
      lpSecurityDescriptor: null,
      bInheritHandle: 0,
    },
    OPEN_EXISTING,
    FILE_ATTRIBUTE_NORMAL,
    null,
  );
  if (!isHandle(handle, api.pointerBytes))
    throw new ProcessSpawnError(
      "SPAWN_FAILED",
      `Could not open ${name === "NUL" ? "the NUL device" : "a pipe"} for the command's standard handles.`,
      new Error(`CreateFileW failed with Windows error ${api.lastError()}.`),
    );
  if (name !== "NUL") requireOwnPipeServer(api, handle);
  if (identify) {
    const written = Buffer.alloc(4);
    const wrote =
      api.writeFile(handle, nonce, nonce.length, written, null) !== 0;
    if (!wrote || written.readUInt32LE(0) !== nonce.length) {
      // GetLastError is only meaningful after a failed call, never after a short write.
      const cause = wrote
        ? new Error("WriteFile wrote fewer bytes than the nonce.")
        : new Error(`WriteFile failed with Windows error ${api.lastError()}.`);
      api.closeHandle(handle);
      throw new ProcessSpawnError(
        "SPAWN_FAILED",
        "Could not identify the launcher to its pipe.",
        cause,
      );
    }
  }
  return handle;
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function startFailure(error: number): ProcessSpawnError {
  const code = LIBUV_ERRNO_FOR_WINDOWS_ERROR[error];
  const message = `CreateProcessW failed with Windows error ${error}.`;
  return new ProcessSpawnError(
    "SPAWN_FAILED",
    "Could not start the command.",
    code === undefined
      ? new Error(message)
      : Object.assign(new Error(message), { code }),
  );
}

function probeAttributeListSize(
  api: LaunchApi,
  count: number,
  sizeSlot: bigint,
): number {
  api.initializeAttributeList(null, count, 0, sizeSlot);
  const needed = Number(api.koffi.decode(sizeSlot, "uintptr_t"));
  if (!Number.isSafeInteger(needed) || needed <= 0)
    throw new ProcessSpawnError(
      "SPAWN_FAILED",
      "Could not size the process attribute list.",
      new Error(
        `InitializeProcThreadAttributeList failed with Windows error ${api.lastError()} (expected ${ERROR_INSUFFICIENT_BUFFER}).`,
      ),
    );
  return needed;
}

function markStdioInheritableForCreateProcess(
  api: LaunchApi,
  handles: readonly bigint[],
): void {
  for (const handle of handles)
    if (
      api.setHandleInformation(
        handle,
        HANDLE_FLAG_INHERIT,
        HANDLE_FLAG_INHERIT,
      ) === 0
    )
      throw new ProcessSpawnError(
        "SPAWN_FAILED",
        "Could not make a standard handle inheritable.",
        new Error(
          `SetHandleInformation failed with Windows error ${api.lastError()}.`,
        ),
      );
}

function terminateUnreturnedJob(job: WindowsJob | undefined): void {
  void job?.stop().catch(() => undefined);
}

function releaseLaunch(
  api: LaunchApi,
  attributeList: bigint | undefined,
  allocations: readonly bigint[],
  handles: readonly bigint[],
): Error | undefined {
  const errors: Error[] = [];
  const step = (action: () => void): void => {
    try {
      action();
    } catch (error) {
      errors.push(asError(error));
    }
  };
  if (attributeList !== undefined)
    step(() => api.deleteAttributeList(attributeList));
  for (const pointer of allocations) step(() => api.koffi.free(pointer));
  for (const handle of handles) step(() => api.closeHandle(handle));
  return errors[0];
}

export function launchInJob(
  plan: SpawnPlan,
  job: WindowsJob,
  options: LaunchOptions,
): LaunchedProcess {
  return launch(plan, options, job);
}

export function launchDetached(
  plan: SpawnPlan,
  options: LaunchOptions,
): { pid: number; sessionBound: boolean } {
  const launched = launch(plan, options);
  closeLaunchedProcess(launched);
  return { pid: launched.pid, sessionBound: launched.sessionBound };
}

function launch(
  plan: SpawnPlan,
  options: LaunchOptions,
  job?: WindowsJob,
): LaunchedProcess & { sessionBound: boolean } {
  if (process.platform !== "win32")
    throw new ProcessSpawnError(
      "CONTAINMENT_UNAVAILABLE",
      "The Windows launcher is unavailable on this platform.",
    );
  const application = absoluteApplication(plan.file);
  const commandLine = buildWindowsCommandLine(plan);
  if (commandLine.includes("\0")) refuse("The command line holds a NUL.");
  if (commandLine.length > MAX_COMMAND_LINE_UNITS)
    throw new ProcessSpawnError(
      "SPAWN_FAILED",
      "The command line is too long for Windows.",
      Object.assign(new Error("Command line exceeds 32766 characters."), {
        code: "E2BIG",
      }),
    );
  if (options.cwd.includes("\0")) refuse("The working directory holds a NUL.");
  const environment = buildWindowsEnvironmentBlock(options.env);
  const jobHandle = job && windowsJobHandle(job);
  let api: LaunchApi;
  try {
    api = loadLaunchApi();
  } catch (cause) {
    throw new ProcessSpawnError(
      "CONTAINMENT_UNAVAILABLE",
      "The Windows launcher could not be loaded.",
      cause,
    );
  }
  const { koffi } = api;
  const size = api.pointerBytes;
  const stdioHandles: bigint[] = [];
  const pinnedAllocations: bigint[] = [];
  let attributeList: bigint | undefined;
  let launched: (LaunchedProcess & { sessionBound: boolean }) | undefined;
  let failure: Error | undefined;
  try {
    const pipes = options.pipes;
    const targets = [pipes?.stdin, pipes?.stdout, pipes?.stderr];
    for (const [index, name] of targets.entries())
      stdioHandles.push(
        openStdio(api, name ?? "NUL", index !== 0, pipes?.nonce),
      );
    const sizeSlot = koffi.alloc("uintptr_t", 1);
    pinnedAllocations.push(sizeSlot);
    const attributeCount = jobHandle === undefined ? 1 : 2;
    const needed = probeAttributeListSize(api, attributeCount, sizeSlot);
    const list = koffi.alloc("uint8_t", needed);
    pinnedAllocations.push(list);
    if (api.initializeAttributeList(list, attributeCount, 0, sizeSlot) === 0)
      throw new ProcessSpawnError(
        "SPAWN_FAILED",
        "Could not initialize the process attribute list.",
        new Error(
          `InitializeProcThreadAttributeList failed with Windows error ${api.lastError()}.`,
        ),
      );
    attributeList = list;
    const handleSlots = koffi.alloc("void *", stdioHandles.length);
    pinnedAllocations.push(handleSlots);
    stdioHandles.forEach((handle, index) =>
      koffi.encode(handleSlots, index * size, "void *", handle),
    );
    const attributes: [number, bigint, number][] = [
      [
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
        handleSlots,
        size * stdioHandles.length,
      ],
    ];
    if (jobHandle !== undefined) {
      const jobSlot = koffi.alloc("void *", 1);
      pinnedAllocations.push(jobSlot);
      koffi.encode(jobSlot, 0, "void *", jobHandle);
      attributes.push([PROC_THREAD_ATTRIBUTE_JOB_LIST, jobSlot, size]);
    }
    for (const [attribute, value, bytes] of attributes) {
      if (
        api.updateAttribute(list, 0, attribute, value, bytes, null, null) === 0
      )
        throw new ProcessSpawnError(
          "SPAWN_FAILED",
          "Could not set a process attribute.",
          new Error(
            `UpdateProcThreadAttribute failed with Windows error ${api.lastError()}.`,
          ),
        );
    }
    markStdioInheritableForCreateProcess(api, stdioHandles);
    const hide = hidesCommandWindow(options.windowsHide);
    const [stdin, stdout, stderr] = stdioHandles;
    const startup = {
      cb: api.startupSize,
      lpReserved: null,
      lpDesktop: null,
      lpTitle: null,
      dwX: 0,
      dwY: 0,
      dwXSize: 0,
      dwYSize: 0,
      dwXCountChars: 0,
      dwYCountChars: 0,
      dwFillAttribute: 0,
      dwFlags: STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW,
      wShowWindow: hide ? SW_HIDE : SW_SHOWDEFAULT,
      cbReserved2: 0,
      lpReserved2: null,
      hStdInput: stdin ?? null,
      hStdOutput: stdout ?? null,
      hStdError: stderr ?? null,
      lpAttributeList: list,
    };
    const information: Record<string, unknown> = {};
    const limits = job === undefined ? currentJobLimits() : undefined;
    const create = (extraFlags: number) =>
      api.createProcess(
        application,
        Buffer.from(`${commandLine}\0`, "utf16le"),
        null,
        null,
        1,
        extraFlags |
          EXTENDED_STARTUPINFO_PRESENT |
          CREATE_UNICODE_ENVIRONMENT |
          (job === undefined
            ? DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
            : hide
              ? CREATE_NO_WINDOW
              : 0),
        environment,
        win32.resolve(options.cwd),
        startup,
        information,
      );
    let breakaway = limits?.breakaway ?? false;
    if (create(breakaway ? CREATE_BREAKAWAY_FROM_JOB : 0) === 0) {
      const error = api.lastError();
      if (!breakaway || error !== ERROR_ACCESS_DENIED)
        throw startFailure(error);
      breakaway = false;
      if (create(0) === 0) throw startFailure(api.lastError());
    }
    const { hProcess, hThread, dwProcessId } = information;
    if (isHandle(hThread, size)) api.closeHandle(hThread);
    if (isHandle(hProcess, size) && typeof dwProcessId === "number") {
      const membership = breakaway ? Buffer.alloc(4) : undefined;
      launched = {
        pid: dwProcessId,
        processHandle: hProcess,
        sessionBound:
          membership === undefined
            ? limits?.killOnClose === true
            : api.isProcessInJob(hProcess, null, membership) === 0 ||
              membership.readInt32LE() !== 0,
      };
    } else {
      if (isHandle(hProcess, size)) api.closeHandle(hProcess);
      terminateUnreturnedJob(job);
      throw new ProcessSpawnError(
        "SPAWN_FAILED",
        "Windows returned no process handle for the command.",
      );
    }
  } catch (error) {
    failure = asError(error);
  }
  const cleanupError = releaseLaunch(
    api,
    attributeList,
    pinnedAllocations,
    stdioHandles,
  );
  if (failure !== undefined) throw failure;
  if (launched === undefined)
    throw new ProcessSpawnError("SPAWN_FAILED", "The command did not start.");
  if (cleanupError !== undefined) {
    api.closeHandle(launched.processHandle);
    terminateUnreturnedJob(job);
    throw cleanupError;
  }
  return launched;
}

export function processExitCode(launched: LaunchedProcess): number | undefined {
  const api = loadLaunchApi();
  const waited = api.waitForSingleObject(
    launched.processHandle,
    ZERO_WAIT_MILLISECONDS,
  );
  if (waited === WAIT_TIMEOUT) return undefined;
  if (waited !== WAIT_OBJECT_0)
    throw new ProcessSpawnError(
      "SPAWN_FAILED",
      "Could not check whether the command has exited.",
      new Error(
        `WaitForSingleObject failed with Windows error ${api.lastError()}.`,
      ),
    );
  const code = Buffer.alloc(4);
  if (api.getExitCodeProcess(launched.processHandle, code) === 0)
    throw new ProcessSpawnError(
      "SPAWN_FAILED",
      "Could not read the command's exit code.",
      new Error(
        `GetExitCodeProcess failed with Windows error ${api.lastError()}.`,
      ),
    );
  return code.readUInt32LE(0);
}

export function closeLaunchedProcess(launched: LaunchedProcess): void {
  loadLaunchApi().closeHandle(launched.processHandle);
}
