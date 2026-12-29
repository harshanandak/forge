import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssembly } from "../../src/assembly/index.ts";
import { runCli } from "../../src/surface/cli.ts";
import { fakeProcess } from "../adapters/process/fake-process.ts";
import { fakeCatalog } from "./fixtures/catalog.ts";

test("strict consumers compile against fixture and assembled declarations and reject wrong inputs and outputs", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-dts-"));
  try {
    const assembly = await createAssembly({
      root,
      deviceRoot: join(root, "device"),
      project: true,
      providers: { processPort: fakeProcess([]), env: {} },
    });
    try {
      for (const [name, catalog] of [
        ["fixture", fakeCatalog()],
        ["real", assembly.catalog],
      ] as const) {
        const response = await runCli(catalog, ["catalog", "--dts"]);
        expect(response.exitCode).toBe(0);
        writeFileSync(join(root, name + ".d.ts"), response.stdout);
        const header = `import type { ForgeCatalog as C } from "./${name}.js";\n`;
        writeFileSync(
          join(root, name + "-valid.ts"),
          header +
            `const input: C["catalog.describe"]["input"] = {op:"catalog.list"};
const output: C["catalog.search"]["output"] = [];
${name === "fixture" ? 'const echo: C["sample.echo"]["input"] = {value:"ok"};' : ""}`,
        );
        writeFileSync(
          join(root, name + "-invalid.ts"),
          header +
            `const input: C["catalog.describe"]["input"] = {op:42};
const output: C["catalog.search"]["output"] = "wrong";`,
        );
      }
      const compile = (kind: string) =>
        spawnSync(
          process.execPath,
          [
            join(import.meta.dirname, "../../node_modules/typescript/bin/tsc"),
            "-p",
            kind + ".json",
          ],
          { cwd: root, encoding: "utf8", timeout: 20000, windowsHide: true },
        );
      for (const kind of ["valid", "invalid"])
        writeFileSync(
          join(root, kind + ".json"),
          JSON.stringify({
            compilerOptions: {
              strict: true,
              noEmit: true,
              skipLibCheck: false,
              types: [],
              module: "nodenext",
              target: "es2024",
            },
            files: ["real", "fixture"].map((name) => name + "-" + kind + ".ts"),
          }),
        );
      const valid = compile("valid");
      expect(valid.stdout + valid.stderr).toBe("");
      expect(valid.status).toBe(0);
      const invalid = compile("invalid");
      expect(invalid.status).not.toBe(0);
      for (const name of ["fixture", "real"])
        for (const line of [2, 3])
          expect(invalid.stdout).toContain(`${name}-invalid.ts(${line},`);
    } finally {
      await assembly.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);
