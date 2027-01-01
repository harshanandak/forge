import { isDeepStrictEqual } from "node:util";
import { validateRules } from "./tool-guard.ts";
import { isAbsolute, join } from "node:path";
import { ensurePrivateDirectory } from "../adapters/store-sqlite/file-ops.ts";
import {
  copyPrivateExclusive,
  attempt,
  errorCode,
  inspect as pathInfo,
  privateNames,
  requireEntry,
  readPrivateText,
  readSameBytes,
  removeDurable,
  sameFile,
  writePrivateTextAtomic,
} from "../adapters/fs/durable-io.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { privateFileGuard } from "../adapters/store-sqlite/private-files.ts";
import { isCredentialName, secretShape } from "../contract/secrets.ts";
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
function inspect(path: string, entry = pathInfo(path)) {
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
class SettingsReplaced extends Error {}
function wasReplaced(path: string, opened: BigIntStats): boolean {
  const current =
    inspect(path) ??
    (process.platform === "win32"
      ? inspect(
          path,
          attempt(() => requireEntry(path)),
        )
      : undefined);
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
    if (wasReplaced(path, identity))
      throw new SettingsReplaced("Settings changed during read");
  }
  return config;
}
function readLiveSnapshot(
  deviceRoot: string,
  path: string,
  look: () => BigIntStats | undefined,
): MeshNodeConfig | undefined {
  const held = look();
  if (!held) return;
  try {
    return readSnapshot(deviceRoot, path, held, true);
  } catch (error) {
    if (error instanceof SettingsReplaced) pause(5);
    const replacement = look();
    if (!replacement || sameFile(held, replacement)) throw error;
    return readSnapshot(deviceRoot, path, replacement, true);
  }
}
function readConfig(
  deviceRoot: string,
  live: boolean,
): MeshNodeConfig | undefined {
  const path = join(deviceRoot, file);
  try {
    if (live) return readLiveSnapshot(deviceRoot, path, () => inspect(path));
    const held = inspect(path);
    return held && readSnapshot(deviceRoot, path, held, false);
  } catch (error) {
    if (error instanceof SettingsReplaced) throw error;
    if (errorCode(error) === "ENOENT") return;
    return invalidMeshConfig();
  }
}
export function readMeshNodeConfig(deviceRoot: string): MeshNodeConfig {
  return readConfig(deviceRoot, false) ?? defaultMeshNodeConfig();
}
function publishedSettings(deviceRoot: string): MeshNodeConfig | undefined {
  const path = join(deviceRoot, file);
  try {
    if (!privateNames(deviceRoot).some((name) => name.toLowerCase() === file))
      return;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    return invalidMeshConfig();
  }
  try {
    const found = readLiveSnapshot(deviceRoot, path, () =>
      inspect(path, requireEntry(path)),
    );
    if (found) return found;
  } catch (error) {
    if (error instanceof SettingsReplaced) throw error;
    if (errorCode(error) === "ENOENT") pause(5);
  }
  return invalidMeshConfig();
}
export function readLiveMeshNodeConfig(deviceRoot: string): MeshNodeConfig {
  for (let retries = 2; ; retries--)
    try {
      const config = readConfig(deviceRoot, true);
      if (config) return config;
      if (process.platform !== "win32") return defaultMeshNodeConfig();
      const published = publishedSettings(deviceRoot);
      if (published) return published;
      if (retries === 0) return defaultMeshNodeConfig();
      pause(5);
    } catch (error) {
      if (retries > 0) continue;
      if (error instanceof SettingsReplaced)
        refuse(
          "UNAVAILABLE",
          "Mesh settings changed during the read. Try again.",
        );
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
function writeSettings(
  deviceRoot: string,
  file: string,
  value: object,
  backedUp?: Snapshot,
) {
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
    if (backedUp) {
      if (!isDeepStrictEqual(snapshot(deviceRoot, path), backedUp))
        refuse("INPUT_CONFLICT", "Guard rules changed before replacement.");
    } else inspect(path);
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
type Snapshot = { dev: bigint; ino: bigint; ctimeNs: bigint; digest: string };
function snapshot(root: string, path: string): Snapshot {
  const held = pathInfo(path);
  if (!held?.isFile() || held.nlink !== 1n)
    refuse("INPUT_CONFLICT", guardFile + " is not a regular file.");
  checkDeviceDirectory(root);
  if (process.platform === "win32") windowsGuard(true).file(path);
  const digest = readPrivateText(root, path, "sha256", held);
  const { dev, ino, ctimeNs } = held;
  return { dev, ino, ctimeNs, digest };
}
export function inspectGuard(
  root: string,
  reset = false,
):
  | { ok: true; rules: ReturnType<typeof validateRules> }
  | { ok: false; file: string; problem: string; snapshot?: Snapshot } {
  const path = join(root, guardFile);
  let problem = "not private";
  try {
    const held = pathInfo(path);
    if (!held) return { ok: true, rules: [] };
    if (!held.isFile() || held.nlink !== 1n) problem = "not a regular file";
    else if (held.size > BigInt(limit)) problem = "too large";
    else {
      checkDeviceDirectory(root);
      if (process.platform === "win32") windowsGuard(true).file(path);
      const text = readPrivateText(root, path, limit, held, undefined, true);
      problem = "not valid JSON";
      const value = parseJsonWithUniqueNames(text);
      problem = "rules not valid";
      return { ok: true, rules: validateRules(value) };
    }
  } catch (error) {
    const code = errorCode(error);
    if (error instanceof TypeError) problem = "not valid UTF-8";
    else if (code) problem = "cannot be read (" + code + ")";
  }
  const state = { ok: false as const, file: guardFile, problem };
  if (!reset) return state;
  try {
    return { ...state, snapshot: snapshot(root, path) };
  } catch {
    return state;
  }
}
export function readGuard(root: string): ReturnType<typeof validateRules> {
  const state = inspectGuard(root);
  if (state.ok) return state.rules;
  const remedy =
    state.problem === "not private" && process.platform !== "win32"
      ? `Check that you own the device directory and file. Set the directory mode to 700 and use chmod 600 on ${state.file} in the Forge device folder.`
      : state.problem === "not a regular file" ||
          state.problem === "not private" ||
          state.problem.startsWith("cannot be read")
        ? `Restore owner-only access to the device directory. Move ${state.file} in the Forge device folder away, then run forge mesh guard set rules.json in a terminal with your replacement rules.`
        : "Save your replacement rules as rules.json, then run forge mesh guard set rules.json --reset in a terminal to back up the damaged file and replace it.";
  refuse(
    "UNAVAILABLE",
    `Cannot read or validate ${state.file}: ${state.problem}. All tool calls are refused. ${remedy}`,
  );
}
export function backupGuard(
  root: string,
  expected?: Snapshot,
): string | undefined {
  const src = join(root, guardFile);
  const info = pathInfo(src);
  if (!info && !expected) return undefined;
  if (!info) refuse("INPUT_CONFLICT", "Guard rules changed before backup.");
  const identity = expected ?? snapshot(root, src);
  const stamp = info.mtime.toISOString().replaceAll(":", "-");
  for (let i = 0; i < 100; i++) {
    const suffix = i === 0 ? "" : `-${i}`;
    const name = `${guardFile}.damaged-${stamp}${suffix}`;
    try {
      const dest = join(root, name);
      if (pathInfo(dest)) {
        if (attempt(() => snapshot(root, dest))?.digest === identity.digest)
          return name;
        continue;
      }
      copyPrivateExclusive(src, dest);
      if (snapshot(root, dest).digest !== identity.digest)
        refuse("INPUT_CONFLICT", "Guard rules changed during backup.");
      return name;
    } catch (error) {
      if (errorCode(error) === "EEXIST") continue;
      if (error instanceof ForgeFailure) throw error;
      refuse("UNAVAILABLE", "Cannot back up " + guardFile + ".");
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
  backedUp?: Snapshot,
): void {
  writeSettings(root, guardFile, rules, backedUp);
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
