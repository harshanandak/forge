import { ForgeFailure } from "../contract/failure.ts";
import type { StateOwner } from "../core/state/index.ts";
import { refuse } from "../core/trust/index.ts";
import type { BatchEntry } from "../ports/state.ts";
import { record } from "../surface/dispatch.ts";
import {
  currentSharing,
  LEGACY_MARKER_KEY,
  parseLegacyMarker,
  SHARING_NAMESPACE,
} from "./report-sharing.ts";
import { REPORT_ACTOR } from "./reports.ts";

export const LEGACY_SHARING_NAMESPACE = "~builtin/forge-report-sharing-v1";
export const MIGRATION_STATUS_KEY = "migration-status";
export const MIGRATION_BLOCKED_INSTRUCTION =
  "Repair the blocking legacy lease, receipt, or checkpoint history, then retry sharing migration.";

const MIGRATION_VERSION = 1;
const BLOCKED_CODE = "migration-blocked";
const PERMANENT_RETIREMENT_REFUSALS = [
  /lease history/u,
  /request receipt/u,
  /checkpoint coverage/u,
  /checkpoint commitment/u,
];
const BUSY_PATTERN = /busy|locked/u;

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
      code: typeof BLOCKED_CODE;
      legacyWatermark: number;
      instruction: typeof MIGRATION_BLOCKED_INSTRUCTION;
    }
  | { status: "unavailable" };

type BlockedMigration = Extract<LegacySharingMigration, { status: "blocked" }>;

function blockedOutcome(legacyWatermark: number): BlockedMigration {
  return {
    status: "blocked",
    code: BLOCKED_CODE,
    legacyWatermark,
    instruction: MIGRATION_BLOCKED_INSTRUCTION,
  };
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isBusy(error: unknown): boolean {
  if (error instanceof ForgeFailure && error.error.code === "REVISION_CONFLICT")
    return true;
  return BUSY_PATTERN.test(failureMessage(error));
}

function isPermanentRetirementRefusal(error: unknown): boolean {
  return (
    error instanceof ForgeFailure &&
    error.error.code === "INPUT_INVALID" &&
    PERMANENT_RETIREMENT_REFUSALS.some((pattern) =>
      pattern.test(failureMessage(error)),
    )
  );
}

function blockedStatusMatches(owner: StateOwner, watermark: number): boolean {
  const fields = record(
    owner.get(SHARING_NAMESPACE, MIGRATION_STATUS_KEY)?.value,
  );
  return (
    fields !== undefined &&
    Object.keys(fields).length === 3 &&
    fields.version === MIGRATION_VERSION &&
    fields.code === BLOCKED_CODE &&
    fields.legacyWatermark === watermark
  );
}

function persistBlockedStatus(owner: StateOwner, watermark: number): void {
  try {
    const existing = owner.get(SHARING_NAMESPACE, MIGRATION_STATUS_KEY);
    owner.putMany(
      SHARING_NAMESPACE,
      [
        {
          key: MIGRATION_STATUS_KEY,
          expectRevision: existing?.revision ?? 0,
          value: {
            version: MIGRATION_VERSION,
            code: BLOCKED_CODE,
            legacyWatermark: watermark,
          },
        },
      ],
      REPORT_ACTOR,
    );
  } catch {
    return;
  }
}

function clearBlockedStatus(owner: StateOwner): void {
  try {
    const existing = owner.get(SHARING_NAMESPACE, MIGRATION_STATUS_KEY);
    if (existing)
      owner.putMany(SHARING_NAMESPACE, [], REPORT_ACTOR, {
        removals: [
          { key: MIGRATION_STATUS_KEY, expectRevision: existing.revision },
        ],
      });
  } catch {
    return;
  }
}

function disabledPolicyValue(value: unknown): Record<string, unknown> {
  const fields = record(value);
  if (!fields) return { enabled: false };
  const rest = { ...fields };
  delete rest.confirmation;
  return { ...rest, enabled: false };
}

function policyPostdatesMarker(owner: StateOwner, revision: number): boolean {
  const updated = `${SHARING_NAMESPACE}:record.updated@1`;
  const events = owner.events(SHARING_NAMESPACE);
  const index = (key: string, eventRevision: number) =>
    events.findIndex(
      (event) =>
        event.type === updated &&
        event.key === key &&
        event.revision === eventRevision,
    );
  const marker = index(LEGACY_MARKER_KEY, 1);
  return marker !== -1 && index("policy", revision) > marker;
}

function trustedReenable(owner: StateOwner, revision: number): boolean {
  const pending = owner.getPrivate(SHARING_NAMESPACE, "pending");
  return (
    currentSharing(owner).enabled &&
    (pending === undefined || pending.epoch === revision) &&
    policyPostdatesMarker(owner, revision)
  );
}

function invalidateConsent(owner: StateOwner, wasEnabled: boolean): boolean {
  const marker = owner.get(SHARING_NAMESPACE, LEGACY_MARKER_KEY);
  if (marker) {
    const parsed =
      marker.revision === 1 ? parseLegacyMarker(marker.value) : undefined;
    if (!parsed || parsed.wasEnabled !== wasEnabled) return false;
    const policy = owner.get(SHARING_NAMESPACE, "policy");
    const privateCleared =
      owner.getPrivate(SHARING_NAMESPACE, "identity") === undefined &&
      owner.getPrivate(SHARING_NAMESPACE, "pending") === undefined;
    if (!policy) return parsed.reconfirmRevision === 0 && privateCleared;
    if (
      record(policy.value)?.enabled === false &&
      policy.revision === parsed.reconfirmRevision &&
      privateCleared
    )
      return true;
    return (
      policy.revision > parsed.reconfirmRevision &&
      trustedReenable(owner, policy.revision)
    );
  }
  const policy = owner.get(SHARING_NAMESPACE, "policy");
  const expectRevision = policy?.revision ?? 0;
  const disabledRevision = expectRevision + 1;
  const entries: BatchEntry[] = [];
  if (policy)
    entries.push({
      key: "policy",
      expectRevision,
      value: disabledPolicyValue(policy.value),
    });
  entries.push({
    key: LEGACY_MARKER_KEY,
    expectRevision: 0,
    value: {
      version: MIGRATION_VERSION,
      wasEnabled,
      reconfirmRevision: policy ? disabledRevision : 0,
    },
  });
  const epoch = policy ? disabledRevision : 1;
  owner.putMany(SHARING_NAMESPACE, entries, REPORT_ACTOR, {
    ...(policy
      ? {
          admit: (records: readonly { revision: number }[]) => {
            if (records[0]?.revision !== disabledRevision)
              refuse(
                "REVISION_CONFLICT",
                "The sharing policy history changed.",
              );
          },
        }
      : {}),
    private: [
      { key: "identity", epoch, value: null },
      { key: "pending", epoch, value: null },
    ],
  });
  return true;
}

function migrate(owner: StateOwner): LegacySharingMigration {
  const retirement = owner.namespaceRetirement(LEGACY_SHARING_NAMESPACE);
  if (retirement.status === "absent") return { status: "absent" };
  if (retirement.status === "retired")
    return {
      status: "retired",
      watermark: retirement.watermark,
      throughSequence: retirement.throughSequence,
      at: retirement.at,
    };
  if (retirement.status === "invalid") return { status: "unavailable" };
  const watermark = retirement.watermark;
  if (blockedStatusMatches(owner, watermark)) return blockedOutcome(watermark);
  const wasEnabled =
    record(owner.get(LEGACY_SHARING_NAMESPACE, "policy")?.value)?.enabled ===
    true;
  if (!invalidateConsent(owner, wasEnabled)) return { status: "unavailable" };
  try {
    owner.withoutBusyWait(() =>
      owner.retireNamespace(LEGACY_SHARING_NAMESPACE, REPORT_ACTOR),
    );
  } catch (error) {
    if (isPermanentRetirementRefusal(error)) {
      persistBlockedStatus(owner, watermark);
      return blockedOutcome(watermark);
    }
    throw error;
  }
  const settled = owner.namespaceRetirement(LEGACY_SHARING_NAMESPACE);
  if (settled.status !== "retired") return { status: "unavailable" };
  clearBlockedStatus(owner);
  return {
    status: "retired",
    watermark: settled.watermark,
    throughSequence: settled.throughSequence,
    at: settled.at,
  };
}

export function retireLegacySharing(owner: StateOwner): LegacySharingMigration {
  try {
    return owner.withoutBusyWait(() => migrate(owner));
  } catch (error) {
    if (isBusy(error)) return { status: "busy" };
    return { status: "unavailable" };
  }
}

export function sharingSendable(owner: StateOwner | undefined): boolean {
  if (!owner) return false;
  try {
    const retirement = owner.namespaceRetirement(LEGACY_SHARING_NAMESPACE);
    if (retirement.status === "live" || retirement.status === "invalid")
      return false;
    return currentSharing(owner).enabled;
  } catch {
    return false;
  }
}

export function sharingSendableStrict(owner: StateOwner | undefined): boolean {
  if (!owner) return false;
  const retirement = owner.namespaceRetirement(LEGACY_SHARING_NAMESPACE);
  if (retirement.status === "live" || retirement.status === "invalid")
    return false;
  return currentSharing(owner).enabled;
}
