import type { BlockValue } from "./v3-block.ts";
import type { McpTool } from "./mcp-read.ts";

export const BLOCK_TOOLS: readonly McpTool[] = [
  {
    op: "block.register",
    name: "block_register",
    description:
      "Sync a custom block manifest into the project's cloud registry. The server validates the manifest, computes its digest, and stores that version; registering the same id and version with the same digest returns exists, and a changed manifest needs a version bump. Execution stays local: the cloud holds the manifest, local Forge runs the block.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          pattern: "^[a-z0-9][a-z0-9.-]*(?:/[a-z0-9][a-z0-9.-]*)?$",
          maxLength: 128,
          description:
            "Block id, for example example.org/hello or a plain local name.",
        },
        version: {
          type: "string",
          pattern:
            "^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(?:-[0-9a-z]+(?:-[0-9a-z]+)*)?$",
          description: "Block version, for example 1.0.0.",
        },
        digest: {
          type: "string",
          description:
            "Optional sha256 digest of the manifest without this field; when sent it must match the server-computed digest.",
        },
        operations: {
          type: "array",
          minItems: 1,
          maxItems: 64,
          description:
            "The block's declarative operations: name, description, JSON Schema input and whether the operation only reads.",
          items: {
            type: "object",
            properties: {
              name: {
                type: "string",
                pattern: "^[a-z][a-z0-9_-]*(?:\\.[a-z][a-z0-9_-]*)?$",
                maxLength: 128,
                description: "Operation name, for example hello.say.",
              },
              description: {
                type: "string",
                minLength: 1,
                maxLength: 500,
                description: "What the operation does.",
              },
              inputSchema: {
                type: "object",
                description:
                  "JSON Schema for the operation input, with type object.",
              },
              readOnly: {
                type: "boolean",
                description: "True when the operation only reads.",
              },
            },
            required: ["name", "description", "inputSchema"],
            additionalProperties: false,
          },
        },
      },
      required: ["id", "version", "operations"],
      additionalProperties: false,
    },
    readOnly: false,
  },
  {
    op: "block.list",
    name: "block_list",
    description:
      "List the custom block manifests synced to the project registry, with digests and the latest version per block first-class.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    readOnly: true,
  },
  {
    op: "block.show",
    name: "block_show",
    description:
      "Show one synced block manifest by id, or by id and version when a version is given. Without a version the latest version is shown.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          pattern: "^[a-z0-9][a-z0-9.-]*(?:/[a-z0-9][a-z0-9.-]*)?$",
          maxLength: 128,
          description: "The block id to show.",
        },
        version: {
          type: "string",
          description: "The exact version to show; omit for the latest.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    readOnly: true,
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
      if (name.length > 48 || !/^[a-z]/.test(name) || targets.has(name))
        continue;
      targets.set(name, {
        id: block.id,
        version: block.version,
        operation: operation.name,
      });
      tools.push({
        op: "block.invoke",
        name,
        description: `${operation.description} (custom block ${block.id}@${block.version}; runs locally, the cloud holds its manifest)`,
        inputSchema: operation.inputSchema,
        readOnly: operation.readOnly,
      });
    }
  }
  return { tools, targets };
}
