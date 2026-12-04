import {
  eligibleClosedDay,
  publicLine,
} from "../../field-reports/src/contract.ts";
import { buildFieldReportBatch } from "../blocks/report/export.ts";
import type { StateOwner } from "../core/state/index.ts";
import { refuse } from "../core/trust/index.ts";
import { sharingSnapshot } from "./report-sharing-observations.ts";
import {
  SHARING_NAMESPACE,
  SHARING_POLICY_VERSION,
  sharingTimestamp,
  wireFingerprinter,
  wireInstallId,
} from "./report-sharing.ts";

const EMPTY_PREVIEW = { body: null, byteCount: 0, example: publicLine("bug") };
const PREVIEW_UNAVAILABLE = "Report preview is unavailable.";

export async function readSharing(
  owner: StateOwner | undefined,
  dnt: string | undefined,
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
    enabled,
    revision,
    reason,
    confirmation,
    consentAt,
    days,
    day,
    install,
  } = snapshot;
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
  try {
    const fingerprintFor = wireFingerprinter(install, oldest.day);
    const { body, rejectedRows } = await buildFieldReportBatch(
      {
        installId: wireInstallId(install, oldest.day),
        day: sharingTimestamp(oldest.day).slice(0, 10),
        reports: oldest.rows.map((row) => ({
          ...row,
          fingerprint: fingerprintFor(row.fingerprint),
        })),
      },
      now,
    );
    if (rejectedRows.length > 0) refuse("UNAVAILABLE", PREVIEW_UNAVAILABLE);
    return owner?.get(SHARING_NAMESPACE, "policy")?.revision === revision
      ? { body, byteCount: Buffer.byteLength(body) }
      : EMPTY_PREVIEW;
  } catch {
    refuse("UNAVAILABLE", PREVIEW_UNAVAILABLE);
  }
}
