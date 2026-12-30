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
import { firstPartyBlocks } from "../../src/assembly/first-party.ts";
import { REPORT_SOURCE } from "../../src/assembly/reports.ts";
import { cliOperation } from "../../src/contract/mcp.ts";
import { cliWords } from "../../src/contract/naming.ts";
import { discoveryOperations } from "../../src/surface/discovery.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { parseProductRegistry } from "../../tools/product/model.ts";
import { fakeProcess } from "../adapters/process/fake-process.ts";
import type { ConfigDocument } from "../../src/generated/types.ts";
import delivery from "../../templates/delivery/forge.template.json" with { type: "json" };

type Identities = { cli: string[]; mcp: string[] };

async function profileIdentities(config: ConfigDocument): Promise<Identities> {
  const { createAssembly } = await import("#built-assembly");
  const root = mkdtempSync(join(tmpdir(), "forge-product-profiles-"));
  try {
    const check = config.blocks.check;
    const blocks = check
      ? {
          ...config.blocks,
          check: { ...check, config: { commands: { test: "node --version" } } },
        }
      : config.blocks;
    mkdirSync(join(root, ".forge"));
    writeFileSync(
      join(root, ".forge", "config.yaml"),
      JSON.stringify({ ...config, blocks }),
    );
    const assembly = await createAssembly({
      root,
      deviceRoot: join(root, "device"),
      providers: { env: {}, processPort: fakeProcess([]) },
    });
    try {
      expect(assembly.catalog.unavailable()).toEqual([]);
      return {
        cli: [
          ...discoveryOperations,
          ...assembly.catalog.list("report.configure"),
        ]
          .map((entry) => `forge ${cliWords(cliOperation(entry))!.join(" ")}`)
          .sort(),
        mcp: createMcpHandlers(assembly.mcpCatalog, assembly.exposure)
          .listTools()
          .map(({ name }) => name)
          .sort(),
      };
    } finally {
      await assembly.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("removing Work from delivery changes its assembled CLI and MCP identities", async () => {
  const config = structuredClone(delivery.config) as ConfigDocument;
  const { work: _, ...blocks } = config.blocks;
  const expose = { budget: 200, expose: ["issue"] };
  const full = await profileIdentities({ ...config, mcp: expose });
  const changed = await profileIdentities({ ...config, blocks, mcp: expose });
  expect(full.cli.filter((op) => !changed.cli.includes(op))).toContain(
    "forge issue claim",
  );
  expect(full.mcp.filter((op) => !changed.mcp.includes(op))).toContain(
    "issue_claim",
  );
}, 5_000);

const registry = parseProductRegistry(
  JSON.parse(
    readFileSync(new URL("../../docs/product.json", import.meta.url), "utf8"),
  ) as unknown,
);
const operations = registry.features.flatMap(({ operations }) => operations);
const baseOwners = ["forge/core", "forge/report"];
const deliveryOwners = [
  ...baseOwners,
  "forge/accounts",
  "forge/agent",
  "forge/check",
  "forge/memory",
  "forge/work",
];
const explicitIds = [...Object.keys(firstPartyBlocks), REPORT_SOURCE.builtin];
const enabled: ConfigDocument = {
  schemaVersion: "forge.config/1",
  blocks: Object.fromEntries(
    explicitIds.map((builtin) => [
      builtin.slice("forge/".length),
      { source: { builtin } },
    ]),
  ),
  mcp: {
    budget: 512,
    expose: operations
      .filter(({ cli }) => cli !== "source-only")
      .map(({ declaredOp }) => declaredOp),
  },
};
const discovery = new Set(discoveryOperations.map(({ op }) => op));
const everyProject = new Set([
  "cloud.remote-hold",
  "cloud.remote-provision",
  "cloud.remote-revoke",
  "cloud.remote-status",
  "cloud.remote-dump",
  "cloud.remote-edits",
  "cloud.remote-restore",
]);
const profiles = [
  {
    name: "default",
    config: { schemaVersion: "forge.config/1", blocks: {} },
    owners: baseOwners,
  },
  { name: "delivery", config: delivery.config, owners: deliveryOwners },
  { name: "explicit", config: enabled, owners: ["forge/core", ...explicitIds] },
] as const;

for (const { name, config, owners } of profiles) {
  test(`the ${name} profile publishes the registry CLI and MCP identities`, async () => {
    const selected = operations.filter(
      (op) =>
        "blockId" in op &&
        (owners.includes(op.blockId) || everyProject.has(op.declaredOp)),
    );
    const expected: Identities = {
      cli: selected.flatMap(({ cli }) => (cli === null ? [] : [cli])).sort(),
      mcp: selected
        .filter(({ declaredOp }) => declaredOp !== "catalog.batch")
        .flatMap(({ declaredOp, mcp }) =>
          mcp.exposure === "tool" ||
          (mcp.exposure === "conditional" &&
            (name === "explicit" || discovery.has(declaredOp)))
            ? [mcp.name]
            : [],
        )
        .sort(),
    };
    expect(await profileIdentities(config as ConfigDocument)).toEqual(expected);
  }, 5_000);
}
