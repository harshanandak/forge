import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  MCP_TOOL_NAMES,
  SLACK_TOOL_NAMES,
} from "../../hub/src/contract/mcp.ts";
import pkg from "../../package.json" with { type: "json" };
import { validateBlockManifest } from "../../src/generated/validators.ts";
import { firstPartyBlocks } from "../../src/assembly/first-party.ts";
import { REPORT_SOURCE } from "../../src/assembly/reports.ts";
import { createAssembly } from "../../src/assembly/index.ts";
import cloud from "../../src/blocks/cloud/forge.block.json" with { type: "json" };
import {
  cliOperation,
  isAgentCallable,
  type McpCandidate,
} from "../../src/contract/mcp.ts";
import { mcpToolName, cliWords } from "../../src/contract/naming.ts";
import { discoveryOperations } from "../../src/surface/discovery.ts";
import {
  parseProductRegistry,
  type ProductOperation,
} from "../../tools/product/model.ts";
import { fakeProcess } from "../adapters/process/fake-process.ts";
import fixture from "./fixtures/product-cases.json" with { type: "json" };

function identity(operation: ProductOperation): string {
  const owner =
    "blockId" in operation ? operation.blockId : operation.namespace;
  return `${owner}/${operation.declaredOp}`;
}

function reconcile(
  expected: readonly ProductOperation[],
  supplied: readonly ProductOperation[],
): string[] {
  const declarations = new Map(expected.map((op) => [identity(op), op]));
  const seen = new Set<string>();
  const findings: string[] = [];
  for (const operation of supplied) {
    const key = identity(operation);
    const declaration = declarations.get(key);
    if (seen.has(key)) findings.push(`duplicate ${key}`);
    if (!declaration) findings.push(`unknown ${key}`);
    else if (
      operation.cli !== declaration.cli ||
      !isDeepStrictEqual(operation.mcp, declaration.mcp)
    )
      findings.push(`projection ${key}`);
    seen.add(key);
  }
  for (const key of declarations.keys()) {
    if (!seen.has(key)) findings.push(`missing ${key}`);
  }
  return findings.sort();
}

const operations = fixture.operations as ProductOperation[];

test("reconciliation fixtures use declared operation identities", () => {
  const discovery = discoveryOperations.find(
    ({ op }) => op === "catalog.list",
  )!;
  const expected: ProductOperation[] = [
    {
      blockId: discovery.blockId!,
      declaredOp: discovery.declaredOp!,
      cli: `forge ${cliWords(discovery.op)!.join(" ")}`,
      mcp: { exposure: "tool", name: mcpToolName(discovery.op)! },
    },
    {
      blockId: cloud.id,
      declaredOp: "cloud.login",
      cli: `forge ${cliWords(cloud.operations["cloud.login"].cli)!.join(" ")}`,
      mcp: { exposure: "human-only" },
    },
    ...MCP_TOOL_NAMES.filter((name) => name === "ask").map(
      (name): ProductOperation => ({
        namespace: "hub",
        declaredOp: name,
        cli: null,
        mcp: {
          exposure: SLACK_TOOL_NAMES.includes(name) ? "conditional" : "tool",
          name,
        },
      }),
    ),
  ];
  expect(cloud.operations["cloud.login"].callers).toEqual(["human"]);
  expect(discovery.declaration.callers).toContain("agent");
  expect(reconcile(expected, operations)).toEqual([]);
}, 5_000);

for (const { name, select, replace, findings } of fixture.cases) {
  test(`product inventory reconciliation: ${name}`, () => {
    const supplied = select.map((index) => {
      const { index: _, ...changes } =
        replace?.find((change) => change.index === index) ?? {};
      return { ...operations[index]!, ...changes } as ProductOperation;
    });
    expect(reconcile(operations, supplied)).toEqual(findings);
  }, 5_000);
}

function blockOperation(
  blockId: string,
  entry: Pick<McpCandidate, "op" | "declaredOp" | "declaration">,
): ProductOperation {
  const available =
    blockId === "forge/core" ||
    blockId === REPORT_SOURCE.builtin ||
    Object.hasOwn(firstPartyBlocks, blockId);
  return {
    blockId,
    declaredOp: entry.declaredOp ?? entry.op,
    cli: available
      ? `forge ${cliWords(cliOperation(entry))!.join(" ")}`
      : "source-only",
    mcp: !available
      ? { exposure: "not-applicable" }
      : isAgentCallable(entry.declaration)
        ? {
            exposure:
              entry.declaration.stability === "stable" ? "tool" : "conditional",
            name: mcpToolName(entry.op)!,
          }
        : { exposure: "human-only" },
  };
}

function manifestOperations(value: unknown): ProductOperation[] {
  const manifest = validateBlockManifest(value);
  if (!manifest.ok) throw new Error("Invalid first-party block manifest");
  return Object.entries(manifest.value.operations).map(([op, declaration]) =>
    blockOperation(manifest.value.id, { op, declaration }),
  );
}

function firstPartyManifestOperations(
  blocks = new URL("../../src/blocks/", import.meta.url),
): ProductOperation[] {
  return [
    ...new Bun.Glob("**/forge.block.json").scanSync(fileURLToPath(blocks)),
  ].flatMap((path) =>
    manifestOperations(
      JSON.parse(readFileSync(new URL(path, blocks), "utf8")) as unknown,
    ),
  );
}

test("nested source-only block declarations remain in the inventory", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-product-manifests-"));
  try {
    const block = join(root, "group", "unregistered");
    mkdirSync(block, { recursive: true });
    writeFileSync(
      join(block, "forge.block.json"),
      JSON.stringify({ ...cloud, id: "forge/unregistered" }),
    );
    expect(
      firstPartyManifestOperations(pathToFileURL(root + "/")).map(identity),
    ).toContain("forge/unregistered/cloud.login");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5_000);

function hubOperation(name: (typeof MCP_TOOL_NAMES)[number]): ProductOperation {
  return {
    namespace: "hub",
    declaredOp: name,
    cli: null,
    mcp: {
      exposure: SLACK_TOOL_NAMES.includes(name) ? "conditional" : "tool",
      name,
    },
  };
}

test("the product registry owns every first-party declaration once", async () => {
  const registry = parseProductRegistry(
    JSON.parse(
      readFileSync(new URL("../../docs/product.json", import.meta.url), "utf8"),
    ) as unknown,
  );
  expect(registry.release.version).toBe(pkg.version);
  const featureIds = new Set(registry.features.map(({ id }) => id));
  for (const id of Object.values(registry.positioning.references).flat())
    expect(featureIds.has(id)).toBe(true);
  const active = registry.features.flatMap((feature) => feature.operations);
  const planned = registry.features.flatMap((feature) =>
    feature.status === "planned" ? (feature.plannedOperations ?? []) : [],
  );
  expect(active.every((operation) => "blockId" in operation)).toBe(true);
  expect(planned.every((operation) => "namespace" in operation)).toBe(true);
  const root = mkdtempSync(join(tmpdir(), "forge-product-"));
  try {
    const assembly = await createAssembly({
      root,
      deviceRoot: join(root, "device"),
      project: true,
      providers: { processPort: fakeProcess([]), env: {} },
    });
    try {
      const core = [...discoveryOperations, ...assembly.catalog.list()]
        .filter(
          (entry) =>
            entry.blockId === undefined || entry.blockId === "forge/core",
        )
        .map((entry) => blockOperation("forge/core", entry));
      expect(
        reconcile(
          [
            ...core,
            ...firstPartyManifestOperations(),
            ...MCP_TOOL_NAMES.map(hubOperation),
          ],
          [...active, ...planned],
        ),
      ).toEqual([]);
    } finally {
      await assembly.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5_000);
