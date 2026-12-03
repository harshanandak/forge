import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";
import type { PrivateCreation } from "../../ports/private-creation.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import * as durable from "./durable-io.ts";
import * as namespace from "./private-namespace.ts";
interface WindowsStaging {
  holdPrivateParent(path: string): { path: string; close: () => void };
  secureDirectory(path: string): void;
  verifyFile(path: string): void;
}

const identity = (fd: number) => fs.fstatSync(fd, { bigint: true });
const safeFailure = (error: unknown) =>
  error instanceof ForgeFailure ? error : namespace.conflict();

export function createPrivateExclusive(
  pathname: string,
  bytes: Uint8Array,
  windows?: WindowsStaging,
): PrivateCreation {
  const staging = process.platform === "win32" ? windows : undefined;
  const parent = staging
    ? undefined
    : namespace.admitPrivateParent(dirname(pathname));
  const name = basename(pathname);
  if (["", ".", ".."].includes(name) || !pathname.endsWith(name))
    throw namespace.conflict();
  if (staging && /:|[ .]$/.test(name)) throw namespace.conflict();
  let closeParent: (() => void) | undefined;
  let fd: number | undefined;
  let target: string;
  let published = false;
  let finished = false;
  const current = (pinned: number) =>
    namespace.sameEntry(namespace.inspect(target), identity(pinned));
  function finish(rollback: boolean) {
    if (finished) return;
    finished = true;
    try {
      if (rollback && published && fd !== undefined) {
        if (parent) namespace.quarantinePrivateEntry(parent, name, fd);
        else {
          if (!current(fd)) throw namespace.conflict();
          durable.removeDurable(target);
        }
      }
    } catch (error) {
      throw safeFailure(error);
    } finally {
      try {
        if (fd !== undefined) fs.closeSync(fd);
      } finally {
        closeParent?.();
      }
    }
  }
  try {
    const held = staging?.holdPrivateParent(dirname(pathname));
    closeParent = held?.close;
    target = join(parent?.path ?? held!.path, name);
    if (held && namespace.inspect(target)) throw namespace.conflict();
    const stage = held && fs.mkdtempSync(join(held.path, ".private-"));
    const source = stage ? join(stage, "entry") : target;
    try {
      if (stage) staging!.secureDirectory(stage);
      fd = fs.openSync(source, "wx", 0o600);
      published = !stage;
      if (stage) staging!.verifyFile(source);
      else fs.fchmodSync(fd, 0o600);
      const file = identity(fd);
      const privateMode = (file.mode & 0o7777n) === 0o600n;
      if (!file.ino || file.nlink !== 1n || (parent && !privateMode))
        throw namespace.conflict();
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
      if (stage) durable.publishExclusive(source, target);
      published = true;
      if (!stage) durable.syncParentDirectory(target);
    } finally {
      if (stage && fd !== undefined) durable.removeDurable(source);
      if (stage) fs.rmdirSync(stage);
    }
    if (!current(fd)) throw namespace.conflict();
  } catch (error) {
    finish(true);
    throw safeFailure(error);
  }
  return { release: () => finish(false), rollback: () => finish(true) };
}
