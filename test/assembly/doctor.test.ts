import { join } from "node:path";
import { expect, test } from "bun:test";
import { doctor, outcome } from "../../src/assembly/doctor.ts";
import { exitCode, respond } from "../../src/surface/result.ts";
import type { ProcessPort, SpawnOptions } from "../../src/ports/process.ts";
const reply = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  result: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    serverInfo: { name: "forge", version: "1" },
  },
});
async function probe(
  options: {
    kills?: string;
    stopped?: boolean;
    used?: number | "-";
    projectUsed?: number | "-";
    extra?: string;
    platform?: NodeJS.Platform;
    hang?: string;
    elapsed?: number;
    reply?: string;
    ps?: string;
  } = {},
) {
  const calls: SpawnOptions[] = [];
  let time = 0;
  const port: ProcessPort = {
    capability: "forge.process/v1",
    resolve: (path) => ({ kind: "resolved", path }),
    run({ path }, args, opts) {
      calls.push(opts);
      time += options.elapsed ?? 0;
      const stdout =
        args[0] === "-e"
          ? [options.projectUsed ?? 94, options.used ?? 94].join("\n")
          : path.endsWith("/df")
            ? "Filesystem 1024-blocks Used Available Capacity Mounted on\nfs 100 90 10 94% /\ndev 100 95 5 " +
              (options.used === "-" ? "-" : (options.used ?? 94) + "%") +
              " /device\n" +
              (options.extra ?? "")
            : path.endsWith("/cat")
              ? "oom_kill " + (options.kills ?? "0")
              : path.endsWith("/ps")
                ? (options.ps ??
                  "123 1 00:42 node /app/bin/forge.js check --secret private")
                : (options.reply ?? reply);
      return Promise.resolve({
        stdout,
        stderr: "",
        exitCode: 0,
        timedOut: path.endsWith(options.hang ?? "never"),
        durationMs: 1,
        signal: null,
        truncated: false,
        supervision: {
          mode: "supervised" as const,
          backend: "process-group" as const,
          supervisorPid: 1,
          stoppedPids: [],
          confirmed: options.stopped ?? true,
          supervisorResidentBytes: 0,
        },
      });
    },
  };
  const value = await doctor(
    port,
    "/project",
    "/device",
    options.platform ?? "linux",
    () => time,
  );
  return {
    value,
    calls,
    code: exitCode(value),
    text: respond(value, true).stdout,
  };
}
test("healthy readings pass and other MCP servers are explicitly unchecked", async () => {
  const { code, text, value } = await probe();
  expect(code).toBe(0);
  expect(text).toContain("Other MCP servers were not checked.");
  expect(value.result).toHaveProperty(
    "otherMcpServers",
    "Other MCP servers were not checked.",
  );
}, 5000);
test("failure beats a timeout and includes the device at 95 percent", async () => {
  expect((await probe({ used: 95, hang: "ps" })).code).toBe(1);
}, 5000);
test("kills since boot are informational without attributing a program", async () => {
  const r = await probe({ kills: "1" });
  expect(r.code).toBe(0);
  expect(r.value.result).toMatchObject({
    checks: {
      memory: {
        status: "pass",
        detail:
          "Out-of-memory kills happened since boot. Cannot tell which program was hit.",
      },
    },
  });
}, 5000);
test("unreadable readings and hung mounts stay incomplete", async () => {
  for (const opts of [
    { kills: "?" },
    { hang: "df" },
    { reply: "{}" },
    { ps: "?" },
  ])
    expect((await probe(opts)).code).toBe(2);
}, 5000);
test("unsupported readings are neutral", async () => {
  const r = await probe({ platform: "darwin" });
  expect(r.code).toBe(0);
  expect(r.text).toContain("not available on this system");
}, 5000);
test("each supervised call is limited to four seconds", async () => {
  expect((await probe()).calls.map((c) => c.timeoutMs)).toEqual([
    4000, 4000, 4000, 4000, 4000,
  ]);
}, 5000);
test("twenty seconds stops further launches", async () => {
  const r = await probe({ elapsed: 19000 });
  expect(r.calls.map((c) => c.timeoutMs)).toEqual([4000, 1000]);
  expect(r.code).toBe(2);
}, 5000);
test("process diagnostics are sensitive", async () => {
  expect((await probe()).calls.at(-1)?.sensitive).toBe(true);
}, 5000);
test("orphan information hides arguments", async () => {
  const r = await probe();
  expect(r.text).toContain("123");
  expect(r.text).not.toContain("private");
}, 5000);
test("server uses closed input and fresh isolated state", async () => {
  const first = (await probe()).calls[0]!;
  expect(first.stdin).toEndWith("\n");
  expect(first.env.FORGE_DEVICE_ROOT).toStartWith(join("/project", ".doctor-"));
  expect(first.env.HOME).toBe(first.env.FORGE_DEVICE_ROOT);
}, 5000);
test(
  "no available checks is incomplete",
  () =>
    expect(
      exitCode(outcome({ mcp: { status: "not available on this system" } })),
    ).toBe(2),
  5000,
);
test("Windows only invokes Forge MCP", async () => {
  const r = await probe({ platform: "win32" });
  expect(r.calls).toHaveLength(1);
  expect(r.code).toBe(0);
}, 5000);
test("unconfirmed server shutdown cannot pass", async () => {
  const r = await probe({ stopped: false });
  expect(r.value.result).toMatchObject({
    checks: { mcp: { status: "not finished" } },
  });
}, 5000);

test("unknown usage on another mount does not obscure measured disks", async () => {
  const r = await probe({ extra: "none 0 0 0 - /elsewhere" });
  expect(r.code).toBe(0);
  expect(r.value.result).toMatchObject({
    checks: { filesystems: { status: "pass" }, disk: { status: "pass" } },
  });
}, 5000);
test("unknown usage on the project mount leaves only disk unfinished", async () => {
  const r = await probe({ projectUsed: "-", extra: "none 0 0 0 - /project" });
  expect(r.code).toBe(2);
  expect(r.value.result).toMatchObject({
    checks: {
      filesystems: { status: "pass" },
      disk: { status: "not finished" },
    },
  });
}, 5000);
test("malformed mount rows leave only filesystems unfinished", async () => {
  const r = await probe({ extra: "invalid 50% /elsewhere" });
  expect(r.code).toBe(2);
  expect(r.value.result).toMatchObject({
    checks: {
      filesystems: { status: "not finished" },
      disk: { status: "pass" },
    },
  });
}, 5000);
test("unknown usage on the device mount leaves only disk unfinished", async () => {
  const r = await probe({ used: "-" });
  expect(r.code).toBe(2);
  expect(r.value.result).toMatchObject({
    checks: {
      filesystems: { status: "pass" },
      disk: { status: "not finished" },
    },
  });
}, 5000);
