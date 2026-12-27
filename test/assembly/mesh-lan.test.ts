import { test, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:net";
import { acceptMeshSession } from "../../src/assembly/mesh-session.ts";
import { meshLan } from "../../src/assembly/mesh-lan.ts";
import { openMesh } from "../../src/assembly/node-mesh.ts";
import { meshContract } from "./node-mesh.contract.ts";
setDefaultTimeout(5000);
const target = {
  role: "hub" as const,
  publicKey: generateKeyPairSync("ed25519").publicKey,
};
const signal = new AbortController().signal;
const endpoint = { host: "127.0.0.1", port: 0 };
let role: "hub" | "worker" = "hub";
let key = generateKeyPairSync("ed25519").privateKey;
const server = createServer((socket) => {
  void acceptMeshSession(socket, role, key, signal, 1500).catch(
    () => undefined,
  );
});
beforeAll(async () => {
  await new Promise<void>((resolve) =>
    server.listen(0, endpoint.host, resolve),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  endpoint.port = address.port;
});
afterAll(() => {
  server.close();
});
function lan(options: Parameters<typeof meshLan>[0]) {
  const route = meshLan({ ...options, enabled: true });
  if (!route) throw new Error("missing adapter");
  return route;
}
meshContract((peer, privateKey) => {
  role = peer.role;
  key = privateKey;
  return lan({ endpoint });
});
test("meshLan defaults off without probing or discovering", () => {
  expect(
    meshLan({
      discovery: {
        discover() {
          throw new Error("unexpected");
        },
      },
    }),
  ).toBeUndefined();
});
test("meshLan refuses public IPs, public domains, Tailscale CGNAT IPs, and DNS rebinding to public IPs", async () => {
  for (const host of [
    "8.8.8.8",
    "example.org",
    "100.64.0.1",
    "fd7a:115c:a1e0::1",
    "bad.local",
    "fe80::1%eth0",
    "::ffff:127.0.0.1",
  ]) {
    const route = lan({
      endpoint: { host, port: endpoint.port },
      lookup: () => Promise.resolve("8.8.8.8"),
    });
    expect(await route.probe(target, 50, signal)).toBe(false);
  }
  expect(
    await lan({
      endpoint: { ...endpoint, host: "good.local" },
      lookup: () => Promise.resolve(endpoint.host),
    }).probe(target, 100, signal),
  ).toBe(true);
});
test("meshLan falls back cleanly when discovery returns empty or port is refused, and settles probe immediately on abort", async () => {
  expect(
    await lan({
      discovery: { discover: () => Promise.resolve(undefined) },
    }).probe(target, 100, signal),
  ).toBe(false);
  const closed = createServer();
  await new Promise<void>((resolve) =>
    closed.listen(0, endpoint.host, resolve),
  );
  const address = closed.address();
  await new Promise<void>((resolve) => closed.close(() => resolve()));
  if (!address || typeof address === "string") throw new Error("No port");
  expect(
    await lan({ endpoint: { ...endpoint, port: address.port } }).probe(
      target,
      100,
      signal,
    ),
  ).toBe(false);
  const control = new AbortController();
  const pending = lan({
    discovery: { discover: () => new Promise(() => {}) },
  }).probe(target, 60000, control.signal);
  control.abort();
  expect(await pending).toBe(false);
});
test("openMesh tries lan-mdns before tailscale and stops fallback on PEER_IDENTITY_MISMATCH", async () => {
  let opened = false;
  const route = lan({ endpoint });
  await expect(
    openMesh(
      target,
      [
        {
          ...route,
          kind: "tailscale",
          connect() {
            opened = true;
            return Promise.resolve(undefined);
          },
        },
        route,
      ],
      signal,
      () => {
        throw new Error("released");
      },
    ),
  ).rejects.toMatchObject({ error: { code: "PEER_IDENTITY_MISMATCH" } });
  expect(opened).toBe(false);
});
test("late discovery after cancellation never starts lookup", async () => {
  const control = new AbortController();
  let lookedUp = false;
  const adapter = lan({
    discovery: {
      discover: () => Promise.resolve({ ...endpoint, host: "peer.local" }),
    },
    lookup: () => {
      lookedUp = true;
      return Promise.resolve(endpoint.host);
    },
  });
  const pending = adapter.probe(target, 1000, control.signal);
  control.abort();
  expect(await pending).toBe(false);
  expect(lookedUp).toBe(false);
});
