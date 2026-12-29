import { afterAll } from "bun:test";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { basename, join } from "node:path";
import {
  createProcessPort,
  ProcessSpawnError,
} from "../../src/adapters/process/index.ts";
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
const start = (adapter?: typeof port, mode = "", clock?: () => number) =>
  open(
    program,
    [join(import.meta.dirname, "tool-server.fixture.ts"), mode],
    env,
    AbortSignal.timeout(15000),
    adapter,
    clock,
    root,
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
    await expect(start(undefined, mode)).rejects.toThrow(message);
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
