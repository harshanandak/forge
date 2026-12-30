import type { WorkFamily } from "../../hosted/families.ts";
import { defineHostedFamily } from "../../contract/hosted-records.ts";
import { validateTrackerItem } from "../../generated/validators.ts";
import {
  MCP_TOOLS,
  PROJECT_PREFLIGHT_TOOL,
  operations,
} from "./hosted-tools.ts";
const EXPOSED: readonly string[] = [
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
  "lane.stop",
  "lane.resume",
  "lane.dispatch",
  "cloud.head-write",
  "cloud.head-show",
];
export const hostedWork: WorkFamily = defineHostedFamily({
  operations,
  commands: EXPOSED,
  tools: MCP_TOOLS,
  preflight: PROJECT_PREFLIGHT_TOOL,
  actions: {},
  slotValid(key: string, value: unknown) {
    const item = validateTrackerItem(value);
    return item.ok && key === "issue:" + item.value.id;
  },
});
function schema(op: string, input: string, output: string) {
  const declaration = operations["issue." + op];
  if (
    declaration?.input !== "schemas/" + input + ".json" ||
    declaration.output !== "schemas/" + output + ".json"
  )
    throw new Error("Unexpected schemas for issue." + op);
}
for (const op of ["list", "ready", "blocked", "stale"])
  schema(op, "ListItemsInput", "ListItemsOutput");
schema("links", "links.input", "records");
schema("comments", "comments.input", "comments.output");
