import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { probeExecutable } from "../adapters/process/probe.ts";

type NativeInstall = { manifest: string; binary: string };

export function installedNativeFiles(start: string): NativeInstall | undefined {
  try {
    const name = `forge-workflow-${process.platform}-${process.arch}`;
    const require = createRequire(start);
    const manifest = require.resolve(`${name}/package.json`);
    return {
      manifest,
      binary: join(
        dirname(manifest),
        process.platform === "win32" ? "forge-native.exe" : "forge-native",
      ),
    };
  } catch {
    return undefined;
  }
}

export function nativeBinaryWorks(target: string, version: string): boolean {
  const run = probeExecutable(target, ["--version"], 5_000);
  return !run.failed && run.status === 0 && run.stdout.trim() === version;
}
