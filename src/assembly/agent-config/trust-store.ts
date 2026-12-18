import { join } from "node:path";
import { lockDirectory } from "../../adapters/fs/clone-files.ts";
import {
  errorCode,
  readPrivateText,
  writePrivateTextAtomic,
} from "../../adapters/fs/durable-io.ts";
import { ensurePrivateDirectory } from "../../adapters/store-sqlite/file-ops.ts";
import {
  parseTrustRecord,
  type DeviceTrustRecord,
} from "../../blocks/agent-config/trust.ts";
import { refuse } from "../../core/trust/index.ts";

const TRUST_FILE = "agent-config-trust.json";
const LOCK_DIR = "agent-config.lock";
const MAX_TRUST_BYTES = 65_536;

export function readDeviceTrust(
  deviceRoot: string,
): DeviceTrustRecord | undefined {
  let text: string;
  try {
    text = readPrivateText(
      deviceRoot,
      join(deviceRoot, TRUST_FILE),
      MAX_TRUST_BYTES,
    );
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
  ensurePrivateDirectory(deviceRoot);
  writePrivateTextAtomic(
    join(deviceRoot, TRUST_FILE),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

export async function withAgentConfigLock<T>(
  deviceRoot: string,
  run: () => Promise<T> | T,
): Promise<T> {
  ensurePrivateDirectory(deviceRoot);
  const lock = lockDirectory(join(deviceRoot, LOCK_DIR));
  try {
    return await run();
  } finally {
    lock.release();
  }
}
