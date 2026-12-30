import { resolvePinnedPeer } from "../../src/contract/mesh-config.ts";
import { readLiveMeshNodeConfig } from "../../src/assembly/mesh-config.ts";
import { readdirSync } from "node:fs";
import { expect, test, afterEach } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { meshIdentity } from "../../src/assembly/mesh-identity.ts";
import { writeMeshNodeConfig } from "../../src/assembly/mesh-config.ts";
import { answerDevices } from "../../src/assembly/mesh-commands.ts";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
async function setup() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "copy-")));
  dirs.push(dir);
  const root = join(dir, "me"),
    other = join(dir, "pc");
  const key = async (nodeId: string) => ({
    nodeId,
    role: "worker" as const,
    publicKeyPem: (
      await meshIdentity(join(dir, nodeId)).acquire()
    ).publicKeyPem(),
  });
  const me = await key("me"),
    pc = await key("pc");
  const base = {
    v: 1,
    enabled: true,
    files: true,
    role: "worker",
    transports: { lan: { enabled: true } },
  };
  const remote = { ...base, nodeId: "pc", peers: [me] };
  writeMeshNodeConfig(other, remote);
  function configure(port = 12345) {
    writeMeshNodeConfig(root, {
      ...base,
      files: false,
      nodeId: "me",
      peers: [
        { ...pc, lan: { host: "127.0.0.1", port } },
        { ...me, nodeId: "c" },
      ],
    });
  }
  configure();
  const signal = new AbortController().signal;
  return {
    root,
    other,
    configure,
    signal,
    remote,
    dir,
    a: join(dir, "a"),
    b: join(dir, "b"),
  };
}
const supported = test.skipIf(!["linux", "win32"].includes(process.platform));
supported(
  "closing the listener drains a write stalled after five bytes",
  async () => {
    const { other, signal, dir, b } = await setup();
    const server = await answerDevices(other, 0, signal, undefined, true);
    const peer = resolvePinnedPeer(readLiveMeshNodeConfig(other), "me")!;
    const waiting = Promise.withResolvers<void>();
    let closed = false;
    let first = true;
    const source: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            if (first) {
              first = false;
              return { done: false, value: Buffer.from("hello") };
            }
            waiting.resolve();
            return new Promise<never>(() => {});
          },
          return() {
            closed = true;
            return Promise.resolve({ done: true as const, value: undefined });
          },
        };
      },
    };
    const pending = server.files(peer, signal).create(b, source, 10, "unused");
    let rejected = false;
    void pending.catch(() => {
      rejected = true;
    });
    await waiting.promise;
    expect(
      readdirSync(dir).some((name) => name.startsWith(".mesh-copy-")),
    ).toBe(true);
    await server.close();
    expect(closed).toBe(true);
    expect(rejected).toBe(true);
    expect(existsSync(b)).toBe(false);
    expect(
      readdirSync(dir).some((name) => name.startsWith(".mesh-copy-")),
    ).toBe(false);
  },
  15000,
);
