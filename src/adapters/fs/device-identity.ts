import { type PrivateLocation, privateRoot } from "./private-location.ts";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  realpathSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { hostname } from "node:os";
import type { DeviceIdentity } from "../../ports/device-identity.ts";
import {
  createPrivateDirectory,
  createPrivateEmptyFile,
  createPrivateFile,
  publishExclusiveVisible,
  removeDurable,
  replaceDurable,
  sameFile,
  writeAllSync,
} from "./durable-io.ts";

function code(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error
    ? error.code
    : undefined;
}

function privateDirectory(path: string): void {
  try {
    if (!lstatSync(path).isDirectory())
      throw new Error("Device root must be a directory");
  } catch (error) {
    if (code(error) !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    privateDirectory(parent);
    try {
      createPrivateDirectory(path);
    } catch (error) {
      if (code(error) !== "EEXIST" || !lstatSync(path).isDirectory())
        throw error;
    }
  }
}

function identity(value: string): string {
  const id = value.trim();
  if (!id || id.length > 256 || /[\s/\\]/.test(id))
    throw new Error("Invalid device identity");
  return id;
}

/** Publish a fully synced private file exclusively; competing creators read the winner. */
export function nodeDeviceIdentity(
  root: string,
  publish: (from: string, to: string) => void = publishExclusiveVisible,
): DeviceIdentity {
  const target = join(root, "device-id");
  function read(): string | undefined {
    try {
      const info = lstatSync(target);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 257)
        throw new Error("Invalid device identity file");
      return identity(readFileSync(target, "utf8"));
    } catch (error) {
      if (code(error) === "ENOENT") return undefined;
      throw new Error(
        "Cannot read the persisted device identity; repair device-id or set FORGE_DEVICE_ID.",
        { cause: error },
      );
    }
  }
  return {
    read,
    acquire() {
      const current = read();
      if (current !== undefined) return current;
      let temporary: string | undefined;
      let stored: string | undefined;
      let failure: Error | undefined;
      try {
        privateDirectory(root);
        temporary = join(root, `.device-id-${randomUUID()}.tmp`);
        const fd = createPrivateFile(temporary, false);
        try {
          const host =
            hostname()
              .toLowerCase()
              .replace(/[^a-z0-9-]/g, "-")
              .replace(/^-+|-+$/g, "")
              .slice(0, 219) || "device";
          writeFileSync(fd, `${host}-${randomUUID()}\n`);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        try {
          publish(temporary, target);
        } catch (error) {
          if (code(error) !== "EEXIST") throw error;
        }
        stored = read();
        if (stored === undefined)
          throw new Error("Missing device identity after publication");
      } catch (error) {
        failure = new Error(
          "Cannot create or read the persisted device identity; repair device-id or set FORGE_DEVICE_ID before claiming.",
          { cause: error },
        );
      }
      if (temporary !== undefined) {
        try {
          removeDurable(temporary);
        } catch (error) {
          if (code(error) !== "ENOENT")
            failure ??= new Error(
              "Cannot finish persisting device identity; repair device-id or set FORGE_DEVICE_ID before claiming.",
              { cause: error },
            );
        }
      }
      if (failure !== undefined) throw failure;
      if (stored === undefined)
        throw new Error(
          "Persisted device identity is unavailable; set FORGE_DEVICE_ID.",
        );
      return stored;
    },
  };
}

import type { DeviceFiles } from "../../ports/device-files.ts";
import { lockDirectory } from "./clone-files.ts";
import { ForgeFailure } from "../../contract/failure.ts";
const refuse = (): never => {
  throw new ForgeFailure({
    code: "ACCOUNT_INTEGRITY",
    message: "Private device files or executable pin failed integrity checks",
    retry: "never",
  });
};
/** The private folder under ~/.forge: account files, or the cloud credential file. */
const AUDIT_FILE = "audit.jsonl";
const DEVICE_FILE_LIMIT = 1048576;
const SCAN_CHUNK_BYTES = 64 * 1024;
function isPlainObjectJson(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return (
      value !== null &&
      typeof value === "object" &&
      Object.getPrototypeOf(value) === Object.prototype
    );
  } catch {
    return false;
  }
}
export type DeviceFilesDirectory =
  "accounts" | "cloud" | "device-access" | "mesh";
export interface DeviceFileChecks {
  parent(path: string, childExists: boolean): string | undefined;
  directory(path: string, created?: boolean): void;
  file(path: string): void;
}
export function homeMachineFile(
  deviceRoot: string,
  security: DeviceFileChecks | undefined,
): {
  read(): string | undefined;
  write(text: string): void;
  lockPath(): string;
} {
  const files = createDeviceFiles({ deviceRoot }, security, "device-access");
  const file = "home.json";
  return {
    read: () => files.read(file),
    write: (text) => files.write(file, text),
    lockPath() {
      const name = "home.lock.sqlite";
      const path = join(deviceRoot, "device-access", name);
      if (files.read(name) === undefined) {
        files.scratch().remove();
        try {
          createPrivateEmptyFile(path);
        } catch (error) {
          if (code(error) !== "EEXIST") refuse();
        }
        if (files.read(name) === undefined) refuse();
      }
      return path;
    },
  };
}
export function createDeviceFiles(
  home: PrivateLocation,
  security?: DeviceFileChecks,
  folder: DeviceFilesDirectory = "accounts",
  processStartTime?: (pid: number) => string | undefined,
  repairSettings?: (path: string) => void,
): DeviceFiles {
  const parent = privateRoot(home),
    root = join(parent, folder);
  const strict = folder !== "accounts";
  const permissions = (): never => {
    throw new ForgeFailure({
      code: "ACCOUNT_INTEGRITY",
      message: `Files in the ${folder} folder inside Forge's private folder belong to the wrong user or are open to others.`,
      repair:
        "On Linux and macOS, set the current user as owner and use 0700 for folders and 0600 for files. On Windows, allow access for the current user only.",
      retry: "never",
    });
  };
  const checkParent = (checks: DeviceFileChecks) => {
    let reason: string | undefined;
    try {
      reason = checks.parent(parent, present(root));
    } catch {
      reason = "Forge cannot verify the folder permissions";
    }
    if (reason === undefined) return;
    throw new ForgeFailure({
      code: "ACCOUNT_INTEGRITY",
      message: `Forge's device folder, which holds its private ${folder} folder, is not safe to use. ${reason}.`,
      repair:
        "Forge did not change the device folder. Check it with icacls <folder>, let only you, Administrators and SYSTEM own or change it, then retry. Other accounts may keep read-only access.",
      retry: "never",
    });
  };
  const foreign = (st: { readonly uid: number | bigint }) =>
    typeof process.getuid === "function" && Number(st.uid) !== process.getuid();
  /** A native security failure is an integrity refusal, not an ordinary error that could name a path. */
  const secure = (check: () => void) => {
    try {
      check();
    } catch {
      permissions();
    }
  };
  // Temp roots are often symlinks (/var on macOS): compare real paths.
  const canonicalBase = (base: string) => {
    try {
      return realpathSync(base);
    } catch {
      return resolve(base);
    }
  };
  const inside = (base: string, path: string) => {
    const r = relative(base, path);
    return (
      r === "" || (!r.startsWith(".." + sep) && r !== ".." && !isAbsolute(r))
    );
  };
  function directory(path: string, create: boolean, owned: boolean) {
    let created = false;
    if (!present(path)) {
      if (!create) return false;
      if (
        path === parent &&
        typeof home !== "string" &&
        !present(dirname(path))
      )
        privateDirectory(dirname(path));
      try {
        createPrivateDirectory(path);
        created = true;
      } catch (error) {
        if (code(error) !== "EEXIST") throw error;
      }
    }
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isDirectory()) refuse();
    if (
      folder === "device-access" &&
      !owned &&
      !security &&
      (foreign(st) || (st.mode & 0o022) !== 0)
    )
      refuse();
    if (
      folder === "mesh" &&
      !owned &&
      !security &&
      (foreign(st) || (st.mode & 0o022) !== 0)
    )
      permissions();
    if (owned || (created && (security || folder === "mesh"))) {
      if (foreign(st)) permissions();
      if (security) secure(() => security.directory(path, created));
      else if ((st.mode & 0o077) !== 0) permissions();
    }
    return true;
  }
  function ready(create: boolean) {
    if (!directory(parent, create, false)) return false;
    if (!create && !present(root)) return false;
    if (security) checkParent(security);
    return directory(root, create, true);
  }
  /** A plain, single-link, owned, private file; the one check every read and replace shares. */
  const repairing = (path: string) =>
    folder === "cloud" &&
    repairSettings &&
    path === join(root, "settings.json");
  function checkFile(
    path: string,
    maxBytes: number | null = DEVICE_FILE_LIMIT,
  ) {
    const st = lstatSync(path, { bigint: true });
    if (
      !st.isFile() ||
      st.isSymbolicLink() ||
      st.nlink !== 1n ||
      (maxBytes !== null && st.size > BigInt(maxBytes))
    )
      refuse();
    if (foreign(st)) permissions();
    if (repairing(path)) secure(() => repairSettings!(path));
    else if (security) secure(() => security.file(path));
    else if ((Number(st.mode) & 0o077) !== 0) permissions();
    return st;
  }
  function openVerified(
    path: string,
    flags: number,
    maxBytes: number | null,
  ): { fd: number; size: number } {
    const before = checkFile(path, maxBytes);
    const fd = openSync(
      path,
      flags | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (
        !opened.isFile() ||
        opened.nlink !== 1n ||
        !sameFile(before, opened) ||
        (maxBytes !== null && opened.size > BigInt(maxBytes))
      )
        refuse();
      if (
        foreign(opened) ||
        (!security && !repairing(path) && (Number(opened.mode) & 0o077) !== 0)
      )
        permissions();
      return { fd, size: Number(opened.size) };
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }
  function readVerified(path: string): string {
    const { fd } = openVerified(path, constants.O_RDONLY, DEVICE_FILE_LIMIT);
    try {
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  }
  function findLastNewline(fd: number, size: number): number {
    const chunk = Buffer.alloc(SCAN_CHUNK_BYTES);
    let end = size;
    while (end > 0) {
      const start = Math.max(0, end - chunk.length);
      const count = readSync(fd, chunk, 0, end - start, start);
      if (count <= 0) refuse();
      const index = chunk.subarray(0, count).lastIndexOf(0x0a);
      if (index >= 0) return start + index + 1;
      end = start;
    }
    return 0;
  }
  function repairAuditTail(
    fd: number,
    size: number,
  ): { offset: number; prefix: string } {
    if (size === 0) return { offset: 0, prefix: "" };
    const last = Buffer.alloc(1);
    if (readSync(fd, last, 0, 1, size - 1) !== 1) refuse();
    if (last[0] === 0x0a) return { offset: size, prefix: "" };
    const start = findLastNewline(fd, size);
    const tailBytes = size - start;
    if (tailBytes > DEVICE_FILE_LIMIT) refuse();
    const tail = Buffer.alloc(tailBytes);
    let filled = 0;
    while (filled < tailBytes) {
      const count = readSync(
        fd,
        tail,
        filled,
        tailBytes - filled,
        start + filled,
      );
      if (count <= 0) refuse();
      filled += count;
    }
    if (isPlainObjectJson(tail.toString("utf8")))
      return { offset: size, prefix: "\n" };
    ftruncateSync(fd, start);
    return { offset: start, prefix: "" };
  }
  /** Cloud files: any filesystem failure is an integrity refusal, never an error that could name a path. */
  const guarded = <T>(run: () => T): T => {
    if (!strict) return run();
    try {
      return run();
    } catch (error) {
      if (error instanceof ForgeFailure) throw error;
      return refuse();
    }
  };
  const present = (path: string) => {
    try {
      lstatSync(path);
      return true;
    } catch (error) {
      if (code(error) === "ENOENT") return false;
      throw error;
    }
  };
  function target(name: string) {
    if (!/^[a-z][a-z.-]*$/.test(name)) refuse();
    return join(root, name);
  }
  return {
    read(name) {
      return guarded(() => {
        if (!ready(false)) return undefined;
        const path = target(name);
        if (!present(path)) return undefined;
        return readVerified(path);
      });
    },
    write(name, text) {
      return guarded(() => {
        ready(true);
        const path = target(name);
        // The replace can fail after the rename (the directory sync), so a caller that needs the old
        // document back compares what is on disk; it never assumes a failed write changed nothing.
        if (present(path)) checkFile(path);
        const temporary = `${path}.${randomUUID()}.new`;
        const fd = createPrivateFile(temporary, false);
        try {
          try {
            writeFileSync(fd, text);
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
          if (readVerified(temporary) !== text) refuse();
          replaceDurable(temporary, path);
        } catch (error) {
          try {
            removeDurable(temporary);
          } catch {
            // Already published or gone; the original failure is the one to report.
          }
          throw error;
        }
      });
    },
    remove(name) {
      return guarded(() => {
        if (!ready(false)) return;
        const path = target(name);
        if (!present(path)) return;
        if (folder === "device-access") return removeDurable(path);
        checkFile(
          path,
          !strict && name === AUDIT_FILE ? null : DEVICE_FILE_LIMIT,
        );
        removeDurable(path);
      });
    },
    scanAudit(visit) {
      if (strict) refuse();
      if (!ready(false)) return;
      const path = target(AUDIT_FILE);
      if (!present(path)) return;
      const { fd, size } = openVerified(path, constants.O_RDONLY, null);
      try {
        const chunk = Buffer.alloc(SCAN_CHUNK_BYTES);
        let pending = Buffer.alloc(0);
        let position = 0;
        while (position < size) {
          const count = readSync(
            fd,
            chunk,
            0,
            Math.min(chunk.length, size - position),
            position,
          );
          if (count <= 0) refuse();
          position += count;
          let start = 0;
          while (start < count) {
            const nl = chunk.subarray(0, count).indexOf(0x0a, start);
            const end = nl < 0 ? count : nl;
            const part = chunk.subarray(start, end);
            if (pending.length + part.length > DEVICE_FILE_LIMIT) refuse();
            if (nl < 0) {
              pending = pending.length
                ? Buffer.concat([pending, part])
                : Buffer.from(part);
              break;
            }
            const line = pending.length ? Buffer.concat([pending, part]) : part;
            pending = Buffer.alloc(0);
            if (line.length > 0) visit(line.toString("utf8"), true);
            start = nl + 1;
          }
        }
        if (pending.length > 0) visit(pending.toString("utf8"), false);
      } finally {
        closeSync(fd);
      }
    },
    appendAudit(line) {
      if (
        strict ||
        /[\r\n]/.test(line) ||
        Buffer.byteLength(line, "utf8") + 1 > DEVICE_FILE_LIMIT
      )
        refuse();
      ready(true);
      const path = target(AUDIT_FILE);
      if (!present(path)) {
        try {
          createPrivateEmptyFile(path);
        } catch (error) {
          if (code(error) !== "EEXIST") throw error;
        }
      }
      const { fd, size } = openVerified(path, constants.O_RDWR, null);
      try {
        const { offset, prefix } = repairAuditTail(fd, size);
        const payload = Buffer.from(`${prefix}${line}\n`);
        writeAllSync(fd, payload, (targetFd, buffer, written, length) =>
          writeSync(targetFd, buffer, written, length, offset + written),
        );
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    },
    lock() {
      if (!strict) {
        ready(true);
        return lockDirectory(join(root, "lock"), processStartTime);
      }
      // A held lock stays INPUT_CONFLICT; any other failure to take or free it is an integrity refusal.
      const held = guarded(() => {
        ready(true);
        return lockDirectory(join(root, "lock"), processStartTime);
      });
      return { release: () => guarded(() => held.release()) };
    },
    scratch() {
      ready(true);
      const base = join(root, "scratch");
      directory(base, true, true);
      const path = join(base, randomUUID());
      directory(path, true, true);
      return {
        path,
        remove() {
          rmSync(path, { recursive: true, force: true });
        },
      };
    },
    pin(path, forbidden) {
      if (!isAbsolute(path)) refuse();
      const canonical = realpathSync(path);
      if (
        inside(resolve(root), canonical) ||
        forbidden.some(
          (base) => base && inside(canonicalBase(base), canonical),
        ) ||
        /[\\/]node_modules[\\/]\.bin(?:[\\/]|$)/i.test(canonical)
      )
        refuse();
      for (
        let dir = dirname(canonical);
        dirname(dir) !== dir;
        dir = dirname(dir)
      )
        if (existsSync(join(dir, ".git"))) refuse();
      const st = lstatSync(canonical);
      if (!st.isFile() || st.isSymbolicLink()) refuse();
      return { path: canonical, size: st.size, mtimeMs: st.mtimeMs };
    },
  };
}

function resolvedOrPlanned(path: string): string {
  try {
    lstatSync(path);
  } catch (error) {
    if (code(error) !== "ENOENT" || dirname(path) === path) throw error;
    return join(resolvedOrPlanned(dirname(path)), basename(path));
  }
  return realpathSync(path);
}
export function protectedFolders(paths: readonly string[]): string[] {
  try {
    return paths
      .map((path) => resolve(path))
      .flatMap((path) => [path, resolvedOrPlanned(path)]);
  } catch {
    return refuse();
  }
}
