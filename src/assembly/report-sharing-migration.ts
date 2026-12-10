import type { StateOwner } from "../core/state/index.ts";

export const LEGACY_SHARING_NAMESPACE = "~builtin/forge-report-sharing-v1";
export const MIGRATION_BLOCKED_INSTRUCTION =
  "Repair the blocking legacy lease, receipt, or checkpoint history, then retry sharing migration.";

export type LegacySharingMigration =
  | { status: "absent" }
  | {
      status: "retired";
      watermark: number;
      throughSequence: number;
      at: string;
    }
  | { status: "busy" }
  | {
      status: "blocked";
      code: "migration-blocked";
      legacyWatermark: number;
      instruction: typeof MIGRATION_BLOCKED_INSTRUCTION;
    }
  | { status: "unavailable" };

export function retireLegacySharing(
  _owner: StateOwner,
): LegacySharingMigration {
  return { status: "unavailable" };
}

export function sharingSendable(_owner: StateOwner | undefined): boolean {
  return false;
}
