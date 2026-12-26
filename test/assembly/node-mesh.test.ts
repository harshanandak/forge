import { expect, test, setDefaultTimeout } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { openMesh } from "../../src/assembly/node-mesh.ts";
import {
  priorities,
  type TransportAdapter,
  type MeshChannel,
} from "../../src/ports/node-mesh.ts";
setDefaultTimeout(3000);
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const target = { role: "worker", publicKey } as const;
const answer = (bytes: Uint8Array) => sign(null, bytes, privateKey);
function fixture() {
  const events: string[] = [];
  const channel: MeshChannel = {
    encrypted: true,
    binding: "encrypted-session",
    prove(bytes) {
      events.push("proof");
      return Promise.resolve(answer(bytes));
    },
    close() {
      events.push("close");
    },
  };
  function route(kind: keyof typeof priorities): TransportAdapter {
    return {
      kind,
      priority: priorities[kind],
      probe() {
        return Promise.resolve(true);
      },
      connect() {
        events.push(kind);
        return Promise.resolve(channel);
      },
    };
  }
  const controller = new AbortController();
  const run = (...routes: TransportAdapter[]) =>
    openMesh(
      target,
      routes,
      controller.signal,
      () => events.push("credential"),
      100,
    );
  return { events, channel, route, run, controller };
}
test("priority order and only verified credentials", async () => {
  const { events, route, run } = fixture();
  expect(priorities).toEqual({
    "lan-mdns": 10,
    tailscale: 20,
    "iroh-quic": 30,
    "ssh-opentunnel": 40,
    "cf-do-relay": 50,
  });
  await run(route("cf-do-relay"), route("tailscale"));
  expect(events).toEqual(["tailscale", "proof", "credential", "close"]);
});
test("unreachable falls through", async () => {
  const { events, route, run } = fixture();
  await run(
    {
      ...route("lan-mdns"),
      connect() {
        return Promise.resolve(undefined);
      },
    },
    route("tailscale"),
  );
  expect(events[0]).toBe("tailscale");
});
for (const fault of [
  "wrong key",
  "malformed",
  "timeout",
  "plaintext",
  "cross connection",
  "replay",
  "non Ed25519",
  "relay",
]) {
  test(fault + " stops fallback and credentials", async () => {
    const { events, channel, route, run } = fixture();
    let peer = target;
    const first = route("lan-mdns");
    if (fault === "replay") {
      let saved: Uint8Array | undefined;
      channel.prove = (bytes) => Promise.resolve((saved ??= answer(bytes)));
      await run(first);
      events.length = 0;
    }
    if (fault === "wrong key")
      channel.prove = (bytes) =>
        Promise.resolve(
          sign(null, bytes, generateKeyPairSync("ed25519").privateKey),
        );
    if (fault === "malformed")
      channel.prove = () => Promise.resolve(new Uint8Array(1));
    if (fault === "timeout") channel.prove = () => new Promise(() => {});
    if (fault === "plaintext") channel.binding = "";
    if (fault === "cross connection")
      channel.prove = (bytes) =>
        Promise.resolve(
          answer(
            Buffer.from(
              Buffer.from(bytes)
                .toString()
                .replace("encrypted-session", "another-session"),
            ),
          ),
        );
    if (fault === "non Ed25519") {
      const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      peer = { ...target, publicKey: pair.publicKey };
      channel.prove = (bytes) =>
        Promise.resolve(
          sign(null, bytes, {
            key: pair.privateKey,
            dsaEncoding: "ieee-p1363",
          }),
        );
    }
    await expect(
      openMesh(
        fault === "relay" ? { role: "relay" } : peer,
        [first, route("tailscale")],
        new AbortController().signal,
        () => events.push("credential"),
        30,
      ),
    ).rejects.toMatchObject({ code: "PEER_IDENTITY_MISMATCH" });
    if (fault === "non Ed25519" || fault === "relay")
      expect(events).toEqual([]);
    expect(events).not.toContain("credential");
    expect(events).not.toContain("tailscale");
    if (events.includes("lan-mdns")) expect(events.at(-1)).toBe("close");
  });
}
test("cancel proof closes socket and aborts pending work", async () => {
  const { controller, channel, events, route, run } = fixture();
  channel.prove = async (_, signal) => {
    signal.addEventListener("abort", () => events.push("abort"));
    controller.abort();
    events.push(signal.aborted ? "immediate" : "delayed");
    return new Promise(() => {});
  };
  await expect(run(route("tailscale"))).rejects.toThrow();
  expect(events).toEqual(["tailscale", "abort", "immediate", "close"]);
});
test("probe concurrency and deadline", async () => {
  const { route, run } = fixture();
  let live = 0,
    peak = 0;
  const slow = {
    ...route("tailscale"),
    async probe(
      _target: unknown,
      _ms: number,
      signal: AbortSignal,
    ): Promise<boolean> {
      peak = Math.max(peak, ++live);
      return new Promise((resolve) =>
        signal.addEventListener("abort", () => {
          live--;
          resolve(false);
        }),
      );
    },
  };
  await expect(run(slow, slow, slow)).rejects.toMatchObject({
    code: "TRANSPORT_UNREACHABLE",
  });
  expect(peak).toBe(2);
  expect(live).toBe(0);
});
test("unprotected channel with a name cannot carry credentials", async () => {
  const { channel, route, run, events } = fixture();
  channel.encrypted = false;
  await expect(run(route("lan-mdns"))).rejects.toMatchObject({
    code: "PEER_IDENTITY_MISMATCH",
  });
  expect(events).toEqual(["lan-mdns", "close"]);
});
test("late connection closes after cancellation", async () => {
  const { controller, route, run, channel, events } = fixture();
  await expect(
    run({
      ...route("tailscale"),
      connect() {
        controller.abort();
        return Promise.resolve(channel);
      },
    }),
  ).rejects.toThrow();
  expect(events).toEqual(["close"]);
});
test("private keys cannot be peer identifiers", async () => {
  const { route, events, controller } = fixture();
  await expect(
    openMesh(
      { ...target, publicKey: privateKey },
      [route("tailscale")],
      controller.signal,
      () => events.push("credential"),
    ),
  ).rejects.toMatchObject({ code: "PEER_IDENTITY_MISMATCH" });
  expect(events).toEqual([]);
});
test("cancel during probe preserves cancellation instead of reporting unreachable", async () => {
  const { route, controller, run, events } = fixture();
  await expect(
    run({
      ...route("tailscale"),
      probe() {
        controller.abort(new Error("cancel probe"));
        return Promise.resolve(true);
      },
    }),
  ).rejects.toThrow("cancel probe");
  expect(events).toEqual([]);
});
