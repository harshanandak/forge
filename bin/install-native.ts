#!/usr/bin/env node
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

type Package = { root: string; version: string };
type NativeInstall = { manifest: string; binary: string };

function json(file: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function installedNativeFiles(root: string): NativeInstall | undefined {
  const name = `@southbrick/forge-${process.platform}-${process.arch}`;
  const manifests = [join(root, "node_modules", name, "package.json")];
  for (let folder = dirname(root); ; folder = dirname(folder)) {
    if (basename(folder) === "node_modules")
      manifests.push(join(folder, name, "package.json"));
    if (dirname(folder) === folder) break;
  }
  const manifest = manifests.find((candidate) => existsSync(candidate));
  if (!manifest) return undefined;
  return {
    manifest,
    binary: join(
      dirname(manifest),
      process.platform === "win32" ? "forge-native.exe" : "forge-native",
    ),
  };
}

function ownPackage(): Package | undefined {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const manifest = json(join(root, "package.json"));
  if (
    manifest?.name !== "@southbrick/forge" ||
    typeof manifest.version !== "string" ||
    !existsSync(join(root, "dist", "bin", "forge.js"))
  )
    return undefined;
  return { root, version: manifest.version };
}

function placeBinary(
  source: string,
  target: string,
  version: string,
  works: (target: string, version: string) => boolean,
): boolean {
  const folder = dirname(target);
  const temporary = join(folder, `.${basename(target)}-${process.pid}.new`);
  const backup = join(folder, `.${basename(target)}-${process.pid}.old`);
  let backedUp = false;
  try {
    rmSync(temporary, { force: true });
    rmSync(backup, { force: true });
    try {
      linkSync(source, temporary);
    } catch {
      copyFileSync(source, temporary);
    }
    if (process.platform !== "win32") chmodSync(temporary, 0o755);
    if (existsSync(target)) {
      renameSync(target, backup);
      backedUp = true;
    }
    renameSync(temporary, target);
  } catch {
    rmSync(temporary, { force: true });
    if (backedUp)
      try {
        renameSync(backup, target);
      } catch {
        return false;
      }
    return false;
  }
  const good = works(target, version);
  if (!good) {
    rmSync(target, { force: true });
    if (backedUp)
      try {
        renameSync(backup, target);
      } catch {
        return false;
      }
  } else rmSync(backup, { force: true });
  return good;
}

function candidates(
  root: string,
  extraWindows: (modules: string, bin: string) => string[],
): string[] {
  const parent = dirname(root);
  const modules = basename(parent).startsWith("@") ? dirname(parent) : parent;
  const bin = join(modules, ".bin");
  const found = [join(bin, "forge")];
  if (process.platform === "win32") {
    found.push(
      join(bin, "forge.cmd"),
      join(bin, "forge.ps1"),
      ...extraWindows(modules, bin),
    );
    if (basename(modules).toLowerCase() === "node_modules") {
      const prefix = dirname(modules);
      found.push(
        join(prefix, "forge"),
        join(prefix, "forge.cmd"),
        join(prefix, "forge.ps1"),
      );
    }
  } else {
    const library = dirname(modules);
    if (basename(modules) === "node_modules" && basename(library) === "lib")
      found.push(join(dirname(library), "bin", "forge"));
  }
  return [...new Set(found)];
}

function retargetUnix(entry: string, root: string, native: string): void {
  const temporary = join(dirname(entry), `.forge-${process.pid}.new`);
  try {
    if (!lstatSync(entry).isSymbolicLink()) return;
    const nodeEntry = join(root, "dist", "bin", "forge.js");
    if (realpathSync(entry) !== realpathSync(nodeEntry)) return;
    rmSync(temporary, { force: true });
    symlinkSync(relative(dirname(entry), native), temporary);
    renameSync(temporary, entry);
  } catch {
    rmSync(temporary, { force: true });
  }
}

export function readCmdShimTarget(
  file: string,
  text: string,
): string | undefined {
  const match = /[.]cmd$/.test(file)
    ? /"%(?:~dp0|dp0%)\\([^"]+?)"\s+%[*]/.exec(text)
    : /[.]ps1$/.test(file)
      ? /"[$]basedir[/]([^"]+?)"\s+[$]args/.exec(text)
      : /"[$]basedir[/]([^"]+?)"\s+"[$]@"/.exec(text);
  return match?.[1];
}

function stockShim(file: string, text: string): boolean {
  if (/[.]cmd$/.test(file))
    return (
      text.startsWith("@ECHO off\r\nGOTO start\r\n") &&
      text.includes("endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% &")
    );
  if (/[.]ps1$/.test(file))
    return (
      text.startsWith("#!/usr/bin/env pwsh\n") &&
      text.includes(
        "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n",
      ) &&
      (text.includes("exit $ret\n") || text.includes("exit $LASTEXITCODE\n"))
    );
  return (
    text.startsWith("#!/bin/sh\n") &&
    text.includes("case `uname` in\n") &&
    text.includes("command -v cygpath") &&
    text.includes("exec node") &&
    text.endsWith("fi\n")
  );
}

function ownWindowsEntry(file: string, target: string, root: string): boolean {
  const wanted = win32.resolve(root, "dist", "bin", "forge.js").toLowerCase();
  return win32.resolve(win32.dirname(file), target).toLowerCase() === wanted;
}

function shFastPath(native: string): string {
  return `forge_self=$0\ncase $forge_self in\n  */*|*\\\\*) ;;\n  *) forge_self=$(command -v "$forge_self" 2>/dev/null) ;;\nesac\nforge_tail=$forge_self\nforge_fixed=\nwhile case $forge_tail in *\\\\*) true ;; *) false ;; esac; do\n  forge_fixed=$forge_fixed\${forge_tail%%\\\\*}/\n  forge_tail=\${forge_tail#*\\\\}\ndone\nforge_self=$forge_fixed$forge_tail\ncase $forge_self in\n  */*) forge_dir=\${forge_self%/*} ;;\n  *) forge_dir=. ;;\nesac\nforge_native="$forge_dir/${native}"\nif [ -f "$forge_native" ]; then\n  exec "$forge_native" "$@"\nfi\n`;
}

function cmdFastPath(native: string): string {
  return `@IF EXIST "%~dp0${native}" GOTO forge_native\r\n@GOTO forge_stock\r\n:forge_native\r\n@"%~dp0${native}" %*\r\n@EXIT /B %ERRORLEVEL%\r\n:forge_stock\r\n`;
}

function ps1FastPath(native: string): string {
  return `$forge_dir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n$forge_native=Join-Path $forge_dir '${native}'\nif (Test-Path $forge_native) {\n  if ($MyInvocation.ExpectingInput) {\n    $input | & $forge_native $args\n  } else {\n    & $forge_native $args\n  }\n  exit $LASTEXITCODE\n}\n`;
}

export function patchWindowsShim(
  file: string,
  text: string,
  root: string,
): string | undefined {
  if (text.includes("forge-native.exe")) return text;
  if (!stockShim(file, text)) return undefined;
  const target = readCmdShimTarget(file, text);
  if (!target || !ownWindowsEntry(file, target, root)) return undefined;
  const native = win32.relative(
    win32.dirname(file),
    win32.join(root, "dist", "bin", "forge-native.exe"),
  );
  const forward = native.replaceAll("\\", "/");
  if (/[.]cmd$/.test(file)) return cmdFastPath(native) + text;
  const newline = text.indexOf("\n");
  const insertAt = newline < 0 ? 0 : newline + 1;
  const fast = /[.]ps1$/.test(file) ? ps1FastPath(native) : shFastPath(forward);
  return text.slice(0, insertAt) + fast + text.slice(insertAt);
}

function retargetWindows(
  entry: string,
  root: string,
  isPackageLauncher: (entry: string) => boolean,
  patchPackageLauncher: (
    file: string,
    bytes: Buffer,
    root: string,
  ) => Buffer | undefined,
): void {
  const temporary = join(dirname(entry), `.forge-${process.pid}.new`);
  try {
    if (isPackageLauncher(entry)) {
      const bytes = readFileSync(entry);
      const patched = patchPackageLauncher(entry, bytes, root);
      if (patched === undefined || patched.equals(bytes)) return;
      const mode = statSync(entry).mode;
      rmSync(temporary, { force: true });
      writeFileSync(temporary, patched);
      chmodSync(temporary, mode);
      renameSync(temporary, entry);
      return;
    }
    const text = readFileSync(entry, "utf8");
    const patched = patchWindowsShim(entry, text, root);
    if (patched === undefined || patched === text) return;
    const mode = statSync(entry).mode;
    rmSync(temporary, { force: true });
    writeFileSync(temporary, patched);
    chmodSync(temporary, mode);
    renameSync(temporary, entry);
  } catch {
    rmSync(temporary, { force: true });
  }
}

async function install(): Promise<void> {
  try {
    const own = ownPackage();
    if (!own) return;
    const {
      isPackageLauncher,
      nativeBinaryWorks,
      packageLauncherCandidates,
      patchPackageLauncher,
      stockInstallScript,
    } = await import("../src/assembly/install-native.ts");
    if (!stockInstallScript(process.env)) return;
    if (process.env.FORGE_RUNTIME === "node") return;
    const installed = installedNativeFiles(own.root);
    const source =
      installed && json(installed.manifest)?.version === own.version
        ? installed.binary
        : undefined;
    if (!source || !existsSync(source)) return;
    const native = join(
      own.root,
      "dist",
      "bin",
      process.platform === "win32" ? "forge-native.exe" : "forge-native",
    );
    if (!placeBinary(source, native, own.version, nativeBinaryWorks)) return;
    for (const entry of candidates(own.root, packageLauncherCandidates)) {
      if (process.platform === "win32")
        retargetWindows(
          entry,
          own.root,
          isPackageLauncher,
          patchPackageLauncher,
        );
      else retargetUnix(entry, own.root, native);
    }
  } catch {
    return;
  }
}

if (import.meta.main) await install();
