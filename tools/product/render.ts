import { isUtf8 } from "node:buffer";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { whileBusy, writeGenerated } from "../gen/write.ts";
import { parseProductRegistry } from "./model.ts";
import type * as Product from "./model.ts";

const statuses = ["shipped", "beta", "planned", "cut"] as const;

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function code(value: string): string {
  const runs = value.match(/`+/g) ?? [];
  if (!runs.length) return `\`${value}\``;
  const longest = runs.reduce((length, run) => Math.max(length, run.length), 0);
  const fence = "`".repeat(longest + 1);
  return `${fence} ${value} ${fence}`;
}

function list(values: readonly string[]): string {
  return values.toSorted().map(code).join(", ");
}

function operationLine(operation: Product.ProductOperation): string {
  const owner =
    "blockId" in operation ? operation.blockId : operation.namespace;
  const cli =
    operation.cli === null
      ? ""
      : operation.cli === "source-only"
        ? " · CLI source-only"
        : ` · CLI ${code(operation.cli)}`;
  const mcp = "name" in operation.mcp ? ` ${code(operation.mcp.name)}` : "";
  return `- ${code(owner)} / ${code(operation.declaredOp)}${cli} · MCP ${operation.mcp.exposure}${mcp}`;
}

function featureBlock(feature: Product.ProductFeature): string {
  const { evidence } = feature;
  const lines = [
    `### ${feature.title}\n\n${feature.summary}\n`,
    `- ID ${code(feature.id)}`,
  ];
  if ("sinceVersion" in evidence) {
    const release = code(evidence.releaseTag);
    lines.push(`- Since ${code(evidence.sinceVersion)} · release ${release}`);
  }
  if ("supportLimitation" in evidence)
    lines.push(`- Support limitation: ${evidence.supportLimitation}`);
  if ("commit" in evidence) {
    const paths = `source ${list(evidence.sourcePaths)} · tests ${list(evidence.testPaths)}`;
    lines.push(`- Main witness ${code(evidence.commit)} · ${paths}`);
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
  if (feature.status === "cut" && feature.retiredOperations?.length)
    lines.push(`- Retired operations ${list(feature.retiredOperations)}`);
  if (feature.status === "planned" && feature.plannedOperations?.length) {
    lines.push("- Planned operations (unavailable)");
    for (const line of feature.plannedOperations.map(operationLine).sort())
      lines.push(`  ${line}`);
  }
  return lines.concat(feature.operations.map(operationLine).sort()).join("\n");
}

export function renderProduct(registry: Product.ProductRegistry): string {
  const { definition, positioning, release } = registry;
  const refs = positioning.references;
  const sections = [
    "# Forge product",
    "Generated from `docs/product.json` by `bun tools/product/render.ts`.",
    `## Definition\n\n${definition.text}`,
    `## Positioning\n\n${positioning.text}`,
  ];
  const references = [
    ["Vendor choice", refs.vendorChoice],
    ["Self-hosting", refs.selfHosting],
    ["MCP and HTTP", refs.mcpHttp],
    ["Phone approval", refs.phoneApproval],
    ["Merge receipts", refs.mergeReceipts],
  ] as const;
  const referenced = references
    .filter(([, ids]) => ids.length)
    .map(([label, ids]) => `- ${label}: ${list(ids)}`);
  if (referenced.length) sections.push(referenced.join("\n"));
  sections.push(
    `## Release and support\n\nVersion ${code(release.version)}.\n\n${release.support}`,
  );
  const features = registry.features.toSorted((a, b) =>
    compareText(a.id, b.id),
  );
  for (const status of statuses) {
    const group = features.filter((feature) => feature.status === status);
    if (!group.length) continue;
    sections.push(`## ${status.charAt(0).toUpperCase()}${status.slice(1)}`);
    sections.push(...group.map(featureBlock));
  }
  return sections.join("\n\n") + "\n";
}

function matchesOutput(
  output: string,
  markdown: string,
  readOutput: (file: string) => Buffer,
): boolean {
  try {
    const current = whileBusy(() => readOutput(output));
    return (
      isUtf8(current) &&
      current.toString("utf8").replace(/\r\n?/g, "\n") === markdown
    );
  } catch (error) {
    const code =
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string"
        ? error.code
        : undefined;
    if (code === "ENOENT") return false;
    const detail = code ? ` (${code})` : "";
    throw new Error(`Could not read docs/product.md${detail}.`, {
      cause: error,
    });
  }
}

export function main(
  args: readonly string[],
  root = ".",
  report: (message: string) => void = console.error,
  readOutput: (file: string) => Buffer = readFileSync,
): number {
  const compare = args.length === 1 && args[0] === "--compare";
  if (args.length && !compare) {
    report("Usage: bun tools/product/render.ts [--compare]");
    return 2;
  }
  try {
    const json = readFileSync(join(root, "docs/product.json"), "utf8");
    const input: unknown = JSON.parse(json);
    const markdown = renderProduct(parseProductRegistry(input));
    const output = join(root, "docs/product.md");
    if (!compare) writeGenerated(output, markdown);
    else if (!matchesOutput(output, markdown, readOutput)) {
      report(
        "docs/product.md is missing or out of date. Run bun tools/product/render.ts.",
      );
      return 1;
    }
    return 0;
  } catch (error) {
    report(
      error instanceof Error &&
        "code" in error &&
        typeof error.code === "string"
        ? `Product docs I/O failed (${error.code}).`
        : error instanceof Error
          ? error.message
          : String(error),
    );
    return 2;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
