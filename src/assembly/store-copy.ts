import { fileURLToPath } from "node:url";
import { probeExecutable } from "../adapters/process/probe.ts";
import { readStoreCopy as readCopy } from "../adapters/store-sqlite/index.ts";
import { phase } from "./phase-probe.ts";
import type { SqlDatabase } from "../ports/store.ts";
import { defaultGuard } from "./sqlite-guard.ts";

const rawCopyTimeoutMs = 120_000;

export function runRawCopy(
  ...paths: readonly string[]
): ReturnType<typeof probeExecutable> {
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const script = new URL(
    `../adapters/store-sqlite/raw-copy.${extension}`,
    import.meta.url,
  );
  return phase("read.helper", () =>
    probeExecutable(
      process.execPath,
      [fileURLToPath(script), ...paths],
      rawCopyTimeoutMs,
    ),
  );
}

export function readStoreCopy<T>(
  file: string,
  read: (db: SqlDatabase) => T,
): Promise<T> {
  return readCopy(
    file,
    read,
    runRawCopy,
    process.platform === "win32" ? defaultGuard : undefined,
  );
}
