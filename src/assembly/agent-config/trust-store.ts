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
  parseTrustRecord,
  type DeviceTrustRecord,
} from "../../blocks/agent-config/trust.ts";
import { refuse } from "../../core/trust/index.ts";

const TRUST_FILE = "agent-config-trust.json";
const LOCK_DIR = "agent-config.lock";
const MAX_TRUST_BYTES = 65_536;

const windowsGuard = (verifyOnly: boolean) =>
  privateFileGuard(windowsPrivateFiles(), {
    requireOwner: "device",
    verifyOnly,
  });

function verifyWindowsTrust(deviceRoot: string, trustPath: string) {
  const held = entryIdentity(trustPath);
  if (held === undefined) return undefined;
  const guard = windowsGuard(true);
  guard.directory(deviceRoot);
  guard.file(trustPath);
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

export function readDeviceTrust(
  deviceRoot: string,
): DeviceTrustRecord | undefined {
  const trustPath = join(deviceRoot, TRUST_FILE);
  let text: string;
  try {
    const held =
      process.platform === "win32"
        ? verifyWindowsTrust(deviceRoot, trustPath)
        : undefined;
    if (process.platform === "win32" && held === undefined) return undefined;
    text = readPrivateText(deviceRoot, trustPath, MAX_TRUST_BYTES, held);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    refuse(
      "ACCOUNT_INTEGRITY",
      "Device agent-config trust record failed integrity checks.",
    );
  }
  return (
    parseTrustRecord(text) ??
    refuse("ACCOUNT_INTEGRITY", "Device agent-config trust record is corrupt.")
  );
}

export function writeDeviceTrust(
  deviceRoot: string,
  record: DeviceTrustRecord,
): void {
  secureDeviceRoot(deviceRoot);
  const trustPath = join(deviceRoot, TRUST_FILE);
  writePrivateTextAtomic(trustPath, `${JSON.stringify(record, null, 2)}\n`);
  if (process.platform !== "win32") return;
  try {
    windowsGuard(true).file(trustPath);
  } catch {
    refuse(
      "ACCOUNT_INTEGRITY",
      "Device agent-config trust record failed integrity checks.",
    );
  }
}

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
