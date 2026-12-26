import { meshContract } from "./node-mesh.contract.ts";
import { spyOn, expect, test, setDefaultTimeout } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { openMesh } from "../../src/assembly/node-mesh.ts";
import {
  priorities,
  signMeshProof,
  type TransportAdapter,
  type MeshChannel,
} from "../../src/ports/node-mesh.ts";
setDefaultTimeout(3000);
const identity = {
  name: "ForgeFailure",
  error: { code: "PEER_IDENTITY_MISMATCH", retry: "never" },
};
const unreachable = {
  name: "ForgeFailure",
  error: { code: "TRANSPORT_UNREACHABLE", retry: "safe" },
};
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const target = { role: "worker", publicKey } as const;
const answer = (bytes: Uint8Array) =>
  signMeshProof(
    { binding: "encrypted-session" },
    target.role,
    privateKey,
    bytes,
  );
function fixture(timeoutMs = 100) {
  const events: string[] = [];
  const channel: MeshChannel = {
    encrypted: true,
    binding: "encrypted-session",
    prove(bytes) {
      events.push("proof");
      return Promise.resolve(
        signMeshProof(this, target.role, privateKey, bytes),
      );
    },
    close() {
      events.push("close");
    },
  };
  function route(kind: keyof typeof priorities): TransportAdapter {
    return {
      kind,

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
      timeoutMs,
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
        events.push("lan-mdns");
        return Promise.resolve(undefined);
      },
    },
    route("tailscale"),
  );
  expect(events.slice(0, 2)).toEqual(["lan-mdns", "tailscale"]);
});
test("proof deadline rejects a late valid signature", async () => {
  const { channel, run, route } = fixture();
  channel.prove = async (nonce) => {
    await Bun.sleep(250);
    return answer(nonce);
  };
  await expect(run(route("tailscale"))).rejects.toMatchObject(identity);
});
for (const fault of [
  "wrong key",
  "wrong role",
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
          signMeshProof(
            channel,
            target.role,
            generateKeyPairSync("ed25519").privateKey,
            bytes,
          ),
        );
    if (fault === "malformed")
      channel.prove = () => Promise.resolve(new Uint8Array(1));
    if (fault === "timeout") channel.prove = () => new Promise(() => {});
    if (fault === "plaintext") channel.binding = "";
    if (fault === "cross connection")
      channel.prove = (bytes) =>
        Promise.resolve(
          signMeshProof(
            { binding: "another-session" },
            target.role,
            privateKey,
            bytes,
          ),
        );
    if (fault === "wrong role")
      channel.prove = (bytes) =>
        Promise.resolve(signMeshProof(channel, "hub", privateKey, bytes));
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
    ).rejects.toMatchObject(identity);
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
  await expect(run(slow, slow, slow)).rejects.toMatchObject(unreachable);
  expect(peak).toBe(2);
  expect(live).toBe(0);
});
test("unprotected channel with a name cannot carry credentials", async () => {
  const { channel, route, run, events } = fixture();
  channel.encrypted = false;
  await expect(run(route("lan-mdns"))).rejects.toMatchObject(identity);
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
  ).rejects.toMatchObject(identity);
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
test("a middle channel forwarding the nonce cannot borrow the real peer proof", async () => {
  const { channel, route, run, events } = fixture();
  const real = { ...channel };
  channel.binding = "intercepted";
  channel.prove = (nonce, s) => real.prove(nonce, s);
  await expect(run(route("tailscale"))).rejects.toMatchObject(identity);
  expect(events).toEqual(["tailscale", "proof", "close"]);
});
test("abort releases a pending credential callback exactly once", async () => {
  const { controller, events, route } = fixture();
  await expect(
    openMesh(target, [route("tailscale")], controller.signal, () => {
      controller.abort(new Error("stop"));
      return Promise.resolve("too late");
    }),
  ).rejects.toThrow("stop");
  expect(events).toEqual(["tailscale", "proof", "close"]);
});
for (const step of ["probe", "connect"] as const)
  test(step + " refusal allows fallback", async () => {
    const { route, run, events } = fixture();
    const first = route("lan-mdns");
    first[step] = () => {
      events.push("refused");
      throw new Error("refused");
    };
    await run(first, route("tailscale"));
    expect(events).toEqual([
      "refused",
      "tailscale",
      "proof",
      "credential",
      "close",
    ]);
  });
test("waits for async close", async () => {
  const { route, channel, events, run } = fixture();
  channel.close = async () => {
    await Bun.sleep(5);
    events.push("closed");
  };
  await run(route("tailscale"));
  expect(events.at(-1)).toBe("closed");
});
test("close failure preserves identity error", async () => {
  const { route, channel, run } = fixture();
  channel.encrypted = false;
  channel.close = () => {
    throw new Error("cleanup");
  };
  await expect(run(route("tailscale"))).rejects.toMatchObject(identity);
});
test("close deadline bounds cleanup", async () => {
  const { route, channel, run } = fixture();
  channel.close = () => new Promise<void>(() => {});
  await run(route("tailscale"));
});
for (const peer of [{ role: "worker" }, { ...target, role: "unknown" }])
  test("reject invalid target " + peer.role, async () => {
    const { route, controller, events } = fixture();
    await expect(
      openMesh(
        peer as typeof target,
        [route("tailscale")],
        controller.signal,
        () => events.push("credential"),
      ),
    ).rejects.toMatchObject(identity);
    expect(events).toEqual([]);
  });
test("blank binding fails before proof", async () => {
  const { route, run, channel, events } = fixture();
  channel.binding = "  ";
  await expect(run(route("tailscale"))).rejects.toMatchObject(identity);
  expect(events).toEqual(["tailscale", "close"]);
});
test("already aborted skips probing", async () => {
  const { route, controller, run, events } = fixture();
  controller.abort(new Error("before"));
  await expect(
    run({
      ...route("tailscale"),
      probe() {
        events.push("probe");
        return Promise.resolve(true);
      },
    }),
  ).rejects.toThrow("before");
  expect(events).toEqual([]);
});
test("abort after signing prevents credential", async () => {
  const { route, controller, run, events, channel } = fixture();
  const prove = channel.prove.bind(channel);
  channel.prove = async (n, s) => {
    const proof = await prove(n, s);
    queueMicrotask(() => controller.abort(new Error("after")));
    return proof;
  };
  await expect(run(route("tailscale"))).rejects.toThrow("after");
  expect(events).toEqual(["tailscale", "proof", "close"]);
});
test("late channel after timeout closes once", async () => {
  const { route, run, channel, events } = fixture();
  const late = Promise.withResolvers<MeshChannel>();
  await expect(
    run({ ...route("tailscale"), connect: () => late.promise }),
  ).rejects.toMatchObject(unreachable);
  late.resolve(channel);
  await Bun.sleep(1);
  expect(events).toEqual(["close"]);
});
for (const [requested, limit] of [
  [-5, 1],
  [20000, 10000],
] as const)
  test("probe deadline clamps to " + limit, async () => {
    const { route, controller } = fixture();
    let observed = 0;
    await expect(
      openMesh(
        target,
        [
          {
            ...route("tailscale"),
            probe(_, ms) {
              observed = ms;
              return Promise.resolve(false);
            },
          },
        ],
        controller.signal,
        () => 0,
        requested,
      ),
    ).rejects.toMatchObject(unreachable);
    expect(observed).toBe(limit);
  });
for (const outcome of ["success", "timeout", "abort"])
  test("clears every mesh timer on " + outcome, async () => {
    const { run, route, channel, controller } = fixture();
    if (outcome !== "success")
      channel.prove = () => {
        if (outcome === "abort") controller.abort(new Error("cancel"));
        return new Promise(() => {});
      };
    const scheduled = spyOn(globalThis, "setTimeout");
    const cleared = spyOn(globalThis, "clearTimeout");
    try {
      const result = run(route("tailscale"));
      if (outcome === "success") await result;
      else if (outcome === "abort")
        await expect(result).rejects.toThrow("cancel");
      else await expect(result).rejects.toMatchObject(identity);
      expect(scheduled.mock.results.length).toBeGreaterThan(0);
      for (const timer of scheduled.mock.results)
        expect(cleared).toHaveBeenCalledWith(timer.value);
    } finally {
      scheduled.mockRestore();
      cleared.mockRestore();
    }
  });

meshContract((peer, key) => {
  const { channel, route } = fixture();
  channel.prove = (nonce) =>
    Promise.resolve(signMeshProof(channel, peer.role, key, nonce));
  return route("tailscale");
});

for (const fault of ["type", "length"])
  test("rejects a valid signature with invalid proof " + fault, async () => {
    const { channel, route, run } = fixture();
    channel.prove = (nonce) => {
      const bytes = answer(nonce);
      return Promise.resolve(
        fault === "type"
          ? new Uint8ClampedArray(bytes)
          : Object.defineProperty(bytes, "length", { value: 63 }),
      );
    };
    await expect(run(route("tailscale"))).rejects.toMatchObject(identity);
  });

test("non-string binding fails before proof", async () => {
  const { channel, events, route, run } = fixture();
  Object.assign(channel, { binding: { trim: () => "session" } });
  await expect(run(route("tailscale"))).rejects.toMatchObject(identity);
  expect(events).toEqual(["tailscale", "close"]);
});

test("connect cancellation prevents fallback to a ready route", async () => {
  const { controller, route, run, events } = fixture();
  const first = route("lan-mdns");
  first.connect = () => {
    controller.abort(new Error("cancel connect"));
    return Promise.reject(new Error("offline"));
  };
  await expect(run(first, route("tailscale"))).rejects.toThrow(
    "cancel connect",
  );
  expect(events).toEqual([]);
});

test("discard closes a connected channel when cancellation wins before delivery", async () => {
  const { channel, controller, route, run, events } = fixture();
  const first = route("lan-mdns");
  first.connect = () => {
    queueMicrotask(() =>
      queueMicrotask(() => controller.abort(new Error("discard"))),
    );
    return Promise.resolve(channel);
  };
  await expect(run(first)).rejects.toThrow("discard");
  expect(events).toEqual(["close"]);
});

test("abort between credential scheduling and invocation prevents release", async () => {
  const { channel, controller, route, run, events } = fixture();
  channel.prove = (nonce) => {
    queueMicrotask(() =>
      queueMicrotask(() =>
        queueMicrotask(() =>
          queueMicrotask(() => controller.abort(new Error("scheduled"))),
        ),
      ),
    );
    return Promise.resolve(answer(nonce));
  };
  await expect(run(route("tailscale"))).rejects.toThrow("scheduled");
  expect(events).toEqual(["tailscale", "close"]);
});

for (const fault of ["nonce length", "blank binding", "role", "key type"])
  test("signMeshProof rejects invalid " + fault, () => {
    const key =
      fault === "key type"
        ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey
        : privateKey;
    expect(() =>
      signMeshProof(
        { binding: fault === "blank binding" ? " " : "session" },
        (fault === "role" ? "relay" : "worker") as typeof target.role,
        key,
        new Uint8Array(fault === "nonce length" ? 31 : 32),
      ),
    ).toThrow("Invalid mesh proof inputs");
  });
test("abort releases a hanging credential callback exactly once", async () => {
  const { controller, events, route } = fixture();
  await expect(
    openMesh(target, [route("tailscale")], controller.signal, () => {
      controller.abort(new Error("stop"));
      return new Promise(() => {});
    }),
  ).rejects.toThrow("stop");
  expect(events).toEqual(["tailscale", "proof", "close"]);
});

test("cancellation precedes target validation", async () => {
  const { controller } = fixture();
  controller.abort(new Error("cancel before validation"));
  await expect(
    openMesh({ role: "relay" }, [], controller.signal, () => false),
  ).rejects.toThrow("cancel before validation");
});

function blockPastDeadline() {
  const end = performance.now() + 40;
  while (performance.now() < end) continue;
}
test("a late proof after blocking the event loop closes without credentials", async () => {
  const { channel, events, route, run } = fixture(10);
  channel.prove = (nonce) => {
    blockPastDeadline();
    return Promise.resolve(answer(nonce));
  };
  await expect(run(route("tailscale"))).rejects.toMatchObject(identity);
  expect(events).toEqual(["tailscale", "close"]);
});
test("a late connect after blocking the event loop closes before fallback", async () => {
  const { channel, events, route, run } = fixture(10);
  await run(
    {
      ...route("lan-mdns"),
      connect() {
        blockPastDeadline();
        return Promise.resolve({
          ...channel,
          close() {
            events.push("late close");
          },
        });
      },
    },
    route("tailscale"),
  );
  expect(events).toEqual([
    "late close",
    "tailscale",
    "proof",
    "credential",
    "close",
  ]);
});
test("a late probe after blocking the event loop is unreachable", async () => {
  const { events, route, run } = fixture(10);
  await expect(
    run({
      ...route("tailscale"),
      probe() {
        blockPastDeadline();
        return Promise.resolve(true);
      },
    }),
  ).rejects.toMatchObject(unreachable);
  expect(events).toEqual([]);
});
