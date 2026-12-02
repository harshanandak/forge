import {
  eligibleClosedDay,
  publicLine,
} from "../../field-reports/src/contract.ts";
import { buildFieldReportBatch } from "../blocks/report/export.ts";
import type { StateOwner } from "../core/state/index.ts";
import { sharingSnapshot } from "./report-sharing-observations.ts";
import {
  SHARING_NAMESPACE,
  SHARING_POLICY_VERSION,
  sharingTimestamp,
} from "./report-sharing.ts";

const EMPTY_PREVIEW = { body: null, byteCount: 0, example: publicLine("bug") };

export async function readSharing(
  owner: StateOwner | undefined,
  dnt: string | undefined,
  preview: boolean,
): Promise<unknown> {
  const now = Date.now();
  const { enabled, revision, reason, days, day } = sharingSnapshot(
    owner,
    dnt,
    now,
  );
  if (!preview)
    return {
      enabled,
      revision,
      reason,
      policyVersion: SHARING_POLICY_VERSION,
      lastSuccessfulBatchDay: null,
      nextEligibleAttempt: null,
    };
  if (reason !== "ready") return EMPTY_PREVIEW;
  const oldest = days.find((entry) => eligibleClosedDay(entry.day, day));
  if (!oldest) return EMPTY_PREVIEW;
  try {
    const { body } = await buildFieldReportBatch(
      {
        installId: oldest.installId,
        day: sharingTimestamp(oldest.day).slice(0, 10),
        reports: oldest.rows,
      },
      now,
    );
    return owner?.get(SHARING_NAMESPACE, "policy")?.revision === revision
      ? { body, byteCount: Buffer.byteLength(body) }
      : EMPTY_PREVIEW;
  } catch {
    return EMPTY_PREVIEW;
  }
}
