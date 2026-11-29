import {
  spawnSync,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from "node:child_process";
import { lstatSync, realpathSync, type BigIntStats } from "node:fs";
import {
  chmod,
  mkdir,
  open,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { dirname, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProtectPath } from "../contract/runtime.ts";

type Kind = "dir" | "file";
type Operation =
  "verify" | "create-dir" | "create-file" | "harden-file" | "verify-chain";

export interface PathProtection {
  readonly protectPath: ProtectPath;
  protectDirectoryChain(this: void, path: string): boolean;
  createPrivateWindowsFile(this: void, path: string): boolean;
  createPrivateDirectory(this: void, path: string): Promise<boolean>;
  createPrivateFile(this: void, path: string): Promise<FileHandle | null>;
}

export interface ProtectionDeps {
  readonly platform: NodeJS.Platform;
  readonly lstat: (path: string) => BigIntStats;
  readonly statFile: (file: FileHandle) => Promise<BigIntStats>;
  readonly geteuid: () => number | undefined;
  readonly now: () => number;
  readonly helper: string;
  readonly execute: (
    executable: string,
    args: readonly string[],
    options: SpawnSyncOptionsWithStringEncoding,
  ) => Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr" | "error">;
}

export class UnverifiedDirectoryCreation extends Error {
  constructor(cause?: unknown) {
    super("Created directory could not be verified", { cause });
  }
}

const budget = 5_000;
const mode = { dir: 0o700, file: 0o600 };

export function sameObject(left: BigIntStats, right: BigIntStats): boolean {
  return left.ino !== 0n && left.dev === right.dev && left.ino === right.ino;
}

function correctKind(stat: BigIntStats, kind: Kind): boolean {
  if (stat.isSymbolicLink()) return false;
  return kind === "dir"
    ? stat.isDirectory()
    : stat.isFile() && stat.nlink === 1n;
}

export function createPathProtection(
  deps: Partial<ProtectionDeps> = {},
): PathProtection {
  const {
    platform = process.platform,
    lstat = (path: string) => lstatSync(path, { bigint: true }),
    statFile = (file: FileHandle) => file.stat({ bigint: true }),
    geteuid = () => process.geteuid?.(),
    now = Date.now,
    helper = fileURLToPath(
      new URL("../../bin/windows-security-helper.mjs", import.meta.url),
    ),
    execute = spawnSync,
  } = deps;
  const windows = platform === "win32";
  const mac = platform === "darwin";

  function run(
    executable: string,
    args: readonly string[],
    end: number,
    input = "",
    env = process.env,
  ) {
    const timeout = end - now();
    if (timeout <= 0) return undefined;
    const result = execute(executable, args, {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      maxBuffer: 32_768,
      timeout,
      input,
      env,
    });
    const ok =
      result.status === 0 && result.error === undefined && result.stderr === "";
    return ok ? result.stdout : undefined;
  }

  function win(
    path: string,
    kind: Kind,
    operation: Operation,
    end: number,
  ): boolean {
    const system = process.env.SystemRoot ?? "";
    if (process.platform === "win32" && !win32.isAbsolute(system)) return false;
    const input = Buffer.from(
      JSON.stringify({ path, kind, operation, end }),
    ).toString("base64");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(node|bun)_options$/i.test(key),
      ),
    );
    const marker = run(process.execPath, [helper], end, input, env)?.trim();
    if (operation === "create-dir" && marker === "published_unverified")
      throw new UnverifiedDirectoryCreation();
    return marker === "private";
  }

  function safeMacAcl(
    path: string,
    kind: Kind,
    end: number,
    chainOwner?: number,
  ): boolean {
    const output = run("/bin/ls", ["-lde", path], end)?.trimEnd();
    if (output === undefined || /\r/.test(output) || /[\r\n]/.test(path))
      return false;
    const [header = "", ...entries] = output.split("\n");
    const fields = /^([d-])[rwxstST-]{9}([+@]?)\s+\d+\s/.exec(header);
    if (!fields || fields[1] !== (kind === "dir" ? "d" : "-")) return false;
    if (fields[2] === "+" && entries.length === 0) return false;
    if (chainOwner === undefined) return entries.length === 0;
    if (!fields[2] && entries.length > 0) return false;
    const nonReplacing =
      /^(?:list|search|readattr|readextattr|readsecurity|add_file|add_subdirectory|write|writeattr|writeextattr|file_inherit|directory_inherit|limit_inherit|only_inherit)$/;
    return entries.every((line, index) => {
      const entry =
        /^ (\d+): (\S+)(?: inherited)? (allow|deny) ([a-z_]+(?:,[a-z_]+)*)$/.exec(
          line,
        );
      if (entry?.[1] !== String(index)) return false;
      if (
        entry[3] === "deny" ||
        entry[4]!.split(",").every((right) => nonReplacing.test(right))
      )
        return true;
      const principal = /^user:([A-Za-z_][A-Za-z0-9_.-]*)$/.exec(
        entry[2]!,
      )?.[1];
      return (
        principal !== undefined &&
        run("/usr/bin/id", ["-u", principal], end)?.trim() ===
          String(chainOwner)
      );
    });
  }

  function verified(
    path: string,
    kind: Kind,
    end: number,
    known?: BigIntStats,
  ): boolean {
    const stat = lstat(path);
    if (!correctKind(stat, kind)) return false;
    if (known !== undefined && !sameObject(known, stat)) return false;
    if (windows) {
      if (!win(path, kind, "verify", end)) return false;
    } else {
      if (
        Number(stat.uid) !== geteuid() ||
        Number(stat.mode & 0o7777n) !== mode[kind]
      )
        return false;
      if (mac && !safeMacAcl(path, kind, end)) return false;
    }
    const after = lstat(path);
    return (
      sameObject(stat, after) &&
      correctKind(after, kind) &&
      after.uid === stat.uid &&
      after.mode === stat.mode
    );
  }

  async function removeCreated(
    path: string,
    identity: BigIntStats | undefined,
    remove: (path: string) => Promise<void>,
  ) {
    try {
      if (identity && sameObject(identity, lstat(path))) await remove(path);
    } catch {
      return;
    }
  }

  return {
    protectDirectoryChain(path) {
      try {
        const target = resolve(path);
        if (windows) return win(target, "dir", "verify-chain", now() + budget);
        let component = realpathSync(target);
        const owner = geteuid();
        if (component !== target || owner === undefined) return false;
        const end = now() + budget;
        for (;;) {
          const stat = lstat(component);
          const uid = Number(stat.uid);
          if (
            !stat.isDirectory() ||
            (uid !== owner && uid !== 0) ||
            ((stat.mode & 0o022n) !== 0n && (stat.mode & 0o1000n) === 0n)
          )
            return false;
          if (mac && !safeMacAcl(component, "dir", end, uid)) return false;
          const parent = dirname(component);
          if (parent === component) return true;
          component = parent;
        }
      } catch {
        return false;
      }
    },
    protectPath(path, kind) {
      try {
        return verified(resolve(path), kind, now() + budget);
      } catch {
        return false;
      }
    },
    createPrivateWindowsFile(path) {
      if (!windows) return false;
      return win(resolve(path), "file", "create-file", now() + budget);
    },
    async createPrivateDirectory(path) {
      const target = resolve(path);
      let created: BigIntStats | undefined;
      let made = false;
      try {
        const end = now() + budget;
        if (windows) return win(target, "dir", "create-dir", end);
        await mkdir(target, { mode: mode.dir });
        made = true;
        const identity = lstat(target);
        const owned = Number(identity.uid) === geteuid();
        if (!owned || !identity.ino || !correctKind(identity, "dir"))
          throw new UnverifiedDirectoryCreation();
        created = identity;
        await chmod(target, mode.dir);
        if (mac && run("/bin/chmod", ["-N", target], end) === undefined)
          return false;
        if (!verified(target, "dir", end, created)) return false;
        created = undefined;
        return true;
      } catch (error) {
        if (error instanceof UnverifiedDirectoryCreation) throw error;
        if (made && created === undefined)
          throw new UnverifiedDirectoryCreation(error);
        return false;
      } finally {
        if (created !== undefined) await removeCreated(target, created, rmdir);
      }
    },
    async createPrivateFile(path) {
      const target = resolve(path);
      const parent = dirname(target);
      let file: FileHandle | undefined;
      let identity: BigIntStats | undefined;
      try {
        const end = now() + budget;
        if (!verified(parent, "dir", end)) return null;
        file = await open(target, "wx", mode.file);
        identity = await statFile(file);
        const current = lstat(target);
        if (!correctKind(current, "file") || !sameObject(identity, current))
          return null;
        if (windows) {
          if (
            !win(target, "file", "harden-file", end) ||
            !sameObject(identity, lstat(target))
          )
            return null;
        } else {
          await file.chmod(mode.file);
          if (mac && run("/bin/chmod", ["-N", target], end) === undefined)
            return null;
          if (!verified(target, "file", end, identity)) return null;
        }
        const accepted = file;
        file = undefined;
        return accepted;
      } catch {
        return null;
      } finally {
        if (file !== undefined) {
          await file.close().catch(() => undefined);
          await removeCreated(target, identity, unlink);
        }
      }
    },
  };
}

let defaultInstance: PathProtection | undefined;
const defaultProtection = () => (defaultInstance ??= createPathProtection());

export const protectPath: ProtectPath = (path, kind) =>
  defaultProtection().protectPath(path, kind);
export const protectDirectoryChain: PathProtection["protectDirectoryChain"] = (
  path,
) => defaultProtection().protectDirectoryChain(path);
export const createPrivateWindowsFile: PathProtection["createPrivateWindowsFile"] =
  (path) => defaultProtection().createPrivateWindowsFile(path);
export const createPrivateDirectory: PathProtection["createPrivateDirectory"] =
  (path) => defaultProtection().createPrivateDirectory(path);
export const createPrivateFile: PathProtection["createPrivateFile"] = (path) =>
  defaultProtection().createPrivateFile(path);
