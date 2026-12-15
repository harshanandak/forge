import { mock } from "bun:test";
import * as net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type ServerModule = typeof import("../../src/assembly/daemon-server.ts");
type ProtocolModule = typeof import("../../src/assembly/daemon-protocol.ts");
type Reply = import("../../src/assembly/daemon-protocol.ts").DaemonReply;

const realCreateServer = net.createServer;
let holdNext = false;
let releaseHeld: (() => void) | undefined;
await mock.module("node:net", () => ({
  ...net,
  createServer: (handler: (socket: net.Socket) => void) =>
    realCreateServer((socket) => {
      if (holdNext) {
        holdNext = false;
        releaseHeld = () => handler(socket);
        return;
      }
      handler(socket);
    }),
}));

const [serverUrl, protocolUrl] = process.argv.slice(2);
if (serverUrl === undefined || protocolUrl === undefined)
  throw new Error("fixture module arguments missing");
const { startDaemonServer } = (await import(serverUrl)) as ServerModule;
const protocol = (await import(protocolUrl)) as ProtocolModule;
const shortRoot = process.platform === "win32" ? tmpdir() : "/tmp";
const root = mkdtempSync(join(shortRoot, "fd-close-race-"));
const key = Buffer.alloc(32, 7);
const address = protocol.daemonEndpoint(root, "probe").address;
const runs: string[] = [];
const gates: (() => void)[] = [];
const secondStarted = Promise.withResolvers<void>();
const server = await startDaemonServer({
  address,
  key,
  engine: {
    run(call: { argv: readonly string[] }) {
      const marker = call.argv[0] ?? "";
      runs.push(marker);
      if (marker === "second") secondStarted.resolve();
      return new Promise<Reply>((resolve) => {
        gates.push(() =>
          resolve({ v: 1, kind: "done", exitCode: 0, stdout: "" }),
        );
      });
    },
  },
  onIdle: () => undefined,
});

const connected = (socket: net.Socket) =>
  new Promise<void>((resolve) => socket.once("connect", resolve));
const closed = (socket: net.Socket) =>
  new Promise<void>((resolve) => socket.once("close", resolve));

async function transact(socket: net.Socket, marker: string): Promise<void> {
  const read = protocol.createFrameReader();
  const challenged = new Promise<unknown>((resolve, reject) => {
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const frame of read(chunk)) resolve(frame);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
  socket.write(
    protocol.encodeFrame({ v: 1, kind: "hello", nonce: `n-${marker}` }),
  );
  const challenge = protocol.parseChallenge(await challenged);
  if (challenge === undefined) throw new Error("challenge missing");
  socket.write(
    protocol.encodeFrame({
      v: 1,
      kind: "cli",
      argv: [marker],
      cwd: root,
      env: {},
      proof: protocol.daemonProof(key, "client", challenge.nonce),
    }),
  );
}

const first = net.connect(address);
first.on("error", () => undefined);
await connected(first);
void transact(first, "first");
while (!runs.includes("first")) await Bun.sleep(1);

holdNext = true;
const second = net.connect(address);
second.on("error", () => undefined);
await connected(second);
const closing = server.close();
if (releaseHeld === undefined) throw new Error("held connection missing");
releaseHeld();
void transact(second, "second").catch(() => undefined);
const outcome = await Promise.race([
  closed(second).then(() => "closed" as const),
  secondStarted.promise.then(() => "served" as const),
  Bun.sleep(1000).then(() => "timeout" as const),
]);
console.log(outcome);
for (const release of gates.splice(0)) release();
first.destroy();
second.destroy();
await Promise.race([closing, Bun.sleep(1000)]);
rmSync(root, { recursive: true, force: true });
