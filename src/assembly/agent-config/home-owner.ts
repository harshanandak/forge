import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  canonicalPath,
  entryIdentity,
  errorCode,
  readPrivateText,
  removeDurable,
  writePrivateTextAtomic,
} from "../../adapters/fs/durable-io.ts";
import { parseJsonWithUniqueNames } from "../../contract/json-unique-names.ts";
import { refuse } from "../../core/trust/index.ts";
import {
  acquireAgentConfigLock,
  secureDeviceRoot,
  windowsGuard,
} from "./trust-store.ts";

const SCHEMA = "forge.home-owner/1";
const DIR = ".forge-agent-config";
const FILE = "home-owner.json";
const LOCK = "home-owner.lock";
const MAX_BYTES = 8192;
const KEYS = new Set(["schemaVersion", "forgeHome", "updatedAt"]);
type Warning = {
  readonly code: "INPUT_CONFLICT" | "ACCOUNT_INTEGRITY";
  readonly message: string;
};
const paths = (home: string) => ({
  dir: join(home, DIR),
  file: join(home, DIR, FILE),
});
const damaged = (file: string): Warning => ({
  code: "ACCOUNT_INTEGRITY",
  message: `Agent-config home owner record "${file}" is unreadable or damaged. Inspect or remove it before retrying.`,
});
function real(input: string): string {
  let cur = resolve(input);
  const rest: string[] = [];
  while (dirname(cur) !== cur) {
    try {
      return join(canonicalPath(cur), ...rest);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(errorCode(error) ?? "")) throw error;
      rest.unshift(basename(cur));
      cur = dirname(cur);
    }
  }
  return join(cur, ...rest);
}
const same = (a: string, b: string) =>
  process.platform === "win32"
    ? real(a).toLowerCase() === real(b).toLowerCase()
    : real(a) === real(b);
function isRealDir(path: string): boolean {
  try {
    return entryIdentity(canonicalPath(path))?.isDirectory() === true;
  } catch (e) {
    return !["ENOENT", "ENOTDIR"].includes(errorCode(e) ?? "");
  }
}
function parse(text: string): string | undefined {
  try {
    const v: unknown = parseJsonWithUniqueNames(text);
    const r =
      typeof v === "object" && v !== null && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : undefined;
    const keys = r ? Object.keys(r) : [];
    return r &&
      keys.length === 3 &&
      keys.every((k) => KEYS.has(k)) &&
      r.schemaVersion === SCHEMA &&
      typeof r.forgeHome === "string" &&
      isAbsolute(r.forgeHome) &&
      typeof r.updatedAt === "string" &&
      Number.isFinite(Date.parse(r.updatedAt))
      ? r.forgeHome
      : undefined;
  } catch {
    return undefined;
  }
}
function inspect(
  home: string,
  deviceRoot: string,
): "unowned" | "owned" | "stale" | Warning {
  const { dir, file } = paths(home);
  let text: string;
  try {
    const win = process.platform === "win32";
    const held = win ? entryIdentity(file) : undefined;
    if (win) {
      if (held !== undefined || entryIdentity(dir) !== undefined)
        windowsGuard(true).directory(dir);
      if (held === undefined) return "unowned";
      windowsGuard(true).file(file);
    }
    text = readPrivateText(dir, file, MAX_BYTES, held, undefined, true);
  } catch (error) {
    return errorCode(error) === "ENOENT" ? "unowned" : damaged(file);
  }
  const owner = parse(text);
  if (owner === undefined) return damaged(file);
  if (same(owner, deviceRoot)) return "owned";
  return isRealDir(owner)
    ? {
        code: "INPUT_CONFLICT",
        message: `This user home is already managed by Forge home "${owner}". Use that Forge home, or roll back all applies from it before switching.`,
      }
    : "stale";
}
function withOwnerLock(dir: string, run: () => void): void {
  const lock = acquireAgentConfigLock(dir, LOCK);
  try {
    run();
  } finally {
    lock.release();
  }
}
export function homeOwnerWarnings(home: string, deviceRoot: string): Warning[] {
  const s = inspect(home, deviceRoot);
  return typeof s === "string" ? [] : [s];
}
function check(home: string, deviceRoot: string) {
  const s = inspect(home, deviceRoot);
  if (typeof s !== "string") refuse(s.code, s.message);
  return s;
}
export function assertHomeOwner(home: string, deviceRoot: string): void {
  check(home, deviceRoot);
}
export function claimHomeOwner(home: string, deviceRoot: string): void {
  if (check(home, deviceRoot) === "owned") return;
  const { dir, file } = paths(home);
  secureDeviceRoot(dir);
  withOwnerLock(dir, () => {
    const kind = check(home, deviceRoot);
    if (kind === "owned") return;
    const text = `${JSON.stringify({ schemaVersion: SCHEMA, forgeHome: real(deviceRoot), updatedAt: new Date().toISOString() }, null, 2)}\n`;
    if (Buffer.byteLength(text) > MAX_BYTES)
      refuse("LIMIT_EXCEEDED", "Agent-config home owner record is too large.");
    try {
      const mode = kind === "unowned" ? "exclusive" : "replace";
      writePrivateTextAtomic(file, text, undefined, mode);
    } catch (error) {
      const taken =
        kind === "unowned" &&
        errorCode(error) === "EEXIST" &&
        check(home, deviceRoot) === "owned";
      if (taken) return;
      throw error;
    }
    if (process.platform === "win32")
      try {
        windowsGuard(true).file(file);
      } catch {
        refuse("ACCOUNT_INTEGRITY", damaged(file).message);
      }
  });
}
export function releaseHomeOwner(home: string, deviceRoot: string): void {
  const { dir, file } = paths(home);
  if (entryIdentity(dir) === undefined || inspect(home, deviceRoot) !== "owned")
    return;
  withOwnerLock(dir, () => {
    if (inspect(home, deviceRoot) !== "owned") return;
    try {
      removeDurable(file);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
  });
}
