import { lstatSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DeviceDirectory, PrivateFileGuard } from "./private-files.ts";

type Chain =
  | { kind: "existing"; closest: string; missing: string[] }
  | { kind: "missing"; closest: string; missing: string[] }
  | { kind: "refused" };

export function prepareWindowsDevicePath(
  root: string,
  security: PrivateFileGuard | undefined,
  readOnly: boolean,
): { root: string; close(): void } {
  const held = new Map<string, DeviceDirectory>();
  const close = () => {
    for (const folder of [...held.values()].reverse()) folder.close();
    held.clear();
  };
  const refuse = (): never => {
    throw new Error("Device directory unavailable");
  };
  const scan = (path: string): Chain => {
    const chain = [path];
    while (dirname(chain[0]!) !== chain[0]) chain.unshift(dirname(chain[0]!));
    let closest: string | undefined;
    for (const [index, directory] of chain.entries()) {
      const entry = lstatSync(directory, {
        bigint: true,
        throwIfNoEntry: false,
      });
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
        if (
          (folder.dev !== undefined && folder.dev !== entry.dev) ||
          (folder.ino !== undefined && folder.ino !== entry.ino)
        )
          return { kind: "refused" };
      }
      const parent = chain[index - 1];
      if (parent && !held.get(parent)!.safe(index === 1, true))
        return { kind: "refused" };
      closest = directory;
    }
    return { kind: "existing", closest: path, missing: [] };
  };
  try {
    const requested = scan(root);
    if (requested.kind === "refused") return refuse();
    const location = held.get(requested.closest)!.realPath;
    if (!location) return refuse();
    const real = location.startsWith("\\\\?\\UNC\\")
      ? `\\\\${location.slice(8)}`
      : location.startsWith("\\\\?\\")
        ? location.slice(4)
        : location;
    const canonical = scan(real);
    if (canonical.kind !== "existing") return refuse();
    let parent = real;
    for (const missing of requested.missing) {
      const folder = held.get(parent)!;
      if (!folder.safe(dirname(parent) === parent, false)) return refuse();
      if (readOnly)
        return {
          root: join(real, ...requested.missing.map((path) => basename(path))),
          close,
        };
      const child = join(parent, basename(missing));
      mkdirSync(child, { mode: 0o700 });
      const created = security?.inspectDeviceDirectory?.(child);
      if (!created) return refuse();
      held.set(child, created);
      if (!created.safe(false, false)) return refuse();
      parent = child;
    }
    return { root: parent, close };
  } catch (error) {
    close();
    throw error;
  }
}
