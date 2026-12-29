import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createAssembly } from "../../src/assembly/index.ts";
import { discoveryOperations } from "../../src/surface/discovery.ts";
import { dirname, resolve } from "node:path";
import { blockCapture } from "../../src/assembly/capture.ts";
import { inputFlag } from "../../src/contract/naming.ts";
import { captureBlock } from "../../src/core/catalog/index.ts";
import { runCli } from "../../src/surface/cli.ts";
import { record } from "../../src/surface/dispatch.ts";
import { candidate, fakeCatalog } from "./fixtures/catalog.ts";

function trueFlags(schema: unknown, flags = new Set<string>()) {
  const node = record(schema);
  for (const [key, property] of Object.entries(record(node?.properties) ?? {}))
    if (record(property)?.const === true) flags.add(key);
  for (const keyword of ["oneOf", "anyOf", "allOf"]) {
    const branches = node?.[keyword];
    if (Array.isArray(branches))
      for (const branch of branches) trueFlags(branch, flags);
  }
  return flags;
}

test("every true-only operation argument accepts a bare CLI flag", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "forge-flags-"));
  const entries = [...discoveryOperations];
  try {
    const assembly = await createAssembly({
      root,
      deviceRoot: resolve(root, "device"),
      project: true,
    });
    try {
      entries.push(...assembly.catalog.list());
    } finally {
      await assembly.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  for (const path of new Bun.Glob("**/forge.block.json").scanSync(
    "dist/src/blocks",
  )) {
    const block = captureBlock(
      resolve("dist/src/blocks", dirname(path)),
      blockCapture,
    );
    for (const [op, declaration] of Object.entries(block.manifest.operations)) {
      const inputSchema = record(block.resolvedSchema(declaration.input))!;
      entries.push({ ...candidate(op), declaration, inputSchema });
    }
  }
  const checked = new Set<string>();
  for (const entry of entries) {
    const { op } = entry;
    const inputSchema = entry.argumentSchema ?? entry.inputSchema;
    for (const key of trueFlags(inputSchema)) {
      const flag = "--" + inputFlag(key);
      const catalog = fakeCatalog([entry]);
      const response = await runCli(catalog, [op, flag]);
      expect(response.exitCode, op + " " + response.stdout).toBe(0);
      expect(catalog.calls[0]?.input).toEqual({ [key]: true });
      if (record(record(inputSchema.properties)?.[key])?.const === true) {
        const help = await runCli(catalog, [op, "--help"]);
        expect(help.stdout).toContain(flag + " (");
      }
      checked.add(op + "." + key);
    }
  }
  expect(checked).toContain("lane.stop.all");
}, 30_000);
