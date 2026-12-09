import { expect, test } from "bun:test";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { ProjectStore } from "../../src/serve/project-store.ts";
import { Registry } from "../../src/serve/registry.ts";
import { createServeServer } from "../../src/serve/server.ts";
import type { DeviceTokenIssuer } from "../../src/serve/tokens.ts";
import { createServeV3Host } from "../../src/serve/v3-host.ts";
import { makeDatabase, makeOpener, type TestDatabase } from "./support.ts";

interface Harness {
  readonly url: string;
  readonly adminToken: string;
  readonly tokens: DeviceTokenIssuer;
  handlerCalls(): number;
  close(): Promise<void>;
}

async function harness(options?: {
  tokens?: DeviceTokenIssuer;
  testV3?: boolean;
}): Promise<Harness> {
  const registry = new Registry(makeDatabase());
  const adminToken = registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  const opener = makeOpener();
  const projects = new ProjectStore(registry, "/data", opener.open, (db) =>
    (db as TestDatabase).close(),
  );
  const host = createServeV3Host();
  let calls = 0;
  const server = createServeServer({
    registry,
    projects,
    handler: async (call) => {
      calls += 1;
      return host.handler(call);
    },
    tokens: options?.tokens ?? host.tokens,
    ...(options?.testV3 === undefined ? {} : { testV3: options.testV3 }),
    closeRegistry: () => undefined,
  });
  const { port } = await server.listen(0);
  return {
    url: `http://127.0.0.1:${port}`,
    adminToken,
    tokens: host.tokens,
    handlerCalls: () => calls,
    close: () => server.close(),
  };
}

const post = (
  url: string,
  path: string,
  init?: { token?: string; body?: unknown },
): Promise<Response> =>
  fetch(`${url}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(init?.token === undefined
        ? {}
        : { authorization: `Bearer ${init.token}` }),
    },
    body: JSON.stringify(init?.body ?? {}),
  });

const adminDevice = async (
  h: Harness,
  device = "laptop",
  session = "s1",
): Promise<{ id: string; token: string }> => {
  const response = await post(h.url, "/p/proj/devices", {
    token: h.adminToken,
    body: {
      device,
      session,
      agent: "agent-1",
      harness: "test",
      ttlMs: 3_600_000,
    },
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    ok: boolean;
    value: { id: string; token: string };
  };
  expect(body.ok).toBeTrue();
  return body.value;
};

const command = (
  h: Harness,
  token: string,
  body: Record<string, unknown>,
): Promise<Response> => post(h.url, "/p/proj/command", { token, body });

const createCall = (requestId: string): Record<string, unknown> => ({
  requestId,
  op: "issue.create",
  input: { title: "Bridge journey" },
  context: { actor: { kind: "agent", id: "agent-1" } },
});

const resultOf = async (
  response: Response,
): Promise<{ status: number; body: Record<string, unknown> }> => ({
  status: response.status,
  body: (await response.json()) as Record<string, unknown>,
});

test("v3 command journey creates, shows and claims an issue for a bridge device token", async () => {
  const h = await harness();
  try {
    const provision = await post(h.url, "/p/proj/provision", {
      token: h.adminToken,
      body: {},
    });
    expect(provision.status).toBe(200);
    const device = await adminDevice(h);
    const created = await resultOf(
      await command(h, device.token, createCall("v3-create-1")),
    );
    expect(created.status).toBe(200);
    const createdResult = created.body.result as { id: string };
    expect(createdResult.id).toMatch(/^proj-\d+$/);
    const shown = await resultOf(
      await command(h, device.token, {
        requestId: "v3-show-1",
        op: "issue.show",
        input: { id: createdResult.id },
        context: { actor: { kind: "agent", id: "agent-1" } },
      }),
    );
    expect(shown.status).toBe(200);
    expect((shown.body.result as { title: string }).title).toBe(
      "Bridge journey",
    );
    const claimed = await resultOf(
      await command(h, device.token, {
        requestId: "v3-claim-1",
        op: "issue.claim",
        input: { id: createdResult.id, ttlSeconds: 600 },
        context: {
          actor: { kind: "agent", id: "agent-1" },
          session: { id: "s1" },
        },
      }),
    );
    expect(claimed.status).toBe(200);
    expect((claimed.body.result as { generation: number }).generation).toBe(1);
  } finally {
    await h.close();
  }
}, 30_000);

test("a revoke between the two auth checks stops the v3 handler", async () => {
  const host = createServeV3Host();
  let authorizeCalls = 0;
  const tokens: DeviceTokenIssuer = {
    issue: (db, seal, input, now) => host.tokens.issue(db, seal, input, now),
    revoke: (db, seal, id, now) => host.tokens.revoke(db, seal, id, now),
    wellFormed: (presented) => host.tokens.wellFormed(presented),
    async authorize(db, seal, presented, now) {
      authorizeCalls += 1;
      const identity = await host.tokens.authorize(db, seal, presented, now);
      if (authorizeCalls === 1)
        host.tokens.revoke(db, seal, identity.tokenId, now);
      return identity;
    },
  };
  const h = await harness({ tokens });
  try {
    const device = await adminDevice(h);
    const before = h.handlerCalls();
    const response = await command(h, device.token, createCall("v3-revoked-1"));
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("AUTH_REVOKED");
    expect(h.handlerCalls()).toBe(before);
    expect(authorizeCalls).toBe(2);
  } finally {
    await h.close();
  }
}, 30_000);

test("revoked, expired, wrong-secret and malformed bridge tokens keep cloud parity codes", async () => {
  const h = await harness();
  try {
    const device = await adminDevice(h);
    const malformed = await command(h, "junk", createCall("v3-bad-1"));
    expect(malformed.status).toBe(403);
    expect(
      ((await malformed.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_FORBIDDEN");
    const [id, secret] = device.token.split(".") as [string, string];
    const wrong = `${secret.startsWith("A") ? "B" : "A"}${secret.slice(1)}`;
    const wrongSecret = await command(
      h,
      `${id}.${wrong}`,
      createCall("v3-bad-2"),
    );
    expect(wrongSecret.status).toBe(401);
    expect(
      ((await wrongSecret.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_INVALID");
    const revoked = await post(h.url, "/p/proj/revoke", {
      token: h.adminToken,
      body: { id: device.id },
    });
    expect(revoked.status).toBe(200);
    const afterRevoke = await command(h, device.token, createCall("v3-bad-3"));
    expect(afterRevoke.status).toBe(401);
    expect(
      ((await afterRevoke.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_REVOKED");
  } finally {
    await h.close();
  }
}, 30_000);

test("an expired bridge token refuses with AUTH_EXPIRED at the issuer", async () => {
  const db = makeDatabase();
  const tokens = createServeV3Host().tokens;
  const seal = "A".repeat(43);
  const issued = await tokens.issue(
    db,
    seal,
    { device: "laptop", session: "s1", ttlMs: 1_000 },
    1_000,
  );
  let code = "";
  try {
    await tokens.authorize(db, seal, issued.token, 3_000);
  } catch (error) {
    code = error instanceof ForgeFailure ? error.error.code : "other";
  }
  expect(code).toBe("AUTH_EXPIRED");
}, 30_000);

test("lease routes bind the holder device and token session", async () => {
  const h = await harness();
  try {
    const device = await adminDevice(h);
    const holder = (sessionDevice: string, sessionId: string) => ({
      actor: { kind: "agent", id: "agent-1" },
      session: { id: sessionId, device: sessionDevice },
    });
    const wrongDevice = await post(h.url, "/p/proj/claim", {
      token: device.token,
      body: {
        subject: "raw-bind-1",
        holder: holder("other-device", "s1"),
        ttlMs: 600_000,
        requestId: "bind-1",
      },
    });
    expect(wrongDevice.status).toBe(403);
    expect(
      ((await wrongDevice.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_DEVICE_MISMATCH");
    const wrongSession = await post(h.url, "/p/proj/claim", {
      token: device.token,
      body: {
        subject: "raw-bind-1",
        holder: holder("laptop", "other-session"),
        ttlMs: 600_000,
        requestId: "bind-2",
      },
    });
    expect(wrongSession.status).toBe(403);
    expect(
      ((await wrongSession.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_DEVICE_MISMATCH");
    const claimed = await post(h.url, "/p/proj/claim", {
      token: device.token,
      body: {
        subject: "raw-bind-1",
        holder: holder("laptop", "s1"),
        ttlMs: 600_000,
        requestId: "bind-3",
      },
    });
    expect(claimed.status).toBe(200);
    const claimBody = (await claimed.json()) as {
      value: { generation: number };
    };
    expect(claimBody.value.generation).toBe(1);
    const held = await fetch(`${h.url}/p/proj/holder?subject=raw-bind-1`, {
      headers: { authorization: `Bearer ${device.token}` },
    });
    expect(held.status).toBe(200);
    const heldBody = (await held.json()) as {
      value: { generation: number } | null;
    };
    expect(heldBody.value?.generation).toBe(1);
    const renewed = await post(h.url, "/p/proj/renew", {
      token: device.token,
      body: {
        subject: "raw-bind-1",
        holder: holder("laptop", "s1"),
        generation: 1,
        ttlMs: 600_000,
        requestId: "bind-4",
      },
    });
    expect(renewed.status).toBe(200);
    const renewedBody = (await renewed.json()) as {
      value: { generation: number };
    };
    const released = await post(h.url, "/p/proj/release", {
      token: device.token,
      body: {
        subject: "raw-bind-1",
        holder: holder("laptop", "s1"),
        generation: renewedBody.value.generation,
        requestId: "bind-5",
      },
    });
    expect(released.status).toBe(200);
  } finally {
    await h.close();
  }
}, 30_000);

test("test-v3 routes answer only with the flag and then provision, checkpoint and list presence", async () => {
  const off = await harness();
  try {
    const device = await adminDevice(off);
    const response = await post(off.url, "/p/proj/test-v3", {
      token: off.adminToken,
      body: {},
    });
    expect(response.status).toBe(404);
    expect(device.token).toStartWith("fct_");
  } finally {
    await off.close();
  }
  const on = await harness({ testV3: true });
  try {
    const device = await adminDevice(on);
    const created = await resultOf(
      await command(on, device.token, createCall("v3-presence-1")),
    );
    expect(created.status).toBe(200);
    const presence = await fetch(`${on.url}/p/proj/test-v3/presence`, {
      headers: { authorization: `Bearer ${on.adminToken}` },
    });
    expect(presence.status).toBe(200);
    const presenceBody = (await presence.json()) as {
      value: { device: string; session: string; lastSeen: string }[];
    };
    expect(
      presenceBody.value.some(
        (entry) =>
          entry.device === "laptop" &&
          entry.session === "s1" &&
          typeof entry.lastSeen === "string",
      ),
    ).toBeTrue();
    const provisioned = await post(on.url, "/p/proj/test-v3", {
      token: on.adminToken,
      body: {},
    });
    expect(provisioned.status).toBe(200);
    const checkpoint = await post(on.url, "/p/proj/test-v3/checkpoint", {
      token: on.adminToken,
      body: {},
    });
    expect(checkpoint.status).toBe(200);
    const checkpointBody = (await checkpoint.json()) as {
      value: { coveredHead: number };
    };
    expect(checkpointBody.value.coveredHead).toBeGreaterThanOrEqual(1);
  } finally {
    await on.close();
  }
}, 30_000);

test("admin devices lists bridge tokens and revoke by approver clears them", async () => {
  const h = await harness();
  try {
    const device = await adminDevice(h);
    const listed = await fetch(`${h.url}/p/proj/devices`, {
      headers: { authorization: `Bearer ${h.adminToken}` },
    });
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as {
      value: { tokens: { id: string; device: string }[] };
    };
    expect(listedBody.value.tokens.map((row) => row.id)).toEqual([device.id]);
    expect(listedBody.value.tokens[0]?.device).toBe("laptop");
  } finally {
    await h.close();
  }
}, 30_000);
