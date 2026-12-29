import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const directory = "test/assembly/help-fingerprints";

if (import.meta.main) {
  const run = Bun.spawnSync({
    cmd: [
      process.execPath,
      "test",
      "test/assembly/command-graph.integration.test.ts",
      "-t",
      "^help fingerprints$",
    ],
    env: { ...process.env, FORGE_PRINT_FINGERPRINTS: "1" },
    stderr: "inherit",
  });
  if (!run.success) throw new Error("Fingerprint collection failed");
  const files = JSON.parse(
    run.stdout.toString().trim().split("\n").at(-1)!,
  ) as Record<string, string>;
  if (!files["order.txt"]) throw new Error("Missing order");
  mkdirSync(directory, { recursive: true });
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(directory, name), content);
  for (const name of readdirSync(directory))
    if (!Object.hasOwn(files, name) && name.endsWith(".txt"))
      unlinkSync(join(directory, name));
}
