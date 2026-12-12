import {
  createProcessHandoff,
  envValue,
  prepareReportSenderCommand,
  type ReportSenderCommand,
} from "../adapters/process/index.ts";
import type { ProcessHandoffPort } from "../ports/process-handoff.ts";
import { openPrivateDeviceRoot } from "./state.ts";
import { reportSuppressors } from "./report-suppressors.ts";

type Env = Readonly<Record<string, string>>;
type Start = ProcessHandoffPort["start"];

interface PreparedReportSender {
  readonly executable: Parameters<Start>[0];
  readonly argv: Parameters<Start>[1];
  readonly options: Parameters<Start>[2];
  close(): void;
}

interface ReportSenderLauncher {
  prepare(deviceRoot: string, env: Env): PreparedReportSender | undefined;
  launch(deviceRoot: string, env: Env, signal?: AbortSignal): Promise<boolean>;
}

export function createReportSenderLauncher(
  command: () => ReportSenderCommand | undefined = prepareReportSenderCommand,
  handoff: ProcessHandoffPort = createProcessHandoff(),
): ReportSenderLauncher {
  const platform = process.platform;
  const platformEnv =
    platform === "win32" ? ["SystemRoot", "WINDIR"] : ["LANG", "LC_ALL"];
  function prepare(
    deviceRoot: string,
    env: Env,
  ): PreparedReportSender | undefined {
    const program = command();
    if (!program) return;
    const childEnv: Record<string, string> = reportSuppressors(env, platform);
    for (const name of platformEnv) {
      const value = envValue(env, name, platform);
      if (value !== undefined) childEnv[name] = value;
    }
    try {
      const device = openPrivateDeviceRoot(deviceRoot);
      return {
        executable: program.executable,
        argv: [program.senderModule, device.root],
        options: { cwd: device.root, env: childEnv },
        close: () => device.close(),
      };
    } catch {
      return;
    }
  }

  return {
    prepare,
    async launch(deviceRoot, env, signal) {
      if (signal?.aborted) return false;
      const prepared = prepare(deviceRoot, env);
      if (!prepared) return false;
      try {
        const { executable, argv, options } = prepared;
        if (
          platform === "win32" ||
          options.env.DO_NOT_TRACK === "1" ||
          options.env.FORGE_REPORTS_DEBUG === "1" ||
          options.env.FORGE_NO_TELEMETRY === "1"
        )
          return false;
        await handoff.start(executable, argv, {
          ...options,
          ...(signal && { signal }),
        });
        return true;
      } finally {
        prepared.close();
      }
    },
  };
}
