import { afterAll } from "bun:test";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { basename, join } from "node:path";
import {
  createProcessPort,
  ProcessSpawnError,
} from "../../src/adapters/process/index.ts";
import * as toolServer from "../../src/assembly/tool-server.ts";
import { open, type ToolServer } from "../../src/assembly/tool-server.ts";
import { waitUntilGone } from "../node-fixtures/process/liveness.ts";

setDefaultTimeout(20000);
const port = createProcessPort({
  supervision: {
    cleanupTimeoutMs: 4000,
    pollIntervalMs: 25,
    drainTimeoutMs: 250,
    maxConcurrent: 1,
  },
});
const program = Bun.which("node")!;
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "tool-server-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const env = { SystemRoot: process.env.SystemRoot ?? "" };
const start = (
  adapter?: typeof port,
  mode = "",
  clock?: () => number,
  startupMs?: number,
) =>
  open(
    program,
    [join(import.meta.dirname, "tool-server.fixture.ts"), mode],
    env,
    AbortSignal.timeout(15000),
    adapter,
    clock,
    root,
    startupMs,
  );
async function usingServer(
  run: (
    call: (
      name: string,
      signal?: AbortSignal,
    ) => Promise<Readonly<Record<string, unknown>>>,
    server: ToolServer,
  ) => Promise<void>,
) {
  const server = await start();
  try {
    await run(
      (name, signal = AbortSignal.timeout(10000)) =>
        server.call(name, {}, signal),
      server,
    );
  } finally {
    await server.close();
  }
}
test("paged tools keep state through a thousand notifications and a server request", () =>
  usingServer(async (call, server) => {
    expect(server.tools.map((tool) => tool.name)).toEqual(["count", "hold"]);
    expect((await call("count")).count).toBe(1);
    expect(await call("noise")).toEqual({ done: true });
    expect(await call("request")).toEqual({ answered: true });
    expect((await call("count")).count).toBe(2);
  }));
test("reverse replies and an oversized result stay isolated by id", () =>
  usingServer(async (call) => {
    expect(await Promise.all([call("hold"), call("release")])).toEqual([
      { first: true },
      { second: true },
    ]);
    const first = call("hold");
    const large = call("large");
    await Promise.allSettled([first, large]);
    const info = (await large).structuredContent as {
      message: string;
      path: string;
    };
    expect(info.message).toContain("did run");
    expect(typeof info.path).toBe("string");
    expect(await first).toEqual({ first: true });
    expect((await call("count")).count).toBe(1);
  }));
test("cancel frees capacity, sends cancellation and ignores late replies", () =>
  usingServer(async (call) => {
    const control = new AbortController();
    const waiting = Array.from({ length: 8 }, () =>
      call("hold", control.signal),
    );
    const settled = Promise.allSettled(waiting);
    await expect(call("ninth")).rejects.toThrow("ninth refused");
    control.abort();
    for (const result of await settled) expect(result.status).toBe("rejected");
    expect((await call("count")).cancellations).toBe(8);
    await expect(call("hold", AbortSignal.timeout(100))).rejects.toThrow(
      "cancelled",
    );
    expect((await call("count")).cancellations).toBe(9);
  }));
test("stderr never reaches diagnostics at any split or at exit", async () => {
  const marker = new TextEncoder().encode("Authorization: Bearer fixture-only");
  const logs = [
    spyOn(console, "error"),
    spyOn(console, "warn"),
    spyOn(console, "log"),
  ];
  try {
    for (let i = 0; i <= marker.length; i++) {
      await expect(
        start({
          ...port,
          run(_program, _args, options) {
            for (const chunk of [marker.subarray(0, i), marker.subarray(i)])
              if (chunk.length) options.observer!.push("stderr", chunk);
            return Promise.reject(new Error("exited"));
          },
        }),
      ).rejects.toMatchObject({
        message: `BLOCK_EXECUTION_FAILED: ${basename(program)} tool server ended. Run the program in a terminal to see why.`,
      });
    }
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  } finally {
    for (const log of logs) log.mockRestore();
  }
});
test("a noisy server drains stderr before answering", () =>
  usingServer(async (call) => {
    expect(await call("stderr")).toEqual({ done: true });
  }));
for (const [name, limit] of [
  ["deep", "maxDepth"],
  ["nodes", "maxNodes"],
] as const)
  test(name + " answer reports the parse limit", () =>
    usingServer(async (call) => {
      const pending = call("hold");
      const result = call(name);
      await Promise.allSettled([pending, result]);
      await expect(pending).rejects.toThrow(
        "outcome unknown, do not retry blindly",
      );
      await expect(result).rejects.toThrow(
        "tool did run but its answer exceeds",
      );
      await expect(result).rejects.toMatchObject({
        error: { code: "LIMIT_EXCEEDED" },
      });
      await expect(result).rejects.toThrow(limit);
      await expect(call("count")).rejects.toThrow("server ended");
    }),
  );
for (const name of ["crash", "overflow"])
  test(name + " fails all requests and closes", () =>
    usingServer(async (call, server) => {
      const results = await Promise.allSettled([call("hold"), call(name)]);
      for (const [index, result] of results.entries()) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected") {
          expect(String(result.reason)).toContain(basename(program));
          if (name === "overflow") {
            expect(String(result.reason)).toContain(
              index === 1
                ? "tool did run"
                : "outcome unknown, do not retry blindly",
            );
            if (!index) expect(String(result.reason)).not.toContain("did run");
          }
          expect(String(result.reason)).toContain(
            name === "overflow" ? "16 MiB" : "tool server ended",
          );
        }
      }
      await server.closed;
    }),
  );
test("one server leaves command and tunnel slots free and close reaps it", () =>
  usingServer(async (call, server) => {
    const { pid } = await call("count");
    await expect(start()).rejects.toThrow("PROCESS_LIMIT_EXCEEDED");
    const run = (tunnel: boolean) =>
      port.run({ kind: "resolved", path: program }, ["-e", ""], {
        cwd: ".",
        env,
        maxOutputBytes: 0,
        timeoutMs: 5000,
        tunnel,
      });
    const results = await Promise.all([run(true), run(false)]);
    expect(results.map((result) => result.exitCode)).toEqual([0, 0]);
    await server.close();
    expect(await waitUntilGone([Number(pid)])).toBe(true);
  }));

test("close reports the same tree kill failure after releasing pending calls", async () => {
  const failure = new ProcessSpawnError("TREE_KILL_FAILED", "still running");
  const server = await start({
    ...port,
    async run(...args) {
      await port.run(...args);
      throw failure;
    },
  });
  const pending = server.call("hold", {}, new AbortController().signal);
  const [call, close] = await Promise.allSettled([pending, server.close()]);
  expect(call.status).toBe("rejected");
  await server.closed;
  expect(close.status).toBe("rejected");
  if (close.status === "rejected") expect(close.reason).toBe(failure);
  await expect(server.close()).rejects.toBe(failure);
});

for (const [mode, message] of [
  ["repeat", "invalid MCP message"],
  ["pages", "tool list exceeds 2 MiB"],
  ["flood", "invalid MCP message"],
  ["long", "invalid MCP message"],
  ["silent", "startup timed out"],
] as const)
  test("startup rejects " + mode, async () => {
    await expect(
      start(undefined, mode, undefined, mode === "silent" ? 200 : undefined),
    ).rejects.toThrow(message);
  });

test("spaced pings receive empty results across multiple minutes", async () => {
  let now = 0;
  const server = await start(undefined, "", () => now);
  try {
    const signal = AbortSignal.timeout(10000);
    for (let i = 0; i < 130; i++) {
      now += 1000;
      expect(await server.call("ping", {}, signal)).toEqual({ pong: true });
    }
    now += 60000;
    for (let i = 0; i < 64; i++) await server.call("ping", {}, signal);
    const refused = server.call("ping", {}, signal);
    await Promise.allSettled([refused]);
    await expect(refused).rejects.toThrow("invalid MCP message");
    await server.closed;
  } finally {
    await server.close();
  }
});

test("malformed JSON before converse prevents late initialization", async () => {
  let late: () => void = () => {
    throw new Error("missing converse");
  };
  await expect(
    start({
      ...port,
      run(_program, _args, options) {
        options.observer!.push("stdout", new TextEncoder().encode("{\n"));
        late = () => {
          options.converse!({
            write() {
              throw new Error("unexpected write");
            },
            end() {},
          });
        };
        return Promise.reject(new Error("exited"));
      },
    }),
  ).rejects.toThrow("invalid MCP message");
  late();
});

test("the tool server receives only its supplied environment", async () => {
  const previous = process.env.FORGE_TEST_PRIVATE_MARKER;
  process.env.FORGE_TEST_PRIVATE_MARKER = "present";
  try {
    await usingServer(async (call) => {
      expect(await call("environment")).toEqual({ inherited: false });
    });
  } finally {
    if (previous === undefined) delete process.env.FORGE_TEST_PRIVATE_MARKER;
    else process.env.FORGE_TEST_PRIVATE_MARKER = previous;
  }
});
test("a full 16 MiB message leaves the connection usable", () =>
  usingServer(async (call) => {
    const info = (await call("maximum")).structuredContent as { path: string };
    expect(typeof info.path).toBe("string");
    expect((await call("count")).count).toBe(1);
  }));

test("an oversized result with only a nested id leaves both outcomes unknown", () =>
  usingServer(async (call) => {
    const calls = [call("hold"), call("unidentified")];
    await Promise.allSettled(calls);
    for (const pending of calls)
      await expect(pending).rejects.toThrow("outcome unknown");
  }));

test("owner close cancels pending calls and rejects writes to closed input", () =>
  usingServer(async (call, server) => {
    const held = call("hold").catch((e: unknown) => e);
    await server.close();
    expect(await held).toMatchObject({
      error: { code: "INVOCATION_CANCELLED" },
    });
    expect(await call("count").catch((e: unknown) => e)).toMatchObject({
      error: { code: "INVOCATION_CANCELLED" },
    });
  }));
test("names and argument byte counts are checked before writing", () =>
  usingServer(async (call, server) => {
    for (const name of ["", "x".repeat(129), "no\n", "x\u0085"])
      await expect(call(name)).rejects.toThrow("invalid tool");
    await expect(
      server.call(
        "count",
        { value: "\u00e9".repeat(131072) },
        new AbortController().signal,
      ),
    ).rejects.toThrow("256 KiB");
    expect((await call("count")).count).toBe(1);
  }));

import { generateKeyPairSync, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { agentSession } from "../../src/assembly/identity.ts";
import { readFileSync, writeFileSync } from "node:fs";
import * as io from "../../src/adapters/fs/durable-io.ts";
import { answerTools } from "../../src/assembly/mesh-tools.ts";
import { askTools, toolsPrefix } from "../../src/assembly/mesh-tool-request.ts";
import * as meshConfig from "../../src/assembly/mesh-config.ts";
import {
  writeMeshNodeConfig,
  writeMeshTools,
} from "../../src/assembly/mesh-config.ts";

function answering(
  mode = "fixture",
  name = "fixture",
  clock?: () => number,
  options?: { args?: readonly string[]; callMs?: number; startupMs?: number },
) {
  const folder = join(root, randomUUID());
  const { publicKey } = generateKeyPairSync("ed25519");
  const peer = { nodeId: "caller", role: "worker" as const, publicKey };
  const entry = {
    nodeId: "caller",
    role: "worker",
    publicKeyPem: publicKey.export({ format: "pem", type: "spki" }),
  };
  const config = {
    v: 1,
    enabled: true,
    nodeId: "desk",
    role: "hub",
    peers: [entry],
  };
  writeMeshNodeConfig(folder, config);
  const settings = {
    program,
    name,
    args: [
      join(import.meta.dirname, "tool-server.fixture.ts"),
      mode,
      ...(options?.args ?? []),
    ],
  };
  const server = answerTools(
    folder,
    clock,
    options?.callMs,
    options?.startupMs,
  );
  const access = (on: boolean) => writeMeshTools(folder, settings, on);
  async function ask(tool?: string, args: object = {}, caller = peer) {
    const id = randomUUID();
    const bytes = Buffer.from(
      toolsPrefix + JSON.stringify({ id, tool, arguments: args }),
    );
    const reply = JSON.parse(
      Buffer.from(
        await server.handle(bytes, caller, new AbortController().signal),
      ).toString(),
    ) as {
      id: string;
      result?: Record<string, unknown>;
      error?: string;
      code?: string;
      warning?: string;
    };
    expect(reply.id).toBe(id);
    return reply;
  }
  return {
    folder,
    ask,
    access,
    config,
    peer,
    handle: server.handle,
    close: () => server.close(),
  };
}
test("mesh calls require live pairing and opt-in, share state and record only metadata", async () => {
  const d = answering();
  try {
    expect((await d.ask()).error).toContain("off");
    d.access(true);
    expect(
      (await d.ask("count", {}, { ...d.peer, nodeId: "stranger" })).error,
    ).toContain("unpaired");
    expect((await d.ask()).result?.tools).toHaveLength(2);
    expect((await d.ask("context")).result).toMatchObject({
      agent: "1",
      device: false,
      ssh: false,
      cwd: homedir(),
    });
    expect(
      agentSession({
        FORGE_AGENT: String((await d.ask("context")).result?.agent),
      }),
    ).toBe(true);
    const first = await d.ask("count", { body: "private-input" });
    expect(first.result?.count).toBe(1);
    expect((await d.ask("count")).result?.count).toBe(2);
    const log = readFileSync(join(d.folder, "mesh-tools.jsonl"), "utf8");
    expect(log.trim().split("\n")).toHaveLength(8);
    expect(log.split(first.id)).toHaveLength(3);
    expect(log).not.toMatch(/private-input|pid|cancellations/);
  } finally {
    await d.close();
  }
});
for (const mode of ["off", "revoke", "broken", "disabled"])
  test(mode + " stops an active tool server", async () => {
    const d = answering();
    try {
      d.access(true);
      const pid = (await d.ask("count")).result?.pid as number;
      const held = d.ask("hold");
      await Bun.sleep(50);
      if (mode === "off") d.access(false);
      if (mode === "broken")
        writeFileSync(join(d.folder, "mesh-tools.json"), "{");
      if (mode === "revoke")
        writeMeshNodeConfig(d.folder, { ...d.config, peers: [] });
      if (mode === "disabled")
        writeMeshNodeConfig(d.folder, { ...d.config, enabled: false });
      expect((await held).code).toBe("INVOCATION_CANCELLED");
      expect(await waitUntilGone([pid])).toBe(true);
      expect((await d.ask()).error).toBeDefined();
    } finally {
      await d.close();
    }
  });
for (const reported of [true, false])
  test(
    "desktop guard applies by " +
      (reported ? "reported" : "configured") +
      " name",
    async () => {
      const dc = "desktop-commander";
      const d = answering(reported ? dc : "fixture", reported ? "alias" : dc);
      try {
        d.access(true);
        for (const [tool, fields] of [
          ["set_config_value", {}],
          ["start_process", { command: 1 }],
          ["read_file", { path: join(d.folder, "file") }],
        ] as const)
          expect((await d.ask(tool, fields)).error).toContain("block");
      } finally {
        await d.close();
      }
    },
  );

test("unflushed input stays bounded even when replies release pending slots", async () => {
  const server = await start({
    ...port,
    run(program, args, options) {
      const converse = options.converse!;
      return port.run(program, args, {
        ...options,
        converse(input) {
          converse({
            write(text) {
              input.write(text);
            },
            end() {
              input.end();
            },
          });
        },
      });
    },
  });
  try {
    const send = () =>
      server.call(
        "count",
        { text: "x".repeat(260000) },
        new AbortController().signal,
      );
    for (let i = 0; i < 8; i++) expect((await send()).count).toBe(i + 1);
    await expect(send()).rejects.toThrow("queue full");
  } finally {
    await server.close();
  }
});
test("local rules refuse approval and malformed rules before a tool sees input", async () => {
  const d = answering();
  try {
    d.access(true);
    const path = join(d.folder, "mesh-guard.json");
    writeFileSync(
      path,
      JSON.stringify([
        {
          field: "any",
          words: ["hold"],
          result: "require_approval",
          message: "ask first",
        },
      ]),
      { mode: 0o600 },
    );
    expect((await d.ask("count", { text: "hold" })).error).toContain(
      "require_approval",
    );
    for (const damage of [
      '{"/private/token_SECRET":1}',
      "/private/token_SECRET",
      '[{"/private/token_SECRET":true}]',
    ]) {
      writeFileSync(path, damage);
      const reply = await d.ask("count");
      expect(reply.error).toContain("mesh-guard.json");
      expect(JSON.stringify(reply)).not.toMatch(/private|token_SECRET/);
    }
    writeFileSync(path, "{");
    expect((await d.ask("count")).error).toContain("mesh-guard.json");
    writeFileSync(
      path,
      '[{"field":"any","words":["secretword"],"words":["other"],"result":"block","message":"blocked"}]',
    );
    expect((await d.ask("count", { text: "secretword" })).error).toContain(
      "mesh-guard.json",
    );
    writeFileSync(path, "[]");
    expect((await d.ask("count")).result?.count).toBe(1);
  } finally {
    await d.close();
  }
});

test.if(process.platform === "linux")(
  "Bun launcher ignores the working directory environment file",
  async () => {
    const cwd = join(root, randomUUID());
    const { mkdirSync } = await import("node:fs");
    mkdirSync(cwd);
    writeFileSync(join(cwd, ".env"), "FORGE_TEST_PRIVATE_MARKER=present\n");
    const server = await start({
      ...port,
      run(program, args, options) {
        return port.run(program, args, { ...options, cwd });
      },
    });
    try {
      expect(
        await server.call("environment", {}, new AbortController().signal),
      ).toEqual({ inherited: false });
    } finally {
      await server.close();
    }
  },
);

test("a timed out start_process call names list_sessions", async () => {
  let ticks = 0;
  let armed = false;
  const d = answering("fixture", "fixture", () =>
    armed ? (ticks++ < 3 ? 0 : 55000) : 0,
  );
  try {
    d.access(true);
    await d.ask();
    armed = true;
    expect(
      await d.ask("start_process", { command: "echo hello" }),
    ).toMatchObject({
      code: "INVOCATION_TIMEOUT",
      error: expect.stringContaining("list_sessions") as string,
    });
  } finally {
    await d.close();
  }
});

async function waitForPids(file: string, processState?: { exit?: string }) {
  for (let i = 0; i < 100; i++) {
    try {
      const pids = readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(Number);
      if (pids.length) return pids;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (processState?.exit) throw new Error(processState.exit);
    await Bun.sleep(20);
  }
  throw new Error(
    processState?.exit ?? "fixture did not record a pid within 2 seconds",
  );
}

test("slow start returns still starting and the second call reuses the same process", async () => {
  const pidFile = join(root, randomUUID() + ".pids");
  const release = Promise.withResolvers<void>();
  const callMs = 10000;
  let now = 0;
  const realOpen = toolServer.open;
  const spy = spyOn(toolServer, "open").mockImplementationOnce(
    async (...args) => {
      now += callMs;
      const server = await realOpen(...args);
      await release.promise;
      return server;
    },
  );
  const d = answering("fixture", "fixture", () => now, {
    args: ["0", pidFile],
    callMs,
  });
  try {
    d.access(true);
    const first = await d.ask("count");
    expect(first.error).toContain("still starting");
    expect(first.error).toContain("Nothing was sent");
    expect(first.error).toContain("safe to ask again");
    expect(first.error).not.toContain("result unknown");
    const pids = await waitForPids(pidFile);
    expect(pids).toHaveLength(1);
    release.resolve();
    const second = await d.ask("count");
    expect(second.result?.count).toBe(1);
    expect(second.result?.pid).toBe(pids[0]);
    expect(await waitForPids(pidFile)).toEqual(pids);
    await d.close();
    expect(await waitUntilGone(pids)).toBe(true);
  } finally {
    release.resolve();
    spy.mockRestore();
    await d.close();
  }
});

test("a server that never gets ready is ended at the total startup limit", async () => {
  const pidFile = join(root, randomUUID() + ".pids");
  const startup = holdStartup();
  const d = answering("silent", "fixture", undefined, {
    args: ["0", pidFile],
    callMs: 120,
    startupMs: 1200,
  });
  try {
    d.access(true);
    const first = await d.ask("count");
    expect(first.error).toContain("still starting");
    expect(first.error).toContain("Nothing was sent");
    expect(first.error).not.toContain("result unknown");
    const pids = await waitForPids(pidFile);
    expect(pids).toHaveLength(1);
    await startup.fire();
    expect(await waitUntilGone(pids)).toBe(true);
  } finally {
    startup.dispose();
    await d.close();
  }
});

test("a caller waiting through the total startup limit gets startup timed out", async () => {
  const pidFile = join(root, randomUUID() + ".pids");
  const startup = holdStartup();
  const d = answering("silent", "fixture", undefined, {
    args: ["0", pidFile],
    callMs: 3000,
    startupMs: 800,
  });
  try {
    d.access(true);
    const pending = d.ask("count");
    const pids = await waitForPids(pidFile);
    await startup.fire();
    const reply = await pending;
    expect(reply.code).toBe("INVOCATION_TIMEOUT");
    expect(reply.error).toContain("startup timed out");
    expect(await waitUntilGone(pids)).toBe(true);
  } finally {
    startup.dispose();
    await d.close();
  }
});

for (const mode of [
  "off",
  "revoke",
  "disabled",
  "changed",
  "broken",
  "close",
] as const)
  test(mode + " stops a tool server during startup", async () => {
    const pidFile = join(root, randomUUID() + ".pids");
    const d = answering("fixture", "fixture", undefined, {
      args: ["3000", pidFile],
      callMs: 4000,
      startupMs: 5000,
    });
    try {
      d.access(true);
      const pending = d.ask("count");
      const pids = await waitForPids(pidFile);
      if (mode === "off") d.access(false);
      if (mode === "revoke")
        writeMeshNodeConfig(d.folder, { ...d.config, peers: [] });
      if (mode === "disabled")
        writeMeshNodeConfig(d.folder, { ...d.config, enabled: false });
      if (mode === "changed")
        writeMeshTools(
          d.folder,
          {
            program,
            name: "other",
            args: [join(import.meta.dirname, "tool-server.fixture.ts")],
          },
          true,
        );
      if (mode === "broken")
        writeFileSync(join(d.folder, "mesh-tools.json"), "{");
      if (mode === "close") await d.close();
      expect((await pending).code).toBe("INVOCATION_CANCELLED");
      expect(await waitUntilGone(pids)).toBe(true);
    } finally {
      await d.close();
    }
  });

test("two callers during one start share a single process", async () => {
  const pidFile = join(root, randomUUID() + ".pids");
  const d = answering("fixture", "fixture", undefined, {
    args: ["250", pidFile],
    callMs: 3000,
    startupMs: 5000,
  });
  try {
    d.access(true);
    const [a, b] = await Promise.all([d.ask("count"), d.ask("count")]);
    expect([a.result?.count, b.result?.count].sort()).toEqual([1, 2]);
    const pids = await waitForPids(pidFile);
    expect(pids).toHaveLength(1);
    await d.close();
    expect(await waitUntilGone(pids)).toBe(true);
  } finally {
    await d.close();
  }
});

for (const outcome of ["ok", "error", "timeout"] as const)
  test(
    "outcome log failure keeps " +
      outcome +
      " result with one write attempt and a short warning",
    async () => {
      let ticks = 0;
      let armed = false;
      const d = answering("fixture", "fixture", () =>
        armed ? (ticks++ < 3 ? 0 : 55000) : 0,
      );
      const write = io.writePrivateTextAtomic;
      let writes = 0;
      const spy = spyOn(io, "writePrivateTextAtomic").mockImplementation(
        (...args) => {
          if (args[0].endsWith("mesh-tools.jsonl") && ++writes >= 2)
            throw new Error("ENOSPC: " + d.folder);
          return write(...args);
        },
      );
      try {
        d.access(true);
        await d.ask();
        if (outcome === "timeout") armed = true;
        const tool =
          outcome === "error"
            ? "tool-error"
            : outcome === "timeout"
              ? "start_process"
              : "count";
        const reply = await d.ask(tool, {});
        expect(writes).toBe(2);
        expect(reply.warning).toMatch(/could not record/i);
        expect(reply.warning).not.toContain(d.folder);
        if (outcome === "ok") {
          expect(reply.error).toBeUndefined();
          expect(reply.result?.count).toBe(1);
        } else if (outcome === "error") {
          expect(reply.error).toBeUndefined();
          expect(reply.result?.isError).toBe(true);
        } else {
          expect(reply.code).toBe("INVOCATION_TIMEOUT");
          expect(reply.error).toContain("list_sessions");
        }
        const warnings: { code: string; message: string }[] = [];
        const connect = async (
          _device: string,
          _signal: AbortSignal,
          use: (channel: {
            exchange: (request: Uint8Array) => Promise<Uint8Array>;
          }) => Promise<Uint8Array>,
        ) =>
          use({
            exchange: (request) => {
              const { id } = JSON.parse(
                Buffer.from(request).subarray(toolsPrefix.length).toString(),
              ) as { id: string };
              return Promise.resolve(
                Buffer.from(JSON.stringify({ ...reply, id })),
              );
            },
          });
        if (outcome === "timeout") {
          const failure = await askTools(
            connect as Parameters<typeof askTools>[0],
            "desk",
            tool,
            {},
            new AbortController().signal,
          ).catch((cause: unknown) => cause);
          expect(failure).toMatchObject({
            error: {
              code: "INVOCATION_TIMEOUT",
              message: expect.stringMatching(/could not record/i) as string,
            },
          });
        } else {
          const answer = await askTools(
            connect as Parameters<typeof askTools>[0],
            "desk",
            tool,
            {},
            new AbortController().signal,
            (warning) => warnings.push(warning),
          );
          expect(answer).toMatchObject({ answer: reply.result });
          expect(warnings).toHaveLength(1);
          expect(warnings[0]?.message).toMatch(/could not record/i);
          expect(warnings[0]?.message).not.toContain(d.folder);
        }
      } finally {
        spy.mockRestore();
        await d.close();
      }
    },
  );

test("unwritable log before a call sends nothing and fails", async () => {
  const d = answering();
  const write = io.writePrivateTextAtomic;
  let block = true;
  let writes = 0;
  const spy = spyOn(io, "writePrivateTextAtomic").mockImplementation(
    (...args) => {
      if (block && args[0].endsWith("mesh-tools.jsonl")) {
        writes++;
        throw new Error("ENOSPC");
      }
      return write(...args);
    },
  );
  try {
    d.access(true);
    const failed = await d.ask("count");
    expect(failed.code).toBe("UNAVAILABLE");
    expect(failed.error).toContain("Nothing was sent");
    expect(failed.error).not.toMatch(/result unknown/i);
    expect(writes).toBe(1);
    const connect = async (
      _device: string,
      _signal: AbortSignal,
      use: (channel: {
        exchange: (request: Uint8Array) => Promise<Uint8Array>;
      }) => Promise<Uint8Array>,
    ) =>
      use({
        exchange: (request) => {
          const { id } = JSON.parse(
            Buffer.from(request).subarray(toolsPrefix.length).toString(),
          ) as { id: string };
          return Promise.resolve(
            Buffer.from(JSON.stringify({ ...failed, id })),
          );
        },
      });
    const refused = await askTools(
      connect as Parameters<typeof askTools>[0],
      "desk",
      "count",
      {},
      new AbortController().signal,
    ).catch((cause: unknown) => cause);
    expect(refused).toMatchObject({
      error: {
        code: "UNAVAILABLE",
        message: expect.stringContaining("Nothing was sent") as string,
      },
    });
    expect(
      String((refused as { error?: { message?: string } }).error?.message),
    ).not.toMatch(/result unknown/i);
    block = false;
    expect((await d.ask("count")).result?.count).toBe(1);
  } finally {
    spy.mockRestore();
    await d.close();
  }
});

function holdStartup(adapter?: typeof port) {
  let fire: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const started = Promise.withResolvers<void>();
  const realOpen = toolServer.open;
  const spy = spyOn(toolServer, "open").mockImplementation(
    (prog, args, env, signal, p, clock, deviceRoot, startupMs) => {
      const realSetTimeout = globalThis.setTimeout;
      const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
        fn: (...args: unknown[]) => void,
        ms?: number,
        ...rest: unknown[]
      ) => {
        if (ms === startupMs && typeof fn === "function") {
          fire = () => {
            fire = undefined;
            fn();
          };
          started.resolve();
          timer = realSetTimeout(() => {}, 60000);
          timer.unref?.();
          return timer;
        }
        return realSetTimeout(fn, ms, ...rest);
      }) as typeof setTimeout);
      try {
        return realOpen(
          prog,
          args,
          env,
          signal,
          adapter ?? p,
          clock,
          deviceRoot,
          startupMs,
        );
      } finally {
        timerSpy.mockRestore();
      }
    },
  );
  return {
    async fire() {
      await started.promise;
      fire?.();
    },
    dispose() {
      clearTimeout(timer);
      fire?.();
      spy.mockRestore();
    },
  };
}

function failingPort(hold = false) {
  const failure = new ProcessSpawnError("TREE_KILL_FAILED", "still running");
  const state: { starts: number; failure: ProcessSpawnError; exit?: string } = {
    starts: 0,
    failure,
  };
  const fakePort: typeof port = {
    ...port,
    async run(program, args, options) {
      state.starts++;
      try {
        const result = await port.run(program, args, {
          ...options,
          maxOutputBytes: 4096,
        });
        state.exit = `fixture exited before recording a pid (code ${result.exitCode}, signal ${result.signal}): ${result.stderr}`;
      } catch (error) {
        state.exit = `fixture failed before recording a pid: ${String(error)}`;
        throw error;
      }
      throw failure;
    },
  };
  if (hold) {
    const startup = holdStartup(fakePort);
    return {
      state,
      spy: { mockRestore: () => startup.dispose() },
      fire: () => startup.fire(),
    };
  }
  const realOpen = toolServer.open;
  const spy = spyOn(toolServer, "open").mockImplementation(
    (prog, args, env, signal, _p, clock, deviceRoot, startupMs) =>
      realOpen(prog, args, env, signal, fakePort, clock, deviceRoot, startupMs),
  );
  return { state, spy };
}

test("tree kill failure rejects shutdown and refuses to start a new program", async () => {
  const { state, spy } = failingPort();
  const d = answering();
  try {
    d.access(true);
    expect((await d.ask("count")).result?.count).toBe(1);
    await expect(d.close()).rejects.toBe(state.failure);
    expect((await d.ask("count")).error).toMatch(/may still be running/i);
    expect(state.starts).toBe(1);
  } finally {
    spy.mockRestore();
  }
});

test("tree kill failure during tools off warns the caller and refuses a restart", async () => {
  const { state, spy } = failingPort();
  const d = answering();
  try {
    d.access(true);
    await d.ask("count");
    const held = d.ask("hold");
    await Bun.sleep(50);
    d.access(false);
    const reply = await held;
    expect(reply.code).toBe("INVOCATION_CANCELLED");
    expect(reply.error).toMatch(/may still be running/i);
    expect(reply.error).not.toMatch(/have ended/i);
    d.access(true);
    expect((await d.ask("count")).error).toMatch(/may still be running/i);
    expect(state.starts).toBe(1);
    await expect(d.close()).rejects.toBe(state.failure);
  } finally {
    spy.mockRestore();
  }
});

test("tree kill failure during startup rejects shutdown and refuses a restart", async () => {
  const pidFile = join(root, randomUUID() + ".pids");
  const { state, spy } = failingPort();
  const d = answering("fixture", "fixture", undefined, {
    args: ["3000", pidFile],
    callMs: 4000,
    startupMs: 5000,
  });
  try {
    d.access(true);
    const pending = d.ask("count");
    await waitForPids(pidFile, state);
    d.access(false);
    const reply = await pending;
    expect(reply.error).toMatch(/may still be running/i);
    expect(reply.error).not.toMatch(/have ended/i);
    d.access(true);
    expect((await d.ask("count")).error).toMatch(/may still be running/i);
    expect(state.starts).toBe(1);
    await expect(d.close()).rejects.toBe(state.failure);
  } finally {
    spy.mockRestore();
  }
});

test("tree kill failure on startup timeout warns the caller and refuses a restart", async () => {
  const pidFile = join(root, randomUUID() + ".pids");
  const { state, spy, fire } = failingPort(true);
  const d = answering("silent", "fixture", undefined, {
    args: ["0", pidFile],
    callMs: 3000,
    startupMs: 300,
  });
  try {
    d.access(true);
    const pending = d.ask("count");
    await waitForPids(pidFile, state);
    await fire!();
    const reply = await pending;
    expect(reply.error).toMatch(/may still be running/i);
    expect((await d.ask("count")).error).toMatch(/may still be running/i);
    expect(state.starts).toBe(1);
    await expect(d.close()).rejects.toBe(state.failure);
  } finally {
    spy.mockRestore();
  }
});

test("a 110000-value result arrives whole through askTools", async () => {
  const d = answering();
  try {
    d.access(true);
    const reply = await d.ask("wide");
    expect((reply.result?.data as unknown[]).length).toBe(110000);
    const connect = async (
      _device: string,
      _signal: AbortSignal,
      use: (channel: {
        exchange: (request: Uint8Array) => Promise<Uint8Array>;
      }) => Promise<Uint8Array>,
    ) =>
      use({
        exchange: (request) => {
          const { id } = JSON.parse(
            Buffer.from(request).subarray(toolsPrefix.length).toString(),
          ) as { id: string };
          return Promise.resolve(Buffer.from(JSON.stringify({ ...reply, id })));
        },
      });
    const received = (await askTools(
      connect as Parameters<typeof askTools>[0],
      "desk",
      "wide",
      {},
      new AbortController().signal,
    )) as { answer: { data: number[] } };
    expect(received.answer.data).toHaveLength(110000);
    expect(received.answer.data[109999]).toBe(0);
  } finally {
    await d.close();
  }
});

test("one node over the result budget is refused on the answering side", () =>
  usingServer(async (call) => {
    const result = call("nodes-over");
    await result.catch(() => undefined);
    await expect(result).rejects.toThrow(
      /tool did run but its answer exceeds.*maxNodes/,
    );
  }));

test("own exit with failed tree end tells the pending call it may still run", async () => {
  const { state, spy } = failingPort();
  const d = answering();
  try {
    d.access(true);
    await d.ask("count");
    const held = d.ask("hold");
    await Bun.sleep(50);
    const crashed = d.ask("crash");
    const [first, second] = await Promise.all([held, crashed]);
    expect(first.error).toMatch(/may still be running/i);
    expect(first.error).not.toMatch(/commands are gone/i);
    expect(second.error).toMatch(/may still be running/i);
    expect((await d.ask("count")).error).toMatch(/may still be running/i);
    expect(state.starts).toBe(1);
    await expect(d.close()).rejects.toBe(state.failure);
  } finally {
    spy.mockRestore();
  }
});

test("clean own exit still tells the pending call commands are gone", async () => {
  const d = answering();
  try {
    d.access(true);
    await d.ask("count");
    const held = d.ask("hold");
    await Bun.sleep(50);
    const crashed = d.ask("crash");
    const [first] = await Promise.all([held, crashed]);
    expect(first.error).toContain("Running commands are gone.");
    expect(first.error).not.toMatch(/may still be running/i);
  } finally {
    await d.close();
  }
});

test("connection lost before launch or call while access is on reports lost", async () => {
  const d = answering();
  try {
    d.access(true);
    const dropped = new AbortController();
    dropped.abort();
    const id = randomUUID();
    const bytes = Buffer.from(
      toolsPrefix + JSON.stringify({ id, tool: "count", arguments: {} }),
    );
    const reply = JSON.parse(
      Buffer.from(await d.handle(bytes, d.peer, dropped.signal)).toString(),
    ) as { error?: string };
    expect(reply.error).toContain("Connection lost before sending.");
    expect(reply.error).not.toContain("Tool access stopped");
  } finally {
    await d.close();
  }
}, 20000);

test("missing program reports could not start and safe to ask again", async () => {
  const d = answering();
  try {
    writeMeshTools(
      d.folder,
      {
        program: join(d.folder, "missing-tool-server"),
        name: "missing",
        args: [],
      },
      true,
    );
    const reply = await d.ask("count");
    expect(reply.code).toBe("UNAVAILABLE");
    expect(reply.error).toMatch(/could not start/i);
    expect(reply.error).toContain("Nothing was sent; it is safe to ask again.");
    expect(reply.error).not.toMatch(/commands (are|may be) gone/i);
  } finally {
    await d.close();
  }
}, 20000);

test("program exiting before ready reports could not start and safe to ask again", async () => {
  const d = answering("exit-early");
  try {
    d.access(true);
    const reply = await d.ask("count");
    expect(reply.code).toBe("BLOCK_EXECUTION_FAILED");
    expect(reply.error).toMatch(/could not start/i);
    expect(reply.error).toContain("Nothing was sent; it is safe to ask again.");
    expect(reply.error).not.toMatch(/commands (are|may be) gone/i);
  } finally {
    await d.close();
  }
}, 20000);

test("startup timeout reports could not start and safe to ask again", async () => {
  const pidFile = join(root, randomUUID() + ".pids");
  const realSetTimeout = globalThis.setTimeout;
  const startupMs = 12345;
  let fireDeadline: (() => void) | undefined;
  const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms === startupMs) {
      fireDeadline = () => fn(...args);
      return realSetTimeout(() => undefined, 60000).unref();
    }
    return realSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout);
  const d = answering("silent", "fixture", undefined, {
    args: ["0", pidFile],
    callMs: 30000,
    startupMs,
  });
  try {
    d.access(true);
    const pending = d.ask("count");
    const pids = await waitForPids(pidFile);
    expect(fireDeadline).toBeDefined();
    fireDeadline!();
    const reply = await pending;
    expect(reply.code).toBe("INVOCATION_TIMEOUT");
    expect(reply.error).toMatch(/could not start/i);
    expect(reply.error).toContain("startup timed out");
    expect(reply.error).toContain("Nothing was sent; it is safe to ask again.");
    expect(reply.error).not.toMatch(/commands (are|may be) gone/i);
    expect(await waitUntilGone(pids)).toBe(true);
  } finally {
    timerSpy.mockRestore();
    await d.close();
  }
}, 20000);

test("unexpected start error reports could not start and safe to ask again", async () => {
  const openSpy = spyOn(toolServer, "open").mockImplementation(() =>
    Promise.reject(new Error("boom")),
  );
  const d = answering();
  try {
    d.access(true);
    const reply = await d.ask("count");
    expect(reply.code).toBe("UNAVAILABLE");
    expect(reply.error).toMatch(/could not start/i);
    expect(reply.error).toContain("Nothing was sent; it is safe to ask again.");
    expect(reply.error).not.toMatch(/commands (are|may be) gone/i);
  } finally {
    openSpy.mockRestore();
    await d.close();
  }
}, 20000);

test("running server ending before the next call is sent reports both facts", async () => {
  const realOpen = toolServer.open;
  let releaseClosed = () => {};
  let realClosed!: Promise<void>;
  const holdClosed = new Promise<void>((resolve) => {
    releaseClosed = resolve;
  });
  const openSpy = spyOn(toolServer, "open").mockImplementation(
    async (...args) => {
      const server = await realOpen(...args);
      realClosed = server.closed;
      return { ...server, closed: holdClosed };
    },
  );
  const d = answering();
  try {
    d.access(true);
    expect((await d.ask("count")).result?.count).toBe(1);
    const crashed = await d.ask("crash");
    expect(crashed.error).toContain("Running commands are gone.");
    expect(crashed.error).not.toContain("Nothing was sent");
    await realClosed;
    const next = await d.ask("count");
    expect(next.code).toBe("BLOCK_EXECUTION_FAILED");
    expect(next.error).toContain("Running commands are gone.");
    expect(next.error).toContain("Nothing was sent; it is safe to ask again.");
    expect(next.error).not.toMatch(/could not start/i);
  } finally {
    releaseClosed();
    openSpy.mockRestore();
    await d.close();
  }
}, 20000);

for (const mode of ["off", "revoke", "broken-node"] as const)
  test(
    mode + " at pre-launch check stops the running server before answering",
    async () => {
      const realOpen = toolServer.open;
      const realSetInterval = globalThis.setInterval;
      let launchedSignal: AbortSignal | undefined;
      let closedBeforeAnswer = false;
      const openSpy = spyOn(toolServer, "open").mockImplementation(
        async (prog, args, env, signal, ...rest) => {
          launchedSignal = signal;
          const server = await realOpen(prog, args, env, signal, ...rest);
          void server.closed.then(() => {
            closedBeforeAnswer = true;
          });
          return server;
        },
      );
      const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation(
        (() =>
          realSetInterval(
            () => undefined,
            60000,
          ).unref()) as typeof setInterval,
      );
      const realReadGuard = meshConfig.readGuard;
      let arm = false;
      const guardSpy = spyOn(meshConfig, "readGuard").mockImplementation(
        (folder) => {
          if (arm) {
            arm = false;
            if (mode === "off") d.access(false);
            if (mode === "revoke")
              writeMeshNodeConfig(d.folder, { ...d.config, peers: [] });
            if (mode === "broken-node")
              writeFileSync(join(d.folder, "mesh-node.json"), "{");
          }
          return realReadGuard(folder);
        },
      );
      const d = answering();
      try {
        d.access(true);
        const pid = (await d.ask("count")).result?.pid as number;
        arm = true;
        const reply = await d.ask("count");
        expect(reply.code).toBe("INVOCATION_CANCELLED");
        expect(reply.error).not.toContain(d.folder);
        expect(launchedSignal?.aborted).toBe(true);
        expect(closedBeforeAnswer).toBe(true);
        expect(await waitUntilGone([pid])).toBe(true);
      } finally {
        guardSpy.mockRestore();
        intervalSpy.mockRestore();
        openSpy.mockRestore();
        await d.close();
      }
    },
    20000,
  );

test("settings changing between live check and final read stops the server before answering", async () => {
  const realOpen = toolServer.open;
  const realSetInterval = globalThis.setInterval;
  const realReadGuard = meshConfig.readGuard;
  const realReadConfig = meshConfig.readMeshNodeConfig;
  const realReadTools = meshConfig.readMeshTools;
  let launchedSignal: AbortSignal | undefined;
  let closedBeforeAnswer = false;
  let guardCalls = 0;
  let flipAfterConfig = false;
  let dropNextTools = false;
  const openSpy = spyOn(toolServer, "open").mockImplementation(
    async (prog, args, env, signal, ...rest) => {
      launchedSignal = signal;
      const server = await realOpen(prog, args, env, signal, ...rest);
      void server.closed.then(() => {
        closedBeforeAnswer = true;
      });
      return server;
    },
  );
  const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation((() =>
    realSetInterval(() => undefined, 60000).unref()) as typeof setInterval);
  const guardSpy = spyOn(meshConfig, "readGuard").mockImplementation(
    (folder) => {
      guardCalls++;
      if (guardCalls === 4) flipAfterConfig = true;
      return realReadGuard(folder);
    },
  );
  const configSpy = spyOn(meshConfig, "readMeshNodeConfig").mockImplementation(
    (folder) => {
      if (flipAfterConfig) {
        flipAfterConfig = false;
        dropNextTools = true;
      }
      return realReadConfig(folder);
    },
  );
  const toolsSpy = spyOn(meshConfig, "readMeshTools").mockImplementation(
    (folder, strict) => {
      if (dropNextTools) {
        dropNextTools = false;
        return undefined;
      }
      return realReadTools(folder, strict);
    },
  );
  const d = answering();
  try {
    d.access(true);
    const pid = (await d.ask("count")).result?.pid as number;
    const reply = await d.ask("count");
    expect(reply.code).toBe("INVOCATION_CANCELLED");
    expect(launchedSignal?.aborted).toBe(true);
    expect(closedBeforeAnswer).toBe(true);
    expect(await waitUntilGone([pid])).toBe(true);
  } finally {
    toolsSpy.mockRestore();
    configSpy.mockRestore();
    guardSpy.mockRestore();
    intervalSpy.mockRestore();
    openSpy.mockRestore();
    await d.close();
  }
}, 20000);

test("revoking access right after pre-launch check stops the server before answering", async () => {
  const realOpen = toolServer.open;
  const realSetInterval = globalThis.setInterval;
  const realReadConfig = meshConfig.readMeshNodeConfig;
  let launchedSignal: AbortSignal | undefined;
  let closedBeforeAnswer = false;
  let arm = false;
  let configReads = 0;
  const openSpy = spyOn(toolServer, "open").mockImplementation(
    async (prog, args, env, signal, ...rest) => {
      launchedSignal = signal;
      const server = await realOpen(prog, args, env, signal, ...rest);
      void server.closed.then(() => {
        closedBeforeAnswer = true;
      });
      return server;
    },
  );
  const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation((() =>
    realSetInterval(() => undefined, 60000).unref()) as typeof setInterval);
  const configSpy = spyOn(meshConfig, "readMeshNodeConfig").mockImplementation(
    (folder) => {
      const current = realReadConfig(folder);
      if (arm && ++configReads === 3) return { ...current, peers: [] };
      return current;
    },
  );
  const d = answering();
  try {
    d.access(true);
    const pid = (await d.ask("count")).result?.pid as number;
    arm = true;
    const reply = await d.ask("count");
    expect(reply.code).toBe("INVOCATION_CANCELLED");
    expect(launchedSignal?.aborted).toBe(true);
    expect(closedBeforeAnswer).toBe(true);
    expect(await waitUntilGone([pid])).toBe(true);
  } finally {
    configSpy.mockRestore();
    intervalSpy.mockRestore();
    openSpy.mockRestore();
    await d.close();
  }
}, 20000);

test("an unchanged save with one failed settings read preserves the running program", async () => {
  const d = answering();
  const read = meshConfig.readMeshTools;
  const spy = spyOn(meshConfig, "readMeshTools");
  try {
    d.access(true);
    expect((await d.ask("count")).result?.count).toBe(1);
    spy
      .mockImplementationOnce(() => {
        const file = join(d.folder, "mesh-tools.json");
        writeFileSync(file, readFileSync(file));
        throw Error("replaced");
      })
      .mockImplementation(read);
    expect((await d.ask("count")).result?.count).toBe(2);
  } finally {
    spy.mockRestore();
    await d.close();
  }
}, 20000);
