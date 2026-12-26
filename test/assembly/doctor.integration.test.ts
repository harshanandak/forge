import { withCliOwnerApproval } from "../fixtures/owner-approval.mjs";
import type { ResultEnvelope } from "../../src/generated/types.ts";

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  readFileSync,
  writeFileSync,
  statSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  mkdirSync,
} from "node:fs";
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

test("doctor preserves every initialized project and device file byte for byte", () => {
  const sandbox = mkdtempSync(
    join(process.platform === "linux" ? "/var/tmp" : tmpdir(), "doctor-init-"),
  );
  try {
    const cwd = join(sandbox, "project");
    mkdirSync(cwd);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FORGE_SESSION: "doctor-test",
      FORGE_DAEMON: "0",
    };
    for (const key of [
      "HOME",
      "USERPROFILE",
      "FORGE_HOME",
      "FORGE_DEVICE_ROOT",
      "XDG_CONFIG_HOME",
    ]) {
      env[key] = join(sandbox, key);
      mkdirSync(env[key]);
    }
    const run = (args: string[]) => {
      const result = spawnSync(
        "node",
        [resolve("dist/bin/forge.js"), ...args, "--json"],
        { cwd, env, encoding: "utf8", timeout: 26000 },
      );
      expect(result.error).toBeUndefined();
      return JSON.parse(result.stdout) as ResultEnvelope;
    };
    expect(withCliOwnerApproval(run)(["project", "init"])).toMatchObject({
      ok: true,
    });
    writeFileSync(
      join(cwd, ".forge", "config.yaml"),
      "schemaVersion: forge.config/1\nblocks:\n  work:\n    source:\n      builtin: forge/work\n",
    );
    expect(run(["issue", "create", "--title", "Fixture"])).toMatchObject({
      ok: true,
    });
    delete env.FORGE_DAEMON;
    const snapshot = () =>
      readdirSync(sandbox, { recursive: true, encoding: "utf8" })
        .sort()
        .map((name) => {
          const path = join(sandbox, name);
          return [
            name,
            statSync(path).isDirectory() ? null : readFileSync(path),
          ];
        });
    const before = snapshot();
    const result = run(["doctor"]);
    expect(snapshot()).toEqual(before);
    expect(result).toMatchObject({
      op: "doctor.check",
      result: { checks: { mcp: { status: "pass" } } },
    });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}, 30000);
