import type { McpTool } from "./mcp-read.ts";

const stringList = (
  description: string,
  maxItems: number,
  maxLength: number,
) => ({
  type: "array",
  items: { type: "string", minLength: 1, maxLength },
  maxItems,
  description,
});

export const MEMORY_TOOLS: readonly McpTool[] = [
  {
    op: "memory.add",
    name: "memory_add",
    description:
      "Add a note to the project's cloud memory. A brainstorm note is a dated compression of a raw trail: pass kind brainstorm with its date and the raw trail it rests on.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          minLength: 1,
          maxLength: 8000,
          description: "What to remember, as plain text.",
        },
        kind: {
          type: "string",
          enum: ["note", "brainstorm"],
          description:
            "note for a memory, brainstorm for a dated compression of earlier exploration.",
        },
        date: {
          type: "string",
          pattern: "^\\d{4}-\\d{2}-\\d{2}$",
          description:
            "The date a brainstorm compression covers (YYYY-MM-DD). Defaults to today for brainstorm notes.",
        },
        scope: {
          type: "string",
          pattern: "^[a-z0-9][a-z0-9._:/-]*$",
          maxLength: 64,
          description: "A label grouping notes, for example repo:forge.",
        },
        tags: {
          type: "array",
          items: {
            type: "string",
            minLength: 1,
            maxLength: 40,
            pattern: "^[a-z0-9][a-z0-9._:-]*$",
          },
          maxItems: 16,
          description: "Short labels for this note.",
        },
        links: {
          type: "array",
          items: {
            type: "string",
            minLength: 1,
            maxLength: 40,
            pattern: "^note-[0-9]{1,9}$",
          },
          maxItems: 16,
          description: "Ids of other cloud notes this note relates to.",
        },
        rawTrail: stringList(
          "References the note rests on: issue ids, URLs or note ids from the raw trail.",
          32,
          2000,
        ),
      },
      required: ["text"],
      additionalProperties: false,
    },
    readOnly: false,
  },
  {
    op: "memory.search",
    name: "memory_search",
    description:
      "Search the project's cloud memory notes by keywords. Returns matching notes with scores, newest first among equal scores.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          description: "Keywords to search for.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "At most this many hits; 10 when absent.",
        },
        scope: {
          type: "string",
          description: "Only return notes with exactly this scope.",
        },
        tag: {
          type: "string",
          description: "Only return notes carrying this tag.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    readOnly: true,
  },
  {
    op: "memory.show",
    name: "memory_show",
    description: "Show one cloud memory note by id, for example note-3.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          pattern: "^note-[0-9]{1,9}$",
          description: "The note id returned by memory_add or memory_search.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    readOnly: true,
  },
  {
    op: "decision.propose",
    name: "decision_propose",
    description:
      "Propose a decision in the project with its reasoning chain: premises, assumptions, evidence, rejected alternatives, the trigger that would reopen it, and a link to the raw trail.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "The decision in one line.",
        },
        text: {
          type: "string",
          minLength: 1,
          maxLength: 8000,
          description: "What was decided and why.",
        },
        consequences: {
          type: "string",
          minLength: 1,
          maxLength: 4000,
          description: "Expected consequences of this decision.",
        },
        premises: stringList(
          "Facts the decision rests on, one per item.",
          32,
          1000,
        ),
        assumptions: stringList(
          "Assumptions the decision rests on, one per item.",
          32,
          1000,
        ),
        evidence: stringList(
          "Evidence for the decision: issue ids, URLs or observations.",
          32,
          1000,
        ),
        rejectedAlternatives: {
          type: "array",
          maxItems: 16,
          description: "Alternatives considered and why each was rejected.",
          items: {
            type: "object",
            properties: {
              alternative: {
                type: "string",
                minLength: 1,
                maxLength: 1000,
                description: "The alternative that was considered.",
              },
              reason: {
                type: "string",
                minLength: 1,
                maxLength: 1000,
                description: "Why it was rejected.",
              },
            },
            required: ["alternative", "reason"],
            additionalProperties: false,
          },
        },
        revisitTrigger: {
          type: "string",
          minLength: 1,
          maxLength: 1000,
          description:
            "What should reopen this decision: a changed fact, assumption or threshold.",
        },
        rawTrail: stringList(
          "References to the raw trail behind the decision: issue ids, URLs or note ids.",
          32,
          2000,
        ),
      },
      required: ["title", "text"],
      additionalProperties: false,
    },
    readOnly: false,
  },
  {
    op: "decision.list",
    name: "decision_list",
    description:
      "List the project's decisions with their reasoning chains, oldest first.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["proposed", "adopted"],
          description: "Only list decisions with this status.",
        },
        after: {
          type: "integer",
          minimum: 1,
          description:
            "Decision number to continue after, from a previous list's next value.",
        },
      },
      additionalProperties: false,
    },
    readOnly: true,
  },
];

export const MEMORY_TOOL_OPS: ReadonlySet<string> = new Set(
  MEMORY_TOOLS.map((tool) => tool.op),
);
