import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeGenerated } from "../gen/write.ts";
import {
  parseProductRegistry,
  type ProductFeature,
  type ProductOperation,
  type ProductRegistry,
} from "./model.ts";

const sections = {
  shipped: "Shipped",
  beta: "Beta",
  planned: "Planned",
  cut: "Cut",
} as const;

const referenceLabels = {
  vendorChoice: "Vendor choice",
  selfHosting: "Self-hosting",
  mcpHttp: "MCP over HTTP",
  phoneApproval: "Phone approval",
  mergeReceipts: "Merge receipts",
} as const;

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function code(value: string): string {
  const delimiter = "`".repeat(
    1 +
      Math.max(0, ...Array.from(value.matchAll(/`+/g), ([run]) => run.length)),
  );
  return delimiter === "`"
    ? `${delimiter}${value}${delimiter}`
    : `${delimiter} ${value} ${delimiter}`;
}

function list(values: readonly string[]): string {
  return values.toSorted(compareText).map(code).join(", ");
}

function operationLine(operation: ProductOperation): string {
  const owner =
    "blockId" in operation ? operation.blockId : operation.namespace;
  const cli = operation.cli === null ? "" : ` · CLI ${code(operation.cli)}`;
  const mcp = "name" in operation.mcp ? ` ${code(operation.mcp.name)}` : "";
  return `- ${code(owner)} / ${code(operation.declaredOp)}${cli} · MCP ${operation.mcp.exposure}${mcp}`;
}

function featureLines(feature: ProductFeature): string[] {
  const evidence = feature.evidence;
  const lines = [
    `### ${feature.title}`,
    "",
    feature.summary,
    "",
    `- ID ${code(feature.id)}`,
  ];
  if (feature.status === "shipped") {
    lines.push(
      `- Since ${code(feature.evidence.sinceVersion)} · release ${code(feature.evidence.releaseTag)}`,
    );
  }
  if (feature.status === "beta")
    lines.push(`- Support limitation: ${feature.evidence.supportLimitation}`);
  if ("commit" in evidence) {
    lines.push(
      `- Main witness ${code(evidence.commit)} · source ${list(evidence.sourcePaths)} · tests ${list(evidence.testPaths)}`,
    );
  }
  if ("issue" in feature && feature.issue)
    lines.push(`- Issue ${code(feature.issue)}`);
  if ("targetRelease" in evidence)
    lines.push(`- Target release ${code(evidence.targetRelease)}`);
  if ("reason" in evidence) {
    const decision = evidence.decision
      ? ` · decision ${code(evidence.decision)}`
      : "";
    lines.push(`- Reason: ${evidence.reason}${decision}`);
  }
  if (feature.docs.length) lines.push(`- Docs ${list(feature.docs)}`);
  if (feature.relatedFeatures?.length)
    lines.push(`- Related features ${list(feature.relatedFeatures)}`);
  if (feature.status === "cut" && feature.retiredOperations?.length) {
    lines.push(`- Retired operations ${list(feature.retiredOperations)}`);
  }
  if (feature.status === "planned" && feature.plannedOperations?.length) {
    lines.push(
      "- Planned operations",
      ...feature.plannedOperations
        .map(operationLine)
        .toSorted(compareText)
        .map((line) => `  ${line}`),
    );
  }
  return [
    ...lines,
    ...feature.operations.map(operationLine).toSorted(compareText),
    "",
  ];
}

export function renderProduct(registry: ProductRegistry): string {
  const lines = [
    "# Forge product",
    "",
    "Generated from `docs/product.json` by `bun tools/product/render.ts`.",
    "",
    "## Definition",
    "",
    registry.definition.text,
    "",
    "## Positioning",
    "",
    registry.positioning.text,
    "",
  ];
  for (const key of Object.keys(
    referenceLabels,
  ) as (keyof typeof referenceLabels)[]) {
    lines.push(
      `- ${referenceLabels[key]}: ${list(registry.positioning.references[key])}`,
    );
  }
  lines.push(
    "",
    "## Release and support",
    "",
    `Version ${code(registry.release.version)}.`,
    "",
    registry.release.support,
    "",
  );
  const features = registry.features.toSorted((a, b) =>
    compareText(a.id, b.id),
  );
  for (const status of Object.keys(sections) as (keyof typeof sections)[]) {
    const group = features.filter((feature) => feature.status === status);
    if (group.length)
      lines.push(`## ${sections[status]}`, "", ...group.flatMap(featureLines));
  }
  return lines.join("\n");
}

export function main(
  args: readonly string[],
  root = process.cwd(),
  report = console.error,
): number {
  if (args.length) {
    report("Usage: bun tools/product/render.ts");
    return 2;
  }
  try {
    const input: unknown = JSON.parse(
      readFileSync(join(root, "docs/product.json"), "utf8"),
    );
    writeGenerated(
      join(root, "docs/product.md"),
      renderProduct(parseProductRegistry(input)),
    );
    return 0;
  } catch (error) {
    report(
      error instanceof Error && "code" in error
        ? `Product docs I/O failed (${error.code}).`
        : String(error),
    );
    return 2;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
