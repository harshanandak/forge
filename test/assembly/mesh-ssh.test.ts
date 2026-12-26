import { test, expect, setDefaultTimeout } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { meshSsh } from "../../src/assembly/mesh-ssh.ts";
import { openMesh } from "../../src/assembly/node-mesh.ts";
import type { ProcessPort } from "../../src/ports/process.ts";
setDefaultTimeout(3000);
function setup() {
  const events: string[] = [];
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const process: ProcessPort = {
    capability: "forge.process/v1",
    resolve(name) {
      events.push(name);
      return { kind: "resolved", path: name };
    },
    run(_, args, options) {
      events.push(...args);
      return new Promise((_, reject) =>
        options.signal?.addEventListener("abort", () => {
          events.push("stop");
          reject(new Error("closed"));
        }),
      );
    },
  };
  const deps = {
    process,
    cwd: ".",
    env: {},
    destination: "user@example.invalid",
    sshPort: 22,
    servePort: 9000,
    localPort: 9100,
    open: (origin: string) => {
      events.push(origin);
      return Promise.resolve({
        encrypted: true,
        binding: "session",
        prove: (challenge: Uint8Array) =>
          Promise.resolve(sign(null, challenge, privateKey)),
        close() {
          events.push("closed");
        },
      });
    },
  };
  return { deps, events, target: { role: "hub", publicKey } as const };
}
test("mesh SSH defaults off without probing", () => {
  const { deps, events } = setup();
  expect(meshSsh(deps)).toBeUndefined();
  expect(events).toEqual([]);
});
test("strict SSH forwarding closes after verified use", async () => {
  const { deps, events, target } = setup();
  const route = meshSsh({ ...deps, enabled: true });
  if (!route) throw new Error("missing route");
  await openMesh(target, [route], new AbortController().signal, () =>
    events.push("credential"),
  );
  expect(events).toContain("StrictHostKeyChecking=yes");
  expect(events).toContain("127.0.0.1:9100:127.0.0.1:9000");
  expect(events.slice(-4)).toEqual([
    "http://127.0.0.1:9100",
    "credential",
    "closed",
    "stop",
  ]);
});
test("SSH refuses option destinations before spawn", () => {
  const { deps, events } = setup();
  expect(
    meshSsh({ ...deps, enabled: true, destination: "-invalid" }),
  ).toBeUndefined();
  expect(events).toEqual([]);
});
test("cancelling SSH startup stops forwarding and closes a late channel", async () => {
  const { deps, events, target } = setup();
  const control = new AbortController();
  const route = meshSsh({
    ...deps,
    enabled: true,
    open(origin, signal) {
      control.abort();
      events.push(signal.aborted ? "cancelled" : "running");
      return deps.open(origin);
    },
  });
  if (!route) throw new Error("missing route");
  expect(await route.connect(target, control.signal)).toBeUndefined();
  expect(events).toContain("cancelled");
  expect(events).toContain("closed");
  expect(events).toContain("stop");
});
test("unreachable SSH endpoint releases tunnel", async () => {
  const { deps, events, target } = setup();
  const route = meshSsh({
    ...deps,
    enabled: true,
    open: () => Promise.resolve(undefined),
  });
  if (!route) throw new Error("missing route");
  expect(
    await route.connect(target, new AbortController().signal),
  ).toBeUndefined();
  expect(events).toContain("stop");
});
