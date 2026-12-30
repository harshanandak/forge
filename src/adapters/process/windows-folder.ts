import { toNamespacedPath } from "node:path";
import {
  PrivateFilesUnavailable,
  type PrivateFiles,
} from "../../ports/private-files.ts";

export interface WindowsDirectoryApi {
  junction?: boolean;
  open(path: string): unknown;
  information(handle: unknown, bytes: Buffer): unknown;
  finalPath(handle: unknown, bytes: Buffer): unknown;
  security(handle: unknown): { owner: string; descriptor: string };
  close(handle: unknown): void;
}

export function inspectWindowsDirectory(
  path: string,
  api: WindowsDirectoryApi,
): ReturnType<NonNullable<PrivateFiles["inspectDirectory"]>> {
  let handle: unknown = -1;
  try {
    handle = api.open(toNamespacedPath(path));
    if (handle === -1 || handle === -1n)
      throw new Error("Directory open unavailable");
    const attributes = Buffer.alloc(52);
    if (
      !api.information(handle, attributes) ||
      (attributes.readUInt32LE() & 0x410) !== (api.junction ? 0x410 : 0x10)
    )
      throw new Error("Directory identity unavailable");
    const name = Buffer.alloc(65536);
    const length = api.finalPath(handle, name);
    if (typeof length !== "number" || length <= 0 || length >= name.length / 2)
      throw new Error("Directory location unavailable");
    const security = api.security(handle);
    return {
      dev: BigInt(attributes.readUInt32LE(28)),
      ino:
        (BigInt(attributes.readUInt32LE(44)) << 32n) |
        BigInt(attributes.readUInt32LE(48)),
      ...security,
      realPath: name.toString("utf16le", 0, length * 2),
      close: () => {
        try {
          api.close(handle);
        } catch (cause) {
          throw new PrivateFilesUnavailable(cause);
        }
      },
    };
  } catch (cause) {
    let cleanupFailure: unknown;
    if (handle !== -1 && handle !== -1n) {
      try {
        api.close(handle);
      } catch (error) {
        cleanupFailure = error;
      }
    }
    throw new PrivateFilesUnavailable(cause, cleanupFailure);
  }
}
