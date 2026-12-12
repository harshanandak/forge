import type { BatchEntry, StateClient } from "../../ports/state.ts";
import type { ReportKind } from "./fingerprint.ts";
import type { PreparedOccurrence } from "./store.ts";

export interface ReportInput {
  readonly message: string;
  readonly kind?: ReportKind;
  readonly op?: string;
  readonly code?: string;
  readonly auto?: boolean;
}

export interface ReportConfigureHost {
  configure(): Promise<{ level: "local" | "debug"; revision: number }>;
}

export interface ReportConfigureServices {
  readonly state: { readonly host: ReportConfigureHost };
}

export interface ReportShowServices {
  readonly state: { readonly host: { show(): unknown } };
}

export interface ReportTopServices {
  readonly state: { readonly host: { top(): unknown } };
}

export interface ReportPromoteServices {
  readonly state: { readonly host: { promote(): unknown } };
}

export interface ReportSharingHost {
  sharing(): Promise<unknown>;
}

export interface ReportHost {
  readonly labels: readonly string[];
  readonly context: Readonly<Record<string, string>>;
  readonly project?: string;
  saveDebug?(occurrence: PreparedOccurrence): boolean;
  observe?(fingerprint: string, kind: ReportKind): void;
  now(): number;
}

export interface ReportServices {
  readonly state: Pick<StateClient, "get" | "put"> & {
    readonly putMany?: (entries: readonly BatchEntry[]) => unknown;
    readonly host: ReportHost;
  };
  readonly crypto: { sha256(text: string): string };
}
