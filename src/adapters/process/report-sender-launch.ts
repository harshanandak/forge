import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
} from "node:path";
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

export function prepareReportSenderCommand(
  runtime: SenderRuntime = process,
  moduleUrl: URL = new URL(import.meta.url),
): ReportSenderCommand | undefined {
  if (!senderRuntimeSupported(runtime) || !isAbsolute(runtime.execPath)) return;

  try {
    const adapter = fileURLToPath(moduleUrl);
    const dist = resolve(dirname(adapter), "../../..");
    if (extname(adapter) !== ".js" || basename(dist) !== "dist") return;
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
