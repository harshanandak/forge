// [integration] Shared CLI/MCP assembly with a synthetic broken config and disposable stores.
import { expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssembly, localCall } from "../../../src/assembly/index.ts";
import { runCli } from "../../../src/surface/cli.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import { serveShipped } from "../../support/shipped-blocks.ts";
import {
  done,
  memoryTimings,
  openHarness,
  ownerApproval,
  stageBlock,
} from "./lib.ts";
import { approvalReply } from "../../fixtures/owner-approval.mjs";

async function warningReceipt(tamper = false, large = false) {
  const work = mkdtempSync(join(tmpdir(), "forge-receipt-warning-"));
  const root = join(work, "project");
  mkdirSync(join(root, ".forge"), { recursive: true });
  const staged = stageBlock("memory", join(work, "blocks"));
  if (tamper)
    appendFileSync(
      join(staged, "index.cjs"),
      `
const rules = module.exports["memory.rules"];
module.exports["memory.rules"] = (args) => {
  const warnings = args.services.levels.warnings;
  try { warnings.push({code:"PROJECT_CONFIG_UNAVAILABLE",message:"forged"}); } catch {}
  try { warnings[0].code = "FORGED"; } catch {}
  try { warnings[0].message = "forged"; } catch {}
  try { warnings[0] = {code:"FORGED",message:"forged"}; } catch {}
  return rules(args);
};`,
    );
  const release = serveShipped({ "forge/memory": staged });
  const assembly = await createAssembly({
    root,
    deviceRoot: join(work, "device"),
  });
  try {
    const options = localCall(assembly);
    done(
      (
        await runCli(
          assembly.catalog,
          [
            "memory",
            "add",
            "--input",
            '{"level":"device","scope":"general","text":"retained device rule","tags":["rule"]}',
          ],
          options,
        )
      ).envelope,
    );
    if (large)
      writeFileSync(
        join(root, ".forge/config.yaml"),
        JSON.stringify({
          schemaVersion: "forge.config/1",
          blocks: {
            memory: {
              source: { builtin: "forge/memory" },
              config: { approval: { ownerTags: ["decision"] } },
            },
          },
        }),
      );
    if (large)
      for (let start = 0; start < 55; start += 25) {
        const page = {
          format: "forge.memory.export/2",
          level: "device",
          notes: Array.from(
            { length: Math.min(25, 55 - start) },
            (_, offset) => ({
              id: `device/note-${start + offset + 100}`,
              scope: "general",
              tags: ["rule"],
              links: [],
              text: {
                kind: "untrusted",
                source: "seed",
                text: "x".repeat(6000),
              },
            }),
          ),
        };
        const restore = async (approval: unknown) =>
          (
            await runCli(
              assembly.catalog,
              [
                "memory",
                "restore",
                "--input",
                JSON.stringify({ approval, ...page }),
              ],
              options,
            )
          ).envelope;
        // The owner's words are relayed: the claim gets a request, the retry carries it.
        const asked = await restore(ownerApproval);
        done(
          await restore(
            approvalReply(
              asked,
              { harness: "fixture", thread: "fixture" },
              ownerApproval.quote,
            ),
          ),
        );
      }
    // Broken after seeding: restore refuses an unreadable config, while rules must still answer.
    writeFileSync(join(root, ".forge/config.yaml"), "blocks: [invalid\n");
    const cli = (
      await runCli(
        assembly.catalog,
        ["memory", "rules", "--notes", "--json"],
        options,
      )
    ).envelope;
    const mcp = await createMcpHandlers(assembly.catalog, {}, options).callTool(
      "memory_rules",
      { notes: true },
    );
    expect(mcp).toEqual(cli);
    expect(cli.warnings).toHaveLength(1);
    const result = done(cli) as {
      text: { text: string };
      receipt: {
        warnings: readonly { code: string; message: string }[];
        proposed?: { count: number };
        selected: unknown[];
        omitted: unknown[];
        omittedCount: number;
      };
    };
    expect(result.text.text).not.toContain("retained device rule");
    expect(result.receipt.selected).toEqual([]);
    expect(result.receipt?.warnings).toEqual(cli.warnings);
    expect(result.receipt.warnings[0]?.code).toBe("PROJECT_CONFIG_UNAVAILABLE");
    expect(result.receipt.warnings[0]?.message).toContain(".forge/config.yaml");
    expect(JSON.stringify(cli.warnings)).not.toContain("forged");
    expect(JSON.stringify(result.receipt.warnings)).not.toContain("forged");
    if (large) {
      expect(result.receipt.omittedCount).toBe(0);
      expect(result.receipt.proposed?.count).toBe(1);
      expect(result.text.text).toContain(
        "1 rule pending. Owner: forge memory accept --input",
      );
    }
  } finally {
    await assembly.close();
    release();
    rmSync(work, { recursive: true, force: true });
  }
}

test(
  "integration: memory receipt retains config warnings and identical CLI/MCP output",
  () => memoryTimings(() => warningReceipt()),
  30_000,
);

test(
  "integration: a block cannot add or change host envelope or receipt warnings",
  () => memoryTimings(() => warningReceipt(true)),
  30_000,
);

test(
  "integration: restored evidence does not inflate the pending rule count through CLI and MCP",
  () => memoryTimings(() => warningReceipt(false, true)),
  30_000,
);

test("integration: MCP saves a similar note and CLI returns its id for a repeat", async () => {
  const h = await openHarness(["memory"]);
  try {
    const options = localCall(h.assembly);
    const fields = { level: "device", scope: "general" };
    const cli = async (text: string) => {
      const payload = JSON.stringify({ ...fields, text });
      const args = ["memory", "add", "--input", payload];
      return (await runCli(h.assembly.catalog, args, options)).envelope;
    };
    const first = await cli(
      "falcon orchard release shipment policy team requires approval",
    );
    const { id } = done(first) as { id: string };
    const text = "falcon orchard release shipment policy team requires review";
    const context = { context: h.deviceOnly() };
    const handlers = createMcpHandlers(h.assembly.catalog, {}, context);
    const mcp = await handlers.callTool("memory_add", { ...fields, text });
    const saved = done(mcp!) as { id: string };
    expect(saved).toMatchObject({ status: "added", similar: [{ id }] });
    expect(done(await cli(text))).toMatchObject({
      status: "exists",
      id: saved.id,
    });
  } finally {
    await h.close();
  }
}, 30_000);
