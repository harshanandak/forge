import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJson, repoRoot } from "../structure/lib/repo.ts";

function runCheck(sources: Readonly<Record<string, string>>): {
  status: number | null;
  output: string;
  emitted: boolean;
} {
  const scratch = mkdtempSync(join(tmpdir(), "check-declarations-"));
  try {
    const { scripts } = readJson("package.json") as {
      scripts: { check: string };
    };
    writeFileSync(
      join(scratch, "package.json"),
      JSON.stringify({ type: "module", scripts: { check: scripts.check } }),
    );
    for (const config of ["tsconfig.json", "tsconfig.build.json"])
      cpSync(join(repoRoot, config), join(scratch, config));
    symlinkSync(
      join(repoRoot, "node_modules"),
      join(scratch, "node_modules"),
      "junction",
    );
    for (const directory of ["bin", "src"]) mkdirSync(join(scratch, directory));
    for (const [path, text] of Object.entries(sources))
      writeFileSync(join(scratch, path), text);
    const result = spawnSync(process.execPath, ["run", "check"], {
      cwd: scratch,
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      emitted: existsSync(join(scratch, "dist")),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const annotated = "export const probe: number = Math.max(1, 2);\n";
const unannotated = "export const probe = Math.max(1, 2);\n";

test("the check script accepts annotated exports and writes no build output", () => {
  const result = runCheck({
    "bin/probe.ts": annotated,
    "src/probe.ts": annotated,
  });
  expect(result.status, result.output).toBe(0);
  expect(result.emitted).toBe(false);
}, 30_000);

for (const directory of ["bin", "src"])
  test(`the check script names an unannotated export in ${directory}`, () => {
    const result = runCheck({
      "bin/probe.ts": annotated,
      "src/probe.ts": annotated,
      [`${directory}/probe.ts`]: unannotated,
    });
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(`${directory}/probe.ts`);
    expect(result.emitted).toBe(false);
  }, 30_000);
