import { fileURLToPath } from "node:url";
import { probeExecutable } from "../adapters/process/probe.ts";
import { rawStoreReply } from "../adapters/store-sqlite/file-ops.ts";
import { readStoreCopy as readCopy } from "../adapters/store-sqlite/index.ts";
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
  return probeExecutable(
    process.execPath,
    [fileURLToPath(script), ...paths],
    rawCopyTimeoutMs,
  );
}

const readRawHere = (path: string, copy?: string) => ({
  status: 0,
  stdout: rawStoreReply(path, copy),
});

export function readStoreCopy<T>(
  file: string,
  read: (db: SqlDatabase) => T,
): Promise<T> {
  return process.platform === "win32"
    ? readCopy(file, read, readRawHere, defaultGuard)
    : readCopy(file, read, runRawCopy);
}
