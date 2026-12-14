import { expect, test } from "bun:test";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { ProjectStore } from "../../src/serve/project-store.ts";
import { ADMIN_ROUTES } from "../../src/serve/router.ts";
import { Registry } from "../../src/serve/registry.ts";
import {
  createServeServer,
  type ServeCall,
  type ServeHandler,
} from "../../src/serve/server.ts";
import {
  localDeviceTokenIssuer,
  type DeviceTokenIssuer,
} from "../../src/serve/tokens.ts";
import { makeDatabase, makeOpener, type TestDatabase } from "./support.ts";

interface Harness {
  readonly url: string;
  readonly adminToken: string;
  readonly deviceToken: string;
  readonly calls: ServeCall[];
  readonly opener: ReturnType<typeof makeOpener>;
  close(): Promise<void>;
}

const echoHandler =
  (calls: ServeCall[]): ServeHandler =>
  (call) => {
    calls.push(call);
    return Promise.resolve({
      status: 200,
      body: {
        ok: true,
        route: call.route,
        auth:
          call.auth.kind === "admin"
            ? "admin"
            : { device: call.auth.device, session: call.auth.session },
        seal: call.seal,
      },
    });
  };

async function harness(options?: {
  handler?: ServeHandler;
  tokens?: DeviceTokenIssuer;
  testV3?: boolean;
  closeRegistry?: () => Promise<void> | void;
}): Promise<Harness> {
  const registry = new Registry(makeDatabase());
  const adminToken = registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  registry.register("other", "/data/other.sqlite", 1);
  const opener = makeOpener();
  const projects = new ProjectStore(registry, "/data", opener.open, (db) =>
    (db as TestDatabase).close(),
  );
  const calls: ServeCall[] = [];
  const server = createServeServer({
    registry,
    projects,
    handler: options?.handler ?? echoHandler(calls),
    ...(options?.tokens === undefined ? {} : { tokens: options.tokens }),
    ...(options?.testV3 === undefined ? {} : { testV3: options.testV3 }),
    closeRegistry: options?.closeRegistry ?? (() => undefined),
  });
  const { port } = await server.listen(0);
  const projectDb = (await projects.open("proj")).db;
  const issued = await localDeviceTokenIssuer.issue(
    projectDb,
    "seal",
    { device: "laptop", session: "s1", ttlMs: 3_600_000 },
    Date.now(),
  );
  return {
    url: `http://127.0.0.1:${port}`,
    adminToken,
    deviceToken: issued.token,
    calls,
    opener,
    close: () => server.close(),
  };
}

const post = (
  url: string,
  path: string,
  init?: { token?: string; body?: string; headers?: Record<string, string> },
): Promise<Response> =>
  fetch(`${url}${path}`, {
    method: "POST",
    headers: {
      ...(init?.token === undefined
        ? {}
        : { authorization: `Bearer ${init.token}` }),
      ...(init?.headers ?? {}),
    },
    body: init?.body ?? "{}",
  });

test("healthz answers without opening any project store", async () => {
  const h = await harness();
  try {
    const openedBefore = h.opener.opened.length;
    const response = await fetch(`${h.url}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(h.opener.opened.length).toBe(openedBefore);
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("unknown, login and oauth routes refuse as unknown commands", async () => {
  const h = await harness();
  try {
    for (const path of [
      "/nope",
      "/p/proj/login",
      "/p/proj/oauth",
      "/p/proj/command/extra",
    ]) {
      const response = await post(h.url, path, { token: h.deviceToken });
      expect(response.status).toBe(404);
      expect(
        ((await response.json()) as { error: { code: string } }).error.code,
      ).toBe("UNKNOWN_COMMAND");
    }
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("command auth asymmetry holds for missing, malformed and unknown tokens", async () => {
  const h = await harness();
  try {
    const missing = await post(h.url, "/p/proj/command");
    expect(missing.status).toBe(401);
    expect(
      ((await missing.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_REQUIRED");
    const malformed = await post(h.url, "/p/proj/command", { token: "junk" });
    expect(malformed.status).toBe(403);
    expect(
      ((await malformed.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_FORBIDDEN");
    const unknown = await post(h.url, "/p/proj/command", {
      token: `fct_${"0".repeat(16)}.${"A".repeat(43)}`,
    });
    expect(unknown.status).toBe(401);
    expect(
      ((await unknown.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_INVALID");
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("admin routes require the admin bearer and reject device tokens as invalid", async () => {
  const h = await harness();
  try {
    const missing = await post(h.url, "/p/proj/status");
    expect(missing.status).toBe(401);
    expect(
      ((await missing.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_REQUIRED");
    const device = await post(h.url, "/p/proj/status", {
      token: h.deviceToken,
    });
    expect(device.status).toBe(401);
    expect(
      ((await device.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_INVALID");
    const admin = await post(h.url, "/p/proj/status", { token: h.adminToken });
    expect(admin.status).toBe(200);
    expect(h.calls[0]?.auth.kind).toBe("admin");
  } finally {
    await h.close();
  }
}, 30_000);

test("every admin route rejects a device bearer as AUTH_INVALID", async () => {
  const h = await harness();
  try {
    for (const route of ADMIN_ROUTES) {
      const response = await post(h.url, `/p/proj/${route}`, {
        token: h.deviceToken,
      });
      expect(response.status).toBe(401);
      expect(
        ((await response.json()) as { error: { code: string } }).error.code,
      ).toBe("AUTH_INVALID");
    }
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("a wrong secret for a real device token id refuses as AUTH_INVALID", async () => {
  const h = await harness();
  try {
    const [id, secret] = h.deviceToken.split(".") as [string, string];
    const wrongSecret = `${secret.startsWith("A") ? "B" : "A"}${secret.slice(1)}`;
    const response = await post(h.url, "/p/proj/command", {
      token: `${id}.${wrongSecret}`,
    });
    expect(response.status).toBe(401);
    expect(
      ((await response.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_INVALID");
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("client owner headers never become identity", async () => {
  const h = await harness();
  try {
    const spoofOnly = await post(h.url, "/p/proj/command", {
      headers: {
        "x-forge-owner": "victim",
        "x-forge-owner-expires": "9999999999999",
      },
    });
    expect(spoofOnly.status).toBe(401);
    const withToken = await post(h.url, "/p/proj/command", {
      token: h.deviceToken,
      headers: { "x-forge-owner": "victim" },
    });
    expect(withToken.status).toBe(200);
    const body = (await withToken.json()) as {
      auth: { device: string };
    };
    expect(body.auth.device).toBe("laptop");
    expect(h.calls).toHaveLength(1);
  } finally {
    await h.close();
  }
}, 30_000);

test("state refusals use the state failure envelope", async () => {
  const h = await harness();
  try {
    const response = await post(h.url, "/p/proj/state/read");
    expect(response.status).toBe(401);
    const body = (await response.json()) as {
      status: string;
      error: { code: string };
      warnings: unknown[];
    };
    expect(body.status).toBe("FAIL");
    expect(body.error.code).toBe("AUTH_REQUIRED");
    expect(body.warnings).toEqual([]);
    const bogus = await post(h.url, "/p/proj/state/bogus", {
      token: h.deviceToken,
    });
    expect(bogus.status).toBe(404);
    expect(
      ((await bogus.json()) as { error: { code: string } }).error.code,
    ).toBe("UNKNOWN_COMMAND");
  } finally {
    await h.close();
  }
}, 30_000);

test("a handler failure keeps lease details in the refusal envelope", async () => {
  const lease = {
    subject: "issue:work-1",
    holder: {
      actor: { kind: "agent" as const, id: "agent-1" },
      session: { id: "s9", device: "laptop" },
    },
    generation: 4,
    expiresAt: "2026-11-11T12:00:00.000Z",
  };
  const handler: ServeHandler = () =>
    Promise.reject(
      new ForgeFailure({
        code: "LEASE_HELD",
        message: "lease held",
        retry: "reconcile_first",
        lease,
      }),
    );
  const h = await harness({ handler });
  try {
    const response = await post(h.url, "/p/proj/command", {
      token: h.deviceToken,
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as {
      error: { code: string; retry: string; lease?: unknown };
    };
    expect(body.error.code).toBe("LEASE_HELD");
    expect(body.error.retry).toBe("reconcile_first");
    expect(body.error.lease).toEqual(lease);
  } finally {
    await h.close();
  }
}, 30_000);

test("bodies over the route bound refuse before the handler runs", async () => {
  const h = await harness();
  try {
    const lease = await post(h.url, "/p/proj/claim", {
      token: h.deviceToken,
      body: "x".repeat(8193),
    });
    expect(lease.status).toBe(400);
    const command = await post(h.url, "/p/proj/command", {
      token: h.deviceToken,
      body: "x".repeat(512 * 1024 + 1),
    });
    expect(command.status).toBe(400);
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("a revoke between the two auth checks stops the handler", async () => {
  let authorizeCalls = 0;
  const tokens: DeviceTokenIssuer = {
    issue: (db, seal, input, now) =>
      localDeviceTokenIssuer.issue(db, seal, input, now),
    revoke: (db, seal, id, now) =>
      localDeviceTokenIssuer.revoke(db, seal, id, now),
    wellFormed: (presented) => localDeviceTokenIssuer.wellFormed(presented),
    async authorize(db, seal, presented, now) {
      authorizeCalls += 1;
      const identity = await localDeviceTokenIssuer.authorize(
        db,
        seal,
        presented,
        now,
      );
      if (authorizeCalls === 1)
        localDeviceTokenIssuer.revoke(db, seal, identity.tokenId, now);
      return identity;
    },
  };
  const h = await harness({ tokens });
  try {
    const response = await post(h.url, "/p/proj/command", {
      token: h.deviceToken,
    });
    expect(response.status).toBe(401);
    expect(
      ((await response.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_REVOKED");
    expect(h.calls).toHaveLength(0);
    expect(authorizeCalls).toBe(2);
  } finally {
    await h.close();
  }
}, 30_000);

test("per-project queues serialize one project while another proceeds", async () => {
  const events: string[] = [];
  let activeProj = 0;
  let maxProj = 0;
  const handler: ServeHandler = async (call) => {
    if (call.project === "proj") {
      activeProj += 1;
      maxProj = Math.max(maxProj, activeProj);
      events.push("proj:start");
      await Bun.sleep(40);
      events.push("proj:end");
      activeProj -= 1;
    } else {
      events.push("other:start");
      await Bun.sleep(5);
      events.push("other:end");
    }
    return { status: 200, body: { ok: true } };
  };
  const h = await harness({ handler });
  try {
    const first = post(h.url, "/p/proj/command", { token: h.deviceToken });
    await Bun.sleep(10);
    const second = post(h.url, "/p/proj/command", { token: h.deviceToken });
    const results = await Promise.all([first, second]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(maxProj).toBe(1);
    expect(events.filter((e) => e === "proj:start")).toHaveLength(2);
  } finally {
    await h.close();
  }
}, 30_000);

test("test-v3 routes need both the flag and the admin bearer", async () => {
  const off = await harness();
  try {
    const response = await post(off.url, "/p/proj/test-v3", {
      token: off.adminToken,
    });
    expect(response.status).toBe(404);
    expect(off.calls).toHaveLength(0);
  } finally {
    await off.close();
  }
  const on = await harness({ testV3: true });
  try {
    const missing = await post(on.url, "/p/proj/test-v3");
    expect(missing.status).toBe(401);
    const device = await post(on.url, "/p/proj/test-v3", {
      token: on.deviceToken,
    });
    expect(device.status).toBe(401);
    expect(
      ((await device.json()) as { error: { code: string } }).error.code,
    ).toBe("AUTH_INVALID");
    const admin = await post(on.url, "/p/proj/test-v3", {
      token: on.adminToken,
    });
    expect(admin.status).toBe(200);
    expect(on.calls[0]?.route).toBe("test-v3");
    expect(on.calls[0]?.auth.kind).toBe("admin");
  } finally {
    await on.close();
  }
}, 30_000);

test("unregistered projects refuse as not found without a handler call", async () => {
  const h = await harness();
  try {
    const response = await post(h.url, "/p/ghost/command", {
      token: h.deviceToken,
    });
    expect(response.status).toBe(404);
    expect(
      ((await response.json()) as { error: { code: string } }).error.code,
    ).toBe("NOT_FOUND");
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("shutdown checkpoints every open project database", async () => {
  const h = await harness();
  const response = await post(h.url, "/p/proj/command", {
    token: h.deviceToken,
  });
  expect(response.status).toBe(200);
  const db = h.opener.byPath.get("/data/proj.sqlite");
  expect(db).toBeDefined();
  await h.close();
  expect(
    db?.execLog.some((sql) => sql.includes("wal_checkpoint(TRUNCATE)")),
  ).toBeTrue();
  expect(
    db?.execLog.some((sql) => sql.includes("journal_mode=WAL")),
  ).toBeTrue();
}, 30_000);

test("malformed bearer headers on command and state are forbidden not required", async () => {
  const h = await harness();
  try {
    for (const path of ["/p/proj/command", "/p/proj/state/read"]) {
      for (const authorization of ["Bearer", "Basic x", "Bearer a b"]) {
        const response = await post(h.url, path, {
          headers: { authorization },
        });
        expect(response.status).toBe(403);
        expect(
          ((await response.json()) as { error: { code: string } }).error.code,
        ).toBe("AUTH_FORBIDDEN");
      }
    }
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("a failed serve close can be retried until registry close succeeds", async () => {
  let registryCloseCalls = 0;
  const h = await harness({
    closeRegistry: () => {
      registryCloseCalls += 1;
      if (registryCloseCalls === 1) throw new Error("registry close failed");
    },
  });
  const response = await post(h.url, "/p/proj/command", {
    token: h.deviceToken,
  });
  expect(response.status).toBe(200);
  let caught: unknown;
  try {
    await h.close();
  } catch (error) {
    caught = error;
  }
  expect((caught as Error).message).toBe("registry close failed");
  await h.close();
  expect(registryCloseCalls).toBe(2);
  const db = h.opener.byPath.get("/data/proj.sqlite");
  expect(
    db?.execLog.some((sql) => sql.includes("wal_checkpoint(TRUNCATE)")),
  ).toBeTrue();
}, 30_000);

test("shutdown waits for a request still opening its project before closing databases", async () => {
  const registry = new Registry(makeDatabase());
  const adminToken = registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  const opener = makeOpener();
  let releaseOpen: (() => void) | undefined;
  let signalOpened: (() => void) | undefined;
  const opened = new Promise<void>((resolveOpened) => {
    signalOpened = resolveOpened;
  });
  const gate = new Promise<void>((resolveGate) => {
    releaseOpen = resolveGate;
  });
  const gatingOpen = (path: string) => {
    signalOpened?.();
    return gate.then(() => opener.open(path));
  };
  const events: string[] = [];
  const projects = new ProjectStore(registry, "/data", gatingOpen, (db) => {
    events.push("db:close");
    (db as TestDatabase).close();
  });
  const handler: ServeHandler = () => {
    events.push("handler:end");
    return Promise.resolve({ status: 200, body: { ok: true } });
  };
  const server = createServeServer({
    registry,
    projects,
    handler,
    closeRegistry: () => undefined,
  });
  const { port } = await server.listen(0);
  const url = `http://127.0.0.1:${port}`;
  const pending = post(url, "/p/proj/status", { token: adminToken });
  await opened;
  const closing = server.close();
  releaseOpen?.();
  const response = await pending;
  expect(response.status).toBe(200);
  await closing;
  expect(events).toEqual(["handler:end", "db:close"]);
}, 30_000);

test("restore forwards the client manifest digest header and omits it when absent", async () => {
  const h = await harness();
  try {
    const pinned = await post(h.url, "/p/proj/restore", {
      token: h.adminToken,
      headers: { "x-forge-manifest-digest": "f".repeat(64) },
    });
    expect(pinned.status).toBe(200);
    const unpinned = await post(h.url, "/p/proj/restore", {
      token: h.adminToken,
    });
    expect(unpinned.status).toBe(200);
    expect(h.calls.map((call) => call.manifestDigest)).toEqual([
      "f".repeat(64),
      undefined,
    ]);
    expect("manifestDigest" in h.calls[1]!).toBe(false);
  } finally {
    await h.close();
  }
}, 30_000);
