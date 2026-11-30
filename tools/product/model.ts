import {
  isSchemaObject,
  validateWithSchema,
  type JsonSchema,
} from "../../src/contract/schema.ts";

const schemaVersion = "forge.product/1";
const definitionId = "forge.authority";
const positioningId = "forge.positioning";
const targetReleases = ["R1", "R2", "R3", "R4"] as const;

type McpExposure =
  | { exposure: "tool" | "conditional"; name: string }
  | { exposure: "human-only" | "not-applicable" };

export type ProductOperation = {
  declaredOp: string;
  mcp: McpExposure;
} & ({ blockId: string; cli: string } | { namespace: "hub"; cli: null });

type MainWitness = {
  commit: string;
  sourcePaths: string[];
  testPaths: string[];
};

type CutEvidence = { reason: string; decision?: string };

export type ProductFeature = {
  readonly id: string;
  title: string;
  summary: string;
  docs: string[];
  relatedFeatures?: string[];
} & (
  | {
      status: "shipped";
      operations: ProductOperation[];
      evidence: MainWitness & { sinceVersion: string; releaseTag: string };
    }
  | {
      status: "beta";
      operations: ProductOperation[];
      evidence: MainWitness & { supportLimitation: string };
    }
  | {
      status: "planned";
      operations: [];
      plannedOperations?: ProductOperation[];
      issue: string;
      evidence: { targetRelease: (typeof targetReleases)[number] };
    }
  | ({
      status: "cut";
      operations: [];
      retiredOperations?: string[];
    } & (
      | { issue: string; evidence: CutEvidence }
      | { issue?: string; evidence: CutEvidence & { decision: string } }
    ))
);

export type ProductStatus = ProductFeature["status"];

const referenceFields = [
  "vendorChoice",
  "selfHosting",
  "mcpHttp",
  "phoneApproval",
  "mergeReceipts",
] as const;

export interface ProductRegistry {
  schemaVersion: typeof schemaVersion;
  definition: { id: typeof definitionId; text: string };
  positioning: {
    id: typeof positioningId;
    text: string;
    references: Record<(typeof referenceFields)[number], string[]>;
  };
  features: ProductFeature[];
  release: { version: string; support: string };
}

const text = { type: "string", pattern: "\\S" };
const textList = { type: "array", items: text };
const nonemptyTextList = { ...textList, minItems: 1 };

function closed(
  properties: Record<string, JsonSchema>,
  optional: readonly string[] = [],
) {
  return {
    type: "object",
    properties,
    required: Object.keys(properties).filter((key) => !optional.includes(key)),
    additionalProperties: false,
  };
}

const namedExposure = { enum: ["tool", "conditional"] };
const mcp = {
  type: "object",
  if: { required: ["exposure"], properties: { exposure: namedExposure } },
  then: closed({ exposure: namedExposure, name: text }),
  else: closed({ exposure: { enum: ["human-only", "not-applicable"] } }),
};
const operationFields = { declaredOp: text, mcp };
const operation = {
  type: "object",
  if: { required: ["namespace"] },
  then: closed({
    namespace: { const: "hub" },
    cli: { type: "null" },
    ...operationFields,
  }),
  else: closed({ blockId: text, cli: text, ...operationFields }),
};
const activeOperations = { type: "array", items: operation };
const inactiveOperations = { type: "array", maxItems: 0 };

const commonFeature = {
  id: text,
  title: text,
  summary: text,
  docs: textList,
  relatedFeatures: textList,
};
const mainWitness = {
  commit: { type: "string", pattern: "^[0-9a-fA-F]{40}$" },
  sourcePaths: nonemptyTextList,
  testPaths: nonemptyTextList,
};

const featureSchemas = {
  shipped: closed(
    {
      ...commonFeature,
      status: { const: "shipped" },
      operations: activeOperations,
      evidence: closed({
        ...mainWitness,
        sinceVersion: text,
        releaseTag: text,
      }),
    },
    ["relatedFeatures"],
  ),
  beta: closed(
    {
      ...commonFeature,
      status: { const: "beta" },
      operations: activeOperations,
      evidence: closed({ ...mainWitness, supportLimitation: text }),
    },
    ["relatedFeatures"],
  ),
  planned: closed(
    {
      ...commonFeature,
      status: { const: "planned" },
      operations: inactiveOperations,
      plannedOperations: activeOperations,
      issue: text,
      evidence: closed({ targetRelease: { enum: targetReleases } }),
    },
    ["relatedFeatures", "plannedOperations"],
  ),
  cut: {
    ...closed(
      {
        ...commonFeature,
        status: { const: "cut" },
        operations: inactiveOperations,
        retiredOperations: textList,
        issue: text,
        evidence: closed({ reason: text, decision: text }, ["decision"]),
      },
      ["relatedFeatures", "retiredOperations", "issue"],
    ),
    if: { required: ["issue"] },
    else: { properties: { evidence: { required: ["decision"] } } },
  },
} satisfies Record<ProductStatus, JsonSchema>;

const registrySchema = closed({
  schemaVersion: { const: schemaVersion },
  definition: closed({ id: { const: definitionId }, text }),
  positioning: closed({
    id: { const: positioningId },
    text,
    references: closed(
      Object.fromEntries(
        referenceFields.map((field) => [field, nonemptyTextList]),
      ),
    ),
  }),
  features: { type: "array" },
  release: closed({ version: text, support: text }),
});

function invalid(path: string, message: string): never {
  throw new Error(`${path}: ${message}`);
}

function requireSchema(schema: JsonSchema, value: unknown, prefix = ""): void {
  const [problem] = validateWithSchema(schema, value);
  if (!problem) return;
  let path = prefix;
  for (const segment of problem.pointer.split("/").slice(1)) {
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (/^\d+$/.test(key)) path += `[${key}]`;
    else path += path ? `.${key}` : key;
  }
  invalid(path || "$", problem.message);
}

function readFeature(value: unknown, path: string): ProductFeature {
  if (!isSchemaObject(value)) invalid(path, "expected an object");
  const status = value.status;
  if (typeof status !== "string" || !Object.hasOwn(featureSchemas, status)) {
    invalid(
      `${path}.status`,
      `expected one of ${Object.keys(featureSchemas).join(", ")}`,
    );
  }
  requireSchema(featureSchemas[status as ProductStatus], value, path);
  return value as ProductFeature;
}

export function parseProductRegistry(value: unknown): ProductRegistry {
  requireSchema(registrySchema, value);
  const registry = value as Omit<ProductRegistry, "features"> & {
    features: unknown[];
  };
  const ids = new Set<string>([definitionId, positioningId]);
  const features = registry.features.map((value, index) => {
    const path = `features[${index}]`;
    const feature = readFeature(value, path);
    if (ids.has(feature.id)) invalid(`${path}.id`, "duplicate identifier");
    ids.add(feature.id);
    return feature;
  });
  return { ...registry, features };
}
