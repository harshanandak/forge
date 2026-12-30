import { dirname, extname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ResolvedExecutable } from "../../ports/process.ts";
import { realFileProbe } from "./resolve.ts";

interface SenderRuntime {
  readonly execPath: string;
  readonly versions: { readonly node: string; readonly bun?: string };
}

export interface ReportSenderCommand {
  readonly executable: ResolvedExecutable;
  readonly senderModule: string;
}

export function senderRuntimeSupported(
  runtime: SenderRuntime = process,
): boolean {
  const version = /^(\d+)\.(\d+)\.\d+$/.exec(runtime.versions.node);
  const major = Number(version?.[1]);
  const minor = Number(version?.[2]);
  return (
    runtime.versions.bun === undefined &&
    (major >= 26 || (major === 24 && minor >= 15))
  );
}

function launcherDist(path: string): string | undefined {
  return /^(.*[\\/]dist)[\\/]src[\\/].*\.js$/.exec(path)?.[1];
}

export function linuxTunnelLauncher(
  moduleUrl: URL = new URL(import.meta.url),
): string {
  const path = fileURLToPath(moduleUrl);
  const dist = launcherDist(path);
  return dist === undefined
    ? join(dirname(path), `linux-tunnel${extname(path)}`)
    : join(dist, "src/adapters/process/linux-tunnel.js");
}

export function prepareReportSenderCommand(
  runtime: SenderRuntime = process,
  moduleUrl: URL = new URL(import.meta.url),
): ReportSenderCommand | undefined {
  if (!senderRuntimeSupported(runtime) || !isAbsolute(runtime.execPath)) return;

  try {
    const dist = launcherDist(fileURLToPath(moduleUrl));
    if (dist === undefined) return;
    const senderModule = join(
      realFileProbe.realpath(dist),
      "bin",
      "forge-report-sender.js",
    );
    if (
      realFileProbe.realpath(senderModule) !== senderModule ||
      !realFileProbe.isFile(senderModule)
    )
      return;
    const path = realFileProbe.realpath(runtime.execPath);
    if (!realFileProbe.isFile(path) || !realFileProbe.isExecutable(path))
      return;
    return { executable: { kind: "resolved", path }, senderModule };
  } catch {
    return;
  }
}
