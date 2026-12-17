import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

type Os = "linux" | "darwin" | "win32";
type Cpu = "x64" | "arm64";
type Target = {
  rust: string;
  os: Os;
  cpu: Cpu;
  executable: string;
  format: "elf" | "macho" | "pe";
  machine: number;
  package: string;
};

const packagePrefix = "@southbrick/forge";
export function packBasename(name: string): string {
  return name.replace(/^@/, "").replace("/", "-");
}
export const nativeTargets = {
  "linux-x64": ["x86_64-unknown-linux-musl", 62],
  "linux-arm64": ["aarch64-unknown-linux-musl", 183],
  "darwin-arm64": ["aarch64-apple-darwin", 0x0100000c],
  "darwin-x64": ["x86_64-apple-darwin", 0x01000007],
  "win32-x64": ["x86_64-pc-windows-msvc", 0x8664],
} as const;
const rootPackage = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as {
  version: string;
  description: string;
  license: string;
  repository: unknown;
};

function invalid(message: string): never {
  throw new Error(`native package: ${message}`);
}
export function failureText(error: unknown): string {
  const { message = "", code = "command failed" } = error as {
    message?: string;
    code?: string;
  };
  return message.startsWith("native package: ")
    ? message
    : `native package: ${code}`;
}
export function nativeTarget(key: string): Target {
  const row = nativeTargets[key as keyof typeof nativeTargets];
  const parts = /^(linux|darwin|win32)-(x64|arm64)$/.exec(key);
  if (!row || !parts) invalid(`unknown target ${key}`);
  const os = parts[1] as Os;
  return {
    rust: row[0],
    os,
    cpu: parts[2] as Cpu,
    executable: os === "win32" ? "forge-native.exe" : "forge-native",
    format: os === "linux" ? "elf" : os === "darwin" ? "macho" : "pe",
    machine: row[1],
    package: `${packagePrefix}-${key}`,
  };
}

export function packNative(
  key: string,
  binary: string,
  folder: string,
  destination: string,
): string {
  const spec = nativeTarget(key);
  if (!existsSync(binary)) invalid("missing binary");
  if (existsSync(folder)) invalid("package folder already exists");
  mkdirSync(folder, { recursive: true });
  copyFileSync(
    new URL("../../LICENSE", import.meta.url),
    join(folder, "LICENSE"),
  );
  const executable = join(folder, spec.executable);
  copyFileSync(binary, executable);
  if (spec.os !== "win32") chmodSync(executable, 0o755);
  const manifest = {
    name: spec.package,
    version: rootPackage.version,
    description: rootPackage.description,
    license: rootPackage.license,
    repository: rootPackage.repository,
    publishConfig: { access: "public" },
    os: [spec.os],
    cpu: [spec.cpu],
    files: [spec.executable],
  };
  writeFileSync(
    join(folder, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  const output = resolve(destination);
  mkdirSync(output, { recursive: true });
  execSync("npm pack --ignore-scripts", {
    cwd: folder,
    stdio: "pipe",
    windowsHide: true,
  });
  const name = `${packBasename(spec.package)}-${rootPackage.version}.tgz`;
  if (!existsSync(join(folder, name)))
    invalid(`npm pack did not write ${name}`);
  const tarball = join(output, name);
  copyFileSync(join(folder, name), tarball);
  return tarball;
}

function elf(data: Buffer, wanted: number): void {
  if (
    data.length < 64 ||
    data.readUInt32BE(0) !== 0x7f454c46 ||
    data[4] !== 2 ||
    data[5] !== 1
  )
    invalid("binary is not a 64-bit little-endian ELF");
  if (data.readUInt16LE(18) !== wanted) invalid("binary CPU does not match");
  const offset = Number(data.readBigUInt64LE(32));
  const size = data.readUInt16LE(54);
  const count = data.readUInt16LE(56);
  if (size < 56 || offset + size * count > data.length)
    invalid("ELF program headers are truncated");
  for (let index = 0; index < count; index += 1)
    if (data.readUInt32LE(offset + index * size) === 3)
      invalid("Linux binary is dynamically linked");
}
function macho(data: Buffer, wanted: number): void {
  if (data.length < 28 || data.readUInt32LE(0) !== 0xfeedfacf)
    invalid("binary is not a 64-bit Mach-O");
  if (data.readUInt32LE(4) !== wanted) invalid("binary CPU does not match");
}
function pe(data: Buffer, wanted: number): void {
  if (data.length < 64 || data[0] !== 0x4d || data[1] !== 0x5a)
    invalid("binary is not a PE executable");
  const offset = data.readUInt32LE(0x3c);
  if (offset + 24 > data.length || data.readUInt32BE(offset) !== 0x50450000)
    invalid("PE header is truncated");
  if (data.readUInt16LE(offset + 4) !== wanted)
    invalid("binary CPU does not match");
}
function single(value: unknown, wanted: string): boolean {
  return Array.isArray(value) && value.length === 1 && value[0] === wanted;
}

export type TarEntry = { mode: number; data: Buffer };
export function tarEntries(tarball: Buffer): Map<string, TarEntry> {
  const tar = gunzipSync(tarball);
  const found = new Map<string, TarEntry>();
  for (let offset = 0; offset + 512 <= tar.length && tar[offset] !== 0;) {
    const header = tar.subarray(offset, offset + 512);
    const text = (from: number, to: number) =>
      header.toString("utf8", from, to).split("\0")[0]!.trim();
    const name = text(0, 100);
    const size = Number.parseInt(text(124, 136), 8);
    const start = offset + 512;
    if (text(156, 157) !== "0" || text(345, 500) !== "")
      invalid(`${name} is not a regular file`);
    if (found.has(name)) invalid(`duplicate file: ${name}`);
    if (!(size >= 0) || start + size > tar.length)
      invalid(`${name} is truncated`);
    found.set(name, {
      mode: Number.parseInt(text(100, 108), 8),
      data: tar.subarray(start, start + size),
    });
    offset = start + Math.ceil(size / 512) * 512;
  }
  return found;
}

export function checkNative(
  key: string,
  tarball: string,
  wantedVersion = rootPackage.version,
): string {
  const spec = nativeTarget(key);
  const bytes = readFileSync(tarball);
  const files = tarEntries(bytes);
  const packed = files.get("package/package.json");
  const binary = files.get(`package/${spec.executable}`);
  if (
    files.size !== 3 ||
    !files.has("package/LICENSE") ||
    packed === undefined ||
    binary === undefined
  )
    invalid(`unexpected file list: ${[...files.keys()].join(", ")}`);
  let manifest: unknown;
  try {
    manifest = JSON.parse(packed.data.toString("utf8"));
  } catch {
    invalid("package.json is not JSON");
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
    invalid("package.json is not an object");
  const json = manifest as Record<string, unknown>;
  if (json.name !== spec.package) invalid("package name does not match");
  if (json.version !== wantedVersion) invalid("version does not match");
  if (!single(json.os, spec.os) || !single(json.cpu, spec.cpu))
    invalid("os or cpu does not match");
  if (!single(json.files, spec.executable)) invalid("files does not match");
  const publishConfig = json.publishConfig;
  if (
    !publishConfig ||
    typeof publishConfig !== "object" ||
    Array.isArray(publishConfig) ||
    Object.keys(publishConfig).length !== 1 ||
    (publishConfig as Record<string, unknown>).access !== "public"
  )
    invalid("publishConfig must set public access");
  const allowed = new Set([
    "name",
    "version",
    "description",
    "license",
    "repository",
    "publishConfig",
    "os",
    "cpu",
    "files",
  ]);
  for (const field of Object.keys(json))
    if (!allowed.has(field)) invalid(`forbidden package field: ${field}`);
  if (spec.os !== "win32" && (binary.mode & 0o777) !== 0o755)
    invalid("Unix binary is not mode 0755");
  if (spec.format === "elf") elf(binary.data, spec.machine);
  if (spec.format === "macho") macho(binary.data, spec.machine);
  if (spec.format === "pe") pe(binary.data, spec.machine);
  return createHash("sha256").update(bytes).digest("hex");
}

if (import.meta.main) {
  try {
    const [action, key, input, folder, destination] = process.argv.slice(2);
    if (action === "pack" && key && input && folder && destination) {
      console.log(packNative(key, input, folder, destination));
    } else if (action === "check" && key && input) {
      console.log(`sha256=${checkNative(key, input)}`);
    } else {
      invalid(
        "usage: native-packages.ts pack <target> <binary> <folder> <destination> | check <target> <tarball>",
      );
    }
  } catch (error) {
    console.error(failureText(error));
    process.exitCode = 1;
  }
}
