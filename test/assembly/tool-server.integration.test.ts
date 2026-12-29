import { expect, setDefaultTimeout, test } from "bun:test";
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
const env = { SystemRoot: process.env.SystemRoot ?? "" };
const start = (adapter?: typeof port, mode = "") =>
  open(
    program,
    [join(import.meta.dirname, "tool-server.fixture.ts"), mode],
    env,
    AbortSignal.timeout(15000),
    adapter,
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
    await expect(large).rejects.toThrow("did run");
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
for (const name of ["crash", "overflow"])
  test(name + " fails all requests and closes", () =>
    usingServer(async (call, server) => {
      const results = await Promise.allSettled([call("hold"), call(name)]);
      for (const result of results) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected") {
          expect(String(result.reason)).toContain(basename(program));
          expect(String(result.reason)).toContain(
            name === "overflow" ? "2 MiB" : "fixture stopped",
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
  ["pages", "tool list exceeds 2 MiB"],
  ["flood", "invalid MCP message"],
  ["long", "invalid MCP message"],
  ["silent", "startup timed out"],
] as const)
  test("startup rejects " + mode, async () => {
    await expect(start(undefined, mode)).rejects.toThrow(message);
  });
