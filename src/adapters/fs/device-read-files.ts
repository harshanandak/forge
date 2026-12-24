import { plainChildName } from "../../blocks/device/paths.ts";
import type {
  DeviceChild,
  OpenDeviceFolder,
  OpenedFolderEvidence,
  ReadOnlyDeviceFiles,
} from "../../ports/device-files.ts";
import { linuxDeviceFs, linuxLocalFilesystems } from "./durable-io.ts";

export const MAX_DEVICE_LIST_ENTRIES: number = 10_000;
export const MAX_DEVICE_READ_BYTES: number = 16 * 1024 * 1024;
const MAX_EXAMINE_ENTRIES = 10_000;
const READ_CHUNK_BYTES = 64 * 1024;

const DENIED = { ok: false, reason: "denied" } as const;
const UNSUPPORTED = {
  supported: false,
  reason: "unsupported_system",
} as const;

export interface LinuxDeviceFilesDeps {
  readonly platform?: string;
  readonly procAvailable?: () => boolean;
  readonly readMountId?: (fd: number) => string | undefined;
}

function defaultProcAvailable(): boolean {
  try {
    linuxDeviceFs.readdir("/proc/self/fd");
    linuxDeviceFs.readlink("/proc/self/fd/0");
    return true;
  } catch {
    return false;
  }
}

function defaultReadMountId(fd: number): string | undefined {
  try {
    const info = linuxDeviceFs.readUtf8(`/proc/self/fdinfo/${fd}`);
    const match = /^mnt_id:\s*(\d+)\s*$/m.exec(info);
    return match?.[1];
  } catch {
    return undefined;
  }
}

function safeClose(fd: number): void {
  try {
    linuxDeviceFs.close(fd);
  } catch {
    return;
  }
}

function validLimit(value: unknown, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= max
  );
}

function splitAbsolutePath(path: unknown): string[] | undefined {
  if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0"))
    return undefined;
  const parts = path === "/" ? [] : path.slice(1).split("/");
  if (parts.some((part) => !part || part === "." || part === ".."))
    return undefined;
  return parts;
}

function openFolderChain(parts: readonly string[]): number | undefined {
  let current: number | undefined;
  try {
    current = linuxDeviceFs.openDir("/");
    for (const part of parts) {
      const next = linuxDeviceFs.openDir(`/proc/self/fd/${current}/${part}`);
      const previous = current;
      current = next;
      safeClose(previous);
    }
    return current;
  } catch {
    if (current !== undefined) safeClose(current);
    return undefined;
  }
}

function codeUnitOrder(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function appendBytes(
  chunks: readonly Buffer[],
  total: number,
  maxBytes: number,
): Uint8Array {
  const limit = Math.min(total, maxBytes);
  const out = new Uint8Array(limit);
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= limit) break;
    const take = Math.min(chunk.length, limit - offset);
    out.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  return out;
}

function yieldTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function createLinuxDeviceFiles(
  deps: LinuxDeviceFilesDeps = {},
): ReadOnlyDeviceFiles {
  const platform = deps.platform ?? process.platform;
  const procAvailable = deps.procAvailable ?? defaultProcAvailable;
  const readMountId = deps.readMountId ?? defaultReadMountId;
  if (platform !== "linux" || !procAvailable()) return UNSUPPORTED;

  return {
    supported: true,
    openChosenFolder(
      chosenPath: string,
      eligibleAfterOpen: (handleEvidence: OpenedFolderEvidence) => boolean,
    ) {
      const parts = splitAbsolutePath(chosenPath);
      if (!parts) return Promise.resolve(DENIED);
      const dirFd = openFolderChain(parts);
      if (dirFd === undefined) return Promise.resolve(DENIED);

      let folderMountId: string | undefined;
      try {
        const fdPath = `/proc/self/fd/${dirFd}`;
        const resolvedPath = linuxDeviceFs.readlink(fdPath);
        const filesystem = linuxLocalFilesystems.has(
          linuxDeviceFs.statfsType(fdPath),
        )
          ? "local"
          : "unknown";
        folderMountId = readMountId(dirFd);
        if (folderMountId === undefined) {
          safeClose(dirFd);
          return Promise.resolve(DENIED);
        }
        const allowed = eligibleAfterOpen({ resolvedPath, filesystem });
        if (allowed !== true) {
          safeClose(dirFd);
          return Promise.resolve(DENIED);
        }
      } catch {
        safeClose(dirFd);
        return Promise.resolve(DENIED);
      }

      const expectedMountId = folderMountId;
      let closed = false;
      let inFlight = 0;
      let closePromise: Promise<void> | undefined;
      const waiters: (() => void)[] = [];

      const begin = (): boolean => {
        if (closed) return false;
        inFlight += 1;
        return true;
      };

      const end = (): void => {
        inFlight -= 1;
        if (closed && inFlight === 0) {
          while (waiters.length > 0) waiters.pop()?.();
        }
      };

      const openPlainChild = (name: string): number | undefined => {
        if (closed || !plainChildName(name)) return undefined;
        let childFd: number | undefined;
        try {
          childFd = linuxDeviceFs.openChild(`/proc/self/fd/${dirFd}/${name}`);
          const stat = linuxDeviceFs.fstat(childFd);
          if (!stat.isFile() || stat.nlink !== 1n) {
            safeClose(childFd);
            return undefined;
          }
          const mountId = readMountId(childFd);
          if (mountId === undefined || mountId !== expectedMountId) {
            safeClose(childFd);
            return undefined;
          }
          return childFd;
        } catch {
          if (childFd !== undefined) safeClose(childFd);
          return undefined;
        }
      };

      const folder: OpenDeviceFolder = {
        list(maxEntries) {
          if (!begin()) return Promise.resolve(DENIED);
          try {
            if (!validLimit(maxEntries, MAX_DEVICE_LIST_ENTRIES))
              return Promise.resolve(DENIED);
            const candidates: string[] = [];
            let examined = 0;
            let examinedTruncated = false;
            let dir: ReturnType<typeof linuxDeviceFs.opendir> | undefined;
            try {
              dir = linuxDeviceFs.opendir(`/proc/self/fd/${dirFd}`);
              for (;;) {
                const entry = dir.readSync();
                if (entry === null) break;
                if (examined >= MAX_EXAMINE_ENTRIES) {
                  examinedTruncated = true;
                  break;
                }
                examined += 1;
                if (plainChildName(entry.name)) candidates.push(entry.name);
              }
            } catch {
              return Promise.resolve(DENIED);
            } finally {
              try {
                dir?.closeSync();
              } catch {
                dir = undefined;
              }
            }
            candidates.sort(codeUnitOrder);
            const value: DeviceChild<"file">[] = [];
            let truncated = examinedTruncated;
            for (const name of candidates) {
              if (closed) return Promise.resolve(DENIED);
              const childFd = openPlainChild(name);
              if (childFd === undefined) continue;
              safeClose(childFd);
              if (value.length >= maxEntries) {
                truncated = true;
                break;
              }
              value.push({ name, value: "file" });
            }
            return Promise.resolve({ ok: true, value, truncated });
          } finally {
            end();
          }
        },
        async read(name, maxBytes) {
          if (!begin()) return DENIED;
          let childFd: number | undefined;
          try {
            if (!validLimit(maxBytes, MAX_DEVICE_READ_BYTES)) return DENIED;
            childFd = openPlainChild(name);
            if (childFd === undefined) return DENIED;
            const target = maxBytes + 1;
            const chunks: Buffer[] = [];
            let total = 0;
            while (total < target) {
              if (closed) return DENIED;
              const size = Math.min(READ_CHUNK_BYTES, target - total);
              const buffer = Buffer.allocUnsafe(size);
              const count = linuxDeviceFs.readChunk(childFd, buffer, size);
              if (count === 0) break;
              chunks.push(count === size ? buffer : buffer.subarray(0, count));
              total += count;
              if (total < target) await yieldTurn();
            }
            if (closed) return DENIED;
            return {
              ok: true,
              value: { name, value: appendBytes(chunks, total, maxBytes) },
              truncated: total > maxBytes,
            };
          } catch {
            return DENIED;
          } finally {
            if (childFd !== undefined) safeClose(childFd);
            end();
          }
        },
        close() {
          if (closePromise) return closePromise;
          closed = true;
          closePromise = (async () => {
            if (inFlight > 0) {
              await new Promise<void>((resolve) => {
                waiters.push(resolve);
              });
            }
            safeClose(dirFd);
          })();
          return closePromise;
        },
      };

      return Promise.resolve({ ok: true, folder });
    },
  };
}

export function linuxDeviceFiles(): ReadOnlyDeviceFiles {
  return createLinuxDeviceFiles();
}
