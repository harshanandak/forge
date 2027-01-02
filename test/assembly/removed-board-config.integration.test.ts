import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssembly, localCall } from "../../src/assembly/index.ts";
import { runCli } from "../../src/surface/cli.ts";

for (const [label, boardEntry, expected] of [
  [
    "explicit builtin source",
    { source: { builtin: "forge/board" } },
    "blocks.board.source.builtin",
  ],
  ["shorthand entry", {}, "/blocks/board"],
] as const) {
  test(`existing project with removed board block (${label}) reports board and keeps other blocks working`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-removed-board-"));
    try {
      mkdirSync(join(root, ".forge"));
      writeFileSync(
        join(root, ".forge/config.yaml"),
        JSON.stringify({
          schemaVersion: "forge.config/1",
          blocks: {
            board: boardEntry,
            memory: { source: { builtin: "forge/memory" } },
          },
        }),
      );
      const assembly = await createAssembly({
        root,
        deviceRoot: join(root, "device"),
      });
      try {
        const ops = assembly.catalog.list().map((entry) => entry.op);
        expect(ops.some((op) => op.startsWith("board."))).toBe(false);
        expect(ops).toContain("memory.list");
        const cli = (...args: string[]) =>
          runCli(assembly.catalog, args, localCall(assembly));
        const shown = await cli("config", "show", "--json");
        expect(shown.envelope.ok).toBe(false);
        expect(JSON.stringify(shown.envelope)).toContain(expected);
        const notes = await cli("memory", "list", "--json");
        expect(notes.envelope.ok).toBe(true);
      } finally {
        await assembly.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
}
