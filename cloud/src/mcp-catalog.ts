import { READ_ONLY_TOOL_ANNOTATIONS } from "./mcp-annotations.ts";
import type { CustomBlockTarget } from "./mcp-blocks.ts";
import { PROJECT_PROPERTY, type McpTool } from "./mcp-read.ts";
import type { McpRun, McpToolPolicy } from "./mcp-rpc.ts";

export type ToolListProfile = "default" | "compact";
export const CATALOG_TOOL_NAMES: ReadonlySet<string> = new Set([
  "catalog_search",
  "catalog_describe",
  "catalog_call",
]);
const COMPACT_TOOLS: ReadonlySet<string> = new Set([
  "list_projects",
  "issue_orient",
  "project_preflight",
  "issue_comment",
  "issue_claim",
  "issue_release",
  "issue_close",
  "memory_add",
  ...CATALOG_TOOL_NAMES,
]);
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;

export const parseToolListProfile = (url: URL): ToolListProfile | undefined => {
  const v = url.searchParams.get("profile");
  return v === null ? "default" : v === "compact" ? "compact" : undefined;
};

const spec = (
  op: string,
  name: string,
  description: string,
  required: readonly string[],
  properties: Readonly<Record<string, unknown>>,
): McpTool => ({
  op,
  name,
  description,
  inputSchema: {
    type: "object",
    required,
    properties,
    additionalProperties: false,
  },
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
});

const CALL_DESC = "Run a read-only hosted op. Writes must be called directly.";
export const compactProfileTools = (
  surface: "unified" | "pinned",
  staticTools: readonly McpTool[],
): readonly McpTool[] => [
  ...staticTools.filter((t) => COMPACT_TOOLS.has(t.name)),
  spec(
    "catalog.search",
    "catalog_search",
    "Search hosted tools and local-only custom block ops.",
    ["query"],
    {
      query: { type: "string", minLength: 1, pattern: "\\S" },
      limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT },
      offset: { type: "integer", minimum: 0 },
    },
  ),
  spec(
    "catalog.describe",
    "catalog_describe",
    "Show input schema and availability for one op.",
    ["op"],
    { op: { type: "string", minLength: 1 } },
  ),
  spec("catalog.call", "catalog_call", CALL_DESC, ["op"], {
    op: { type: "string", minLength: 1 },
    input: { type: "object" },
    ...(surface === "unified" ? { project: PROJECT_PROPERTY } : {}),
  }),
];

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const wordsOf = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
const intIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const ok = (result: unknown): Response => Response.json({ ok: true, result });
const err = (code: string, message: string): Response =>
  Response.json({ ok: false, error: { code, message, retry: "never" } });

function toEntry(t: McpTool, custom: ReadonlyMap<string, CustomBlockTarget>) {
  const target = custom.get(t.name);
  const flat = t.description.replace(/\s+/g, " ").trim();
  const summary = /^.*?[.!?](?=\s|$)/.exec(flat)?.[0] ?? flat;
  return {
    name: t.name,
    op: target ? target.operation : t.op,
    description: target
      ? `[untrusted custom block ${target.id}@${target.version}] ${summary}`
      : summary,
    mode: t.annotations.readOnlyHint ? "read" : "write",
    availability: target ? "local_only" : "hosted",
    ...(target ? { untrusted: true } : {}),
  };
}

const scoreTool = (
  t: McpTool,
  targetOp: string,
  tokens: readonly string[],
): number => {
  const name = `${t.name} ${targetOp}`.toLowerCase();
  const text = `${name} ${t.description.toLowerCase()}`;
  return tokens.reduce(
    (sum, tok) => sum + (name.includes(tok) ? 10 : text.includes(tok) ? 3 : 0),
    0,
  );
};

const findTarget = (
  id: string,
  tools: readonly McpTool[],
  custom: ReadonlyMap<string, CustomBlockTarget>,
): McpTool | undefined =>
  tools.find((t) => t.name === id) ??
  tools.find((t) => !custom.has(t.name) && t.op === id);

export const withCatalogProfile = (
  profile: ToolListProfile,
  allTools: readonly McpTool[],
  custom: ReadonlyMap<string, CustomBlockTarget>,
  canWrite: boolean,
  policy: McpToolPolicy | undefined,
  runDirect: McpRun,
): McpRun =>
  profile !== "compact"
    ? runDirect
    : async (op, input, toolName) => {
        if (toolName === undefined || !CATALOG_TOOL_NAMES.has(toolName))
          return runDirect(op, input, toolName);
        if (!isObj(input))
          return err("INPUT_INVALID", "Tool arguments must be an object");
        const usable = allTools.filter(
          (t) =>
            (canWrite || t.annotations.readOnlyHint) &&
            (policy?.allows(t.name) ?? true),
        );
        if (op === "catalog.search") {
          const limit = input.limit ?? DEFAULT_LIMIT;
          const offset = input.offset ?? 0;
          if (typeof input.query !== "string" || !/\S/.test(input.query))
            return err("INPUT_INVALID", "query must be a non-empty string");
          if (
            !intIn(limit, 1, MAX_LIMIT) ||
            !intIn(offset, 0, Number.MAX_SAFE_INTEGER)
          )
            return err(
              "INPUT_INVALID",
              `limit must be 1..${MAX_LIMIT} and offset >= 0`,
            );
          const tokens = [...new Set(wordsOf(input.query))];
          const ranked = usable
            .map((t) => ({
              t,
              s: scoreTool(t, custom.get(t.name)?.operation ?? t.op, tokens),
            }))
            .filter((e) => e.s > 0)
            .sort((a, b) => b.s - a.s || a.t.name.localeCompare(b.t.name));
          const slice = ranked.slice(offset, offset + limit);
          const nextOffset =
            offset + slice.length < ranked.length
              ? offset + slice.length
              : undefined;
          return ok({
            items: slice.map((e) => toEntry(e.t, custom)),
            total: ranked.length,
            ...(nextOffset === undefined ? {} : { nextOffset }),
          });
        }
        const id = input.op;
        if (typeof id !== "string" || id === "")
          return err("INPUT_INVALID", "op must be a non-empty string");
        if (op === "catalog.describe") {
          const target = findTarget(id, usable, custom);
          return target
            ? ok({
                ...toEntry(target, custom),
                inputSchema: target.inputSchema,
              })
            : err("NOT_FOUND", `Operation ${id} was not found`);
        }
        if (CATALOG_TOOL_NAMES.has(id) || id.startsWith("catalog."))
          return err(
            "INPUT_INVALID",
            "catalog_call cannot call catalog operations",
          );
        const target = findTarget(id, allTools, custom);
        const agentOk =
          target !== undefined && (policy?.allows(target.name) ?? true);
        if (
          !target ||
          !agentOk ||
          (!canWrite && !target.annotations.readOnlyHint)
        ) {
          await policy?.called(agentOk ? target.name : "unknown", false);
          return err("NOT_FOUND", `Operation ${id} was not found`);
        }
        await policy?.called(target.name, true);
        if (custom.has(target.name))
          return runDirect(
            target.op,
            isObj(input.input) ? input.input : {},
            target.name,
          );
        if (!target.annotations.readOnlyHint)
          return err(
            "WRITE_NOT_ALLOWED",
            COMPACT_TOOLS.has(target.name)
              ? `Write operation ${target.name} cannot run through catalog_call; call ${target.name} directly.`
              : `Write operation ${target.name} cannot run through catalog_call and is not in the compact profile; connect without ?profile=compact to call ${target.name}.`,
          );
        const targetInput = isObj(input.input) ? { ...input.input } : {};
        if (input.project !== undefined && targetInput.project === undefined)
          targetInput.project = input.project;
        return runDirect(target.op, targetInput, target.name);
      };
