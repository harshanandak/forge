import { parseJsonWithUniqueNames } from "../../contract/json-unique-names.ts";
import { join } from "node:path";
import { lockDirectory } from "../../adapters/fs/clone-files.ts";
import {
  entryIdentity,
  errorCode,
  readPrivateText,
  removeDurable,
  writePrivateTextAtomic,
} from "../../adapters/fs/durable-io.ts";
import { processStartTime } from "../../adapters/process/index.ts";
import { windowsPrivateFiles } from "../../adapters/process/windows-acl.ts";
import {
  directoryEntries,
  ensurePrivateDirectory,
} from "../../adapters/store-sqlite/file-ops.ts";
import { privateFileGuard } from "../../adapters/store-sqlite/private-files.ts";
import {
  parseAppliedState,
  parseApplyJournal,
  type AppliedStateRecord,
  type ApplyJournalRecord,
} from "../../blocks/agent-config/plan.ts";
import {
  parseTrustRecord,
  type DeviceTrustRecord,
} from "../../blocks/agent-config/trust.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { refuse } from "../../core/trust/index.ts";

const TRUST_FILE = "agent-config-trust.json";
const APPLIED_FILE = "agent-config-applied.json";
const JOURNAL_FILE = "agent-config-journal.json";
const LOCK_DIR = "agent-config.lock";
const MAX_RECORD_BYTES = 1_048_576;

const windowsGuard = (verifyOnly: boolean) =>
  privateFileGuard(windowsPrivateFiles(), {
    requireOwner: "device",
    verifyOnly,
  });

function verifyWindowsFile(deviceRoot: string, filePath: string) {
  const held = entryIdentity(filePath);
  if (held === undefined) return undefined;
  const guard = windowsGuard(true);
  guard.directory(deviceRoot);
  guard.file(filePath);
  return held;
}

function secureDeviceRoot(deviceRoot: string): void {
  ensurePrivateDirectory(deviceRoot);
  if (process.platform !== "win32") return;
  try {
    windowsGuard(false).directory(deviceRoot, true);
  } catch {
    refuse(
      "ACCOUNT_INTEGRITY",
      "Device agent-config trust folder failed integrity checks.",
    );
  }
}

function readPrivateRecord<T>(
  deviceRoot: string,
  fileName: string,
  parse: (text: string) => T | undefined,
  label: string,
): T | undefined {
  const filePath = join(deviceRoot, fileName);
  let text: string;
  try {
    const held =
      process.platform === "win32"
        ? verifyWindowsFile(deviceRoot, filePath)
        : undefined;
    if (process.platform === "win32" && held === undefined) return undefined;
    text = readPrivateText(deviceRoot, filePath, MAX_RECORD_BYTES, held);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    refuse("ACCOUNT_INTEGRITY", `${label} failed integrity checks.`);
  }
  return parse(text) ?? refuse("ACCOUNT_INTEGRITY", `${label} is corrupt.`);
}

export function assertPrivateRecordValid<T>(
  record: object,
  parse: (text: string) => T | undefined,
  label: string,
): string {
  const serialized = `${JSON.stringify(record, null, 2)}\n`;
  if (Buffer.byteLength(serialized) > MAX_RECORD_BYTES)
    throw new ForgeFailure({
      code: "LIMIT_EXCEEDED",
      message: `${label} exceeds ${MAX_RECORD_BYTES} bytes.`,
      retry: "never",
    });
  if (parse(serialized) === undefined)
    refuse("INPUT_INVALID", `${label} violates the stored record schema.`);
  return serialized;
}

function writePrivateRecord<T>(
  deviceRoot: string,
  fileName: string,
  record: object,
  parse: (text: string) => T | undefined,
  label: string,
): void {
  const serialized = assertPrivateRecordValid(record, parse, label);
  secureDeviceRoot(deviceRoot);
  const filePath = join(deviceRoot, fileName);
  writePrivateTextAtomic(filePath, serialized);
  if (process.platform !== "win32") return;
  try {
    windowsGuard(true).file(filePath);
  } catch {
    refuse("ACCOUNT_INTEGRITY", `${label} failed integrity checks.`);
  }
}

export const readDeviceTrust = (
  deviceRoot: string,
): DeviceTrustRecord | undefined =>
  readPrivateRecord(
    deviceRoot,
    TRUST_FILE,
    parseTrustRecord,
    "Device agent-config trust record",
  );

export const writeDeviceTrust = (
  deviceRoot: string,
  record: DeviceTrustRecord,
): void =>
  writePrivateRecord(
    deviceRoot,
    TRUST_FILE,
    record,
    parseTrustRecord,
    "Device agent-config trust record",
  );

export const readAppliedState = (
  deviceRoot: string,
): AppliedStateRecord | undefined =>
  readPrivateRecord(
    deviceRoot,
    APPLIED_FILE,
    parseAppliedState,
    "Device agent-config applied state",
  );

export const writeAppliedState = (
  deviceRoot: string,
  record: AppliedStateRecord,
): void =>
  writePrivateRecord(
    deviceRoot,
    APPLIED_FILE,
    record,
    parseAppliedState,
    "Device agent-config applied state",
  );

export const deleteAppliedState = (deviceRoot: string): void => {
  if (readAppliedState(deviceRoot) === undefined) return;
  removeDurable(join(deviceRoot, APPLIED_FILE));
};

export const readApplyJournal = (
  deviceRoot: string,
): ApplyJournalRecord | undefined =>
  readPrivateRecord(
    deviceRoot,
    JOURNAL_FILE,
    parseApplyJournal,
    "Device agent-config apply journal",
  );

export const writeApplyJournal = (
  deviceRoot: string,
  record: ApplyJournalRecord,
): void =>
  writePrivateRecord(
    deviceRoot,
    JOURNAL_FILE,
    record,
    parseApplyJournal,
    "Device agent-config apply journal",
  );

function recordLockStart(lockPath: string): void {
  const owner = directoryEntries(lockPath).find((name) =>
    name.startsWith(`owner-${process.pid}-`),
  );
  if (owner === undefined) return;
  const marker = join(lockPath, owner);
  let record: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readPrivateText(lockPath, marker, 512));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return;
    record = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  const started = processStartTime(process.pid);
  if (started === undefined) return;
  writePrivateTextAtomic(
    marker,
    JSON.stringify({ ...record, startTime: started }),
  );
}

function acquireAgentConfigLock(deviceRoot: string) {
  const lockPath = join(deviceRoot, LOCK_DIR);
  try {
    const lock = lockDirectory(lockPath);
    try {
      recordLockStart(lockPath);
    } catch (error) {
      lock.release();
      throw error;
    }
    return lock;
  } catch (error) {
    if (
      error instanceof ForgeFailure &&
      error.error.code === "INPUT_CONFLICT" &&
      error.error.message ===
        "Recoverable exclusion lock is held; inspect its owner before retrying"
    )
      throw new ForgeFailure({
        code: "UNAVAILABLE",
        message: "Another agent-config operation holds agent-config.lock.",
        retry: "safe",
      });
    throw error;
  }
}

export async function withAgentConfigLock<T>(
  deviceRoot: string,
  run: () => Promise<T> | T,
): Promise<T> {
  secureDeviceRoot(deviceRoot);
  const lock = acquireAgentConfigLock(deviceRoot);
  try {
    return await run();
  } finally {
    lock.release();
  }
}

export function upstreamRecord(
  deviceRoot: string,
  key: string,
  assertRelatedCurrent?: () => void,
): {
  previous: string | undefined;
  assertCurrent: () => void;
  acceptLocked: (commit: string) => void;
  accept: (commit: string) => Promise<void>;
} {
  const file = "agent-config-upstream-" + key + ".json";
  const label = "Accepted upstream commit";
  function parse(text: string) {
    try {
      const value = parseJsonWithUniqueNames(text) as {
        commit?: unknown;
      } | null;
      if (
        typeof value === "object" &&
        value !== null &&
        Object.hasOwn(value, "commit") &&
        Object.keys(value).length === 1 &&
        typeof value.commit === "string" &&
        /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value.commit)
      )
        return value.commit;
    } catch {
      return undefined;
    }
    return undefined;
  }
  const read = () => readPrivateRecord(deviceRoot, file, parse, label);
  const previous = read();
  const assertCurrent = () => {
    if (read() !== previous)
      refuse("INPUT_CONFLICT", "Upstream trust changed during sync. Retry.");
  };
  const acceptLocked = (commit: string, refresh = false) => {
    assertRelatedCurrent?.();
    assertCurrent();
    if (refresh || previous !== commit)
      writePrivateRecord(deviceRoot, file, { commit }, parse, label);
  };
  return {
    previous,
    assertCurrent,
    acceptLocked,
    accept: (commit: string) =>
      withAgentConfigLock(deviceRoot, () => acceptLocked(commit, true)),
  };
}
