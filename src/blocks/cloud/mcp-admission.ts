export interface McpPolicy {
  readonly hardRules: readonly { readonly id: string; readonly text: string }[];
}

export function instructions(policy: McpPolicy): string {
  return [
    "Forge is the sole source of truth. Orient first with issue_orient or orient_and_claim.",
    "Keep no project state in native chat memory. Write decisions and receipts back to Forge.",
    ...policy.hardRules.map(({ id, text }) => `${id}: ${text}`),
  ].join("\n");
}

const reads = new Set([
  "list_projects",
  "issue_list",
  "issue_show",
  "issue_orient",
  "orient",
  "memory_list",
  "memory_search",
  "memory_show",
  "decision_list",
  "decision_show",
  "block_list",
  "block_show",
]);

const mutations = new Set([
  "issue_create",
  "issue_update",
  "issue_close",
  "issue_comment",
  "issue_claim",
  "issue_release",
  "decision_propose",
  "block_invoke",
  "block_register",
  "head_write",
  "memory_add",
  "memory_propose-forget",
  "submit_feedback",
]);

export type Admission =
  | { allowed: true }
  | { allowed: false; code: "UNKNOWN_EFFECT" }
  | {
      allowed: false;
      code: "ORIENT_REQUIRED";
      required: { op: "orient" | "orient_and_claim" };
      hardRules: McpPolicy["hardRules"];
    };

export function admit(
  session: McpPolicy & { readonly oriented: boolean },
  op: string,
): Admission {
  if (reads.has(op) || op === "orient_and_claim") return { allowed: true };
  if (!mutations.has(op)) return { allowed: false, code: "UNKNOWN_EFFECT" };
  return session.oriented === true
    ? { allowed: true }
    : {
        allowed: false,
        code: "ORIENT_REQUIRED",
        required: { op: "orient" },
        hardRules: session.hardRules,
      };
}
