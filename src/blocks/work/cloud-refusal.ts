const reasonOperations = {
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
