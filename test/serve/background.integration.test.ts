import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AGENT_MARKERS } from "../../src/assembly/identity.ts";

test("a detached home survives its launcher, refuses reused ids and restarts after stop or crash", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-background-"));
  const data = join(root, "data");
  const log = join(data, "serve.log");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    FORGE_HOME: join(root, "home"),
    FORGE_DEVICE_ROOT: join(root, "device"),
    FORGE_DAEMON: "0",
  };
  for (const key of [...AGENT_MARKERS, "FORGE_HARNESS"]) delete env[key];
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: { serve: { source: { builtin: "forge/serve" } } },
    }),
  );
  const run = (verb: string, success = true, port = 0) => {
    const child = spawnSync(
      "node",
      [
        resolve("dist/bin/forge.js"),
        "serve",
        verb,
        "--json",
        "--data-dir",
        data,
        ...(verb === "up"
          ? ["--project", "demo", "--background", "--port", String(port)]
          : []),
      ],
      { cwd: root, env, encoding: "utf8", timeout: 30000 },
    );
    expect(child.status, child.stdout + child.stderr).toBe(success ? 0 : 1);
    return child.stdout + child.stderr;
  };
  try {
    expect(run("status")).toMatch(/"running":\s*false/);
    expect(existsSync(data)).toBe(false);
    const busy = createServer().listen(0, "127.0.0.1");
    await once(busy, "listening");
    try {
      const address = busy.address();
      if (!address || typeof address === "string")
        throw new Error("Missing test port");
      expect(run("up", false, address.port)).toContain("Port already in use");
      expect(run("status")).toMatch(/"running":\s*false/);
    } finally {
      busy.close();
    }
    expect(run("up")).toContain("serve.log");
    const raw = readFileSync(log, "utf8");
    const record = JSON.parse(raw) as { address: string };
    expect((await fetch(record.address + "/healthz")).ok).toBe(true);
    expect(run("status")).toContain("demo");
    expect(run("up", false)).toContain("already running");
    writeFileSync(log, JSON.stringify({ ...record, started: "reused" }));
    try {
      expect(run("stop", false)).toContain("identity");
    } finally {
      writeFileSync(log, raw);
    }
    expect(run("stop")).toContain("stopped");
    expect(run("stop")).toContain("not running");
    run("up");
    process.kill(
      (JSON.parse(readFileSync(log, "utf8")) as { pid: number }).pid,
      "SIGKILL",
    );
    expect(run("status")).toMatch(/"running":\s*false/);
    run("up");
  } finally {
    try {
      if (existsSync(log)) run("stop");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 120000);
