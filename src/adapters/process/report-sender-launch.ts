import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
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

interface SenderRuntime {
  readonly execPath: string;
  readonly versions: { readonly node: string; readonly bun?: string };
}

export interface ReportSenderCommand {
  readonly executable: ResolvedExecutable;
  readonly senderModule: string;
}

export function prepareReportSenderCommand(
  runtime: SenderRuntime = process,
  moduleUrl: URL = new URL(import.meta.url),
): ReportSenderCommand | undefined {
  const version = /^(\d+)\.(\d+)\.\d+$/.exec(runtime.versions.node);
  const major = Number(version?.[1]);
  const minor = Number(version?.[2]);
  if (
    runtime.versions.bun !== undefined ||
    !isAbsolute(runtime.execPath) ||
    !(major >= 26 || (major === 24 && minor >= 15))
  )
    return;

  try {
    const adapter = fileURLToPath(moduleUrl);
    const dist = resolve(dirname(adapter), "../../..");
    if (extname(adapter) !== ".js" || basename(dist) !== "dist") return;
    const senderModule = join(
      realpathSync.native(dist),
      "bin",
      "forge-report-sender.js",
    );
    if (
      !lstatSync(senderModule).isFile() ||
      realpathSync.native(senderModule) !== senderModule
    )
      return;
    const path = realpathSync.native(runtime.execPath);
    if (!lstatSync(path).isFile()) return;
    accessSync(path, constants.X_OK);
    return { executable: { kind: "resolved", path }, senderModule };
  } catch {
    return;
  }
}
