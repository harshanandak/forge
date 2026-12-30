import type { HomeCapabilities, EditGuard } from "../../ports/cloud-http.ts";
import type { AmbientContext } from "../../generated/types.ts";

export interface CommandWire {
  readonly labelOrder?: readonly string[];
  readonly requestId: string;
  readonly op: string;
  readonly input: unknown;
  readonly context: AmbientContext;
  readonly replayOnly?: true;
  readonly dryRun?: boolean;
  readonly closeRevision?: number | "replay";
  readonly includeDeliveryPolicy?: true;
}
export type CommandRefusalCode =
  | "QUOTA_EXHAUSTED"
  | "RATE_LIMITED"
  | "STORAGE_LIMIT_EXCEEDED"
  | "APPROVAL_REQUIRED"
  | "INPUT_INVALID"
  | "CONTEXT_MISSING"
  | "UNKNOWN_COMMAND"
  | "NOT_FOUND"
  | "INPUT_CONFLICT"
  | "RECEIPT_REQUIRED"
  | "RECEIPT_INVALID"
  | "RECEIPT_HEAD_MISMATCH"
  | "PR_NOT_MERGED"
  | "REVISION_CONFLICT"
  | "LEASE_HELD"
  | "CLAIM_BLOCKED"
  | "LEASE_NOT_HELD"
  | "LEASE_STALE"
  | "LEASE_EXPIRED"
  | "INTERNAL"
  | "UNAVAILABLE"
  | "AUTH_REQUIRED"
  | "AUTH_INVALID"
  | "AUTH_REVOKED"
  | "AUTH_EXPIRED"
  | "AUTH_DEVICE_MISMATCH"
  | "AUTH_FORBIDDEN";

export const laneRefusalMessages = {
  "lane.stop_unsupported":
    "lane.stop is not supported yet on this connected project. Nothing was stopped. An administrator can revoke a device token to block further requests with it.",
  "lane.dispatch_unsupported":
    "lane.dispatch is not supported yet on this connected project. Nothing was dispatched.",
  "lane.resume_unsupported":
    "lane.resume is not supported yet on this connected project. Nothing was resumed.",
} as const;
Object.freeze(laneRefusalMessages);

const intentOperations = [
  "issue.create",
  "issue.comment",
  "memory.add",
  "decision.propose",
  "decision.supersede",
] as const;

export const REOPEN_DISABLED =
  "Reopening issues is switched off on this home (FORGE_HOME_REOPEN).";

const reasonOperations = {
  "claim.reopen_disabled": ["issue.claim"],
  "intent.conflict": intentOperations as readonly string[],
  "intent.expired": intentOperations as readonly string[],
  "lane.stop_unsupported": ["lane.stop"],
  "lane.dispatch_unsupported": ["lane.dispatch"],
  "lane.resume_unsupported": ["lane.resume"],
  "receipt.delivery_mismatch": ["issue.close"],
  "receipt.pr_open": ["issue.close"],
  "receipt.pr_closed_unmerged": ["issue.close"],
  "store.unregistered_table": [
    "issue.claim",
    "issue.close",
    "issue.comment",
    "issue.create",
    "issue.dep",
    "issue.link",
    "issue.release",
    "issue.renew",
    "issue.update",
    "lane.dispatch",
    "lane.resume",
    "lane.stop",
  ],
} as const;
Object.freeze(reasonOperations);

export type CloudRefusalReasonId = keyof typeof reasonOperations;

export function isCloudRefusalReasonId(
  id: unknown,
): id is CloudRefusalReasonId {
  return typeof id === "string" && Object.hasOwn(reasonOperations, id);
}

export function checkedCloudRefusalReason(
  id: unknown,
  code: string,
  op: string,
  intent = false,
): CloudRefusalReasonId | undefined {
  if (!isCloudRefusalReasonId(id)) return undefined;
  const keyed = id === "intent.conflict" || id === "intent.expired";
  if (keyed && !intent) return undefined;
  const expected =
    keyed || id === "receipt.pr_open" || id === "receipt.pr_closed_unmerged"
      ? "INPUT_CONFLICT"
      : "INPUT_INVALID";
  const ops: readonly string[] = reasonOperations[id];
  return code === expected && ops.includes(op) ? id : undefined;
}

export const safeCloudCommands: readonly string[] = Object.freeze([
  "issue.show",
  "issue.orient",
  "issue.comments",
  "issue.links",
  "issue.list",
  "issue.preflight",
  "issue.ready",
  "issue.blocked",
  "issue.stale",
  "lane.control",
  "memory.search",
  "memory.show",
  "decision.list",
  "cloud.memory-list",
  "cloud.decision-show",
  "cloud.block-list",
  "cloud.block-show",
  "cloud.head-show",
]);
export function guardConflict(
  guard: EditGuard,
  home: HomeCapabilities,
): { kind: "epoch_changed" | "deadline_passed" } | undefined {
  if (guard.epoch !== home.epoch) return { kind: "epoch_changed" } as const;
  if (home.now >= guard.deadline) return { kind: "deadline_passed" } as const;
  return undefined;
}
