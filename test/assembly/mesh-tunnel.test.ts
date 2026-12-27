import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { acceptMeshSession } from "../../src/assembly/mesh-session.ts";
import { meshSsh } from "../../src/assembly/mesh-ssh.ts";
import { openMesh } from "../../src/assembly/node-mesh.ts";
import type { ProcessResult } from "../../src/ports/process.ts";
setDefaultTimeout(8000);

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const target = { role: "hub" as const, publicKey };
const { signal } = new AbortController();
const server = createServer((socket) => {
  void acceptMeshSession(socket, "hub", privateKey, signal, 8000).catch(
    () => undefined,
  );
});
let localPort = 0;
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  localPort = address.port;
});
afterAll(() => {
  server.close();
});
const scaledSecond = 2;
const realSecond = 1000;
const seconds = (count: number) => count * scaledSecond;
const downloadSeconds = 120;
type Overrides = Partial<Parameters<typeof meshSsh>[0]>;
function tunnel(overrides: Overrides = {}, helperSecond = scaledSecond) {
  const died = Promise.withResolvers<void>();
  const state = { started: 0, running: false, timedOut: false, limitMs: 0 };
  const adapter = meshSsh({
    enabled: true,
    destination: "user@host",
    sshPort: 22,
    localPort,
    servePort: 1234,
    cwd: ".",
    env: { PATH: "/bin" },
    probeTcp: () => Promise.resolve(true),
    process: {
      capability: "forge.process/v1",
      resolve: (path) => ({ kind: "resolved", path }),
      async run(_, __, options): Promise<ProcessResult> {
        state.started++;
        state.running = true;
        state.limitMs = options.timeoutMs;
        const stopped = new Promise<void>((resolve) =>
          options.signal?.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
        const limit = new AbortController();
        const expired = delay((options.timeoutMs / 1000) * helperSecond, true, {
          signal: limit.signal,
        }).catch(() => false);
        state.timedOut =
          (await Promise.race([stopped, died.promise, expired])) === true;
        limit.abort();
        state.running = false;
        return {
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: "",
          timedOut: state.timedOut,
          truncated: false,
          durationMs: 1,
        };
      },
    },
    ...overrides,
  });
  if (!adapter) throw new Error("missing adapter");
  return { adapter, state, die: died.resolve };
}
async function connected(cancel = signal) {
  const opened = tunnel();
  const channel = await opened.adapter.connect(target, cancel);
  if (!channel) throw new Error("missing channel");
  const works = () =>
    channel.prove(randomBytes(32), signal).then(
      () => true,
      () => false,
    );
  return { ...opened, channel, works };
}
async function eventually(happened: () => boolean | Promise<boolean>) {
  for (let tries = 0; tries < 200 && !(await happened()); tries++)
    await delay(10);
}
test("a tunnel in use outlives a 120 s download and ends when its channel closes", async () => {
  const { channel, state, works } = await connected();
  await delay(seconds(downloadSeconds * 2));
  expect(state).toMatchObject({ running: true, timedOut: false });
  expect(await works()).toBe(true);
  await channel.close();
  expect(state).toMatchObject({ running: false, timedOut: false });
});
test("cancelling the caller ends a connected tunnel", async () => {
  const control = new AbortController();
  const { state, works } = await connected(control.signal);
  control.abort();
  await eventually(() => !state.running);
  expect(state).toMatchObject({ running: false, timedOut: false });
  expect(await works()).toBe(false);
});
test("a helper that dies ends its channel", async () => {
  const { die, works } = await connected();
  die();
  await eventually(async () => !(await works()));
  expect(await works()).toBe(false);
});
test("a forgotten tunnel ends after 15 minutes", async () => {
  const { state, works } = await connected();
  expect(state.limitMs).toBe(900_000);
  await delay(seconds(state.limitMs / 1000));
  await eventually(() => !state.running);
  expect(state).toMatchObject({ running: false, timedOut: true });
  expect(await works()).toBe(false);
});
const loopback = "127.0.0.1";
function link(readyAfterMs: number, reachable = true) {
  const from = performance.now();
  const probeTcp = (host: string) =>
    host === loopback
      ? Promise.resolve(performance.now() - from >= readyAfterMs)
      : reachable
        ? Promise.resolve(true)
        : new Promise<boolean>(() => undefined);
  return { probeTcp };
}
async function open(overrides: Overrides, cancel = signal, timeoutMs?: number) {
  const { adapter, state } = tunnel(overrides, realSecond);
  const from = performance.now();
  const outcome: unknown = await openMesh(
    target,
    [adapter],
    cancel,
    () => "used",
    timeoutMs,
  ).catch((error: { error?: { code: string } }) => error.error?.code ?? error);
  return { outcome, state, ms: performance.now() - from };
}
const unreachable = "TRANSPORT_UNREACHABLE";
test.concurrent(
  "a slow link that answers after the usual step limit still connects",
  async () => {
    const { outcome, state } = await open(link(2500));
    expect(outcome).toBe("used");
    expect(state.running).toBe(false);
  },
);
test.concurrent("a tunnel that never becomes ready is given up", async () => {
  expect(tunnel().adapter.connectMs).toBe(10_000);
  const { outcome, state, ms } = await open({
    ...link(Infinity),
    connectMs: 300,
  });
  expect(outcome).toBe(unreachable);
  expect(ms).toBeLessThan(2000);
  expect(state).toMatchObject({ started: 1, running: false, timedOut: false });
});
test.concurrent("the route gives up by itself without a caller", async () => {
  const { adapter, state } = tunnel({ ...link(Infinity), connectMs: 300 });
  expect(await adapter.connect(target, signal)).toBeUndefined();
  expect(state).toMatchObject({ started: 1, running: false, timedOut: false });
});
test.concurrent(
  "an unreachable device never gets the slow link limit",
  async () => {
    const { outcome, state, ms } = await open(link(0, false));
    expect(outcome).toBe(unreachable);
    expect(state.started).toBe(0);
    expect(ms).toBeLessThan(5000);
  },
);
test.concurrent(
  "a caller's own step limit and cancellation both end a slow setup",
  async () => {
    const limited = await open(link(Infinity), signal, 200);
    expect(limited.outcome).toBe(unreachable);
    expect(limited.ms).toBeLessThan(2000);
    expect(limited.state).toMatchObject({ started: 1, running: false });
    const reason = new Error("caller deadline");
    const control = new AbortController();
    setTimeout(() => control.abort(reason), 200);
    const cancelled = await open(link(Infinity), control.signal);
    expect(cancelled.outcome).toBe(reason);
    expect(cancelled.ms).toBeLessThan(2000);
    expect(cancelled.state).toMatchObject({ started: 1, running: false });
  },
);
