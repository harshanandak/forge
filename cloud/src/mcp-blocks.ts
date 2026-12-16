import BlockListInput from "../../src/blocks/cloud/schemas/block-list.input.json" with { type: "json" };
import BlockRegisterInput from "../../src/blocks/cloud/schemas/block-register.input.json" with { type: "json" };
import BlockShowInput from "../../src/blocks/cloud/schemas/block-show.input.json" with { type: "json" };
import HeadWriteInput from "../../src/blocks/cloud/schemas/head-write.input.json" with { type: "json" };
import OrientAndClaimInput from "../../src/blocks/cloud/schemas/orient-and-claim.input.json" with { type: "json" };
import DecisionShowInput from "../../src/blocks/cloud/schemas/decision-show.input.json" with { type: "json" };
import MemoryListInput from "../../src/blocks/cloud/schemas/memory-list.input.json" with { type: "json" };
import type { BlockValue } from "./v3-block.ts";
import {
  ADDITIVE_WRITE_TOOL_ANNOTATIONS,
  IDEMPOTENT_WRITE_TOOL_ANNOTATIONS,
  READ_ONLY_TOOL_ANNOTATIONS,
  UNKNOWN_WRITE_TOOL_ANNOTATIONS,
} from "./mcp-annotations.ts";
import type { McpTool } from "./mcp-read.ts";

export const ORIENT_AND_CLAIM_OP = "cloud.orient-and-claim";

export const BLOCK_TOOLS: readonly McpTool[] = [
  {
    op: "cloud.block-register",
    name: "block_register",
    description:
      "Sync a custom block manifest into the project's cloud registry. The server validates the manifest, computes its digest, and stores that version; registering the same id and version with the same digest returns exists, and a changed manifest needs a version bump. Execution stays local: the cloud holds the manifest, local Forge runs the block.",
    inputSchema: BlockRegisterInput,
    annotations: IDEMPOTENT_WRITE_TOOL_ANNOTATIONS,
  },
  {
    op: "cloud.block-list",
    name: "block_list",
    description:
      "List the custom block manifests synced to the project registry, with digests and the latest version per block first-class.",
    inputSchema: BlockListInput,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    op: "cloud.block-show",
    name: "block_show",
    description:
      "Show one synced block manifest by id, or by id and version when a version is given. Without a version the latest version is shown.",
    inputSchema: BlockShowInput,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    op: "cloud.memory-list",
    name: "memory_list",
    description:
      "List the project's cloud memory notes newest first, with optional kind, scope and tag filters.",
    inputSchema: MemoryListInput,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    op: "cloud.decision-show",
    name: "decision_show",
    description:
      "Show one decision in the project by id, including its full text and reasoning chain.",
    inputSchema: DecisionShowInput,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    op: "cloud.head-write",
    name: "head_write",
    description:
      "Replace issue HEAD; omitted fields clear. Send leaseGeneration if you hold the claim.",
    inputSchema: HeadWriteInput,
    annotations: ADDITIVE_WRITE_TOOL_ANNOTATIONS,
  },
  {
    op: ORIENT_AND_CLAIM_OP,
    name: "orient_and_claim",
    description:
      "Start work on an issue in one call: the issue_orient packet as it stood before the claim, plus the claim. When someone holds the issue or a blocker, claimed is false with the reason and any holder; retry later with a new intent_id.",
    inputSchema: OrientAndClaimInput,
    annotations: ADDITIVE_WRITE_TOOL_ANNOTATIONS,
  },
];

export interface CustomBlockTarget {
  readonly id: string;
  readonly version: string;
  readonly operation: string;
}

const slug = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

export function customToolName(blockId: string, operation: string): string {
  return `${slug(blockId)}_${slug(operation)}`;
}

export function customBlockTools(
  blocks: readonly (BlockValue & { readonly latest?: boolean })[],
  reserved: ReadonlySet<string>,
): {
  readonly tools: McpTool[];
  readonly targets: ReadonlyMap<string, CustomBlockTarget>;
} {
  const tools: McpTool[] = [];
  const targets = new Map<string, CustomBlockTarget>();
  for (const block of blocks) {
    if (
      block.latest !== true &&
      blocks.some((other) => other.id === block.id && other.latest === true)
    )
      continue;
    for (const operation of block.operations) {
      if (
        typeof operation?.name !== "string" ||
        typeof operation?.description !== "string" ||
        typeof operation?.inputSchema !== "object" ||
        operation.inputSchema === null
      )
        continue;
      const name = customToolName(block.id, operation.name);
      if (
        name.length > 48 ||
        !/^[a-z]/.test(name) ||
        targets.has(name) ||
        reserved.has(name)
      )
        continue;
      targets.set(name, {
        id: block.id,
        version: block.version,
        operation: operation.name,
      });
      tools.push({
        op: "cloud.block-invoke",
        name,
        description: `${operation.description} (custom block ${block.id}@${block.version}; runs locally, the cloud holds its manifest)`,
        inputSchema: operation.inputSchema,
        annotations: operation.readOnly
          ? READ_ONLY_TOOL_ANNOTATIONS
          : UNKNOWN_WRITE_TOOL_ANNOTATIONS,
      });
    }
  }
  return { tools, targets };
}
