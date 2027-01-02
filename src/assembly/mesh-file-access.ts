import { privateFileGuard } from "../adapters/store-sqlite/private-files.ts";
import * as io from "../adapters/fs/durable-io.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { resolvePinnedPeer } from "../contract/mesh-config.ts";
import { readGuard, readLiveMeshNodeConfig } from "./mesh-config.ts";
import type { MeshAnswer } from "./mesh-exchange.ts";
import { checkCall } from "./tool-guard.ts";
const linux = io.linuxDeviceFs;
const windows = process.platform === "win32";
function validWindowsPath(path: string) {
  return (
    /^[a-z]:\\/i.test(path) &&
    path
      .slice(3)
      .split("\\")
      .every(
        (part) =>
          !!part &&
          !/[:/]|[. ]$/.test(part) &&
          !/^(con(in\$|out\$)?|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(
            part,
          ),
      )
  );
}
const reasons = new Map([
  ["ENOENT", "missing"],
  ["missing", "missing"],
  ["EACCES", "permission"],
  ["EPERM", "permission"],
  ["policy", "policy"],
  ["autorun", "autorun"],
  ["writableParent", "writable-parent"],
  ["ENOSPC", "no-space"],
  ["EEXIST", "exists"],
  ["changed", "changed"],
  ["special", "special"],
  ["copyPending", "copy-pending"],
  ["tooMany", "too-many"],
]);
function deny(code = "EACCES"): never {
  throw Object.assign(new Error("File access refused."), { code });
}
type Action =
  "read_file" | "write_file" | "list_directory" | "create_directory";
export function filePolicy(root: string, tool: Action): (path: string) => void {
  const rules = readGuard(root);
  const location = {
    homeDir: homedir(),
    forgeDir: root,
    platform: process.platform,
    server: "desktop-commander",
  };
  const privateRoot = io.canonicalPath(root).toLowerCase();
  return (path: string) => {
    const lower = resolve(path).toLowerCase();
    if (
      (sep === "/" && tool !== "list_directory" && path.includes("\\")) ||
      lower === privateRoot ||
      lower.startsWith(privateRoot + sep) ||
      (tool !== "list_directory" && /^\/(proc|sys|dev)(\/|$)/.test(lower))
    )
      deny("policy");
    const call = { ...location, tool, arguments: { path } };
    const decision = checkCall(call, rules);
    if (decision.result !== "run")
      deny(decision.rule === "autorun-path" ? "autorun" : "policy");
  };
}
const isLocal = (fd: number) =>
  io.linuxLocalFilesystems.has(linux.statfsType(held(fd)));
const held = (fd: number) => "/proc/self/fd/" + fd;
export async function withFolder<T>(
  folder: string,
  use: (at: string, verify: () => void) => Promise<T>,
  local = true,
  parentGuard?: ReturnType<typeof windowsPrivateFiles>,
): Promise<T> {
  if (process.platform !== "linux") {
    const verify = () => {
      if (io.canonicalPath(folder) !== folder) deny();
    };
    const locks: { close(): void }[] = [];
    try {
      if (local && process.platform === "win32") {
        const native = parentGuard ?? windowsPrivateFiles();
        const parts = [folder];
        while (dirname(parts[0]!) !== parts[0])
          parts.unshift(dirname(parts[0]!));
        for (const part of parts) {
          const held = native.inspectDirectory!(part);
          locks.push(held);
          if (parentGuard && part === folder) {
            const descriptor = held.descriptor.replace(
              /\(A;[A-Z]*;(?:0x1301bf|0x1200af|0x[246]|DCLC|DC|LC);;;(?:AU|BU|S-1-5-11|S-1-5-32-545)\)/gi,
              "",
            );
            const guard = privateFileGuard({
              ...native,
              inspectDirectory: () => ({ ...held, descriptor }),
            });
            if (!guard.inspectDeviceDirectory!(part).safe(true, true))
              deny("writableParent");
          }
        }
      }
      verify();
      return await use(folder, verify);
    } finally {
      for (const lock of locks.reverse()) lock.close();
    }
  }
  if (!linux.supported()) deny();
  const handles: number[] = [];
  try {
    let at = "/";
    for (const part of [".", ...folder.split("/").filter(Boolean)]) {
      const fd = linux.openDir(join(at, part));
      handles.push(fd);
      at = held(fd);
      if (local && !isLocal(fd)) deny();
    }
    const verify = () => {
      if (linux.readlink(at) !== folder) deny();
    };
    verify();
    return await use(at, verify);
  } finally {
    for (const fd of handles.reverse()) linux.close(fd);
  }
}
type Peer = Parameters<MeshAnswer["handle"]>[1];
type Source = Parameters<typeof io.writeVerified>[1];
type Observe = (version: string) => void;
function version(info: NonNullable<ReturnType<typeof io.inspect>>) {
  return [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join(":");
}
interface Access {
  probe(path: string, create: boolean): Promise<boolean>;
  describe(path: string, observe?: Observe): Promise<number | string[]>;
  read(path: string, limit: number, observe?: Observe): Promise<Buffer>;
  create(path: string, data: Source, size: number, hash: string): Promise<void>;
}
export function meshFiles(
  root: string,
  copy: boolean | "local" = false,
  lifetime?: AbortSignal,
  writes?: Set<Promise<unknown>>,
  operations?: Parameters<typeof io.writeVerified>[7] & {
    native?: ReturnType<typeof windowsPrivateFiles>;
    report?(message: string): void;
  },
): (peer: Peer, signal: AbortSignal) => Access {
  return (peer, signal) => {
    function access<T>(
      path: string,
      tool: Action,
      use: (target: string, check: () => void) => Promise<T>,
    ) {
      const pending = run(path, tool, use);
      if (writes) {
        writes.add(pending);
        const remove = () => writes.delete(pending);
        void pending.then(remove, remove);
      }
      return pending;
    }
    async function run<T>(
      path: string,
      tool: Action,
      use: (target: string, check: () => void) => Promise<T>,
    ) {
      try {
        if (
          !copy ||
          (windows ? !validWindowsPath(path) : process.platform !== "linux") ||
          resolve(path) !== path
        )
          deny();
        function check() {
          const config = readLiveMeshNodeConfig(root);
          const pinned = resolvePinnedPeer(config, peer.nodeId);
          if (
            lifetime?.aborted ||
            signal.aborted ||
            (copy !== "local" && !config.files) ||
            !pinned?.publicKey.equals(peer.publicKey) ||
            pinned.role !== peer.role
          )
            deny();
          filePolicy(root, tool)(path);
        }
        check();
        if (windows && !io.inspect(dirname(path))) deny("missing");
        return await withFolder(
          dirname(path),
          (at, verify) =>
            use(join(at, basename(path)), () => {
              verify();
              check();
            }),
          true,
          windows && tool === "create_directory"
            ? (operations?.native ?? windowsPrivateFiles())
            : undefined,
        );
      } catch (error) {
        if (error instanceof io.FileCleanupError) {
          if (operations?.report) operations.report(error.message);
          else process.stderr.write(error.message + "\n");
          deny(error instanceof io.PublishedFileError ? "published" : "failed");
        }
        if (signal.aborted || lifetime?.aborted) deny("cancelled");
        const code =
          error instanceof Error && "code" in error ? error.code : undefined;
        return deny(
          typeof code === "string" ? (reasons.get(code) ?? "failed") : "failed",
        );
      }
    }
    function checkExisting(path: string, target: string, tool: Action) {
      const real = windows ? io.canonicalPath(target) : path;
      if (real !== path) deny();
      filePolicy(root, tool)(real);
    }
    const acl =
      process.platform === "win32"
        ? privateFileGuard(windowsPrivateFiles(), { requireOwner: true })
        : undefined;
    return {
      probe: (path, create) =>
        access(
          path,
          create ? "create_directory" : "write_file",
          (target, check) => {
            if (io.inspect(target)) {
              if (windows)
                checkExisting(
                  path,
                  target,
                  create ? "create_directory" : "write_file",
                );
              return Promise.resolve(false);
            }
            check();
            io.checkCopyParent(target);
            if (create && windows) io.guardedDirectory(target, acl)(false);
            else if (create)
              io.createPrivateDirectory(target, (folder) => {
                try {
                  (operations?.syncParent ?? io.syncParentDirectory)(folder);
                } catch {
                  throw new io.PublishedFileError(
                    "Device folder parent sync failed.",
                  );
                }
              });
            return Promise.resolve(true);
          },
        ),
      describe: (path, observe) =>
        access(path, "list_directory", async (target, check) => {
          const info = io.inspect(target);
          if (info?.isFile() && info.nlink === 1n) {
            checkExisting(path, target, "read_file");
            observe?.(version(info));
            return Number(info.size);
          }
          if (!info) deny("missing");
          if (!info.isDirectory()) deny("special");
          return withFolder(path, async (at, verify) => {
            const page = await io.folderPage(at, "", 256, undefined, true);
            if (page.cursor !== undefined) deny("tooMany");
            verify();
            check();
            const allow = filePolicy(root, "list_directory");
            return page.entries.map(({ name }) => {
              if (/^\.mesh-copy-/i.test(name)) deny("copyPending");
              allow(join(path, name));
              return name;
            });
          });
        }),
      read: (path, limit, observe) =>
        access(path, "read_file", async (target, check) => {
          const before = io.inspect(target);
          if (!Number.isSafeInteger(limit) || limit < 0) deny();
          if (!before?.isFile() || before.nlink !== 1n || before.size > limit)
            deny();
          observe?.(version(before));
          const fd = windows
            ? io.openWindowsRead(target)
            : linux.openChild(target);
          try {
            const bytes = Buffer.alloc(Number(before.size));
            let total = 0;
            for (;;) {
              check();
              const now = linux.fstat(fd);
              if (
                (!windows && !isLocal(fd)) ||
                !io.sameFile(now, before) ||
                now.nlink !== 1n ||
                now.size !== before.size ||
                (!windows && linux.readlink(held(fd)) !== path)
              )
                deny();
              if (windows) {
                const real = io.canonicalPath(target);
                const current = io.inspect(target);
                if (
                  !current?.isFile() ||
                  current.nlink !== 1n ||
                  !io.sameFile(now, current) ||
                  real !== path
                )
                  deny();
                filePolicy(root, "read_file")(real);
              }
              if (
                now.mtimeNs !== before.mtimeNs ||
                now.ctimeNs !== before.ctimeNs
              )
                deny("changed");
              if (total === bytes.length) return bytes;
              const chunk = bytes.subarray(total, total + 262144);
              const size = linux.readChunk(fd, chunk, chunk.length);
              if (!size) deny();
              total += size;
              await new Promise<void>((done) => setImmediate(done));
            }
          } finally {
            linux.close(fd);
          }
        }),
      create: (path, source, bytes, sha256) =>
        access(path, "write_file", (target, check) =>
          io.writeVerified(
            target,
            source,
            bytes,
            sha256,
            check,
            acl,
            lifetime ? AbortSignal.any([signal, lifetime]) : signal,
            operations,
          ),
        ),
    };
  };
}
