import { validateRules } from "./tool-guard.ts";
import { isAbsolute, join } from "node:path";
import { ensurePrivateDirectory } from "../adapters/store-sqlite/file-ops.ts";
import {
  copyPrivateExclusive,
  errorCode,
  inspect as pathInfo,
  readPrivateText,
  readSameBytes,
  removeDurable,
  sameFile,
  writePrivateTextAtomic,
} from "../adapters/fs/durable-io.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { privateFileGuard } from "../adapters/store-sqlite/private-files.ts";
import {
  isCredentialName,
  secretShape,
} from "../blocks/agent-config/secrets.ts";
import { refuse } from "../core/trust/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { parseJsonWithUniqueNames } from "../contract/json-unique-names.ts";
import {
  defaultMeshNodeConfig,
  type MeshNodeConfig,
  invalidMeshConfig,
  validateMeshNodeConfig,
} from "../contract/mesh-config.ts";

type BigIntStats = NonNullable<ReturnType<typeof pathInfo>>;
const limit = 65536;
const file = "mesh-node.json";
const windowsGuard = (verifyOnly: boolean) =>
  privateFileGuard(windowsPrivateFiles(), {
    requireOwner: "device",
    verifyOnly,
  });
function inspect(path: string) {
  const entry = pathInfo(path);
  if (entry && (!entry.isFile() || entry.size > BigInt(limit)))
    invalidMeshConfig();
  return entry;
}
function checkDeviceDirectory(deviceRoot: string, created = false): void {
  const entry = pathInfo(deviceRoot);
  if (!entry || entry.isSymbolicLink() || !entry.isDirectory())
    invalidMeshConfig();
  if (process.platform === "win32") {
    windowsGuard(!created).directory(deviceRoot, created);
    return;
  }
  const uid = process.geteuid?.();
  if (
    uid === undefined ||
    entry.uid !== BigInt(uid) ||
    (entry.mode & 0o7777n) !== 0o700n
  )
    invalidMeshConfig();
}
export function hasMeshNodeConfig(deviceRoot: string): boolean {
  try {
    return !!inspect(join(deviceRoot, file));
  } catch {
    return invalidMeshConfig();
  }
}
class SettingsReplaced extends Error {
  readonly config: MeshNodeConfig;
  constructor(config: MeshNodeConfig) {
    super("Settings were replaced while they were read");
    this.config = config;
  }
}
function wasReplaced(path: string, opened: BigIntStats): boolean {
  const current = inspect(path);
  if (!current) return true;
  if (
    current.nlink > 1n ||
    current.uid !== opened.uid ||
    current.mode !== opened.mode
  )
    invalidMeshConfig();
  return (
    opened.nlink === 0n ||
    current.nlink === 0n ||
    !sameFile(current, opened) ||
    current.ctimeNs !== opened.ctimeNs
  );
}
function readSnapshot(
  deviceRoot: string,
  path: string,
  held: BigIntStats,
  live: boolean,
): MeshNodeConfig {
  const guard = process.platform === "win32" ? windowsGuard(true) : undefined;
  guard?.directory(deviceRoot);
  guard?.file(path);
  let identity: BigIntStats | undefined;
  const verifyOpened = (opened: BigIntStats) => {
    if (opened.ino === 0n) invalidMeshConfig();
    identity = opened;
    if (sameFile(held, opened)) return;
    checkDeviceDirectory(deviceRoot);
    if (guard) {
      if (wasReplaced(path, opened)) invalidMeshConfig();
      guard.file(path);
      if (wasReplaced(path, opened)) invalidMeshConfig();
    } else if (wasReplaced(path, opened) && !wasReplaced(path, held))
      invalidMeshConfig();
  };
  const text = readPrivateText(
    deviceRoot,
    path,
    limit,
    live ? undefined : held,
    live ? verifyOpened : undefined,
    true,
    live,
  );
  const config = validateMeshNodeConfig(parseJsonWithUniqueNames(text));
  if (live) {
    if (!identity) invalidMeshConfig();
    if (wasReplaced(path, identity)) throw new SettingsReplaced(config);
  }
  return config;
}
function readConfig(deviceRoot: string, live: boolean): MeshNodeConfig {
  const path = join(deviceRoot, file);
  try {
    const held = inspect(path);
    if (!held) return defaultMeshNodeConfig();
    try {
      return readSnapshot(deviceRoot, path, held, live);
    } catch (error) {
      if (!live) throw error;
      if (error instanceof SettingsReplaced) pause(5);
      const replacement = inspect(path);
      if (!replacement || sameFile(held, replacement)) throw error;
      return readSnapshot(deviceRoot, path, replacement, live);
    }
  } catch (error) {
    if (error instanceof SettingsReplaced) throw error;
    if (errorCode(error) === "ENOENT") return defaultMeshNodeConfig();
    return invalidMeshConfig();
  }
}
export function readMeshNodeConfig(deviceRoot: string): MeshNodeConfig {
  return readConfig(deviceRoot, false);
}
export function readLiveMeshNodeConfig(deviceRoot: string): MeshNodeConfig {
  for (let retries = 2; ; retries--)
    try {
      return readConfig(deviceRoot, true);
    } catch (error) {
      if (retries > 0) continue;
      if (error instanceof SettingsReplaced) return error.config;
      throw error;
    }
}
const openElsewhere = new Set(["EPERM", "EACCES", "EBUSY"]);
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function replaceOpenFile(path: string, text: string): void {
  for (let retries = 20; ; retries--)
    try {
      writePrivateTextAtomic(path, text);
      return;
    } catch (error) {
      if (
        process.platform !== "win32" ||
        retries === 0 ||
        !openElsewhere.has(errorCode(error) ?? "")
      )
        throw error;
      pause(10);
    }
}
export function writeMeshNodeConfig(deviceRoot: string, raw: unknown): void {
  writeSettings(deviceRoot, file, validateMeshNodeConfig(raw));
}
function writeSettings(deviceRoot: string, file: string, value: object) {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > limit) invalidMeshConfig();
  try {
    const existing = pathInfo(deviceRoot);
    if (existing) checkDeviceDirectory(deviceRoot);
    else {
      ensurePrivateDirectory(deviceRoot);
      checkDeviceDirectory(deviceRoot, true);
    }
    const path = join(deviceRoot, file);
    inspect(path);
    replaceOpenFile(path, text);
    if (process.platform === "win32") windowsGuard(true).file(path);
  } catch (error) {
    if (error instanceof ForgeFailure) throw error;
    if (file !== toolsFile) invalidMeshConfig();
    throw new Error(
      "Cannot write mesh settings: " + (errorCode(error) ?? "unknown error"),
      { cause: error },
    );
  }
}

const toolsFile = "mesh-tools.json";
type Server = { name: string; program: string; args: string[] };
type Tools = Server & { enabled: boolean; since: string };
function validServer(server: Server) {
  return (
    typeof server.name === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(server.name) &&
    typeof server.program === "string" &&
    isAbsolute(server.program) &&
    server.program.length <= 4096 &&
    !server.program.includes("\0") &&
    Array.isArray(server.args) &&
    server.args.length <= 64 &&
    server.args.every(
      (arg) =>
        typeof arg === "string" && arg.length <= 4096 && !arg.includes("\0"),
    ) &&
    Buffer.byteLength(JSON.stringify(server)) <= 32768
  );
}
function sensitiveArgs(args: string[]) {
  return args.some((arg, i) => {
    const equal = arg.indexOf("=");
    return (
      secretShape(arg) ||
      (equal >= 0
        ? isCredentialName(arg.slice(0, equal))
        : arg.startsWith("-") && i + 1 < args.length && isCredentialName(arg))
    );
  });
}
export function checkToolServer(server: Server): void {
  if (!validServer(server))
    refuse(
      "INPUT_INVALID",
      "Use an absolute program path and at most 32 KiB of server settings.",
    );
  if (sensitiveArgs(server.args))
    refuse("INPUT_INVALID", "Secrets do not belong in tool arguments.");
  try {
    if (pathInfo(server.program)?.isFile()) return;
  } catch {
    refuse("INPUT_INVALID", "Cannot inspect the program file.");
  }
  refuse("INPUT_INVALID", "Choose an existing ordinary file as the program.");
}
function readSettings(root: string, file: string) {
  const path = join(root, file);
  const held = inspect(path);
  if (!held) return;
  checkDeviceDirectory(root);
  if (process.platform === "win32") windowsGuard(true).file(path);
  return parseJsonWithUniqueNames(
    readPrivateText(root, path, limit, held, undefined, true),
  );
}
const guardFile = "mesh-guard.json";
function guardProblem(error: unknown): string {
  if (error instanceof SyntaxError) return "invalid JSON: " + error.message;
  if (error instanceof TypeError) return "invalid UTF-8";
  if (error instanceof ForgeFailure) return error.error.message;
  if (error instanceof Error && !("code" in error)) return error.message;
  const code = errorCode(error);
  return code ? `cannot read file (${code})` : "cannot read or validate file";
}
export function inspectGuard(
  root: string,
):
  | { ok: true; rules: ReturnType<typeof validateRules> }
  | { ok: false; file: string; problem: string } {
  try {
    const value = readSettings(root, guardFile);
    return { ok: true, rules: validateRules(value === undefined ? [] : value) };
  } catch (error) {
    return { ok: false, file: guardFile, problem: guardProblem(error) };
  }
}
export function readGuard(root: string): ReturnType<typeof validateRules> {
  const state = inspectGuard(root);
  if (state.ok) return state.rules;
  refuse(
    "UNAVAILABLE",
    `Cannot read or validate ${state.file}: ${state.problem}. All tool calls are refused. Run forge mesh guard set <rules.json> --reset in a terminal to back it up and replace it.`,
  );
}
export function backupGuard(root: string): string | undefined {
  const src = join(root, guardFile);
  const info = pathInfo(src);
  if (!info) return undefined;
  if (!info.isFile())
    refuse(
      "INPUT_CONFLICT",
      `${guardFile} is not a regular file. Move or remove it before replacing.`,
    );
  const stamp = new Date().toISOString().replaceAll(":", "-");
  for (let i = 0; i < 100; i++) {
    const suffix = i === 0 ? "" : `-${i}`;
    const name = `${guardFile}.damaged-${stamp}${suffix}`;
    try {
      copyPrivateExclusive(src, join(root, name));
      return name;
    } catch (error) {
      if (errorCode(error) === "EEXIST") continue;
      throw error;
    }
  }
  refuse("UNAVAILABLE", `Could not choose a backup name for ${guardFile}.`);
}
export function importGuard(path: string): ReturnType<typeof validateRules> {
  try {
    const info = pathInfo(path);
    if (!info?.isFile())
      refuse("INPUT_INVALID", "Choose an ordinary rule file.");
    if (info.size > BigInt(limit))
      refuse("INPUT_INVALID", "Rule file exceeds 65536 bytes.");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      readSameBytes(path, info),
    );
    return validateRules(parseJsonWithUniqueNames(text));
  } catch (error) {
    if (error instanceof ForgeFailure) throw error;
    refuse(
      "INPUT_INVALID",
      error instanceof SyntaxError
        ? "Invalid JSON: " + error.message
        : error instanceof Error && !("code" in error)
          ? error.message
          : "Cannot read rule file as UTF-8.",
    );
  }
}
export function writeGuard(
  root: string,
  rules: ReturnType<typeof validateRules>,
): void {
  writeSettings(root, guardFile, rules);
}
export function readMeshTools(root: string, strict = false): Tools | undefined {
  try {
    const value = readSettings(root, toolsFile) as Tools | undefined;
    if (value === undefined) return;
    const { name, program, args, enabled, since } = value;
    if (
      Object.keys(value).length === 5 &&
      validServer({ name, program, args }) &&
      !sensitiveArgs(args) &&
      typeof enabled === "boolean" &&
      typeof since === "string" &&
      new Date(since).toISOString() === since
    )
      return value;
    invalidMeshConfig();
  } catch {
    if (!strict) return;
    refuse(
      "UNAVAILABLE",
      "Cannot read mesh-tools.json. Repair it or run forge mesh tools off to remove it.",
    );
  }
}
export function disableMeshTools(
  deviceRoot: string,
): Tools | "removed" | undefined {
  const current = readMeshTools(deviceRoot);
  if (current?.enabled) return writeMeshTools(deviceRoot, current, false);
  if (current) return current;
  const path = join(deviceRoot, toolsFile);
  if (!pathInfo(path)) return;
  checkDeviceDirectory(deviceRoot);
  removeDurable(path);
  return "removed";
}
export function writeMeshTools(
  deviceRoot: string,
  server: Server,
  enabled: boolean,
  now: () => number = Date.now,
): Tools {
  const { name, program, args } = server;
  const since = new Date(now()).toISOString();
  const value = { name, program, args, enabled, since };
  writeSettings(deviceRoot, toolsFile, value);
  return value;
}
