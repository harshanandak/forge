import { CLOUD_REPLY_FRESH_MS } from "../../src/assembly/cloud-reply-reads.ts";
import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { freePort } from "../serve/support.ts";
import { spawnCapture } from "../spawn-capture.ts";
import { PROJECT_ID } from "./cloud-fixture.ts";
import { until } from "./remote-ssh-host.fixture.ts";

const bin = resolve(import.meta.dirname, "../../dist/bin/forge.js");
const project = "loopback";

function profile(dir: string, name: string, blocks: string[]) {
  const cwd = join(dir, name);
  const home = join(dir, name + "-home");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(cwd, ".forge"), { recursive: true });
  writeFileSync(
    join(cwd, ".forge", "config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: Object.fromEntries(
        blocks.map((b) => [b, { source: { builtin: "forge/" + b } }]),
      ),
    }),
  );
  writeFileSync(
    join(cwd, ".forge", "project.json"),
    JSON.stringify({ schema: 1, id: PROJECT_ID }),
  );
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    USERPROFILE: join(dir, name + "-profile"),
    FORGE_HOME: join(home, "forge"),
    FORGE_DEVICE_ROOT: join(dir, name + "-device"),
    FORGE_DEVICE_ID: name,
    FORGE_SESSION: name,
    FORGE_DAEMON: "0",
    FORGE_CLOUD_REPLY_REFRESH_DISABLE: "1",
  };
  async function run(args: string[], input?: string) {
    const out = await spawnCapture("node", [bin, ...args], {
      cwd,
      env,
      timeout: 6000,
      ...(input === undefined ? {} : { input }),
    });
    let reply: ResultEnvelope;
    try {
      reply = JSON.parse(out.stdout) as ResultEnvelope;
    } catch {
      throw new Error(
        args.slice(0, 2).join(" ") + " returned no valid envelope",
      );
    }
    expect(out.status === 0).toBe(reply.ok);
    return reply;
  }
  async function call(args: string[], input?: string) {
    const reply = await run(args, input);
    if (!reply.ok)
      throw new Error(
        args.slice(0, 2).join(" ") + " failed: " + reply.error.code,
      );
    return reply.result as Record<string, unknown>;
  }
  return {
    cwd,
    env,
    home,
    run,
    call,
    issue: (verb: string, input: object = {}) =>
      call(["issue", verb, "--input", JSON.stringify(input)]),
  };
}

test("two connected clients see dependency changes through serve", async () => {
  const dir = mkdtempSync(join(homedir(), "forge-sync-"));
  let host: ChildProcess | undefined;
  async function stop() {
    if (!host || host.exitCode !== null || host.signalCode !== null) return;
    const exited = once(host, "close");
    host.kill("SIGKILL");
    await exited;
  }
  try {
    const h = profile(dir, "host", ["serve"]);
    const [a, b] = [
      profile(dir, "alpha", ["work", "cloud", "memory"]),
      profile(dir, "bravo", ["work", "cloud", "memory"]),
    ] as const;
    const port = await freePort();
    const origin = "http://127.0.0.1:" + port;
    const data = ["--data-dir", join(dir, "data")];
    const admin = (...args: string[]) => h.call(["serve", ...args, ...data]);
    await admin("init");
    await admin("register", "--project", project);
    async function start() {
      host = spawn(
        "node",
        [bin, "serve", "start", ...data, "--port", String(port)],
        { cwd: h.cwd, env: h.env, stdio: "ignore", windowsHide: true },
      );
      await until(
        "serve health",
        () =>
          fetch(origin + "/healthz", { signal: AbortSignal.timeout(500) }).then(
            (r) => r.ok,
            () => false,
          ),
        4500,
      );
    }
    await start();
    async function connect(c: typeof a) {
      const minted = await admin(
        "device",
        "mint",
        "--project",
        project,
        "--device",
        c.env.FORGE_DEVICE_ID,
        "--session",
        c.env.FORGE_SESSION,
        "--ttl-ms",
        "7200000",
      );
      if (typeof minted["token"] !== "string")
        throw new Error("Missing device credential");
      await c.call(
        ["remote", "connect", origin, "--token-stdin", "--project", project],
        minted["token"],
      );
    }
    const create = async (c: typeof a, title: string) =>
      String((await c.issue("create", { title, kind: "task" }))["id"]);
    const [id, target] = await Promise.all([
      connect(a).then(() => create(a, "seed")),
      connect(b).then(() => create(b, "target")),
    ]);
    await a.issue("claim", { id });
    await a.call([
      "issue",
      "dep",
      "--id",
      id,
      "--target",
      target,
      "--action",
      "add",
      "--expect-revision",
      "1",
    ]);
    const [linked, blocked] = await Promise.all([
      b.issue("show", { id }),
      b.issue("blocked"),
    ]);
    expect(linked["dependsOn"]).toEqual([target]);
    expect(blocked).toMatchObject({ items: [{ id }] });
    await a.issue("dep", { id, target, action: "remove", expectRevision: 2 });
    await a.issue("release", { id });
    await Bun.sleep(CLOUD_REPLY_FRESH_MS + 1);
    const [removed, unblocked, ready] = await Promise.all([
      b.issue("show", { id }),
      b.issue("blocked"),
      b.issue("ready"),
    ]);
    expect(removed["dependsOn"]).toEqual([]);
    expect(unblocked).toMatchObject({ items: [] });
    expect(ready["items"]).toContainEqual(expect.objectContaining({ id }));
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
