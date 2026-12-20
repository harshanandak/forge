import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough, Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { blockCapture } from "../../src/assembly/capture.ts";
import { firstPartyBlocks } from "../../src/assembly/first-party.ts";
import {
  createAssembly,
  localContext,
  type Assembly,
} from "../../src/assembly/index.ts";
import { assemblyMcp } from "../../src/assembly/mcp.ts";

setDefaultTimeout(60_000);

type Rpc = (method: string, params?: object) => Promise<unknown>;

function configure(root: string, idPrefix: string, noun?: string): void {
  writeFileSync(
    join(root, ".forge", "config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        work: {
          source: { builtin: "forge/work" },
          ...(noun ? { rename: { issue: noun } } : {}),
          config: { idPrefix },
        },
      },
    }),
  );
}

function boot(root: string): Promise<Assembly> {
  return createAssembly({
    root,
    deviceRoot: join(root, "device"),
    providers: { env: {} },
  });
}

async function createIssue(
  assembly: Assembly,
  title: string,
  noun = "issue",
): Promise<string> {
  const answer = await assembly.catalog.invoke({
    schemaVersion: "forge.invocation/1",
    requestId: randomUUID(),
    op: `${noun}.create`,
    input: { title },
    caller: "human",
    context: localContext(
      assembly,
      { kind: "human", id: "fixture" },
      "fixture",
    ),
  });
  if (!answer.ok) throw new Error(JSON.stringify(answer));
  return (answer.result as { id: string }).id;
}

async function withWire(
  assembly: Assembly,
  run: (rpc: Rpc) => Promise<void>,
): Promise<void> {
  const input = new PassThrough();
  const output = new PassThrough();
  const clientInfo = { name: "orient-wire", version: "1.0.0" };
  const priorSession = process.env.FORGE_SESSION;
  process.env.FORGE_SESSION = "orient-wire";
  const opened = await assemblyMcp(assembly)
    .open({
      serverName: clientInfo.name,
      serverVersion: clientInfo.version,
      handlers: {
        listTools: () => [],
        callTool: () => Promise.resolve(undefined),
      },
      input: Readable.toWeb(input),
      output: Writable.toWeb(output),
    })
    .finally(() => {
      if (priorSession === undefined) delete process.env.FORGE_SESSION;
      else process.env.FORGE_SESSION = priorSession;
    });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const lines = createInterface({ input: output });
  const replies = lines[Symbol.asyncIterator]();
  let id = 0;
  const rpc: Rpc = async (method, params = {}) => {
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`,
    );
    const reply = await replies.next();
    if (reply.done) throw new Error(`MCP closed before answering ${method}`);
    const message = JSON.parse(reply.value) as {
      id: number;
      result?: unknown;
      error?: { message: string };
    };
    expect(message.id).toBe(id);
    expect(message.error).toBeUndefined();
    return message.result;
  };
  try {
    await rpc("initialize", {
      protocolVersion: "2025-11-25",
      clientInfo,
      capabilities: {},
    });
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    await run(rpc);
  } finally {
    lines.close();
    await opened.handle.close();
    input.end();
    output.end();
  }
}

async function orientReadsFormerPrefixDoc(noun?: string): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "forge-orient-wire-"));
  const source = fileURLToPath(firstPartyBlocks["forge/work"]!);
  const built = fileURLToPath(
    new URL("../../dist/src/blocks/work/", import.meta.url),
  );
  const open = blockCapture.open.bind(blockCapture);
  const capture = spyOn(blockCapture, "open").mockImplementation((path) =>
    open(path === source ? built : path),
  );
  try {
    mkdirSync(join(root, ".forge"));
    mkdirSync(join(root, "docs", "context"), { recursive: true });
    configure(root, "old", noun);
    const before = await boot(root);
    const former = await createIssue(before, "Prefix wiring", noun);
    await before.close();
    configure(root, "renamed", noun);
    writeFileSync(
      join(root, "docs", "context", "alias-doc.md"),
      `---\nid: alias-doc\nkind: doc\ntitle: Alias doc\nstatus: active\nlinks: [${former}]\nupdated: 2026-12-11\n---\nBody of alias-doc.\n`,
    );
    const running = await boot(root);
    try {
      await withWire(running, async (rpc) => {
        const read = (uri: string) =>
          rpc("resources/read", { uri }).then(
            (result) =>
              (result as { contents: { text: string }[] }).contents[0]?.text ??
              "",
          );
        expect(await read(`forge-context://orient/${former}`)).toContain(
          "forge-context://doc/alias-doc",
        );
        const current = `renamed-${former.slice(former.lastIndexOf("-") + 1)}`;
        expect(await read(`forge-context://orient/${current}`)).toContain(
          "forge-context://doc/alias-doc",
        );
      });
    } finally {
      await running.close();
    }
  } finally {
    capture.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
}

test("the MCP orient resource reads a doc linked under the former prefix from either spelling", () =>
  orientReadsFormerPrefixDoc());

test("the MCP orient resource resolves a renamed work noun's current spelling", () =>
  orientReadsFormerPrefixDoc("ticket"));
