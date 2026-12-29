import { test, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:net";
import { acceptMeshSession } from "../../src/assembly/mesh-session.ts";
import { meshTailscale, tailSelf } from "../../src/assembly/mesh-tailscale.ts";
import { meshContract } from "./node-mesh.contract.ts";
import type { ProcessPort } from "../../src/ports/process.ts";
setDefaultTimeout(5000);
const target = {
  role: "hub" as const,
  publicKey: generateKeyPairSync("ed25519").publicKey,
};
const signal = new AbortController().signal;
let port = 0;
let role: "hub" | "worker" = "hub";
let key = generateKeyPairSync("ed25519").privateKey;
const server = createServer((socket) => {
  void acceptMeshSession(socket, role, key, signal, 1500).catch(
    () => undefined,
  );
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  port = address.port;
});
afterAll(() => {
  server.close();
});
function status(ip = "100.64.0.1", Online = true) {
  return JSON.stringify({
    Peer: {
      id: {
        DNSName: "peer.example.ts.net.",
        HostName: "host",
        Online,
        TailscaleIPs: [ip],
      },
    },
  });
}
function fake(stdout = status(), exitCode = 0): ProcessPort {
  return {
    capability: "forge.process/v1",
    resolve: () => ({ kind: "resolved", path: "tailscale" }),
    run(_, args, options) {
      expect(args).toEqual(["status", "--json"]);
      expect(options.maxOutputBytes).toBe(1048576);
      return Promise.resolve({
        exitCode,
        signal: null,
        stdout,
        stderr: "",
        timedOut: false,
        truncated: false,
        durationMs: 1,
      });
    },
  };
}
function options(process = fake(), machine = "peer") {
  return {
    port,
    process,
    machine,
    cwd: ".",
    env: {},
    dialAddressOverride: "127.0.0.1" as const,
  };
}
test("only a running Tailscale self address is used for listening", async () => {
  const self = (BackendState: string) =>
    options(
      fake(
        JSON.stringify({
          BackendState,
          Self: { TailscaleIPs: ["8.8.8.8", "100.64.2.1"] },
        }),
      ),
    );
  expect(await tailSelf(self("Running"), signal)).toBe("100.64.2.1");
  expect(await tailSelf(self("Stopped"), signal)).toBeUndefined();
  expect(await tailSelf(options(fake("", 1)), signal)).toBeUndefined();
});
function route(process = fake(), machine = "peer") {
  const adapter = meshTailscale({
    ...options(process, machine),
    enabled: true,
  });
  if (!adapter) throw new Error("missing adapter");
  return adapter;
}
meshContract((peer, privateKey) => {
  role = peer.role;
  key = privateKey;
  return route();
});
test("meshTailscale defaults off without spawning tailscale", () => {
  expect(meshTailscale(options())).toBeUndefined();
});
test("meshTailscale refuses option-like machine names, offline peers, non-tailscale IPs from status JSON, and invalid JSON", async () => {
  for (const stdout of [
    "{",
    status(undefined, false),
    status("10.0.0.1"),
    status("127.0.0.1"),
    status("8.8.8.8"),
    status("100.128.0.1"),
    status() + " ".repeat(1048576),
  ]) {
    expect(await route(fake(stdout)).probe(target, 100, signal)).toBe(false);
  }
  for (const machine of ["-peer", "", "a b"])
    expect(await route(fake(), machine).probe(target, 100, signal)).toBe(false);
  for (const machine of ["host", "peer.example.ts.net"])
    expect(
      await route(fake(status("fd7a:115c:a1e0::1")), machine).probe(
        target,
        100,
        signal,
      ),
    ).toBe(true);
});
test("meshTailscale returns unreachable when tailscale binary is missing or exits non-zero", async () => {
  expect(
    await route({
      ...fake(),
      resolve() {
        throw new Error("missing");
      },
    }).probe(target, 100, signal),
  ).toBe(false);
  expect(await route(fake(status(), 1)).probe(target, 100, signal)).toBe(false);
});
test("abort interrupts pending status", async () => {
  const control = new AbortController();
  let aborted = false;
  const pending = route({
    ...fake(),
    run(_, __, options) {
      options.signal?.addEventListener(
        "abort",
        () => {
          aborted = true;
        },
        { once: true },
      );
      return new Promise(() => {});
    },
  }).probe(target, 60000, control.signal);
  control.abort();
  expect(await pending).toBe(false);
  expect(aborted).toBe(true);
});
