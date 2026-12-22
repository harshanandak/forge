import { basename, dirname, join, win32 } from "node:path";

const BUNX_VERSION_V5 = 2739;
const BUNX_FLAGS_DIRECT = BUNX_VERSION_V5 << 4;

export function isPackageLauncher(entry: string): boolean {
  return entry.endsWith(".bunx");
}

export function packageLauncherCandidates(
  modules: string,
  bin: string,
): string[] {
  const found = [join(bin, "forge.bunx")];
  if (basename(modules).toLowerCase() === "node_modules") {
    const prefix = dirname(modules);
    const install = dirname(prefix);
    if (
      basename(prefix).toLowerCase() === "global" &&
      basename(install).toLowerCase() === "install"
    )
      found.push(join(dirname(install), "bin", "forge.bunx"));
  }
  return found;
}

function validBunxTarget(target: string): boolean {
  return target.length > 0 && !/^[\\/]|["\0]/.test(target);
}

function encodeBunxDirect(target: string): Buffer {
  const trailer = Buffer.from([
    0x22,
    0x00,
    0x00,
    0x00,
    BUNX_FLAGS_DIRECT & 0xff,
    (BUNX_FLAGS_DIRECT >> 8) & 0xff,
  ]);
  return Buffer.concat([Buffer.from(target, "utf16le"), trailer]);
}

export function patchPackageLauncher(
  file: string,
  bytes: Buffer,
  root: string,
): Buffer | undefined {
  if (bytes.length < 8 || bytes.length % 2 !== 0) return undefined;
  const flags = bytes.readUInt16LE(bytes.length - 2);
  if (flags >> 4 !== BUNX_VERSION_V5) return undefined;
  if ((flags & 0b1000) !== 0) return undefined;
  const hasShebang = (flags & 0b0100) !== 0;
  const base = win32.dirname(win32.dirname(file));
  if (!hasShebang) {
    if (flags !== BUNX_FLAGS_DIRECT) return undefined;
    const binLen = bytes.length - 6;
    if (binLen <= 0 || binLen % 2 !== 0) return undefined;
    if (bytes.readUInt16LE(binLen) !== 0x22) return undefined;
    if (bytes.readUInt16LE(binLen + 2) !== 0) return undefined;
    const target = bytes.subarray(0, binLen).toString("utf16le");
    if (!validBunxTarget(target)) return undefined;
    const wanted = win32
      .resolve(root, "dist", "bin", "forge-native.exe")
      .toLowerCase();
    return win32.resolve(base, target).toLowerCase() === wanted
      ? bytes
      : undefined;
  }
  if (bytes.length < 16) return undefined;
  const binLen = bytes.readUInt32LE(bytes.length - 10);
  const argLen = bytes.readUInt32LE(bytes.length - 6);
  if (
    binLen <= 0 ||
    binLen % 2 !== 0 ||
    argLen <= 0 ||
    argLen % 2 !== 0 ||
    binLen + 4 + argLen + 10 !== bytes.length
  )
    return undefined;
  if (bytes.readUInt16LE(binLen) !== 0x22) return undefined;
  if (bytes.readUInt16LE(binLen + 2) !== 0) return undefined;
  const target = bytes.subarray(0, binLen).toString("utf16le");
  if (!validBunxTarget(target)) return undefined;
  const launcher = bytes
    .subarray(binLen + 4, binLen + 4 + argLen)
    .toString("utf16le");
  if (!launcher.endsWith(" ")) return undefined;
  const wanted = win32.resolve(root, "dist", "bin", "forge.js").toLowerCase();
  if (win32.resolve(base, target).toLowerCase() !== wanted) return undefined;
  const native = win32.relative(
    base,
    win32.join(root, "dist", "bin", "forge-native.exe"),
  );
  if (!validBunxTarget(native)) return undefined;
  return encodeBunxDirect(native);
}
