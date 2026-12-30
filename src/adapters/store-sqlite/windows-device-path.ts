import { deviceDirectoryFs } from "./file-ops.ts";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  accessReasons,
  type DeviceDirectory,
  type PrivateFileGuard,
} from "./private-files.ts";

export class UnsafeDeviceAncestor extends Error {
  readonly remedy =
    "Choose a folder outside Git work trees, such as one in your user folder, where only you, Administrators and SYSTEM can change each parent. Check each parent with icacls <folder>";
  readonly levels: number;
  readonly reason: keyof typeof accessReasons;
  constructor(levels: number, reason: keyof typeof accessReasons) {
    super();
    this.levels = levels;
    this.reason = reason;
    this.message = this.description();
  }
  description(): string {
    const location = Array.from({ length: this.levels }, () => "..").join(sep);
    return (
      "Device record store refused an unsafe Windows ancestor: " +
      location +
      " (relative to the device root). " +
      accessReasons[this.reason]
    );
  }
}

type Chain =
  | { kind: "existing"; closest: string; missing: string[] }
  | { kind: "missing"; closest: string; missing: string[] }
  | { kind: "refused" };

export function prepareWindowsDevicePath(
  root: string,
  security: PrivateFileGuard | undefined,
  readOnly: boolean,
  fs: typeof deviceDirectoryFs = deviceDirectoryFs,
  deviceJunction?: string,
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

  const checkParent = (
    parent: string,
    deviceRoot: string,
    volume: boolean,
    exists: boolean,
  ) => {
    let reason: keyof typeof accessReasons = "unknown";
    if (
      held.get(parent)!.safe(volume, exists, (value) => {
        reason = value;
      })
    )
      return;
    const parts = relative(deviceRoot, parent).split(sep);
    if (parts.some((part) => part !== "..")) return refuse();
    throw new UnsafeDeviceAncestor(parts.length, reason);
  };
  const scan = (
    path: string,
    deviceRoot = root,
    allowJunction = false,
  ): Chain => {
    const chain = [path];
    while (dirname(chain[0]!) !== chain[0]) chain.unshift(dirname(chain[0]!));
    let closest: string | undefined;
    for (const [index, directory] of chain.entries()) {
      const entry = fs.stat(directory);
      if (!entry)
        return closest === undefined
          ? { kind: "refused" }
          : { kind: "missing", closest, missing: chain.slice(index) };
      if (
        allowJunction &&
        entry.isSymbolicLink() &&
        directory === deviceJunction &&
        directory === dirname(root)
      ) {
        const link = security?.inspectDeviceDirectory?.(directory, true);
        if (!link) return { kind: "refused" };
        held.set(directory, link);
        if (
          !link.owned ||
          link.dev !== entry.dev ||
          link.ino !== entry.ino ||
          !link.safe(false, true)
        )
          return { kind: "refused" };
        checkParent(chain[index - 1]!, deviceRoot, index === 1, true);
        const target = fs.readlink?.(directory);
        if (!target) return { kind: "refused" };
        if (!/^[A-Za-z]:[\\/]/.test(target) || /[ .](?:[\\/]|$)/.test(target))
          return { kind: "refused" };
        const checked = scan(target, target);
        if (
          checked.kind !== "existing" ||
          !held.get(target)?.owned ||
          !held.get(target)?.safe(false, false)
        )
          return { kind: "refused" };
        const folder = join(target, basename(root));
        return scan(folder, folder);
      }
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
      if (parent) checkParent(parent, deviceRoot, index === 1, true);
      closest = directory;
    }
    return { kind: "existing", closest: path, missing: [] };
  };
  try {
    if (/[ .](?:[\\/]|$)/.test(root)) return refuse();
    const requested = scan(root, root, true);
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
    if (requested.missing.length)
      checkParent(
        parent,
        join(real, ...requested.missing.map((path) => basename(path))),
        dirname(parent) === parent,
        false,
      );
    for (const missing of requested.missing) {
      if (readOnly)
        return {
          root: join(real, ...requested.missing.map((path) => basename(path))),
          missing: join(real, basename(missing)),
          close,
        };
      const child = join(parent, basename(missing));
      try {
        fs.mkdir(child, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (scan(child).kind !== "existing") return refuse();
      }
      const created =
        held.get(child) ?? security?.inspectDeviceDirectory?.(child);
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
