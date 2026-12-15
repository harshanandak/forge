import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  lstatSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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

const packagePrefix = "forge-workflow";
export const nativeTargets = {
  "linux-x64": ["x86_64-unknown-linux-musl", 62],
  "linux-arm64": ["aarch64-unknown-linux-musl", 183],
  "darwin-arm64": ["aarch64-apple-darwin", 0x0100000c],
  "darwin-x64": ["x86_64-apple-darwin", 0x01000007],
  "win32-x64": ["x86_64-pc-windows-msvc", 0x8664],
} as const;
export const nativeTargetMatrix = Object.keys(nativeTargets).map((key) => {
  const spec = nativeTarget(key);
  const osRunner =
    spec.os === "linux"
      ? "ubuntu-latest"
      : spec.os === "darwin"
        ? "macos-latest"
        : "windows-latest";
  return {
    key,
    runner: key === "linux-arm64" ? "ubuntu-24.04-arm" : osRunner,
    rust: spec.rust,
    executable: spec.executable,
    rustflags: spec.os === "win32" ? "-C target-feature=+crt-static" : "",
    execute_arch: spec.cpu === "arm64" ? "ARM64" : "X64",
  };
});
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
  if (!existsSync(binary)) invalid(`missing binary ${binary}`);
  if (existsSync(folder)) invalid(`package folder already exists: ${folder}`);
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
  execFileSync(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["pack", "--ignore-scripts", "--pack-destination", output],
    { cwd: folder, stdio: "pipe", windowsHide: true },
  );
  const tarball = join(output, `${spec.package}-${rootPackage.version}.tgz`);
  if (!existsSync(tarball)) invalid(`npm pack did not write ${tarball}`);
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

export function checkNative(key: string, tarball: string): string {
  const spec = nativeTarget(key);
  const bytes = readFileSync(tarball);
  const listing = execFileSync("tar", ["-tzf", tarball], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const expected = [
    "package/LICENSE",
    "package/package.json",
    `package/${spec.executable}`,
  ].sort();
  const names = listing.split("\n").filter(Boolean).sort();
  if (
    names.length !== expected.length ||
    names.some((name, index) => name !== expected[index])
  )
    invalid(`unexpected file list: ${names.join(", ")}`);
  const directory = mkdtempSync(join(tmpdir(), "forge-native-package-"));
  try {
    execFileSync("tar", ["-xzpf", tarball, "-C", directory], {
      stdio: "pipe",
      windowsHide: true,
    });
    const root = join(directory, "package");
    let manifest: unknown;
    try {
      manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    } catch {
      invalid("package.json is not JSON");
    }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
      invalid("package.json is not an object");
    const json = manifest as Record<string, unknown>;
    if (json.name !== spec.package) invalid("package name does not match");
    if (json.version !== rootPackage.version) invalid("version does not match");
    if (!single(json.os, spec.os) || !single(json.cpu, spec.cpu))
      invalid("os or cpu does not match");
    if (!single(json.files, spec.executable)) invalid("files does not match");
    const allowed = new Set([
      "name",
      "version",
      "description",
      "license",
      "repository",
      "os",
      "cpu",
      "files",
    ]);
    for (const field of Object.keys(json))
      if (!allowed.has(field)) invalid(`forbidden package field: ${field}`);
    const binaryPath = join(root, spec.executable);
    for (const file of ["LICENSE", "package.json", spec.executable])
      if (!lstatSync(join(root, file)).isFile())
        invalid(`${file} is not a regular file`);
    const stat = lstatSync(binaryPath);
    if (spec.os !== "win32" && (stat.mode & 0o777) !== 0o755)
      invalid("Unix binary is not mode 0755");
    const binary = readFileSync(binaryPath);
    if (spec.format === "elf") elf(binary, spec.machine);
    if (spec.format === "macho") macho(binary, spec.machine);
    if (spec.format === "pe") pe(binary, spec.machine);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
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
      throw new Error(
        "usage: native-packages.ts pack <target> <binary> <folder> <destination> | check <target> <tarball>",
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
