import common from "../../../schemas/common.json" with { type: "json" };
import config from "../../../schemas/config.json" with { type: "json" };
import { PACKAGE_NAME } from "../../contract/naming.ts";
import type { SchemaObject } from "../../contract/schema.ts";
import { SECRET_PROVIDERS } from "./mcp.ts";

const EXPERIMENTAL = Object.entries(SECRET_PROVIDERS)
  .filter(([, provider]) => provider.experimental)
  .map(([name]) => name);
export const HARNESSES: string[] =
  "claude codex opencode antigravity pi hermes t3".split(" ");
const fileIn = (folder: string): SchemaObject => ({
  type: "string",
  maxLength: 256,
  pattern: `^${folder}(?:/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$`,
});
const NAME = { type: "string", pattern: "^[a-z0-9][a-z0-9-]*$", maxLength: 64 };
const BYTES = { type: "integer", minimum: 1, maximum: 1_048_576 };
const TEXTS = { type: "object", additionalProperties: { type: "string" } };
const FLAGS = {
  disableBuiltinMemory: { type: "boolean" },
  enableCodeMode: { type: "boolean" },
  enableToolSearch: { type: "boolean" },
};

export function list(items: SchemaObject, minItems = 0): SchemaObject {
  return { type: "array", items, minItems, uniqueItems: true };
}

export function closed(
  properties: SchemaObject,
  required: readonly string[] = [],
): SchemaObject {
  return { type: "object", additionalProperties: false, required, properties };
}

const placements = {
  type: "object",
  maxProperties: 512,
  propertyNames: { pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
  additionalProperties: closed(
    {
      zoneOrOrg: NAME,
      provider: {
        enum: [
          "codex",
          "claude",
          "opencode",
          "antigravity",
          "acpRegistry_devin",
          "pi",
        ],
      },
      model: { type: "string", minLength: 1 },
    },
    ["zoneOrOrg", "provider", "model"],
  ),
};

export const MANIFEST_SCHEMA: SchemaObject = closed(
  {
    schemaVersion: { const: "forge.agent-config/1" },
    profile: {
      ...closed(
        {
          name: NAME,
          dataRule: { enum: ["zdr", "discount"] },
          deniedProviders: list({ type: "string", minLength: 1 }, 1),
          harnesses: list({ enum: HARNESSES }, 1),
          forgeMandate: { type: "boolean" },
          instructions: list(fileIn("instructions")),
          routing: fileIn("routing"),
          routingScope: {
            anyOf: [
              closed(
                { user: NAME, zoneOrOrg: NAME, project: NAME, placements },
                ["user", "zoneOrOrg", "project", "placements"],
              ),
              closed(
                {
                  user: NAME,
                  zoneOrOrg: NAME,
                  projects: {
                    type: "object",
                    minProperties: 1,
                    maxProperties: 512,
                    propertyNames: NAME,
                    additionalProperties: closed({ placements }, [
                      "placements",
                    ]),
                  },
                },
                ["user", "zoneOrOrg", "projects"],
              ),
            ],
          },
          skills: list({
            type: "string",
            pattern: "^skills/(?:\\*|[a-z0-9][a-z0-9-]*)$",
          }),
          mcp: fileIn("mcp"),
          workflows: list(fileIn("workflows")),
          hooks: list(fileIn("hooks")),
          blocks: {
            type: "string",
            maxLength: 256,
            pattern: "^blocks(?:/[A-Za-z0-9_-][A-Za-z0-9._-]*)+\\.json$",
          },
          delivery: { const: ["fs"] },
          secretBlock: {
            ...closed(
              {
                provider: { enum: Object.keys(SECRET_PROVIDERS) },
                project: NAME,
                config: {
                  type: "string",
                  pattern: "^[a-z0-9][a-z0-9_-]*$",
                  maxLength: 64,
                },
                experimental: { const: true },
              },
              ["provider"],
            ),
            if: { properties: { provider: { enum: EXPERIMENTAL } } },
            then: { required: ["experimental"] },
          },
        },
        ["name", "dataRule", "harnesses"],
      ),
      if: { properties: { dataRule: { const: "zdr" } } },
      then: { required: ["deniedProviders"] },
    },
    budgets: closed({
      codexAgentsMaxBytes: BYTES,
      antigravityAgentsMaxBytes: BYTES,
    }),
    harnessHygiene: closed({
      ...FLAGS,
      overrides: {
        type: "object",
        propertyNames: { enum: [...HARNESSES, "gemini"] },
        additionalProperties: closed(FLAGS),
      },
    }),
  },
  ["schemaVersion", "profile"],
);

const serverHarnesses = list({ enum: HARNESSES }, 1);

export const MCP_SCHEMA: SchemaObject = closed(
  {
    mcpServers: {
      type: "object",
      propertyNames: { pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$" },
      additionalProperties: {
        properties: { harnesses: serverHarnesses },
        anyOf: [
          closed(
            {
              harnesses: { type: "array" },
              command: {
                anyOf: [
                  { type: "string", minLength: 1 },
                  {
                    type: "object",
                    minProperties: 1,
                    propertyNames: { enum: ["linux", "darwin", "win32"] },
                    additionalProperties: { type: "string", pattern: "\\S" },
                  },
                ],
              },
              args: { type: "array", items: { type: "string" } },
              env: TEXTS,
            },
            ["command"],
          ),
          closed(
            {
              harnesses: { type: "array" },
              url: { type: "string", pattern: "^https?://" },
              headers: TEXTS,
            },
            ["url"],
          ),
        ],
      },
    },
  },
  ["mcpServers"],
);

export const BLOCKS_SCHEMA: SchemaObject = closed(
  {
    schemaVersion: { const: "forge.agent-config-blocks/1" },
    blocks: {
      ...list(
        closed(
          {
            id: common.$defs.BlockId,
            package: {
              ...config.$defs.PackageSource.properties.package,
              pattern: PACKAGE_NAME,
            },
            version: common.$defs.SemVer,
            digest: common.$defs.Digest,
            effects: list(common.$defs.EffectName),
          },
          ["id", "package", "version", "digest", "effects"],
        ),
      ),
      maxItems: 64,
    },
  },
  ["schemaVersion", "blocks"],
);

export function skillSchema(name: string): SchemaObject {
  return {
    type: "object",
    required: ["name", "description"],
    properties: {
      name: { const: name },
      description: { type: "string", minLength: 1 },
    },
  };
}

export const SECRETS_SCHEMA: SchemaObject = closed(
  {
    variables: {
      type: "object",
      propertyNames: { pattern: "^[A-Z][A-Z0-9_]*$" },
      additionalProperties: { type: "string", pattern: "^secret://" },
    },
  },
  ["variables"],
);
