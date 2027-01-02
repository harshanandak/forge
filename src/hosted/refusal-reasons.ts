const intentOperations = [
  "issue.create",
  "issue.comment",
  "memory.add",
  "decision.propose",
  "decision.supersede",
] as const;

export const reasonOperations = {
  "guard.epoch_changed": [],
  "guard.deadline_passed": [],
  "claim.reopen_disabled": ["issue.claim"],
  "claim.ttl_exceeds_token": ["issue.claim", "issue.renew"],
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
