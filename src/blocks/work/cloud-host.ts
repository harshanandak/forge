import type { CommandPolicy } from "../../ports/cloud-http.ts";
import { BOUND_LANES } from "./bound-lane-ops.ts";
export function isBoundLane(op: string): boolean {
  return BOUND_LANES.has(op);
}
export type {
  CommandRefusalCode,
  CommandWire,
  CloudRefusalReasonId,
} from "./cloud-refusal.ts";
export { isCloudRefusalReasonId } from "./cloud-refusal.ts";
export { isCloudDeliveryPolicy } from "./cloud-delivery-policy.ts";
import {
  INTENT_CONFLICT_MESSAGE,
  INTENT_EXPIRED_MESSAGE,
} from "../../contract/retry-key.ts";
import {
  checkedCloudRefusalReason,
  safeCloudCommands,
  laneRefusalMessages,
  REOPEN_DISABLED,
  type CloudRefusalReasonId,
} from "./cloud-refusal.ts";
export const reasonMessages: Readonly<Record<CloudRefusalReasonId, string>> =
  Object.freeze({
    ...laneRefusalMessages,
    "claim.reopen_disabled": REOPEN_DISABLED,
    "claim.ttl_exceeds_token":
      "The claim duration (--ttl-seconds) exceeds the device token expiry. Pass a smaller --ttl-seconds or mint a longer-lived token.",
    "guard.epoch_changed": "Home epoch changed.",
    "guard.deadline_passed": "Command deadline passed.",
    "intent.conflict": INTENT_CONFLICT_MESSAGE,
    "intent.expired": INTENT_EXPIRED_MESSAGE,
    "receipt.delivery_mismatch":
      "Add or correct the newest delivers link so it points to the pull request being closed in the admitted repository.",
    "receipt.pr_open": "Pull request is not merged (it is open)",
    "receipt.pr_closed_unmerged":
      "Pull request is not merged (it was closed without merging)",
    "store.unregistered_table":
      "The cloud project contains an unregistered storage table. Ask the project owner to inspect the store.",
  });

export function cloudCommandPolicy(op: string): CommandPolicy {
  return {
    retry: safeCloudCommands.includes(op) ? "safe" : "reconcile_first",
    reason: (id, code, intent, guarded) =>
      checkedCloudRefusalReason(id, code, op, intent, guarded),
  };
}
export type { DefaultLaneSnapshot } from "./lane-admission.ts";
