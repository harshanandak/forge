import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLocalCli } from "../local-cli.ts";

const memoryConfig = (enabled: boolean) =>
  `schemaVersion: forge.config/1\nblocks:\n  memory:\n    source:\n      builtin: forge/memory\n    enabled: ${enabled}\n`;

test("integration: a reused one-shot assembly reads config edited between commands", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-one-shot-reads-"));
  const project = join(root, "project");
  mkdirSync(join(project, ".forge"), { recursive: true });
  writeFileSync(join(project, ".forge/config.yaml"), memoryConfig(true));
  const session = await openLocalCli(project, join(root, "device"));
  const search = () =>
    session.run(["memory", "search", "--query", "nothing", "--json"]);
  try {
    const help = await session.run(["memory", "search", "--help"]);
    expect(help.status).toBe(0);
    writeFileSync(join(project, ".forge/config.yaml"), memoryConfig(false));
    const disabled = await search();
    expect(disabled.status, disabled.stdout).not.toBe(0);

    writeFileSync(join(project, ".forge/config.yaml"), memoryConfig(true));
    const enabled = await search();
    expect(enabled.status, enabled.stdout).toBe(0);

    writeFileSync(join(project, ".forge/config.yaml"), memoryConfig(false));
    const disabledAgain = await search();
    expect(disabledAgain.status, disabledAgain.stdout).not.toBe(0);
  } finally {
    await session.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
