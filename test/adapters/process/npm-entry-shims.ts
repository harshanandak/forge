import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface NpmEntryShims {
  readonly sh: string;
  readonly cmd: string;
  readonly ps1: string;
}

function stockSh(target: string): string {
  return `#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\n\ncase \`uname\` in\n    *CYGWIN*|*MINGW*|*MSYS*)\n        if command -v cygpath > /dev/null 2>&1; then\n            basedir=\`cygpath -w "$basedir"\`\n        fi\n    ;;\nesac\n\nif [ -x "$basedir/node" ]; then\n  exec "$basedir/node"  "$basedir/${target}" "$@"\nelse \n  exec node  "$basedir/${target}" "$@"\nfi\n`;
}

function stockCmd(target: string): string {
  return `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*\r\n`;
}

function stockPs1(target: string): string {
  return `#!/usr/bin/env pwsh\n$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n\n$exe=""\nif ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {\n  $exe=".exe"\n}\n$ret=0\nif (Test-Path "$basedir/node$exe") {\n  if ($MyInvocation.ExpectingInput) {\n    $input | & "$basedir/node$exe"  "$basedir/${target}" $args\n  } else {\n    & "$basedir/node$exe"  "$basedir/${target}" $args\n  }\n  $ret=$LASTEXITCODE\n} else {\n  if ($MyInvocation.ExpectingInput) {\n    $input | & "node$exe"  "$basedir/${target}" $args\n  } else {\n    & "node$exe"  "$basedir/${target}" $args\n  }\n  $ret=$LASTEXITCODE\n}\nexit $ret\n`;
}

export function installNpmEntryShims(
  root: string,
  packageRoot: string,
): NpmEntryShims {
  const modules = join(root, "node_modules");
  const packageLink = join(modules, "@southbrick", "forge");
  mkdirSync(join(modules, "@southbrick"), { recursive: true });
  symlinkSync(packageRoot, packageLink, "junction");
  const bin = join(modules, ".bin");
  mkdirSync(bin, { recursive: true });
  const forward = "../@southbrick/forge/dist/bin/forge.js";
  const backward = "..\\@southbrick\\forge\\dist\\bin\\forge.js";
  const sh = join(bin, "forge");
  const cmd = join(bin, "forge.cmd");
  const ps1 = join(bin, "forge.ps1");
  writeFileSync(sh, stockSh(forward));
  writeFileSync(cmd, stockCmd(backward));
  writeFileSync(ps1, stockPs1(forward));
  return { sh, cmd, ps1 };
}
