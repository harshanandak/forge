import { refuse, type OwnerApproval } from "../core/trust/index.ts";

export interface ReportConfiguration {
  readonly level: "local" | "debug";
  readonly tracker?: string;
  readonly fingerprint?: string;
  readonly issue?: string;
}

interface Settings {
  readonly level: ReportConfiguration["level"];
  readonly tracker?: { root: string; storeId: string; projectId: string };
  readonly links: Readonly<Record<string, string>>;
}

interface PreparedSettings {
  readonly binding: Readonly<Record<string, unknown>>;
  readonly ask: string;
  apply(approval: OwnerApproval): Promise<{
    level: ReportConfiguration["level"];
    revision: number;
  }>;
}

export function readReportSettings(_value: unknown): Settings {
  refuse("UNAVAILABLE", "Report settings are not implemented.");
}

export async function prepareReportSettings(
  _deviceRoot: string,
  _op: string,
  _input: ReportConfiguration,
  _home: string | undefined,
  _signal?: AbortSignal,
): Promise<PreparedSettings> {
  await Promise.resolve();
  refuse("UNAVAILABLE", "Report settings are not implemented.");
}
