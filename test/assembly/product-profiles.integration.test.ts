import { expect, test } from "bun:test";
import type { ConfigDocument } from "../../src/generated/types.ts";
import delivery from "../../templates/delivery/forge.template.json" with { type: "json" };

type Identities = { cli: string[]; mcp: string[] };

function profileIdentities(_config: ConfigDocument): Promise<Identities> {
  return Promise.resolve({ cli: [], mcp: [] });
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
