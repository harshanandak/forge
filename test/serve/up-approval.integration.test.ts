import { test, expect, setDefaultTimeout, afterEach } from "bun:test";
import { existsSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { writePrivateTextAtomic } from "../../src/adapters/fs/durable-io.ts";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireServeUpLock } from "../../src/assembly/serve/backup.ts";
import initInput from "../../src/blocks/serve/schemas/init-input.json" with { type: "json" };
import { foreground, serveUp } from "../../src/assembly/serve/commands.ts";
import { service } from "./approval-service.ts";
import type { McpCandidate } from "../../src/contract/mcp.ts";
import type { OperationDeclaration } from "../../src/generated/types.ts";
import manifest from "../../src/blocks/serve/forge.block.json" with { type: "json" };
import inputSchema from "../../src/blocks/serve/schemas/up-input.json" with { type: "json" };
import { withoutAgentEnv } from "../support/agent-env.ts";
import { freePort } from "./support.ts";
setDefaultTimeout(30000);
const target: McpCandidate = {
  op: "serve.up",
  admitted: true,
  declaration: manifest.operations[
    "serve.up"
  ] as unknown as OperationDeclaration,
  docs: { title: "serve.up", summary: "Start" },
  inputSchema,
};
const original = process.env.FORGE_HARNESS;
const roots: string[] = [];
afterEach(() => {
  if (original === undefined) delete process.env.FORGE_HARNESS;
  else process.env.FORGE_HARNESS = original;
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
async function fixture(mode = "ok") {
  process.env.FORGE_HARNESS = "codex";
  const root = mkdtempSync(join(tmpdir(), "forge-approved-"));
  roots.push(root);
  const dataDir = join(root, "home"),
    deviceRoot = join(root, "device");
  const record =
    mode === "damaged"
      ? "{"
      : mode === "pid-one"
        ? JSON.stringify({ pid: 1, started: "ended", id: "old" })
        : undefined;
  if (record) {
    const op = "serve.init";
    const init = await foreground.get(op)!(
      {
        schemaVersion: "forge.invocation/1",
        requestId: "init",
        op,
        input: { dataDir },
        caller: "human",
        context: {},
      },
      {
        ...target,
        op,
        declaration: manifest.operations[op] as unknown as OperationDeclaration,
        inputSchema: initInput,
      },
      { root, stateRoot: root, manifestRoot: root, deviceRoot },
    );
    const { adminToken } = init.result as { adminToken: string };
    if (process.platform === "win32")
      privateFileGuard(windowsPrivateFiles(), { requireOwner: true }).directory(
        dataDir,
      );
    writePrivateTextAtomic(join(dataDir, "admin.token"), adminToken);
    writePrivateTextAtomic(join(dataDir, "serve.log"), record);
  }
  const origin = "https://example.org",
    project = "sample",
    port = await freePort();
  const lines: string[] = [];
  const controller = new AbortController();
  const { fetch, requests } = await service(mode, controller, () =>
    expect(existsSync(dataDir)).toBe(record !== undefined),
  );
  const run = (extra: Record<string, unknown> = {}, send = fetch) =>
    serveUp({
      fetch: send,
      progress: (line) => lines.push(line),
      now: () => 2000,
      wait: async () => {},
    })(
      {
        schemaVersion: "forge.invocation/1",
        requestId: "start",
        op: "serve.up",
        input: {
          dataDir,
          project: "workshop",
          host: "127.0.0.1",
          port,
          ...(mode === "local" ? {} : { approve: origin + "/" + project }),
          ...extra,
        },
        caller: "human",
        context: {},
      },
      target,
      { root, stateRoot: root, manifestRoot: root, deviceRoot },
      controller.signal,
    );
  return { run, dataDir, lines, controller, port, requests, record };
}
test("invalid approval flags and an unapproved agent never contact the service or initialize", async () => {
  const f = await fixture();
  for (const [extra, reason] of [
    [{ approve: undefined }, "outside an agent"],
    [{ host: "localhost" }, "--host"],
    [{ port: 0 }, "--port"],
  ] as const)
    await expect(f.run(extra)).rejects.toThrow(reason);
  expect(f.requests()).toBe(0);
  expect(existsSync(f.dataDir)).toBe(false);
});
test("a busy port fails before approval", async () => {
  const f = await fixture();
  const busy = createServer();
  await new Promise<void>((resolve, reject) => {
    busy.once("error", reject);
    busy.listen(f.port, "127.0.0.1", resolve);
  });
  try {
    await expect(f.run()).rejects.toThrow(
      "Port already in use. Stop the other listener.",
    );
    expect(f.requests()).toBe(0);
    expect(existsSync(f.dataDir)).toBe(false);
  } finally {
    busy.close();
  }
});
test("a nonlocal address fails before approval", async () => {
  const f = await fixture();
  await expect(f.run({ host: "192.0.2.1" })).rejects.toThrow(
    "Check the host and port.",
  );
  expect(f.requests()).toBe(0);
  expect(existsSync(f.dataDir)).toBe(false);
});
for (const mode of ["cancel", "offline", "denied", "expired", "wrong"]) {
  test("no Home or pin after " + mode, async () => {
    const f = await fixture(mode);
    await expect(f.run()).rejects.toThrow(/Home was not started|cancelled/);
    expect(existsSync(f.dataDir)).toBe(false);
    expect(f.lines.join(" ")).not.toContain("Pinned Forge owner");
  });
}
test("a person who requests approval still needs it", async () => {
  const f = await fixture("denied");
  await expect(withoutAgentEnv(() => f.run())).rejects.toThrow("denied");
  expect(existsSync(f.dataDir)).toBe(false);
});
test("a damaged record cannot bypass a running Home's folder lock", async () => {
  const f = await fixture("damaged");
  const lock = await acquireServeUpLock(f.dataDir);
  try {
    await expect(f.run()).rejects.toThrow("already starting or running");
    expect(readFileSync(join(f.dataDir, "serve.log"), "utf8")).toBe("{");
  } finally {
    lock.release();
  }
});
for (const mode of ["local", "approved", "pid-one", "damaged"])
  test(mode + " start reaches the listening Home", async () => {
    const f = await fixture(mode);
    const running = mode === "local" ? withoutAgentEnv(() => f.run()) : f.run();
    try {
      await Promise.race([
        running.then(() => {
          throw Error("stopped early");
        }),
        (async () => {
          for (let i = 0; i < 100; i++) {
            await Bun.sleep(100);
            const log = join(f.dataDir, "serve.log");
            if (!existsSync(log) || readFileSync(log, "utf8") === f.record)
              continue;
            const response = await fetch(
              "http://127.0.0.1:" + f.port + "/healthz",
            ).catch(() => undefined);
            if (response?.ok) return;
          }
          throw Error("Home did not listen");
        })(),
      ]);
      if (mode === "local") expect(f.requests()).toBe(0);
      else {
        for (const background of [true, false])
          await expect(f.run({ background })).rejects.toThrow(
            "Home is already running. Run forge serve stop first.",
          );
        expect(f.requests()).toBe(2);
        expect(f.lines.join("\n")).toMatch(
          /First approval:.*example.org\.[\s\S]*\/device\?code=[\s\S]*[a-f0-9]{64}/,
        );
      }
    } finally {
      f.controller.abort();
      await running;
    }
  });
