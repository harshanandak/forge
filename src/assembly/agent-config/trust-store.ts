import { join } from "node:path";
import { lockDirectory } from "../../adapters/fs/clone-files.ts";
import {
  entryIdentity,
  errorCode,
  readPrivateText,
  writePrivateTextAtomic,
} from "../../adapters/fs/durable-io.ts";
import { windowsPrivateFiles } from "../../adapters/process/windows-acl.ts";
import { ensurePrivateDirectory } from "../../adapters/store-sqlite/file-ops.ts";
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

export async function withAgentConfigLock<T>(
  deviceRoot: string,
  run: () => Promise<T> | T,
): Promise<T> {
  secureDeviceRoot(deviceRoot);
  const lock = lockDirectory(join(deviceRoot, LOCK_DIR));
  try {
    return await run();
  } finally {
    lock.release();
  }
}
