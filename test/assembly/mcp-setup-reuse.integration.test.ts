import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough, Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import * as fsAdapter from "../../src/adapters/fs/index.ts";
import { createProcessPort } from "../../src/adapters/process/index.ts";
import { blockCapture } from "../../src/assembly/capture.ts";
import { firstPartyBlocks } from "../../src/assembly/first-party.ts";
import {
  createAssembly,
  localContext,
  type Assembly,
} from "../../src/assembly/index.ts";
import { assemblyMcp } from "../../src/assembly/mcp.ts";
import * as setupCache from "../../src/assembly/setup-cache.ts";
import { Runtime } from "../../src/core/runtime/index.ts";
import * as validators from "../../src/generated/validators.ts";
import type { ProcessPort } from "../../src/ports/process.ts";
import * as mcpSurface from "../../src/surface/mcp.ts";
import { relay } from "../fixtures/owner-approval.ts";

setDefaultTimeout(30_000);

interface Reply {
  id?: number;
  result?: {
    tools?: { name: string }[];
    structuredContent?: unknown;
  };
  error?: { message?: string };
}

interface Wire {
  rpc(method: string, params?: object): Promise<Reply>;
  start(method: string, params?: object): number;
  reply(id: number): Promise<Reply>;
  tool(name: string, args?: object): Promise<Reply>;
  ok(name: string, args?: object): Promise<Record<string, unknown>>;
}

const defer = () => Promise.withResolvers<void>();

function aged(path: string): void {
  const old = new Date(Date.now() - 10_000);
  utimesSync(path, old, old);
}

function ageTree(path: string): void {
  const old = new Date(Date.now() - 10_000);
  const visit = (entry: string): void => {
    const info = lstatSync(entry);
    if (info.isDirectory())
      for (const name of readdirSync(entry)) visit(join(entry, name));
    if (info.isSymbolicLink()) lutimesSync(entry, old, old);
    else utimesSync(entry, old, old);
  };
  visit(path);
}

function workConfig(enabled: boolean, expose: readonly string[] = ["issue"]) {
  return JSON.stringify({
    schemaVersion: "forge.config/1",
    blocks: {
      work: { source: { builtin: "forge/work" }, enabled },
    },
    mcp: { expose: [...expose] },
  });
}

function captureRedirect() {
  const redirects = new Map(
    (["check", "work"] as const).map((name) => [
      fileURLToPath(firstPartyBlocks[`forge/${name}`]!),
      fileURLToPath(new URL(`../../dist/src/blocks/${name}/`, import.meta.url)),
    ]),
  );
  const open = blockCapture.open.bind(blockCapture);
  return spyOn(blockCapture, "open").mockImplementation((path) =>
    open(redirects.get(path) ?? path),
  );
}

async function withProject(
  config: string,
  run: (fixture: {
    assembly: Assembly;
    root: string;
    file: string;
  }) => Promise<void>,
  host: { git?: boolean; processPort?: ProcessPort } = {},
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "forge-mcp-setup-"));
  const file = join(root, ".forge/config.yaml");
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(file, config);
  if (host.git) {
    const initialized = spawnSync("git", ["init", "-q", "-b", "main"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(initialized.status, initialized.stderr).toBe(0);
  }
  aged(file);
  aged(root);
  const deviceRoot = host.git
    ? mkdtempSync(join(tmpdir(), "forge-mcp-device-"))
    : join(root, "device");
  const capture = captureRedirect();
  let assembly: Assembly | undefined;
  try {
    assembly = await createAssembly({
      root,
      deviceRoot,
      providers: {
        env: host.git ? { PATH: process.env.PATH ?? "" } : {},
        ...(host.processPort === undefined
          ? {}
          : { processPort: host.processPort }),
      },
    });
    await run({ assembly, root, file });
  } finally {
    capture.mockRestore();
    await assembly?.close();
    if (host.git) rmSync(deviceRoot, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

async function withConnection(
  assembly: Assembly,
  run: (wire: Wire) => Promise<void>,
): Promise<void> {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = createInterface({ input: output });
  const replies = lines[Symbol.asyncIterator]();
  const held = new Map<number, Reply>();
  let id = 0;
  const reply = async (wanted: number): Promise<Reply> => {
    const found = held.get(wanted);
    if (found !== undefined) {
      held.delete(wanted);
      return found;
    }
    while (true) {
      const line = await replies.next();
      if (line.done) throw new Error("MCP output closed");
      const message = JSON.parse(line.value) as Reply;
      if (message.id === wanted) return message;
      if (typeof message.id === "number") held.set(message.id, message);
    }
  };
  const start = (method: string, params: object = {}) => {
    id += 1;
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return id;
  };
  const rpc = (method: string, params: object = {}) =>
    reply(start(method, params));
  const tool = (name: string, args: object = {}) =>
    rpc("tools/call", { name, arguments: args });
  const ok = async (name: string, args?: object) =>
    structured(await tool(name, args));
  let opened:
    Awaited<ReturnType<ReturnType<typeof assemblyMcp>["open"]>> | undefined;
  try {
    opened = await assemblyMcp(assembly).open({
      serverName: "setup-fixture",
      serverVersion: "1.0.0",
      handlers: {
        listTools: () => [],
        callTool: () => Promise.resolve(undefined),
      },
      input: Readable.toWeb(input),
      output: Writable.toWeb(output),
    });
    if (!opened.ok) throw new Error(opened.unavailable.reason);
    const discovery = await rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "setup-fixture", version: "1.0.0" },
    });
    expect(discovery.error).toBeUndefined();
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    aged(assembly.root);
    const trust = join(assembly.deviceRoot, "trust.sqlite");
    if (existsSync(trust)) aged(trust);
    await run({ rpc, start, reply, tool, ok });
  } finally {
    if (opened?.ok === true) await opened.handle.close();
    lines.close();
    input.end();
    output.end();
  }
}

function structured(reply: Reply): Record<string, unknown> {
  const content = reply.result?.structuredContent;
  expect(content).toBeObject();
  return content as Record<string, unknown>;
}

function compositionChecks() {
  let checks = 0;
  const validate = validators.validateConfigDocument;
  const spy = spyOn(validators, "validateConfigDocument").mockImplementation(
    (...args) => {
      checks += 1;
      return validate(...args);
    },
  );
  return { spy, checks: () => checks };
}

function configReads() {
  let reads = 0;
  const nodeConfigFiles = fsAdapter.nodeConfigFiles;
  const spy = spyOn(fsAdapter, "nodeConfigFiles").mockImplementation(
    (root, options) => {
      const files = nodeConfigFiles(root, options);
      return {
        ...files,
        read(path, limits) {
          if (path === ".forge/config.yaml") reads += 1;
          return files.read(path, limits);
        },
      };
    },
  );
  return { spy, reads: () => reads };
}

function constructionCounts() {
  let handlers = 0;
  let names = 0;
  const create = mcpSurface.createMcpHandlers;
  const validate = validators.validateMcpToolName;
  const handlersSpy = spyOn(mcpSurface, "createMcpHandlers").mockImplementation(
    (...args) => {
      handlers += 1;
      return create(...args);
    },
  );
  const namesSpy = spyOn(validators, "validateMcpToolName").mockImplementation(
    (...args) => {
      names += 1;
      return validate(...args);
    },
  );
  return {
    handlersSpy,
    namesSpy,
    handlers: () => handlers,
    names: () => names,
  };
}

function recordedValidationCounts() {
  let validations = 0;
  const validate = setupCache.recordedPathsUnchanged;
  const spy = spyOn(setupCache, "recordedPathsUnchanged").mockImplementation(
    (...args) => {
      validations += 1;
      return validate(...args);
    },
  );
  return { spy, validations: () => validations };
}

test("MCP reuses validated setup across read calls", async () => {
  await withProject(workConfig(true), async ({ assembly }) => {
    const counted = configReads();
    const compositions = compositionChecks();
    try {
      await withConnection(assembly, async (wire) => {
        expect(
          await wire.ok("issue_create", { title: "setup reuse" }),
        ).toMatchObject({ ok: true });
        aged(assembly.root);
        const trust = join(assembly.deviceRoot, "trust.sqlite");
        if (existsSync(trust)) aged(trust);
        const before = counted.reads();
        expect(await wire.ok("issue_list")).toMatchObject({ ok: true });
        const warmed = counted.reads();
        expect(warmed).toBeGreaterThan(before);
        const warmedCompositions = compositions.checks();
        expect(await wire.ok("issue_list")).toMatchObject({ ok: true });
        expect(counted.reads()).toBe(warmed);
        expect(compositions.checks()).toBe(warmedCompositions);
      });
    } finally {
      counted.spy.mockRestore();
      compositions.spy.mockRestore();
    }
  });
});

test("MCP reuses constructed handlers and validated names on an unchanged warm call", async () => {
  await withProject(workConfig(true), async ({ assembly }) => {
    const counted = constructionCounts();
    try {
      await withConnection(assembly, async (wire) => {
        const firstReply = await wire.tool("issue_list");
        expect(structured(firstReply)).toMatchObject({ ok: true });
        expect(counted.handlers()).toBeGreaterThan(0);
        const handlers = counted.handlers();
        const names = counted.names();
        const secondReply = await wire.tool("issue_list");
        expect(structured(secondReply)).toMatchObject({ ok: true });
        expect(JSON.stringify(secondReply.result)).toBe(
          JSON.stringify(firstReply.result),
        );
        expect(counted.handlers()).toBe(handlers);
        expect(counted.names()).toBe(names);
      });
    } finally {
      counted.handlersSpy.mockRestore();
      counted.namesSpy.mockRestore();
    }
  });
});

test("one warm MCP call validates recorded setup once", async () => {
  await withProject(workConfig(true), async ({ assembly }) => {
    await withConnection(assembly, async (wire) => {
      expect(await wire.ok("issue_list")).toMatchObject({ ok: true });
      const counted = recordedValidationCounts();
      try {
        expect(await wire.ok("issue_list")).toMatchObject({ ok: true });
        expect(counted.validations()).toBe(1);
      } finally {
        counted.spy.mockRestore();
      }
    });
  });
});

test("MCP rebuilds handlers exactly once after a config edit", async () => {
  await withProject(workConfig(true), async ({ assembly, file }) => {
    const counted = constructionCounts();
    try {
      await withConnection(assembly, async (wire) => {
        expect(await wire.ok("issue_list")).toMatchObject({ ok: true });
        const handlers = counted.handlers();
        writeFileSync(file, workConfig(true, ["issue.list"]));
        aged(file);
        expect(await wire.ok("issue_list")).toMatchObject({ ok: true });
        expect(counted.handlers()).toBe(handlers + 1);
        expect(await wire.ok("issue_list")).toMatchObject({ ok: true });
        expect(counted.handlers()).toBe(handlers + 1);
      });
    } finally {
      counted.handlersSpy.mockRestore();
      counted.namesSpy.mockRestore();
    }
  });
});

test("MCP sees a project config edit between two calls", async () => {
  await withProject(workConfig(true), async ({ assembly, file }) => {
    await withConnection(assembly, async (wire) => {
      expect(await wire.ok("issue_list")).toMatchObject({ ok: true });
      writeFileSync(file, workConfig(false));
      expect(
        await wire.ok("catalog_call", { op: "issue.list", input: {} }),
      ).toMatchObject({
        ok: false,
        error: { code: "UNKNOWN_COMMAND" },
      });
      writeFileSync(file, workConfig(true));
      aged(file);
      expect(await wire.ok("issue_list")).toMatchObject({ ok: true });
    });
  });
});

test("MCP exposure follows a same-size config edit that keeps its modified time", async () => {
  await withProject(
    workConfig(true, ["issue.list"]),
    async ({ assembly, file }) => {
      const { mtime } = lstatSync(file);
      await withConnection(assembly, async (wire) => {
        const exposed = async () =>
          (await wire.rpc("tools/list")).result?.tools?.map(({ name }) => name);
        expect(await exposed()).toContain("issue_list");
        writeFileSync(file, workConfig(true, ["issue.show"]));
        utimesSync(file, mtime, mtime);
        const edited = await exposed();
        expect(edited).toContain("issue_show");
        expect(edited).not.toContain("issue_list");
      });
    },
  );
});

test("MCP reflects a block toggled between tools list and tools call", async () => {
  await withProject(workConfig(true), async ({ assembly, file }) => {
    await withConnection(assembly, async (wire) => {
      const listed = await wire.rpc("tools/list");
      expect(listed.result?.tools?.map(({ name }) => name)).toContain(
        "issue_list",
      );
      writeFileSync(file, workConfig(false));
      const unlisted = await wire.rpc("tools/list");
      expect(unlisted.result?.tools?.map(({ name }) => name)).not.toContain(
        "issue_list",
      );
      const missing = await wire.tool("issue_list");
      expect(missing.result).toBeUndefined();
      expect(missing.error?.message).toContain("Unknown tool");
      writeFileSync(file, workConfig(true));
      aged(file);
      expect(await wire.ok("issue_list")).toMatchObject({ ok: true });
    });
  });
});

test("MCP sees a package manifest edit in derived config", async () => {
  const config = JSON.stringify({
    schemaVersion: "forge.config/1",
    blocks: {
      check: {
        source: { builtin: "forge/check" },
        enabled: true,
        config: { commands: {} },
      },
      work: { source: { builtin: "forge/work" }, enabled: true },
    },
    mcp: { expose: ["issue", "config.show"] },
  });
  await withProject(config, async ({ assembly, root }) => {
    await withConnection(assembly, async (wire) => {
      const call = async () => {
        const reply = await wire.tool("config_show");
        const content = structured(reply);
        expect(content).toMatchObject({ ok: true });
        return JSON.stringify(content);
      };
      expect(await call()).not.toContain("npm run lint");
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({
          packageManager: "npm@10.9.2",
          scripts: { lint: "node check.js" },
        }),
      );
      expect(await call()).toContain("npm run lint");
    });
  });
});

test("MCP refuses invalid config and accepts it after repair", async () => {
  await withProject(workConfig(true), async ({ assembly, file, root }) => {
    await withConnection(assembly, async (wire) => {
      writeFileSync(file, "{unclosed");
      const invalid = await wire.rpc("tools/list");
      expect(invalid.result).toBeUndefined();
      expect(invalid.error?.message).toContain("INPUT_INVALID");
      expect(invalid.error!.message).toContain(
        `Project ${basename(root)}: .forge/config.yaml`,
      );
      for (const spelling of [root, root.replaceAll("\\", "/")])
        expect(JSON.stringify(invalid.error!)).not.toContain(
          JSON.stringify(spelling).slice(1, -1),
        );
      writeFileSync(file, workConfig(true));
      aged(file);
      expect(await wire.ok("issue_list")).toMatchObject({ ok: true });
    });
  });
});

function stageWriteBlock(root: string): void {
  const source = fileURLToPath(
    new URL("../../examples/hello-block", import.meta.url),
  );
  const folder = join(root, "hello");
  cpSync(source, folder, { recursive: true });
  for (const file of ["forge.block.json", "docs.json", "index.cjs"]) {
    const path = join(folder, file);
    writeFileSync(
      path,
      readFileSync(path, "utf8")
        .replaceAll("hello.say", "hello.write")
        .replace('"effects": []', '"effects": ["hello:write"]'),
    );
  }
}

function humanCall(assembly: Assembly) {
  let count = 0;
  return (op: string, input: Record<string, unknown>) =>
    assembly.catalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: `human-${++count}`,
      op,
      input,
      caller: "human",
      context: localContext(
        assembly,
        { kind: "human", id: "fixture" },
        "fixture",
      ),
    });
}

test("MCP sees a grant written by another assembly between calls", async () => {
  const config = JSON.stringify({
    schemaVersion: "forge.config/1",
    blocks: { hello: { source: { path: "./hello" }, enabled: true } },
    mcp: { expose: ["hello.write"] },
  });
  await withProject(config, async ({ assembly, root }) => {
    stageWriteBlock(root);
    const writer = await createAssembly({
      root,
      deviceRoot: join(root, "device"),
      providers: { env: {} },
    });
    try {
      const call = humanCall(writer);
      const checked = await call("block.check", { path: "./hello" });
      expect(checked).toMatchObject({ ok: true });
      const digest = (checked.result as { digest: string }).digest;
      expect(await relay(call, "block.admit", { digest })).toMatchObject({
        ok: true,
      });
      await withConnection(assembly, async (wire) => {
        const input = { name: "World" };
        expect(await wire.ok("hello_write", input)).toMatchObject({
          ok: false,
          error: { code: "GRANT_REQUIRED" },
        });
        expect(
          await relay(call, "config.grant", {
            digest,
            effects: ["hello:write"],
          }),
        ).toMatchObject({ ok: true });
        expect(await wire.ok("hello_write", input)).toMatchObject({
          ok: true,
          result: { message: "Hello, World!" },
        });
      });
    } finally {
      await writer.close();
    }
  });
});

function holdRuntime(
  op: string,
  entered: ReturnType<typeof defer>,
  release: ReturnType<typeof defer>,
) {
  const invoke = Object.getOwnPropertyDescriptor(Runtime.prototype, "invoke")!
    .value as Runtime["invoke"];
  let delayed = false;
  return spyOn(Runtime.prototype, "invoke").mockImplementation(function (
    this: Runtime,
    value,
    options,
  ) {
    const invoked =
      typeof value === "object" && value !== null && "op" in value
        ? value.op
        : undefined;
    if (invoked !== op || delayed) return invoke.call(this, value, options);
    delayed = true;
    entered.resolve();
    return release.promise.then(() => invoke.call(this, value, options));
  });
}

test("MCP call started after a concurrent config edit sees the edit", async () => {
  await withProject(workConfig(true), async ({ assembly, file }) => {
    await withConnection(assembly, async (wire) => {
      expect(await wire.ok("issue_list")).toMatchObject({ ok: true });
      const entered = defer();
      const release = defer();
      const slowed = holdRuntime("issue.list", entered, release);
      try {
        const slow = wire.start("tools/call", {
          name: "issue_list",
          arguments: {},
        });
        await entered.promise;
        writeFileSync(file, workConfig(false));
        expect(
          await wire.ok("catalog_call", { op: "issue.list", input: {} }),
        ).toMatchObject({
          ok: false,
          error: { code: "UNKNOWN_COMMAND" },
        });
        release.resolve();
        expect(structured(await wire.reply(slow))).toMatchObject({ ok: true });
      } finally {
        release.resolve();
        slowed.mockRestore();
      }
    });
  });
});

test("MCP write overlapping a read cannot leave pre-write setup cached", async () => {
  const realProcess = createProcessPort({
    supervision: {
      cleanupTimeoutMs: 5000,
      pollIntervalMs: 25,
      drainTimeoutMs: 250,
      maxConcurrent: 1,
    },
  });
  const firstPrefixHeld = defer();
  const readStarted = defer();
  const releaseFirstPrefix = defer();
  const releaseSecondPrefix = defer();
  let prefixCalls = 0;
  let controlPrefixes = false;
  const processPort: ProcessPort = {
    ...realProcess,
    resolve(name, env) {
      if (prefixCalls === 1) readStarted.resolve();
      return realProcess.resolve(name, env);
    },
    run(executable, args, options) {
      const run = () => realProcess.run(executable, args, options);
      if (
        !controlPrefixes ||
        args.join(" ") !== "config --get remote.origin.url"
      )
        return run();
      prefixCalls += 1;
      if (prefixCalls === 1) {
        firstPrefixHeld.resolve();
        return releaseFirstPrefix.promise.then(run);
      }
      if (prefixCalls === 2) return releaseSecondPrefix.promise.then(run);
      return run();
    },
  };
  await withProject(
    workConfig(true),
    async ({ assembly }) => {
      const counted = configReads();
      try {
        await withConnection(assembly, async (wire) => {
          expect(
            await wire.ok("issue_create", { title: "store initialization" }),
          ).toMatchObject({ ok: true });
          ageTree(assembly.root);
          controlPrefixes = true;
          const entered = defer();
          const release = defer();
          const slowed = holdRuntime("issue.create", entered, release);
          try {
            const write = wire.start("tools/call", {
              name: "issue_create",
              arguments: { title: "overlapping write" },
            });
            await firstPrefixHeld.promise;
            const read = wire.start("tools/call", {
              name: "issue_list",
              arguments: {},
            });
            await readStarted.promise;
            releaseFirstPrefix.resolve();
            await entered.promise;
            releaseSecondPrefix.resolve();
            expect(structured(await wire.reply(read))).toMatchObject({
              ok: true,
            });
            const before = counted.reads();
            expect(await wire.ok("issue_list")).toMatchObject({ ok: true });
            expect(counted.reads()).toBe(before + 2);
            release.resolve();
            expect(structured(await wire.reply(write))).toMatchObject({
              ok: true,
            });
          } finally {
            release.resolve();
            slowed.mockRestore();
          }
        });
      } finally {
        counted.spy.mockRestore();
      }
    },
    { git: true, processPort },
  );
});
