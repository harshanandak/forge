export const laneRefusalMessages = {
  "lane.stop_unsupported":
    "lane.stop is not supported yet on this connected project. Nothing was stopped. An administrator can revoke a device token to block further requests with it.",
  "lane.dispatch_unsupported":
    "lane.dispatch is not supported yet on this connected project. Nothing was dispatched.",
  "lane.resume_unsupported":
    "lane.resume is not supported yet on this connected project. Nothing was resumed.",
} as const;
Object.freeze(laneRefusalMessages);

const reasonOperations = {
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
): CloudRefusalReasonId | undefined {
  if (!isCloudRefusalReasonId(id)) return undefined;
  const expected =
    id === "receipt.pr_open" || id === "receipt.pr_closed_unmerged"
      ? "INPUT_CONFLICT"
      : "INPUT_INVALID";
  const ops: readonly string[] = reasonOperations[id];
  return code === expected && ops.includes(op) ? id : undefined;
}
