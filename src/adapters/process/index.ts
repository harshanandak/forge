import type { spawn } from "node:child_process";
import type { Unavailable } from "../../generated/types.ts";
import { dirname, isAbsolute, relative, sep } from "node:path";
import type { ProcessHandoffPort } from "../../ports/process-handoff.ts";
import type {
  DesktopLauncher,
  ProcessPort,
  ProcessResult,
  ResolvedExecutable,
  SpawnOptions,
} from "../../ports/process.ts";
import type { Platform } from "./platform.ts";
import {
  type FileProbe,
  outsideRepository,
  realFileProbe,
  resolveExecutable,
} from "./resolve.ts";
import {
  containmentCapability,
  type ContainmentOptions,
} from "./containment.ts";
import { runProcess } from "./run.ts";
import { createProcessHandoff } from "./handoff.ts";

export { type ProcessErrorCode, ProcessSpawnError } from "./errors.ts";
export { envValue } from "./env.ts";
export { createProcessHandoff } from "./handoff.ts";
export {
  prepareReportSenderCommand,
  senderRuntimeSupported,
  type ReportSenderCommand,
} from "./report-sender-launch.ts";
export type { FileProbe } from "./resolve.ts";
export {
  canProveAdvisoryGit,
  outsideRepository,
  processStartTime,
  processCommandLine,
  processScope,
  processIsGone,
  proveAdvisoryGit,
} from "./resolve.ts";
export { immediateProcessAbort } from "./process-tree.ts";

export function hostNodeExecutable(
  env: Readonly<Record<string, string>>,
): string | undefined {
  if (!process.versions.bun) return process.execPath;
  const windows = process.platform === "win32";
  const candidates = windows
    ? ["C:\\Program Files\\nodejs\\node.exe"]
    : ["/usr/bin/node", "/usr/local/bin/node"];
  for (const candidate of candidates) {
    try {
      const path = realFileProbe.realpath(candidate);
      if (windows && !/\.exe$/i.test(path)) continue;
      if (
        outsideRepository(dirname(candidate), env) &&
        outsideRepository(dirname(path), env)
      )
        return path;
    } catch {
      continue;
    }
  }
  return undefined;
}

export function hostRuntimeVersions(): Readonly<Record<string, string>> {
  return {
    node: process.versions.node,
    bun: process.versions.bun ?? "unavailable",
  };
}

export interface ProcessAdapterOptions extends ContainmentOptions {
  /** Defaults to the running platform; tests pass another to exercise its rules. */
  readonly platform?: Platform;
  readonly probe?: FileProbe;
}

/** The one place programs are started: argument arrays only, PATH/PATHEXT resolution, tree cleanup, no console window. */
export function createProcessPort(
  options: ProcessAdapterOptions = {},
): ProcessPort {
  const platform = options.platform ?? process.platform;
  const probe = options.probe ?? realFileProbe;
  return {
    capability: "forge.process/v1",
    containment: () => containmentCapability(platform, options),
    resolve(
      executable: string,
      env: Readonly<Record<string, string>>,
    ): ResolvedExecutable | Unavailable {
      return resolveExecutable(executable, env, platform, probe);
    },
    async run(
      executable: ResolvedExecutable,
      args: readonly string[],
      spawnOptions: SpawnOptions,
    ): Promise<ProcessResult> {
      if (spawnOptions.leaveDirectory) {
        const from = relative(spawnOptions.leaveDirectory, process.cwd());
        if (from !== ".." && !from.startsWith(".." + sep) && !isAbsolute(from))
          process.chdir(spawnOptions.cwd);
      }
      return runProcess(executable.path, args, spawnOptions, platform, options);
    },
  };
}

/** Desktop handoff deliberately leaves the application running after the CLI exits. */
export function createDesktopLauncher(
  start?: typeof spawn,
  handoff: ProcessHandoffPort = createProcessHandoff(start),
): DesktopLauncher {
  return {
    resolve: (name, env) =>
      resolveExecutable(name, env, process.platform, realFileProbe),
    launch: (executable, args, options) =>
      handoff.start(executable, args, options),
  };
}
