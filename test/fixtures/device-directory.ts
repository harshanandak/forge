import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  PrivateFileGuard,
  DeviceDirectory,
} from "../../src/adapters/store-sqlite/private-files.ts";

export function withDirectory(
  body: (work: string) => void | Promise<void>,
): () => Promise<void> {
  return async () => {
    const work = mkdtempSync(
      join(realpathSync(tmpdir()), "forge-device-directory-"),
    );
    try {
      await body(work);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  };
}

export function directoryGuard(
  inspect: (path: string) => Partial<DeviceDirectory>,
): PrivateFileGuard {
  return {
    directory() {},
    file() {},
    inspectDeviceDirectory: (path) => ({
      realPath: path,
      safe: () => true,
      close() {},
      ...inspect(path),
    }),
  };
}
