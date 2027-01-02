import { expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { record } from "../../src/surface/dispatch.ts";
import { removeQuietly, spawnBudget } from "../spawn-budget.ts";

const repo = resolve(import.meta.dirname, "../..");
const EMPTY = "schemaVersion: forge.config/1\nblocks: {}\n";
const EFFECTS = '["external:process","environment:read"]';

test("an outside tool goes through its whole life with the built command", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-outside-")));
  const deviceRoot = join(root, "device");
  const config = join(root, ".forge/config.yaml");
  const program = join(root, "external-hello/server.mjs");
  const budget = spawnBudget(170_000);
  const environment: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"],
    HOME: root,
    USERPROFILE: root,
    FORGE_DEVICE_ROOT: deviceRoot,
    FORGE_DAEMON: "0",
    ...(process.env["SystemRoot"]
      ? { SystemRoot: process.env["SystemRoot"] }
      : {}),
  };
  const call = (
    args: readonly string[],
    expected?: number,
    extra: NodeJS.ProcessEnv = { GREETER_REGION: "eu" },
  ): ResultEnvelope => {
    const { stdout } = budget.run(
      `forge ${args.slice(0, 2).join(" ")}`,
      "node",
      [join(repo, "dist/bin/forge.js"), ...args],
      { cwd: root, env: { ...environment, ...extra } },
      expected,
    );
    return JSON.parse(stdout) as ResultEnvelope;
  };
  const forge = (...args: string[]) => call(args, 0);
  const refused = (args: readonly string[], extra?: NodeJS.ProcessEnv) => {
    const reply = call(args, undefined, extra);
    return reply.ok ? "ok" : `${reply.error.code}: ${reply.error.message}`;
  };
  const greet = ["greeter", "hello", "--name", "Ada"];
  const approve = (digest: string) => {
    forge("block", "admit", digest);
    forge("config", "grant", digest, "--effects", EFFECTS);
  };
  const greeting = {
    ok: true,
    result: { message: "Hello, Ada!", region: "eu" },
  };
  try {
    mkdirSync(join(root, ".forge"));
    mkdirSync(deviceRoot, { mode: 0o700 });
    writeFileSync(config, EMPTY);
    cpSync(
      join(repo, "examples/external-hello"),
      join(root, "external-hello"),
      {
        recursive: true,
      },
    );

    const checked = forge("block", "check", "./external-hello");
    expect(checked).toMatchObject({
      ok: true,
      result: { blockId: "org.example/greeter", admitted: false },
    });
    const digest = String(record(checked.ok && checked.result)?.digest);
    forge("block", "add", "./external-hello");
    expect(refused(greet)).toStartWith("ADMISSION_REQUIRED");

    const ask = String(
      record(record(call(["block", "admit", digest]).result)?.request)?.ask,
    );
    expect(ask).toMatch(/It runs \S*server\.mjs\S* as a separate program/);
    expect(ask.split("your own user rights, not in a sandbox")).toHaveLength(2);
    expect(ask.split("not in a sandbox")).toHaveLength(2);
    expect(ask).toContain("GREETER_REGION");

    writeFileSync(
      join(deviceRoot, "owner.json"),
      JSON.stringify({ unattended: ["block.admit", "config.grant"] }),
      { mode: 0o600 },
    );
    forge("block", "admit", digest);
    expect(refused(greet)).toStartWith("GRANT_REQUIRED");
    approve(digest);
    expect(forge(...greet)).toMatchObject(greeting);
    expect(refused(greet, {})).toContain("GREETER_REGION is not set");

    writeFileSync(program, `${readFileSync(program, "utf8")}\n`);
    expect(refused(greet)).toStartWith("ADMISSION_REQUIRED");
    const changed = forge("block", "check", "./external-hello");
    const next = String(record(changed.ok && changed.result)?.digest);
    expect(next).not.toBe(digest);
    approve(next);
    expect(forge(...greet)).toMatchObject(greeting);

    const revocation = call(["block", "revoke", next]);
    const approval = {
      request: record(record(revocation.result)?.request)?.id,
      quote: "Yes, withdraw it",
      source: { harness: "test", thread: "external-hello" },
    };
    const revoke = JSON.stringify({ digest: next, approval });
    forge("block", "revoke", "--input", revoke);
    expect(refused(greet)).toStartWith("ADMISSION_REQUIRED");
    writeFileSync(config, EMPTY);
    expect(call(["catalog", "describe", "greeter.hello"]).ok).toBe(false);
    expect(readdirSync(join(deviceRoot, "external-programs"))).toEqual([]);
  } finally {
    removeQuietly(root);
  }
}, 180_000);
