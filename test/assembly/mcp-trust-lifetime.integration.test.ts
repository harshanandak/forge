import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough, Readable, Writable } from "node:stream";
import { createAssembly } from "#built-assembly";
import { assemblyMcp } from "../../src/assembly/mcp.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { publishAs } from "../support/shipped-blocks.ts";
import { stageWork } from "../support/stage-work.ts";

setDefaultTimeout(30_000);

const sqlite = (await import(
  new URL("../../dist/src/adapters/store-sqlite/index.js", import.meta.url).href
)) as typeof import("../../src/adapters/store-sqlite/index.ts");
const noopHandlers = {
  listTools: () => [],
  callTool: () => Promise.resolve(undefined),
};
const initParams = {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "test", version: "0" },
};

interface RpcReply {
  id?: number;
  result?: {
    tools?: { name: string }[];
    prompts?: { name: string }[];
    structuredContent?: unknown;
  };
  error?: { message?: string };
}

function connectWire() {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const pending = new Map<number, (reply: RpcReply) => void>();
  let nextId = 1;
  const lines = createInterface({ input: fromServer });
  lines.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const message = JSON.parse(trimmed) as RpcReply;
    if (message.id === undefined) return;
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  return {
    input: Readable.toWeb(toServer) as ReadableStream<Uint8Array>,
    output: Writable.toWeb(fromServer) as WritableStream<Uint8Array>,
    rpc: (method: string, params?: object) =>
      new Promise<RpcReply>((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        toServer.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
        );
      }),
    close() {
      lines.close();
      toServer.end();
      fromServer.end();
    },
  };
}

function trackHandles(trustPath: string) {
  let live = 0,
    opened = 0,
    peakLive = 0;
  const { createSqliteStore } = sqlite;
  const spy = spyOn(sqlite, "createSqliteStore").mockImplementation(
    (...args) => {
      const store = createSqliteStore(...args);
      return {
        async open(options) {
          const result = await store.open(options);
          if (options.path !== trustPath || !result.ok) return result;
          live += 1;
          opened += 1;
          peakLive = Math.max(peakLive, live);
          const rawClose = result.handle.close.bind(result.handle);
          return {
            ...result,
            handle: {
              ...result.handle,
              close: async () => {
                try {
                  await rawClose();
                } finally {
                  live -= 1;
                }
              },
            },
          };
        },
      };
    },
  );
  return {
    stats: () => ({ live, opened, peakLive }),
    restore: () => spy.mockRestore(),
  };
}

function writeTrustFromPeer(
  trustPath: string,
  digest: string,
  admitted: boolean,
): void {
  const stateUrl = new URL("../../src/assembly/state.ts", import.meta.url).href;
  const script = `import { LocalState } from ${JSON.stringify(stateUrl)};
const [path, digest, admitted] = process.argv.slice(1);
const state = new LocalState(path);
try { const o = await state.open(true); o.put("forge/core-trust", digest, { admitted: admitted === "true", effects: [] }, { kind: "human", id: "peer" }, { expectRevision: o.get("forge/core-trust", digest)?.revision ?? 0 }); } finally { await state.close(); }`;
  const child = spawnSync(
    process.execPath,
    ["-e", script, trustPath, digest, String(admitted)],
    { encoding: "utf8", timeout: 15_000 },
  );
  expect(child.status).toBe(0);
}

async function seedTrust(trustPath: string): Promise<void> {
  const seed = new LocalState(trustPath);
  try {
    await seed.open(true);
  } finally {
    await seed.close();
  }
}

test(
  "stdio MCP releases trust.sqlite after idle, failed, and overlapping calls",
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-mcp-trust-")));
    const deviceRoot = join(root, "device");
    const trustPath = join(deviceRoot, "trust.sqlite");
    const wire = connectWire();
    const brokenWire = connectWire();
    const tracker = trackHandles(trustPath);
    try {
      await seedTrust(trustPath);
      const assembly = await createAssembly({
        root,
        deviceRoot,
        project: false,
        providers: { env: {} },
      });
      const opened = await assemblyMcp(assembly).open({
        serverName: "forge-test",
        serverVersion: "0.0.0",
        handlers: noopHandlers,
        input: wire.input,
        output: wire.output,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      try {
        expect(tracker.stats().opened).toBeGreaterThan(0);
        expect(tracker.stats().live).toBe(0);
        await wire.rpc("initialize", initParams);
        expect((await wire.rpc("tools/list", {})).error).toBeUndefined();
        expect(tracker.stats().live).toBe(0);
        expect(
          (
            await wire.rpc("tools/call", {
              name: "nonexistent_tool",
              arguments: {},
            })
          ).error,
        ).toBeDefined();
        expect(tracker.stats().live).toBe(0);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const first = assembly.withTrust(async () => {
          entered.resolve();
          await release.promise;
          return "first";
        });
        await entered.promise;
        expect(tracker.stats().live).toBe(1);
        expect((await wire.rpc("tools/list", {})).error).toBeUndefined();
        expect(tracker.stats().live).toBe(1);
        release.resolve();
        expect(await first).toBe("first");
        expect(tracker.stats().live).toBe(0);
        expect(tracker.stats().peakLive).toBe(1);
      } finally {
        await opened.handle.close();
        await assembly.close();
      }
      rmSync(trustPath);
      mkdirSync(trustPath);
      const broken = await createAssembly({
        root,
        deviceRoot,
        project: false,
        providers: { env: {} },
      });
      try {
        const refused = await assemblyMcp(broken).open({
          serverName: "forge-test",
          serverVersion: "0.0.0",
          handlers: noopHandlers,
          input: brokenWire.input,
          output: brokenWire.output,
        });
        expect(refused.ok).toBe(false);
        expect(tracker.stats().live).toBe(0);
      } finally {
        await broken.close();
      }
    } finally {
      wire.close();
      brokenWire.close();
      tracker.restore();
      rmSync(root, { recursive: true, force: true });
    }
  },
  { timeout: 30_000 },
);

test(
  "stdio MCP honours cross-process trust grant and revocation on the next call",
  async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "forge-mcp-trust-peer-")),
    );
    const deviceRoot = join(root, "device");
    const trustPath = join(deviceRoot, "trust.sqlite");
    const wire = connectWire();
    const tracker = trackHandles(trustPath);
    try {
      cpSync(
        new URL("../../examples/hello-block", import.meta.url),
        join(root, "hello"),
        { recursive: true },
      );
      mkdirSync(join(root, ".forge"), { recursive: true });
      writeFileSync(
        join(root, ".forge", "config.yaml"),
        JSON.stringify({
          schemaVersion: "forge.config/1",
          blocks: { hello: { source: { path: "./hello" }, enabled: true } },
          mcp: { expose: ["hello"] },
        }),
      );
      await seedTrust(trustPath);
      const assembly = await createAssembly({
        root,
        deviceRoot,
        project: true,
        providers: { env: {} },
      });
      const opened = await assemblyMcp(assembly).open({
        serverName: "forge-test",
        serverVersion: "0.0.0",
        handlers: noopHandlers,
        input: wire.input,
        output: wire.output,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      try {
        await wire.rpc("initialize", initParams);
        const checked = (
          await wire.rpc("tools/call", {
            name: "block_check",
            arguments: { path: "./hello" },
          })
        ).result?.structuredContent as {
          ok?: boolean;
          result?: { digest?: string; admitted?: boolean };
        };
        expect(checked.ok).toBe(true);
        expect(checked.result?.admitted).toBe(false);
        const digest = checked.result?.digest;
        if (!digest) throw new Error("Missing block digest");
        const toolNames = async () =>
          ((await wire.rpc("tools/list", {})).result?.tools ?? []).map(
            (tool) => tool.name,
          );
        expect(await toolNames()).not.toContain("hello_say");
        expect(tracker.stats().live).toBe(0);
        writeTrustFromPeer(trustPath, digest, true);
        expect(await toolNames()).toContain("hello_say");
        expect(tracker.stats().live).toBe(0);
        writeTrustFromPeer(trustPath, digest, false);
        expect(await toolNames()).not.toContain("hello_say");
        expect(tracker.stats().live).toBe(0);
      } finally {
        await opened.handle.close();
        await assembly.close();
      }
    } finally {
      wire.close();
      tracker.restore();
      rmSync(root, { recursive: true, force: true });
    }
  },
  { timeout: 30_000 },
);

test(
  "stdio MCP serves the orient prompt of shipped work and never of an admitted path copy",
  async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "forge-mcp-trust-prompt-")),
    );
    const deviceRoot = join(root, "device");
    const trustPath = join(deviceRoot, "trust.sqlite");
    const wire = connectWire();
    const tracker = trackHandles(trustPath);
    try {
      publishAs("acme/work", await stageWork(join(root, "work")));
      mkdirSync(join(root, ".forge"), { recursive: true });
      const select = (source: object) =>
        writeFileSync(
          join(root, ".forge", "config.yaml"),
          JSON.stringify({
            schemaVersion: "forge.config/1",
            blocks: { work: { source, bind: { state: "core" } } },
            mcp: { expose: ["issue.orient"] },
          }),
        );
      select({ path: "./work" });
      await seedTrust(trustPath);
      const assembly = await createAssembly({
        root,
        deviceRoot,
        project: true,
        providers: { env: {} },
      });
      const opened = await assemblyMcp(assembly).open({
        serverName: "forge-test",
        serverVersion: "0.0.0",
        handlers: noopHandlers,
        input: wire.input,
        output: wire.output,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      try {
        await wire.rpc("initialize", initParams);
        const checked = (
          await wire.rpc("tools/call", {
            name: "block_check",
            arguments: { path: "./work" },
          })
        ).result?.structuredContent as { result?: { digest?: string } };
        const digest = checked.result?.digest;
        if (!digest) throw new Error("Missing block digest");
        const promptNames = async () =>
          ((await wire.rpc("prompts/list", {})).result?.prompts ?? []).map(
            (prompt) => prompt.name,
          );
        const fetchOrient = async () =>
          (
            await wire.rpc("prompts/get", {
              name: "orient",
              arguments: { issue: "work-1" },
            })
          ).error?.message;
        const servesTool = async () =>
          ((await wire.rpc("tools/list", {})).result?.tools ?? []).some(
            (tool) => tool.name === "issue_orient",
          );
        const refusesPrompt = async () => {
          expect(await promptNames()).not.toContain("orient");
          expect(await fetchOrient()).toContain("Unknown prompt");
          expect(tracker.stats().live).toBe(0);
        };
        expect(await servesTool()).toBe(false);
        await refusesPrompt();
        writeTrustFromPeer(trustPath, digest, true);
        expect(await servesTool()).toBe(true);
        await refusesPrompt();
        writeTrustFromPeer(trustPath, digest, false);
        expect(await servesTool()).toBe(false);
        select({ builtin: "forge/work" });
        expect(await promptNames()).toContain("orient");
        expect(await fetchOrient()).not.toContain("Unknown prompt");
        expect(tracker.stats().live).toBe(0);
        select({ path: "./work" });
        await refusesPrompt();
      } finally {
        await opened.handle.close();
        await assembly.close();
      }
    } finally {
      wire.close();
      tracker.restore();
      rmSync(root, { recursive: true, force: true });
    }
  },
  { timeout: 30_000 },
);
