import type { StateClient } from "../../ports/state.ts";
import type { ReportKind } from "./fingerprint.ts";
import type { PreparedOccurrence } from "./store.ts";

export interface ReportInput {
  readonly message: string;
  readonly kind?: ReportKind;
}

export interface ReportConfigureHost {
  configure(): Promise<{ level: "local" | "debug"; revision: number }>;
}

export interface ReportConfigureServices {
  readonly state: { readonly host: ReportConfigureHost };
}

export interface ReportShowInput {
  readonly fingerprint: string;
  readonly bundle?: boolean;
}

export interface ReportShowServices {
  readonly state: { readonly host: { show(): unknown } };
}

export interface ReportHost {
  readonly labels: readonly string[];
  readonly context: Readonly<Record<string, string>>;
  readonly project?: string;
  saveDebug?(occurrence: PreparedOccurrence): boolean;
  now(): number;
}

export interface ReportServices {
  readonly state: Pick<StateClient, "get" | "put"> & {
    readonly host: ReportHost;
  };
  readonly crypto: { sha256(text: string): string };
}
