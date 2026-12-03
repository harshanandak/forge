import { lstatSync, mkdirSync, type BigIntStats } from "node:fs";
import { basename, dirname, join, relative, isAbsolute } from "node:path";
import type { DeviceDirectory, PrivateFileGuard } from "./private-files.ts";

export class UnsafeDeviceAncestor extends Error {}

type Chain =
  | { kind: "existing"; closest: string; missing: string[] }
  | { kind: "missing"; closest: string; missing: string[] }
  | { kind: "refused" };

export function prepareWindowsDevicePath(
  root: string,
  security: PrivateFileGuard | undefined,
  readOnly: boolean,
  fs: {
    stat(
      path: string,
    ):
      | Pick<BigIntStats, "dev" | "ino" | "isDirectory" | "isSymbolicLink">
      | undefined;
    mkdir(path: string, options: { mode: number }): unknown;
  } = {
    stat: (path: string) =>
      lstatSync(path, { bigint: true, throwIfNoEntry: false }),
    mkdir: mkdirSync,
  },
): { root: string; missing?: string; close(): void } {
  const held = new Map<string, DeviceDirectory>();
  const close = () => {
    let failed = false;
    for (const folder of [...held.values()].reverse()) {
      try {
        folder.close();
      } catch {
        failed = true;
      }
    }
    held.clear();
    if (failed) throw new Error("Directory close failed");
  };
  const refuse = (): never => {
    throw new Error("Device directory unavailable");
  };
  const scan = (path: string, deviceRoot = root): Chain => {
    const chain = [path];
    while (dirname(chain[0]!) !== chain[0]) chain.unshift(dirname(chain[0]!));
    let closest: string | undefined;
    for (const [index, directory] of chain.entries()) {
      const entry = fs.stat(directory);
      if (!entry)
        return closest === undefined
          ? { kind: "refused" }
          : { kind: "missing", closest, missing: chain.slice(index) };
      if (!entry.isDirectory() || entry.isSymbolicLink())
        return { kind: "refused" };
      if (!held.has(directory)) {
        const folder = security?.inspectDeviceDirectory?.(directory);
        if (!folder) return { kind: "refused" };
        held.set(directory, folder);
      }
      const folder = held.get(directory)!;
      if (
        (folder.dev !== undefined && folder.dev !== entry.dev) ||
        (folder.ino !== undefined && folder.ino !== entry.ino)
      )
        return { kind: "refused" };
      const parent = chain[index - 1];
      if (parent && !held.get(parent)!.safe(index === 1, true)) {
        const location = relative(deviceRoot, parent) || ".";
        if (isAbsolute(location)) return refuse();
        throw new UnsafeDeviceAncestor(
          `Device record store refused an unsafe Windows ancestor: ${location} (relative to the device root)`,
        );
      }
      closest = directory;
    }
    return { kind: "existing", closest: path, missing: [] };
  };
  try {
    if (/[ .](?:[\\/]|$)/.test(root)) return refuse();
    const requested = scan(root);
    if (requested.kind === "refused") return refuse();
    const location = held.get(requested.closest)!.realPath;
    if (!location) return refuse();
    const real = location.startsWith("\\\\?\\UNC\\")
      ? `\\\\${location.slice(8)}`
      : location.startsWith("\\\\?\\")
        ? location.slice(4)
        : location;
    const canonical = scan(
      real,
      join(real, ...requested.missing.map((path) => basename(path))),
    );
    if (canonical.kind !== "existing") return refuse();
    let parent = real;
    if (
      requested.missing.length &&
      !held.get(parent)!.safe(dirname(parent) === parent, false)
    )
      return refuse();
    for (const missing of requested.missing) {
      if (readOnly)
        return {
          root: join(real, ...requested.missing.map((path) => basename(path))),
          missing: join(real, basename(missing)),
          close,
        };
      const child = join(parent, basename(missing));
      fs.mkdir(child, { mode: 0o700 });
      const created = security?.inspectDeviceDirectory?.(child);
      if (!created) return refuse();
      held.set(child, created);
      if (!created.safe(false, false)) return refuse();
      parent = child;
    }
    return { root: parent, close };
  } catch (error) {
    try {
      close();
    } catch {
      throw error;
    }
    throw error;
  }
}
