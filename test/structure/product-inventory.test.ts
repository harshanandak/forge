import { expect, test } from "bun:test";
import {
  existsSync,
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
  const owner = operation.blockId;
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
      return { ...operations[index]!, ...changes };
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

function firstPartyManifestOperations(blocks?: URL): ProductOperation[] {
  const roots = blocks
    ? [blocks]
    : [
        new URL("../../src/blocks/", import.meta.url),
        new URL("../../blocks/", import.meta.url),
      ];
  return roots.flatMap((root) =>
    [...new Bun.Glob("**/forge.block.json").scanSync(fileURLToPath(root))]
      .filter(
        (path) => !existsSync(new URL("package.json", new URL(path, root))),
      )
      .flatMap((path) =>
        manifestOperations(
          JSON.parse(readFileSync(new URL(path, root), "utf8")) as unknown,
        ),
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
  expect(planned).toEqual([]);
  expect(reconcile(await catalogOperations(), [...active, ...planned])).toEqual(
    [],
  );
}, 5_000);

async function catalogOperations(): Promise<ProductOperation[]> {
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
      return [...core, ...firstPartyManifestOperations()];
    } finally {
      await assembly.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function unknownNames(
  catalog: ProductOperation[],
  files: Map<string, string>,
): string[] {
  const names = new Set<string>();
  const nouns = new Set<string>();
  for (const { declaredOp, cli } of catalog) {
    if (cli === "source-only") continue;
    names.add(cli);
    names.add(declaredOp);
    nouns.add(declaredOp.split(".")[0]!);
  }
  const findings: string[] = [];
  for (const [file, text] of files) {
    let fenced = false;
    for (const [index, line] of text.split("\n").entries()) {
      if (/^\s*```/.test(line)) fenced = !fenced;
      const report = (name: string) => {
        if (!names.has(name)) findings.push(`${file}:${index + 1}: ${name}`);
      };
      for (const match of line.matchAll(
        /(?:^\s*(?:\$ )?|`)(forge [a-z][a-z0-9-]* [a-z][a-z0-9-]*)(?=\s|`|$)/g,
      ))
        if (fenced || match[0].startsWith("`") || match[0].includes("$ "))
          report(match[1]!);
      for (const match of line.matchAll(
        /`(([a-z][a-z0-9-]*)\.[a-z][a-z0-9-]*)`/g,
      )) {
        if (
          nouns.has(match[2]!) ||
          /\boperation $/i.test(line.slice(0, match.index))
        )
          report(match[1]!);
      }
    }
  }
  return findings;
}

test("shipped instructions name real Forge commands and operations", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const files = new Map<string, string>();
  for (const file of [
    "README.md",
    ...new Bun.Glob("templates/**/*.{md,yaml}").scanSync(root),
  ])
    files.set(file, readFileSync(join(root, file), "utf8"));
  expect(unknownNames(await catalogOperations(), files)).toEqual([]);
}, 5_000);

test("unknown examples identify the file, line and name without flagging prose", () => {
  const files = new Map<string, string>([
    ["README.md", "forge a connection with others.\n`forge catalog vanished`"],
    [
      "templates/delivery/skills/example/SKILL.md",
      "Read `result.head` in `notes.md`.\n`catalog.vanished`",
    ],
    [
      "templates/delivery/AGENTS.md",
      "```sh\nforge catalog vanished --json\n```\nOperation `invented.run`",
    ],
  ]);
  expect(unknownNames(operations, files)).toEqual([
    "README.md:2: forge catalog vanished",
    "templates/delivery/skills/example/SKILL.md:2: catalog.vanished",
    "templates/delivery/AGENTS.md:2: forge catalog vanished",
    "templates/delivery/AGENTS.md:4: invented.run",
  ]);
}, 5_000);
