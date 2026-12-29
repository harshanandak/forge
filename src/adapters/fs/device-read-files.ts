import { classify } from "../../core/classify/classify.ts";
import { plainChildName } from "../../blocks/device/paths.ts";
import type {
  DeviceChild,
  OpenDeviceFolder,
  OpenedFolderEvidence,
  ReadOnlyDeviceFiles,
} from "../../ports/device-files.ts";
import { linuxDeviceFs, linuxLocalFilesystems } from "./durable-io.ts";

export const MAX_DEVICE_LIST_ENTRIES: number = 1_000;
export const MAX_DEVICE_READ_BYTES: number = 64 * 1024;
const MAX_EXAMINE_ENTRIES = 20_000;
const PROBE_BYTES = MAX_DEVICE_READ_BYTES + 1;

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
    const fd = linuxDeviceFs.openDir("/");
    try {
      return (
        linuxDeviceFs.readlink(`/proc/self/fd/${fd}`) === "/" &&
        defaultReadMountId(fd) !== undefined
      );
    } finally {
      linuxDeviceFs.close(fd);
    }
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

function yieldTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function createLinuxDeviceFiles(
  deps: LinuxDeviceFilesDeps = {},
): ReadOnlyDeviceFiles {
  const platform = deps.platform ?? process.platform;
  const procAvailable = deps.procAvailable ?? defaultProcAvailable;
  const readMountId = deps.readMountId ?? defaultReadMountId;
  if (platform !== "linux" || !linuxDeviceFs.supported() || !procAvailable())
    return UNSUPPORTED;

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
        folderMountId = readMountId(dirFd);
        const { dev, ino, birthtimeNs } = linuxDeviceFs.fstat(dirFd);
        if (
          resolvedPath !== chosenPath ||
          !linuxLocalFilesystems.has(linuxDeviceFs.statfsType(fdPath)) ||
          linuxDeviceFs.fstat(dirFd).nlink === 0n ||
          folderMountId === undefined ||
          birthtimeNs === 0n ||
          eligibleAfterOpen({
            resolvedPath,
            filesystem: "local",
            identity: `${dev}:${ino}:${birthtimeNs}`,
          }) !== true
        ) {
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
      let finish: (() => void) | undefined;
      const end = () => {
        if (--inFlight === 0) finish?.();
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
        async list(maxEntries) {
          if (closed || !validLimit(maxEntries, MAX_DEVICE_LIST_ENTRIES))
            return DENIED;
          inFlight++;
          try {
            const dir = linuxDeviceFs.opendir(`/proc/self/fd/${dirFd}`);
            const names: string[] = [];
            let truncated = false;
            try {
              for (let i = 0; ; i++) {
                if (i && i % 64 === 0) await yieldTurn();
                if (closed) return DENIED;
                const entry = dir.readSync();
                if (!entry) break;
                if (i === MAX_EXAMINE_ENTRIES) {
                  truncated = true;
                  break;
                }
                if (
                  entry.isDirectory() ||
                  entry.isSymbolicLink() ||
                  entry.isFIFO() ||
                  entry.isSocket() ||
                  entry.isBlockDevice() ||
                  entry.isCharacterDevice()
                )
                  continue;
                if (plainChildName(entry.name)) names.push(entry.name);
              }
            } finally {
              dir.closeSync();
            }
            const value: DeviceChild<"file">[] = [];
            let checked = 0;
            for (const name of names.sort()) {
              if (++checked % 64 === 0) await yieldTurn();
              if (closed) return DENIED;
              const fd = openPlainChild(name);
              if (fd === undefined) continue;
              linuxDeviceFs.close(fd);
              if (value.length === maxEntries) {
                truncated = true;
                break;
              }
              value.push({ name, value: "file" });
            }
            return { ok: true, value, truncated };
          } catch {
            return DENIED;
          } finally {
            end();
          }
        },
        async read(name, maxBytes) {
          if (closed) return DENIED;
          inFlight++;
          let childFd: number | undefined;
          try {
            if (!validLimit(maxBytes, MAX_DEVICE_READ_BYTES)) return DENIED;
            childFd = openPlainChild(name);
            if (childFd === undefined) return DENIED;
            const buffer = Buffer.alloc(PROBE_BYTES);
            let total = 0;
            while (total < PROBE_BYTES) {
              const count = linuxDeviceFs.readChunk(
                childFd,
                buffer.subarray(total),
                PROBE_BYTES - total,
              );
              if (!count) break;
              total += count;
              await yieldTurn();
              if (closed) return DENIED;
            }
            const bytes = buffer.subarray(0, total);
            if (total > MAX_DEVICE_READ_BYTES || bytes.includes(0))
              return DENIED;
            const text = new TextDecoder("utf-8", { fatal: true }).decode(
              bytes,
            );
            if (classify(text).findings.length) return DENIED;
            return {
              ok: true,
              value: {
                name,
                value: new Uint8Array(bytes.subarray(0, maxBytes)),
              },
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
                finish = resolve;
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
