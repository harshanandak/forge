import {
  eligibleClosedDay,
  publicLine,
} from "../../field-reports/src/contract.ts";
import { buildFieldReportBatch } from "../blocks/report/export.ts";
import type { StateOwner } from "../core/state/index.ts";
import { refuse } from "../core/trust/index.ts";
import { record } from "../surface/dispatch.ts";
import { currentSender, reusableFrozen } from "./report-delivery-state.ts";
import {
  LEGACY_SHARING_NAMESPACE,
  MIGRATION_STATUS_KEY,
} from "./report-sharing-migration.ts";
import {
  sharingSnapshot,
  type SharingSuppression,
} from "./report-sharing-observations.ts";
import {
  LEGACY_MARKER_KEY,
  parseLegacyMarker,
  SHARING_NAMESPACE,
  SHARING_POLICY_VERSION,
  sharingTimestamp,
  wireFingerprinter,
  wireInstallId,
} from "./report-sharing.ts";

const EMPTY_PREVIEW = { body: null, byteCount: 0, example: publicLine("bug") };
const PREVIEW_UNAVAILABLE = "Report preview is unavailable.";

function blockedMigration(owner: StateOwner, watermark: number): boolean {
  const fields = record(
    owner.get(SHARING_NAMESPACE, MIGRATION_STATUS_KEY)?.value,
  );
  return (
    fields !== undefined &&
    Object.keys(fields).length === 3 &&
    fields.version === 1 &&
    fields.code === "migration-blocked" &&
    fields.legacyWatermark === watermark
  );
}

function migrationGate(owner: StateOwner | undefined) {
  if (!owner)
    return { reason: undefined, sendable: false as boolean | undefined };
  try {
    const retirement = owner.namespaceRetirement(LEGACY_SHARING_NAMESPACE);
    if (retirement.status === "invalid")
      return { reason: "migration-blocked" as const, sendable: false };
    if (retirement.status === "live") {
      return {
        reason: blockedMigration(owner, retirement.watermark)
          ? ("migration-blocked" as const)
          : undefined,
        sendable: false,
      };
    }
    if (retirement.status !== "retired")
      return { reason: undefined, sendable: undefined };
    const marker = owner.get(SHARING_NAMESPACE, LEGACY_MARKER_KEY);
    if (!marker) return { reason: undefined, sendable: undefined };
    const parsed = parseLegacyMarker(marker.value);
    const revision = owner.get(SHARING_NAMESPACE, "policy")?.revision ?? 0;
    const reconfirm =
      marker.revision === 1 &&
      parsed?.wasEnabled === true &&
      revision <= parsed.reconfirmRevision;
    return reconfirm
      ? { reason: "reconfirm" as const, sendable: false }
      : { reason: undefined, sendable: undefined };
  } catch {
    return { reason: "migration-blocked" as const, sendable: false };
  }
}

export async function readSharing(
  owner: StateOwner | undefined,
  dnt: SharingSuppression,
  preview: boolean,
): Promise<unknown> {
  const now = Date.now();
  let snapshot: ReturnType<typeof sharingSnapshot>;
  try {
    snapshot = sharingSnapshot(owner, dnt, now);
  } catch (error) {
    if (!preview) throw error;
    refuse("UNAVAILABLE", PREVIEW_UNAVAILABLE);
  }
  const {
    enabled: consented,
    revision,
    reason: snapshotReason,
    confirmation,
    consentAt,
    days,
    usageDays,
    day,
    install,
  } = snapshot;
  const gate = migrationGate(owner);
  const structuralReason = gate.reason;
  const sendable = gate.sendable ?? consented;
  const enabled = structuralReason === undefined && consented && sendable;
  const reason =
    structuralReason ??
    (consented && !sendable ? ("off" as const) : snapshotReason);
  if (!preview)
    return {
      enabled,
      revision,
      reason,
      confirmation,
      consentAt,
      policyVersion: SHARING_POLICY_VERSION,
      lastSuccessfulBatchDay: null,
      nextEligibleAttempt: null,
    };
  if (reason === "invalid-pending")
    refuse("UNAVAILABLE", "Report preview data is invalid.");
  if (reason === "clock")
    refuse("UNAVAILABLE", "The device clock is invalid for report preview.");
  if (reason !== "ready" || !install) return EMPTY_PREVIEW;
  const oldest = days.find((entry) => eligibleClosedDay(entry.day, day));
  if (!oldest) return EMPTY_PREVIEW;
  const senderRecord = owner?.get(SHARING_NAMESPACE, "sender");
  const prior = currentSender(senderRecord?.value, revision, oldest.day);
  if (prior === null) return EMPTY_PREVIEW;
  const slot = owner?.getPrivate(SHARING_NAMESPACE, "frozen");
  const revisionOf = (key: string) =>
    owner?.get(SHARING_NAMESPACE, key)?.revision;
  const unchanged = () =>
    revisionOf("policy") === revision &&
    revisionOf("sender") === senderRecord?.revision;
  if (slot) {
    const frozen = await reusableFrozen(slot, revision, oldest.day, prior, now);
    if (frozen !== undefined) {
      if (!frozen || !unchanged()) return EMPTY_PREVIEW;
      return { body: frozen.body, byteCount: Buffer.byteLength(frozen.body) };
    }
  }
  if (prior?.day === oldest.day && prior.attempts > 0) return EMPTY_PREVIEW;
  try {
    const fingerprintFor = wireFingerprinter(install, oldest.day);
    const usageDay = usageDays.find((entry) => entry.day === oldest.day);
    const { body, rejectedRows } = await buildFieldReportBatch(
      {
        installId: wireInstallId(install, oldest.day),
        day: sharingTimestamp(oldest.day).slice(0, 10),
        reports: oldest.rows.map((row) => ({
          ...row,
          fingerprint: fingerprintFor(row.fingerprint),
        })),
        ...(usageDay && Object.keys(usageDay.opCounts).length
          ? {
              usage: {
                day: sharingTimestamp(oldest.day).slice(0, 10),
                opCounts: usageDay.opCounts,
              },
            }
          : {}),
      },
      now,
    );
    if (rejectedRows.length > 0) refuse("UNAVAILABLE", PREVIEW_UNAVAILABLE);
    return unchanged()
      ? { body, byteCount: Buffer.byteLength(body) }
      : EMPTY_PREVIEW;
  } catch {
    refuse("UNAVAILABLE", PREVIEW_UNAVAILABLE);
  }
}
