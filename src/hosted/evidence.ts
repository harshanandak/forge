import type { WorkFamily } from "./families.ts";
import { SchemaRegistry } from "../contract/schema.ts";
import { digestValue } from "../core/config/pointer.ts";
import receiptSchema from "./receipt.output.json" with { type: "json" };
const registry = new SchemaRegistry([receiptSchema]);
export const storedEvidence: WorkFamily["evidence"] = {
  valid(value: unknown) {
    return registry.validate("#", value).length === 0;
  },
  id(prefix: string, issueId: string, outcomeId: string) {
    const hex = digestValue([
      "forge/v3/receipt/1",
      prefix,
      issueId,
      outcomeId,
    ]).slice(7, 39);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  },
};
