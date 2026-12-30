import * as io from "../adapters/fs/durable-io.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { resolvePinnedPeer } from "../contract/mesh-config.ts";
import { readGuard, readLiveMeshNodeConfig } from "./mesh-config.ts";
import type { MeshAnswer } from "./mesh-exchange.ts";
import { checkCall } from "./tool-guard.ts";

const linux = io.linuxDeviceFs;
function deny(): never {
  throw Object.assign(new Error("File access refused."), { code: "EACCES" });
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
    if (path.includes("\\") && sep === "/") deny();
    if (
      /^\/(proc|sys|dev)(\/|$)/.test(lower) ||
      lower === privateRoot ||
      lower.startsWith(privateRoot + sep) ||
      /(^|[\\/])(?:\.forge|\.ssh|\.aws|\.gnupg|\.config|\.mesh-copy-|mesh-guard\.json|mesh-node\.json|node-key\.pem)(?:[\\/]|$)/i.test(
        lower,
      ) ||
      basename(lower).startsWith(".mesh-copy-")
    )
      deny();
    const call = { ...location, tool, arguments: { path } };
    if (checkCall(call, rules).result !== "run") deny();
  };
}
const held = (fd: number) => "/proc/self/fd/" + fd;
export async function withFolder<T>(
  folder: string,
  use: (at: string, verify: (fd?: number) => void) => Promise<T>,
): Promise<T> {
  if (process.platform !== "linux") {
    const verify = () => {
      if (io.canonicalPath(folder) !== folder) deny();
    };
    verify();
    const locks: { close(): void }[] = [];
    try {
      if (process.platform === "win32") {
        const native = windowsPrivateFiles();
        const parts = [folder];
        while (dirname(parts[0]!) !== parts[0])
          parts.unshift(dirname(parts[0]!));
        for (const part of parts) locks.push(native.inspectDirectory!(part));
        verify();
      }
      return await use(folder, verify);
    } finally {
      for (const lock of locks.reverse()) lock.close();
    }
  }
  if (!linux.supported()) deny();
  const handles: number[] = [];
  let mount: string | undefined;
  try {
    let at = "/";
    for (const part of [".", ...folder.split("/").filter(Boolean)]) {
      const fd = linux.openDir(join(at, part));
      handles.push(fd);
      const current = linux.mountId(fd);
      if (!current || (mount && mount !== current)) deny();
      mount = current;
      at = held(fd);
    }
    const verify = (fd?: number) => {
      if (fd !== undefined && linux.mountId(fd) !== mount) deny();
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
interface Access {
  read(path: string): Promise<Buffer>;
  create(path: string, data: Source, size: number, hash: string): Promise<void>;
}
export function meshFiles(
  root: string,
  copy = false,
  lifetime?: AbortSignal,
): (peer: Peer, signal: AbortSignal) => Access {
  return (peer, signal) => {
    async function access<T>(
      path: string,
      tool: Action,
      use: (target: string, check: (fd?: number) => void) => Promise<T>,
    ) {
      try {
        if (!copy || process.platform !== "linux" || resolve(path) !== path)
          deny();
        function check() {
          const config = readLiveMeshNodeConfig(root);
          const pinned = resolvePinnedPeer(config, peer.nodeId);
          if (
            lifetime?.aborted ||
            signal.aborted ||
            !config.files ||
            !pinned?.publicKey.equals(peer.publicKey) ||
            pinned.role !== peer.role
          )
            deny();
          filePolicy(root, tool)(path);
        }
        check();
        return await withFolder(dirname(path), async (at, verify) => {
          const target = join(at, basename(path));
          return use(target, (fd) => {
            verify(fd);
            check();
          });
        });
      } catch {
        return deny();
      }
    }
    return {
      read: (path) =>
        access(path, "read_file", async (target, check) => {
          const before = io.inspect(target);
          if (!before?.isFile() || before.nlink !== 1n) deny();
          const fd = linux.openChild(target);
          try {
            const chunks: Buffer[] = [];
            for (;;) {
              check(fd);
              const now = linux.fstat(fd);
              if (
                !io.sameFile(now, before) ||
                now.nlink !== 1n ||
                linux.readlink(held(fd)) !== path
              )
                deny();
              const chunk = Buffer.alloc(256 * 1024);
              const size = linux.readChunk(fd, chunk, chunk.length);
              if (!size) return Buffer.concat(chunks);
              chunks.push(chunk.subarray(0, size));
              await new Promise<void>((done) => setImmediate(done));
            }
          } finally {
            linux.close(fd);
          }
        }),
      create: (path, source, bytes, sha256) =>
        access(path, "write_file", (target, check) =>
          io.writeVerified(target, source, bytes, sha256, check),
        ),
    };
  };
}
