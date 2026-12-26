import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

test("doctor exits after its MCP probe without writing project or device state", () => {
  const root = mkdtempSync(
    join(process.platform === "linux" ? "/var/tmp" : tmpdir(), "doctor-"),
  );
  try {
    const env = { ...process.env };
    for (const key of [
      "HOME",
      "USERPROFILE",
      "FORGE_HOME",
      "FORGE_DEVICE_ROOT",
      "XDG_CONFIG_HOME",
    ]) {
      env[key] = join(root, key);
      mkdirSync(env[key]);
    }
    const before = readdirSync(root, { recursive: true });
    const child = spawnSync(
      "node",
      [resolve("bin/forge.ts"), "doctor", "--json"],
      { cwd: root, env, encoding: "utf8", timeout: 26000 },
    );
    expect(child.error).toBeUndefined();
    expect(readdirSync(root, { recursive: true })).toEqual(before);
    expect(JSON.parse(child.stdout)).toMatchObject({
      op: "doctor.check",
      result: { checks: { mcp: { status: "pass" } } },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
