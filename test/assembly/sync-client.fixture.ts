import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { spawnCapture } from "../spawn-capture.ts";
import { PROJECT_ID } from "./cloud-fixture.ts";
export const bin = resolve(import.meta.dirname, "../../dist/bin/forge.js");
export const project = "loopback";

export function profile(
  dir: string,
  name: string,
  blocks: string[],
  timeout = 6000,
) {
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
    FORGE_HOME: join(dir, name + "-forge"),
    FORGE_DEVICE_ROOT: join(dir, name + "-device"),
    XDG_CONFIG_HOME: join(dir, name + "-config"),
    FORGE_DEVICE_ID: name,
    FORGE_SESSION: name,
    FORGE_DAEMON: "0",
    FORGE_CLOUD_REPLY_REFRESH_DISABLE: "1",
  };
  for (const path of [
    env.USERPROFILE,
    env.FORGE_HOME,
    env.FORGE_DEVICE_ROOT,
    env.XDG_CONFIG_HOME,
  ])
    mkdirSync(path, { mode: 0o700 });
  async function run(args: string[], input?: string) {
    const out = await spawnCapture("node", [bin, ...args], {
      cwd,
      env,
      timeout,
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
