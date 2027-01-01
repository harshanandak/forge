import { powerShellArgs } from "../powershell.ts";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";

export function processes(folder: string) {
  if (process.platform === "win32") {
    const output = execFileSync(
      "powershell.exe",
      powerShellArgs(
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { $_.CommandLine }",
      ),
      { encoding: "utf8", timeout: 3000, windowsHide: true },
    );
    return output
      .split(/\r?\n/)
      .filter(
        (line) =>
          line.includes(folder) ||
          line.includes(JSON.stringify(folder).slice(1, -1)),
      );
  }
  return execFileSync("ps", ["-eww", "-o", "pid=,stat=,args="], {
    encoding: "utf8",
    timeout: 3000,
  })
    .split("\n")
    .filter((line) => line.includes(folder) && !/^\s*\d+\s+Z/.test(line));
}
export const probePid = (pid: number) =>
  process.platform === "win32" ? pid : -pid;
export const packedCommand = (bin: string): [string, ...string[]] => [
  "node",
  process.platform === "win32" && !bin.endsWith(".js")
    ? join(
        dirname(bin),
        "..",
        "@southbrick",
        "forge",
        "dist",
        "bin",
        "forge.js",
      )
    : bin,
];
export const isolatedHome = (root: string) => ({
  HOME: root,
  TMPDIR: root,
  USERPROFILE: root,
  TEMP: root,
  TMP: root,
  PATH: process.env.PATH,
});
