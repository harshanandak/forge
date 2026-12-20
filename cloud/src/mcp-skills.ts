import { digestBytes } from "../../src/core/config/pointer.ts";
import type {
  SkillManifest,
  SkillManifestFile,
} from "../../src/ports/skill-resources.ts";
import { acceptsIntentId } from "./mcp-idempotency.ts";
import type { McpTool } from "./mcp-read.ts";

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

function inputSummary(tool: McpTool): string {
  const properties = tool.inputSchema.properties;
  if (!isObject(properties)) return "none";
  const keys = Object.keys(properties);
  if (keys.length === 0) return "none";
  const required = new Set(
    Array.isArray(tool.inputSchema.required)
      ? tool.inputSchema.required.filter(
          (entry): entry is string => typeof entry === "string",
        )
      : [],
  );
  return keys
    .map((key) => `${key} (${required.has(key) ? "required" : "optional"})`)
    .join(", ");
}

function makeFile(uri: string, name: string, text: string): HostedSkillFile {
  const bytes = encoder.encode(text);
  if (bytes.byteLength > HOSTED_SKILL_MAX_BYTES) {
    throw new RangeError(
      `Hosted skill file ${uri} is ${bytes.byteLength} bytes; limit is ${HOSTED_SKILL_MAX_BYTES}`,
    );
  }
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
  const reads = tools.filter((tool) => tool.annotations.readOnlyHint);
  const writes = tools.filter((tool) => !tool.annotations.readOnlyHint);
  const keyedWrites = writes.filter(acceptsIntentId);
  const unkeyedWrites = writes.filter((tool) => !acceptsIntentId(tool));
  const description = skillDescription(tools);
  const lines = [
    "---",
    "name: forge",
    `description: ${JSON.stringify(description)}`,
    "---",
    "",
    "# forge",
    "",
    "Use the Forge MCP tools below to coordinate work, memory, and decisions.",
    ...(keyedWrites.length === 0
      ? []
      : [
          "Keyed write tools (those with `intent_id` in `reference.md`) accept an optional `intent_id` for safe retries.",
        ]),
    ...(unkeyedWrites.length === 0
      ? []
      : [
          `Do not retry blindly (no \`intent_id\` support): ${unkeyedWrites.map((tool) => `\`${tool.name}\``).join(", ")}.`,
        ]),
    "Input keys for each tool are listed in `reference.md`.",
    ...(reads.length === 0
      ? []
      : [
          "",
          "## Read tools",
          "",
          ...reads.map(
            (tool) => `- \`${tool.name}\`: ${firstSentence(tool.description)}`,
          ),
        ]),
    ...(writes.length === 0
      ? []
      : [
          "",
          "## Write tools",
          "",
          ...writes.map(
            (tool) => `- \`${tool.name}\`: ${firstSentence(tool.description)}`,
          ),
        ]),
    "",
  ];
  const refLines = [
    "# forge reference",
    "",
    ...[...reads, ...writes].flatMap((tool) => [
      `## \`${tool.name}\``,
      "",
      `- Input: ${inputSummary(tool)}`,
      "",
    ]),
  ];
  const skillFile = makeFile(SKILL_URI, "SKILL.md", lines.join("\n"));
  const referenceFile = makeFile(
    REFERENCE_URI,
    "reference.md",
    refLines.join("\n"),
  );
  const files: readonly HostedSkillFile[] = [skillFile, referenceFile];
  const resources: readonly SkillManifestFile[] = files.map((file) => ({
    uri: file.uri,
    digest: file.digest,
    size: file.size,
  }));
  const manifest: SkillManifest = {
    uri: SKILL_URI,
    frontmatter: { name: "forge", description },
    resources,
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
