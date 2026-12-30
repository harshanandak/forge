import { digestBytes } from "../../src/core/config/pointer.ts";
import type {
  SkillManifest,
  SkillManifestFile,
} from "../../src/ports/skill-resources.ts";
import { acceptsIntentId } from "./mcp-idempotency.ts";
import type { McpTool } from "./mcp-project.ts";

export const SKILL_URI = "skill://forge/SKILL.md";
export const REFERENCE_URI = "skill://forge/reference.md";
export const HOSTED_SKILL_MAX_BYTES = 8192;
export const HOSTED_SKILL_DESCRIPTION_MAX = 1024;

export interface HostedSkillFile {
  readonly uri: string;
  readonly name: string;
  readonly mimeType: "text/markdown";
  readonly text: string;
  readonly size: number;
  readonly digest: string;
}

export interface HostedSkill {
  readonly manifest: SkillManifest;
  readonly files: readonly HostedSkillFile[];
  readonly byUri: ReadonlyMap<string, HostedSkillFile>;
}

const encoder = new TextEncoder();
const skillCache = new WeakMap<readonly McpTool[], HostedSkill>();
const byteLength = (text: string): number => encoder.encode(text).byteLength;
const moreFooter = (count: number): string =>
  `${count} more tools: call tools/list for the full catalog.`;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const end = flat.search(/[.!?](?:\s|$)/);
  return end === -1 ? flat : flat.slice(0, end + 1);
}

function skillDescription(tools: readonly McpTool[]): string {
  const base =
    tools.length === 0
      ? "Forge hosted MCP server (no tools visible to this caller)."
      : `Forge hosted MCP tools: ${tools.map((tool) => tool.name).join(", ")}.`;
  return base.length <= HOSTED_SKILL_DESCRIPTION_MAX
    ? base
    : `${base.slice(0, HOSTED_SKILL_DESCRIPTION_MAX - 3)}...`;
}

function noRetryLine(tools: readonly McpTool[]): string {
  const prefix = "Do not retry blindly (no `intent_id` support): ";
  const kept: string[] = [];
  for (let i = 0; i < tools.length; i++) {
    const rest = tools.length - i;
    const item = `\`${tools[i]!.name}\``;
    const tail = rest === 1 ? "." : `, and ${rest - 1} more.`;
    if (
      byteLength(`${prefix}${[...kept, item].join(", ")}${tail}`) >
      HOSTED_SKILL_DESCRIPTION_MAX
    )
      return `${prefix}${kept.join(", ")}${kept.length ? ", " : ""}and ${rest} more.`;
    kept.push(item);
  }
  return `${prefix}${kept.join(", ")}.`;
}

function appendBounded(
  header: readonly string[],
  items: readonly (readonly [string, string])[],
): string {
  const out = [...header];
  let used = byteLength(out.join("\n"));
  let shown = "";
  for (let i = 0; i < items.length; i++) {
    const [heading, text] = items[i]!;
    const chunk = heading === shown ? text : `${heading}\n${text}`;
    const chunkBytes = byteLength(`\n${chunk}`);
    const rest = items.length - i;
    const reserve = rest === 1 ? 1 : byteLength(`\n\n${moreFooter(rest)}\n`);
    if (used + chunkBytes + reserve > HOSTED_SKILL_MAX_BYTES) {
      out.push("", moreFooter(rest));
      break;
    }
    out.push(chunk);
    used += chunkBytes;
    shown = heading;
  }
  return `${out.join("\n")}\n`;
}

function inputSummary(tool: McpTool): string {
  const props = tool.inputSchema.properties;
  if (!isObject(props)) return "none";
  const keys = Object.keys(props);
  if (keys.length === 0) return "none";
  const req = new Set(
    Array.isArray(tool.inputSchema.required)
      ? tool.inputSchema.required.filter(
          (e): e is string => typeof e === "string",
        )
      : [],
  );
  return keys
    .map((k) => `${k} (${req.has(k) ? "required" : "optional"})`)
    .join(", ");
}

function makeFile(uri: string, name: string, text: string): HostedSkillFile {
  const bytes = encoder.encode(text);
  return {
    uri,
    name,
    mimeType: "text/markdown",
    text,
    size: bytes.byteLength,
    digest: digestBytes(bytes),
  };
}

function buildHostedSkill(tools: readonly McpTool[]): HostedSkill {
  const reads = tools.filter((t) => t.annotations.readOnlyHint);
  const writes = tools.filter((t) => !t.annotations.readOnlyHint);
  const unkeyed = writes.filter((t) => !acceptsIntentId(t));
  const description = skillDescription(tools);
  const header = [
    "---",
    "name: forge",
    `description: ${JSON.stringify(description)}`,
    "---",
    "",
    "# forge",
    "",
    "Use the Forge MCP tools below to coordinate work, memory, and decisions.",
    ...(writes.some(acceptsIntentId)
      ? [
          "Keyed write tools (those with `intent_id` in `reference.md`) accept an optional `intent_id` for safe retries and an optional `snapshot_rev` from `project_preflight`.",
        ]
      : []),
    ...(unkeyed.length === 0 ? [] : [noRetryLine(unkeyed)]),
    "Input keys for each tool are listed in `reference.md`.",
  ];
  const line = (t: McpTool) =>
    `- \`${t.name}\`: ${firstSentence(t.description)}`;
  const skillText = appendBounded(header, [
    ...reads.map((t) => ["\n## Read tools\n", line(t)] as const),
    ...writes.map((t) => ["\n## Write tools\n", line(t)] as const),
  ]);
  const refText = appendBounded(
    ["# forge reference"],
    [...reads, ...writes].map(
      (t) => ["", `\n## \`${t.name}\`\n\n- Input: ${inputSummary(t)}`] as const,
    ),
  );
  const files: readonly HostedSkillFile[] = [
    makeFile(SKILL_URI, "SKILL.md", skillText),
    makeFile(REFERENCE_URI, "reference.md", refText),
  ];
  const manifest: SkillManifest = {
    uri: SKILL_URI,
    frontmatter: { name: "forge", description },
    resources: files.map(({ uri, digest, size }): SkillManifestFile => ({
      uri,
      digest,
      size,
    })),
  };
  return {
    manifest,
    files,
    byUri: new Map(files.map((file) => [file.uri, file])),
  };
}

export function hostedSkill(tools: readonly McpTool[]): HostedSkill {
  let cached = skillCache.get(tools);
  if (cached === undefined) {
    cached = buildHostedSkill(tools);
    skillCache.set(tools, cached);
  }
  return cached;
}
