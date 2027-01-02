import { expect, spyOn, test } from "bun:test";
import {
  request as httpRequest,
  Server,
  type IncomingMessage,
} from "node:http";
import { connect as netConnect } from "node:net";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { ProjectStore } from "../../src/serve/project-store.ts";
import {
  ADMIN_ROUTES,
  DIRECTORY_ROUTES,
  LEASE_ROUTES,
} from "../../src/serve/router.ts";
import { Registry, sha256Hex } from "../../src/serve/registry.ts";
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
  replaceAdmin(token: string): void;
  readonly projects: ProjectStore;
  readonly url: string;
  readonly port: number;
  readonly adminToken: string;
  readonly deviceToken: string;
  readonly deviceId: string;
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
  opens?: string[];
  handler?: ServeHandler;
  tokens?: DeviceTokenIssuer;
  testV3?: boolean;
  closeRegistry?: () => Promise<void> | void;
  onBodyRead?: (route: string) => void;
  uploadCap?: number;
  uploadTimeoutMs?: number;
  refusalDiscardMaxBytes?: number;
  refusalDiscardTimeoutMs?: number;
  deviceRequests?: Parameters<typeof createServeServer>[0]["deviceRequests"];
}): Promise<Harness> {
  const registryDb = makeDatabase();
  const registry = new Registry(registryDb);
  const adminToken = registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  registry.register("other", "/data/other.sqlite", 1);
  const opener = makeOpener();
  const projects = new ProjectStore(registry, "/data", opener.open, (db) =>
    (db as TestDatabase).close(),
  );
  const open = projects.open.bind(projects);
  projects.open = (id) => {
    options?.opens?.push(id);
    return open(id);
  };
  const unused = (): never => {
    throw new Error("Unexpected sync operation");
  };
  const calls: ServeCall[] = [];
  const server = createServeServer({
    registry,
    projects,
    ...(options?.opens === undefined
      ? {}
      : {
          sync: {
            info: () => undefined,
            catchUp: unused,
            tokenState: unused,
            touch: unused,
            sweep: () => 0,
            rotateEpoch: unused,
            onPush: () => () => undefined,
            onRevoke: () => () => undefined,
          },
          sockets: { handleUpgrade: unused, close: () => Promise.resolve() },
        }),
    handler: options?.handler ?? echoHandler(calls),
    ...(options?.tokens === undefined ? {} : { tokens: options.tokens }),
    ...(options?.testV3 === undefined ? {} : { testV3: options.testV3 }),
    ...(options?.onBodyRead === undefined
      ? {}
      : { onBodyRead: options.onBodyRead }),
    ...(options?.uploadCap === undefined
      ? {}
      : { uploadCap: options.uploadCap }),
    ...(options?.uploadTimeoutMs === undefined
      ? {}
      : { uploadTimeoutMs: options.uploadTimeoutMs }),
    ...(options?.refusalDiscardMaxBytes === undefined
      ? {}
      : { refusalDiscardMaxBytes: options.refusalDiscardMaxBytes }),
    ...(options?.refusalDiscardTimeoutMs === undefined
      ? {}
      : { refusalDiscardTimeoutMs: options.refusalDiscardTimeoutMs }),
    ...(options?.deviceRequests === undefined
      ? {}
      : { deviceRequests: options.deviceRequests }),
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
    port,
    projects,
    adminToken,
    replaceAdmin(token) {
      registryDb.run("UPDATE serve_meta SET value=? WHERE key='admin_hash'", [
        sha256Hex(token),
      ]);
    },
    deviceToken: issued.token,
    deviceId: issued.id,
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

test("project routes check bearer credentials before opening the store", async () => {
  const opens: string[] = [];
  const h = await harness({ opens, testV3: true });
  const probe = (
    route: string,
    project: string,
    token?: string,
    authorization = token === undefined ? undefined : `Bearer ${token}`,
  ) =>
    new Promise<{
      status: number;
      body: string;
      headers: IncomingMessage["headers"];
    }>((resolve, reject) => {
      const upgrade = route === "sync";
      const request = httpRequest(
        h.url + "/p/" + project + "/" + route,
        {
          method: upgrade ? "GET" : "POST",
          headers: {
            ...(upgrade ? { connection: "upgrade", upgrade: "websocket" } : {}),
            ...(authorization === undefined ? {} : { authorization }),
          },
        },
        (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            body += chunk;
          });
          response.on("end", () => {
            const { date: _date, ...headers } = response.headers;
            resolve({ status: response.statusCode ?? 0, body, headers });
          });
        },
      );
      request.on("error", reject);
      request.end();
    });
  try {
    opens.length = 0;
    for (const header of ["Basic x", "Bearer"]) {
      for (const project of ["proj", "ghost"]) {
        for (const route of ["status", "members", "sync", "mcp"]) {
          const reply = await probe(route, project, undefined, header);
          const required = route === "status" || route === "members";
          expect(reply.status).toBe(required ? 401 : 403);
          expect(JSON.parse(reply.body)).toMatchObject({
            error: { code: required ? "AUTH_REQUIRED" : "AUTH_FORBIDDEN" },
          });
        }
      }
    }
    expect(opens).toEqual([]);
    const other = await localDeviceTokenIssuer.issue(
      (await h.projects.open("other")).db,
      "seal",
      { device: "other", session: "s2", ttlMs: 3_600_000 },
      Date.now(),
    );
    const unknown = `fct_${"0".repeat(16)}.${"A".repeat(43)}`;
    for (const route of [
      "command",
      "mcp",
      "state/read",
      "state/commit",
      "test-v3",
      ...ADMIN_ROUTES,
      ...DIRECTORY_ROUTES,
      ...LEASE_ROUTES,
    ]) {
      opens.length = 0;
      for (const token of [undefined, "junk", unknown, other.token]) {
        const existing = await probe(route, "proj", token);
        expect(await probe(route, "ghost", token)).toEqual(existing);
        const forbidden =
          token === "junk" &&
          !ADMIN_ROUTES.has(route) &&
          !DIRECTORY_ROUTES.has(route) &&
          route !== "test-v3";
        expect(existing.status).toBe(forbidden ? 403 : 401);
        const code =
          token === undefined
            ? "AUTH_REQUIRED"
            : forbidden
              ? "AUTH_FORBIDDEN"
              : "AUTH_INVALID";
        expect(JSON.parse(existing.body)).toMatchObject({
          error: { code },
          ...(route.startsWith("state/")
            ? { status: "FAIL", warnings: [] }
            : {}),
        });
        expect(existing.headers["cache-control"]).toBe("no-store");
        if (token === undefined || token === "junk") expect(opens).toEqual([]);
      }
      expect((await probe(route, "ghost", h.adminToken)).status).toBe(404);
      const token =
        ADMIN_ROUTES.has(route) || route === "test-v3"
          ? h.adminToken
          : h.deviceToken;
      expect((await probe(route, "proj", token)).status).toBe(
        route === "sync" ? 409 : 200,
      );
    }
  } finally {
    await h.close();
  }
}, 30_000);

for (const route of ["command", "mcp"]) {
  test(`an admin bearer on an existing ${route} route is forbidden`, async () => {
    const h = await harness();
    try {
      const response = await post(h.url, "/p/proj/" + route, {
        token: h.adminToken,
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: { code: "AUTH_FORBIDDEN" },
      });
      expect(h.calls).toHaveLength(0);
    } finally {
      await h.close();
    }
  }, 30_000);
}

for (const route of ["status", "members", "test-v3"]) {
  test(`${route} rejects a replaced admin bearer after reading the body`, async () => {
    const h = await harness({
      testV3: true,
      onBodyRead: () => h.replaceAdmin("replacement"),
    });
    try {
      const token = route === "status" ? h.deviceToken : h.adminToken;
      if (route === "status") h.replaceAdmin(token);
      const response = await post(h.url, "/p/proj/" + route, { token });
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({
        error: { code: "AUTH_INVALID", message: "An admin token is required" },
      });
      expect(h.calls).toHaveLength(0);
    } finally {
      await h.close();
    }
  }, 30_000);
}

test("members refuses a device bearer promoted to admin during upload", async () => {
  const h = await harness({
    onBodyRead: () => h.replaceAdmin(h.deviceToken),
  });
  try {
    const response = await post(h.url, "/p/proj/members", {
      token: h.deviceToken,
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: "AUTH_INVALID" },
    });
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

test("unregistered projects refuse admin requests as not found without a handler call", async () => {
  const h = await harness();
  try {
    const response = await post(h.url, "/p/ghost/command", {
      token: h.adminToken,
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

const deferred = () => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

for (const scenario of [
  "valid",
  "wrong",
  "revoked",
  "missing handle",
  "failed open",
  "busy",
  "wrong while busy",
] as const) {
  test(`read-only SQLITE_CANTOPEN during project authorization: ${scenario}`, async () => {
    const registryDb = makeDatabase();
    const registry = new Registry(registryDb);
    registry.init();
    registry.register("proj", "/data/proj.sqlite", 1);
    const seal = registry.sealFor("proj");
    const db = makeDatabase();
    const issue = (device: string) =>
      localDeviceTokenIssuer.issue(
        db,
        seal,
        { device, session: "s1", ttlMs: 3_600_000 },
        Date.now(),
      );
    const first = await issue("first");
    const second = await issue("second");
    if (scenario === "revoked")
      localDeviceTokenIssuer.revoke(db, seal, second.id, Date.now());
    const [id, secret] = second.token.split(".") as [string, string];
    const wrong =
      id + "." + (secret.startsWith("A") ? "B" : "A") + secret.slice(1);
    const busy = scenario === "busy" || scenario === "wrong while busy";
    const inspecting = deferred();
    const competing = deferred();
    const opening = deferred();
    const release = deferred();
    let inspections = 0;
    const projects = new ProjectStore(
      registry,
      "/data",
      async () => {
        opening.resolve();
        await release.promise;
        if (busy)
          throw new ForgeFailure({
            code: "UNAVAILABLE",
            message: "Project busy",
            retry: "safe",
          });
        if (scenario === "failed open") throw new Error("open failed");
        return db;
      },
      () => undefined,
      async () => {
        inspections += 1;
        if (scenario !== "missing handle") {
          if (inspections === 1) {
            inspecting.resolve();
            await competing.promise;
            return db;
          }
          competing.resolve();
          await opening.promise;
          if (busy && inspections > 2) {
            if (scenario === "busy") release.resolve();
            return db;
          }
        }
        throw Object.assign(new Error("cannot open"), {
          code: "SQLITE_CANTOPEN",
        });
      },
    );
    let lookups = 0;
    const opened = projects.opened.bind(projects);
    projects.opened = (project) => {
      lookups += 1;
      const pending = opened(project);
      if (pending !== undefined && !busy) release.resolve();
      return pending;
    };
    const calls: ServeCall[] = [];
    const server = createServeServer({
      registry,
      projects,
      handler: echoHandler(calls),
      closeRegistry: () => registryDb.close(),
    });
    const { port } = await server.listen(0);
    const command = (token: string) =>
      post("http://127.0.0.1:" + port, "/p/proj/command", { token });
    const log = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const initial =
        scenario === "missing handle" ? undefined : command(first.token);
      if (initial) await inspecting.promise;
      const response = await command(
        scenario === "wrong while busy" ||
          scenario === "wrong" ||
          scenario === "missing handle"
          ? wrong
          : second.token,
      );
      release.resolve();
      const original = await initial;
      if (scenario === "busy") {
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({
          error: {
            code: "UNAVAILABLE",
            retry: "safe",
            message: "Project busy",
          },
        });
        expect(calls).toHaveLength(0);
      } else if (scenario === "valid") {
        expect([original?.status, response.status]).toEqual([200, 200]);
        expect(JSON.stringify(log.mock.calls)).not.toContain(
          "serve.project_storage_failed",
        );
        expect(calls).toHaveLength(2);
      } else {
        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({
          error: {
            code: scenario === "revoked" ? "AUTH_REVOKED" : "AUTH_INVALID",
          },
        });
        if (scenario === "wrong while busy") {
          expect(original?.status).toBe(503);
          expect(calls).toHaveLength(0);
        }
        if (scenario === "wrong" || scenario === "revoked") {
          expect(original?.status).toBe(200);
          expect(calls.map((call) => call.auth)).toMatchObject([
            { device: "first" },
          ]);
        } else expect(calls).toHaveLength(0);
      }
      expect(lookups).toBe(scenario === "missing handle" ? 2 : 3);
    } finally {
      log.mockRestore();
      release.resolve();
      await server.close();
      db.close();
    }
  }, 30_000);
}

const openUpload = (
  port: number,
  path: string,
  token: string,
  payload: string,
): {
  readonly response: Promise<{ status: number; body: string }>;
  finish(): void;
} => {
  let finish = () => undefined;
  const response = new Promise<{ status: number; body: string }>(
    (resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(payload)),
            authorization: `Bearer ${token}`,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      req.write(payload.slice(0, 1));
      finish = () => {
        if (!req.writableEnded) req.end(payload.slice(1));
      };
    },
  );
  return { response, finish };
};

test("an unfinished device command upload does not block admin revoke and is refused once finished", async () => {
  const readStarted = deferred();
  let commandCalls = 0;
  const h = await harness({
    onBodyRead: (route) => {
      if (route === "command") readStarted.resolve();
    },
    handler: (call) => {
      if (call.route === "revoke") {
        const { id } = JSON.parse(call.body) as { id: string };
        localDeviceTokenIssuer.revoke(call.db, call.seal, id, call.now);
      } else if (call.route === "command") {
        commandCalls += 1;
      }
      return Promise.resolve({ status: 200, body: { ok: true } });
    },
  });
  try {
    const upload = openUpload(h.port, "/p/proj/command", h.deviceToken, "{}");
    try {
      await readStarted.promise;
      const revoke = await post(h.url, "/p/proj/revoke", {
        token: h.adminToken,
        body: JSON.stringify({ id: h.deviceId }),
      });
      expect(revoke.status).toBe(200);
    } finally {
      upload.finish();
    }
    const reply = await upload.response;
    expect(reply.status).toBe(401);
    expect(
      (JSON.parse(reply.body) as { error: { code: string } }).error.code,
    ).toBe("AUTH_REVOKED");
    expect(commandCalls).toBe(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("an unfinished admin restore does not block an admin revoke", async () => {
  const restoreReadStarted = deferred();
  const h = await harness({
    onBodyRead: (route) => {
      if (route === "restore") restoreReadStarted.resolve();
    },
  });
  try {
    const restore = openUpload(h.port, "/p/proj/restore", h.adminToken, "{}");
    try {
      await restoreReadStarted.promise;
      const revoke = await post(h.url, "/p/proj/revoke", {
        token: h.adminToken,
        body: "{}",
      });
      expect(revoke.status).toBe(200);
    } finally {
      restore.finish();
    }
    const restoreReply = await restore.response;
    expect(restoreReply.status).toBe(200);
  } finally {
    await h.close();
  }
}, 30_000);

test("two uploads with the same token are read one after the other", async () => {
  let commandReads = 0;
  let authCalls = 0;
  const firstReadStarted = deferred();
  const secondAuthorized = deferred();
  const tokens: DeviceTokenIssuer = {
    issue: (db, seal, input, now) =>
      localDeviceTokenIssuer.issue(db, seal, input, now),
    revoke: (db, seal, id, now) =>
      localDeviceTokenIssuer.revoke(db, seal, id, now),
    wellFormed: (presented) => localDeviceTokenIssuer.wellFormed(presented),
    async authorize(db, seal, presented, now) {
      const identity = await localDeviceTokenIssuer.authorize(
        db,
        seal,
        presented,
        now,
      );
      authCalls += 1;
      if (authCalls === 2) secondAuthorized.resolve();
      return identity;
    },
  };
  const h = await harness({
    tokens,
    onBodyRead: (route) => {
      if (route !== "command") return;
      commandReads += 1;
      if (commandReads === 1) firstReadStarted.resolve();
    },
  });
  try {
    const first = openUpload(h.port, "/p/proj/command", h.deviceToken, "{}");
    let second: Promise<Response> | undefined;
    try {
      await firstReadStarted.promise;
      second = post(h.url, "/p/proj/command", { token: h.deviceToken });
      await secondAuthorized.promise;
      const admin = await post(h.url, "/p/proj/status", {
        token: h.adminToken,
      });
      expect(admin.status).toBe(200);
      expect(commandReads).toBe(1);
    } finally {
      first.finish();
    }
    const [firstReply, secondReply] = await Promise.all([
      first.response,
      second,
    ]);
    expect(firstReply.status).toBe(200);
    expect(secondReply.status).toBe(200);
    expect(commandReads).toBe(2);
  } finally {
    await h.close();
  }
}, 30_000);

test("over-limit bodies keep their refusal codes and statuses outside the project queue", async () => {
  const h = await harness();
  try {
    const cases = [
      ["/p/proj/claim", h.deviceToken, 8193, 400, "INPUT_INVALID"],
      ["/p/proj/command", h.deviceToken, 512 * 1024 + 1, 400, "INPUT_INVALID"],
      [
        "/p/proj/restore",
        h.adminToken,
        2 * 1024 * 1024 + 1,
        413,
        "RESTORE_TOO_LARGE",
      ],
    ] as const;
    for (const [path, token, length, status, code] of cases) {
      const response = await post(h.url, path, {
        token,
        body: "x".repeat(length),
      });
      expect(response.status).toBe(status);
      expect(
        ((await response.json()) as { error: { code: string } }).error.code,
      ).toBe(code);
    }
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("a token at its unfinished upload limit is refused without blocking an admin", async () => {
  const readStarted = deferred();
  const h = await harness({
    uploadCap: 1,
    onBodyRead: (route) => {
      if (route === "command") readStarted.resolve();
    },
  });
  try {
    const first = openUpload(h.port, "/p/proj/command", h.deviceToken, "{}");
    try {
      await readStarted.promise;
      const refused = await post(h.url, "/p/proj/command", {
        token: h.deviceToken,
      });
      expect(refused.status).toBe(503);
      expect(await refused.json()).toMatchObject({
        error: { code: "UNAVAILABLE", retry: "safe" },
      });
      const admin = await post(h.url, "/p/proj/revoke", {
        token: h.adminToken,
      });
      expect(admin.status).toBe(200);
    } finally {
      first.finish();
    }
    expect((await first.response).status).toBe(200);
    const later = await post(h.url, "/p/proj/command", {
      token: h.deviceToken,
    });
    expect(later.status).toBe(200);
  } finally {
    await h.close();
  }
}, 30_000);

test("an upload that never finishes is refused, frees its token and does not hold up shutdown", async () => {
  const h = await harness({ uploadCap: 1, uploadTimeoutMs: 1000 });
  try {
    const stuck = openUpload(h.port, "/p/proj/command", h.deviceToken, "{}");
    try {
      const reply = await stuck.response;
      expect(reply.status).toBe(400);
      expect(JSON.parse(reply.body)).toMatchObject({
        error: { code: "INPUT_INVALID" },
      });
      expect(h.calls).toHaveLength(0);
      const later = await post(h.url, "/p/proj/command", {
        token: h.deviceToken,
      });
      expect(later.status).toBe(200);
      await h.close();
    } finally {
      stuck.finish();
    }
  } finally {
    await h.close();
  }
}, 30_000);

test("uploads waiting behind an unfinished one share its time limit instead of adding to it", async () => {
  const timeoutMs = 1_500;
  const h = await harness({ uploadCap: 3, uploadTimeoutMs: timeoutMs });
  const stuck: ReturnType<typeof openUpload>[] = [];
  try {
    const started = performance.now();
    for (let index = 0; index < 3; index += 1)
      stuck.push(openUpload(h.port, "/p/proj/command", h.deviceToken, "{}"));
    const replies = await Promise.all(stuck.map(({ response }) => response));
    expect(performance.now() - started).toBeLessThan(timeoutMs * 2.5);
    expect(replies.map(({ status }) => status)).toEqual([400, 400, 400]);
    expect(h.calls).toHaveLength(0);
    const later = await post(h.url, "/p/proj/command", {
      token: h.deviceToken,
    });
    expect(later.status).toBe(200);
  } finally {
    for (const upload of stuck) upload.finish();
    await h.close();
  }
}, 30_000);

const hasCompleteHttpReply = (raw: string): boolean => {
  const split = raw.indexOf("\r\n\r\n");
  if (split < 0) return false;
  const match = /^content-length:\s*(\d+)\s*$/im.exec(raw.slice(0, split));
  if (match === null) return false;
  const length = Number(match[1]);
  return Buffer.byteLength(raw.slice(split + 4)) >= length;
};

const sendRefusedUpload = (
  port: number,
  path: string,
  token: string,
  totalLength: number,
  chunkSize: number,
  extraChunks: number,
): Promise<{ raw: string; error?: Error }> =>
  new Promise((resolve) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    const received: Buffer[] = [];
    let settled = false;
    let socketError: Error | undefined;
    const done = () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      const raw = Buffer.concat(received).toString("utf8");
      resolve(
        socketError === undefined ? { raw } : { raw, error: socketError },
      );
    };
    socket.pause();
    socket.on("data", (chunk: Buffer) => {
      received.push(chunk);
      if (hasCompleteHttpReply(Buffer.concat(received).toString("utf8"))) {
        done();
      }
    });
    socket.on("error", (error: Error) => {
      socketError = error;
      done();
    });
    socket.on("end", done);
    socket.on("close", done);
    socket.once("connect", () => {
      void (async () => {
        const head =
          `POST ${path} HTTP/1.1\r\n` +
          `host: 127.0.0.1:${port}\r\n` +
          `authorization: Bearer ${token}\r\n` +
          "content-type: application/json\r\n" +
          `content-length: ${totalLength}\r\n` +
          "\r\n";
        const chunk = Buffer.alloc(chunkSize, 0x78);
        socket.write(head);
        socket.write(chunk);
        for (let i = 0; i < extraChunks; i += 1) {
          await Bun.sleep(20);
          if (settled || socket.destroyed) break;
          socket.write(chunk);
        }
        if (!settled && !socket.destroyed) socket.resume();
      })();
    });
  });

const chunkFrame = (payload: Buffer): Buffer =>
  Buffer.concat([
    Buffer.from(`${payload.byteLength.toString(16)}\r\n`, "ascii"),
    payload,
    Buffer.from("\r\n", "ascii"),
  ]);

const writeFrame = (
  socket: ReturnType<typeof netConnect>,
  frame: Buffer,
): Promise<void> =>
  new Promise((resolve) => {
    if (socket.destroyed || socket.write(frame)) {
      resolve();
      return;
    }
    const finish = () => {
      socket.off("drain", finish);
      socket.off("close", finish);
      socket.off("error", finish);
      resolve();
    };
    socket.once("drain", finish);
    socket.once("close", finish);
    socket.once("error", finish);
  });

const sendRefusedChunkedUpload = (
  port: number,
  path: string,
  token: string,
  chunkSize: number,
  initialChunks: number,
  extraChunks: number,
): Promise<{ raw: string; error?: Error }> =>
  new Promise((resolve) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    const received: Buffer[] = [];
    let settled = false;
    let socketError: Error | undefined;
    const done = () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      const raw = Buffer.concat(received).toString("utf8");
      resolve(
        socketError === undefined ? { raw } : { raw, error: socketError },
      );
    };
    socket.pause();
    socket.on("data", (chunk: Buffer) => {
      received.push(chunk);
      if (hasCompleteHttpReply(Buffer.concat(received).toString("utf8"))) {
        done();
      }
    });
    socket.on("error", (error: Error) => {
      socketError = error;
      done();
    });
    socket.on("end", done);
    socket.on("close", done);
    socket.once("connect", () => {
      void (async () => {
        const head =
          `POST ${path} HTTP/1.1\r\n` +
          `host: 127.0.0.1:${port}\r\n` +
          `authorization: Bearer ${token}\r\n` +
          "content-type: application/json\r\n" +
          "transfer-encoding: chunked\r\n" +
          "\r\n";
        const frame = chunkFrame(Buffer.alloc(chunkSize, 0x78));
        socket.write(head);
        for (let i = 0; i < initialChunks; i += 1) {
          if (settled || socket.destroyed) return;
          await writeFrame(socket, frame);
        }
        for (let i = 0; i < extraChunks; i += 1) {
          await Bun.sleep(20);
          if (settled || socket.destroyed) break;
          socket.write(frame);
        }
        if (!settled && !socket.destroyed) socket.resume();
      })();
    });
  });

const parseHttpReply = (raw: string): { status: number; body: string } => {
  const split = raw.indexOf("\r\n\r\n");
  if (split < 0) return { status: 0, body: "" };
  const statusLine = raw.slice(0, raw.indexOf("\r\n"));
  const status = Number(statusLine.split(" ")[1]);
  return { status, body: raw.slice(split + 4) };
};

test("an oversized upload whose client keeps sending still receives 413 RESTORE_TOO_LARGE", async () => {
  const h = await harness();
  try {
    const result = await sendRefusedUpload(
      h.port,
      "/p/proj/restore",
      h.adminToken,
      2 * 1024 * 1024 + 1,
      64 * 1024,
      4,
    );
    if (result.error !== undefined) throw result.error;
    const reply = parseHttpReply(result.raw);
    expect(reply.status).toBe(413);
    expect(JSON.parse(reply.body)).toMatchObject({
      error: { code: "RESTORE_TOO_LARGE" },
    });
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("an oversized chunked upload whose client keeps sending still receives 413 RESTORE_TOO_LARGE", async () => {
  const h = await harness();
  try {
    const result = await sendRefusedChunkedUpload(
      h.port,
      "/p/proj/restore",
      h.adminToken,
      64 * 1024,
      33,
      4,
    );
    if (result.error !== undefined) throw result.error;
    const reply = parseHttpReply(result.raw);
    expect(reply.status).toBe(413);
    expect(JSON.parse(reply.body)).toMatchObject({
      error: { code: "RESTORE_TOO_LARGE" },
    });
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("a refused chunked upload that sends endlessly is cut off at the byte limit", async () => {
  const h = await harness({
    refusalDiscardMaxBytes: 64 * 1024,
    refusalDiscardTimeoutMs: 30_000,
  });
  try {
    const started = performance.now();
    const result = await new Promise<{
      raw: string;
      bytesSent: number;
      closed: boolean;
    }>((resolve) => {
      const socket = netConnect({ host: "127.0.0.1", port: h.port });
      const received: Buffer[] = [];
      let bytesSent = 0;
      let settled = false;
      let pumping = false;
      const fillFrame = chunkFrame(Buffer.alloc(64 * 1024, 0x78));
      const triggerFrame = chunkFrame(Buffer.alloc(1024, 0x78));
      const done = () => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve({
          raw: Buffer.concat(received).toString("utf8"),
          bytesSent,
          closed: true,
        });
      };
      const pump = () => {
        while (!settled && !socket.destroyed && bytesSent < 64 * 1024 * 1024) {
          const ok = socket.write(fillFrame);
          bytesSent += fillFrame.byteLength;
          if (!ok) {
            socket.once("drain", pump);
            return;
          }
        }
      };
      socket.on("data", (data: Buffer) => {
        received.push(data);
        if (
          !pumping &&
          hasCompleteHttpReply(Buffer.concat(received).toString("utf8"))
        ) {
          pumping = true;
          pump();
        }
      });
      socket.on("error", done);
      socket.on("end", done);
      socket.on("close", done);
      socket.once("connect", () => {
        void (async () => {
          const head =
            "POST /p/proj/restore HTTP/1.1\r\n" +
            `host: 127.0.0.1:${h.port}\r\n` +
            `authorization: Bearer ${h.adminToken}\r\n` +
            "content-type: application/json\r\n" +
            "transfer-encoding: chunked\r\n" +
            "\r\n";
          socket.write(head);
          for (let i = 0; i < 32; i += 1) {
            if (settled || socket.destroyed) return;
            await writeFrame(socket, fillFrame);
          }
          if (!settled && !socket.destroyed) {
            await writeFrame(socket, triggerFrame);
          }
        })();
      });
    });
    expect(result.closed).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(result.bytesSent).toBeGreaterThan(0);
    expect(result.bytesSent).toBeLessThan(16 * 1024 * 1024);
    const reply = parseHttpReply(result.raw);
    expect(reply.status).toBe(413);
    expect(JSON.parse(reply.body)).toMatchObject({
      error: { code: "RESTORE_TOO_LARGE" },
    });
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("a refused chunked upload that goes quiet is cut off at the time limit", async () => {
  const timeoutMs = 200;
  const h = await harness({
    refusalDiscardMaxBytes: 4 * 1024 * 1024,
    refusalDiscardTimeoutMs: timeoutMs,
  });
  try {
    const started = performance.now();
    const result = await new Promise<{ raw: string; closed: boolean }>(
      (resolve) => {
        const socket = netConnect({ host: "127.0.0.1", port: h.port });
        const received: Buffer[] = [];
        let settled = false;
        const fillFrame = chunkFrame(Buffer.alloc(64 * 1024, 0x78));
        const triggerFrame = chunkFrame(Buffer.alloc(1024, 0x78));
        const done = () => {
          if (settled) return;
          settled = true;
          socket.destroy();
          resolve({
            raw: Buffer.concat(received).toString("utf8"),
            closed: true,
          });
        };
        socket.on("data", (data: Buffer) => {
          received.push(data);
        });
        socket.on("error", done);
        socket.on("end", done);
        socket.on("close", done);
        socket.once("connect", () => {
          void (async () => {
            const head =
              "POST /p/proj/restore HTTP/1.1\r\n" +
              `host: 127.0.0.1:${h.port}\r\n` +
              `authorization: Bearer ${h.adminToken}\r\n` +
              "content-type: application/json\r\n" +
              "transfer-encoding: chunked\r\n" +
              "\r\n";
            socket.write(head);
            for (let i = 0; i < 32; i += 1) {
              if (settled || socket.destroyed) return;
              await writeFrame(socket, fillFrame);
            }
            if (!settled && !socket.destroyed) {
              await writeFrame(socket, triggerFrame);
            }
          })();
        });
      },
    );
    expect(result.closed).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
    const reply = parseHttpReply(result.raw);
    expect(reply.status).toBe(413);
    expect(JSON.parse(reply.body)).toMatchObject({
      error: { code: "RESTORE_TOO_LARGE" },
    });
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("a refused upload that sends endlessly is cut off at the byte limit", async () => {
  const h = await harness({
    refusalDiscardMaxBytes: 64 * 1024,
    refusalDiscardTimeoutMs: 30_000,
  });
  try {
    const started = performance.now();
    const result = await new Promise<{
      raw: string;
      bytesSent: number;
      closed: boolean;
    }>((resolve) => {
      const socket = netConnect({ host: "127.0.0.1", port: h.port });
      const received: Buffer[] = [];
      let bytesSent = 0;
      let settled = false;
      let pumping = false;
      const chunk = Buffer.alloc(64 * 1024, 0x78);
      const done = () => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve({
          raw: Buffer.concat(received).toString("utf8"),
          bytesSent,
          closed: true,
        });
      };
      const pump = () => {
        while (!settled && !socket.destroyed && bytesSent < 64 * 1024 * 1024) {
          const ok = socket.write(chunk);
          bytesSent += chunk.byteLength;
          if (!ok) {
            socket.once("drain", pump);
            return;
          }
        }
      };
      socket.on("data", (data: Buffer) => {
        received.push(data);
        if (
          !pumping &&
          hasCompleteHttpReply(Buffer.concat(received).toString("utf8"))
        ) {
          pumping = true;
          pump();
        }
      });
      socket.on("error", done);
      socket.on("end", done);
      socket.on("close", done);
      socket.once("connect", () => {
        const head =
          "POST /p/proj/restore HTTP/1.1\r\n" +
          `host: 127.0.0.1:${h.port}\r\n` +
          `authorization: Bearer ${h.adminToken}\r\n` +
          "content-type: application/json\r\n" +
          `content-length: ${100 * 1024 * 1024}\r\n` +
          "\r\n";
        socket.write(head);
      });
    });
    expect(result.closed).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(result.bytesSent).toBeLessThan(16 * 1024 * 1024);
    const reply = parseHttpReply(result.raw);
    expect(reply.status).toBe(413);
    expect(JSON.parse(reply.body)).toMatchObject({
      error: { code: "RESTORE_TOO_LARGE" },
    });
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("a refused upload that stalls is cut off at the time limit", async () => {
  const timeoutMs = 200;
  const h = await harness({
    refusalDiscardMaxBytes: 4 * 1024 * 1024,
    refusalDiscardTimeoutMs: timeoutMs,
  });
  try {
    const started = performance.now();
    const result = await new Promise<{ raw: string; closed: boolean }>(
      (resolve) => {
        const socket = netConnect({ host: "127.0.0.1", port: h.port });
        const received: Buffer[] = [];
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          socket.destroy();
          resolve({
            raw: Buffer.concat(received).toString("utf8"),
            closed: true,
          });
        };
        socket.on("data", (data: Buffer) => {
          received.push(data);
        });
        socket.on("error", done);
        socket.on("end", done);
        socket.on("close", done);
        socket.once("connect", () => {
          const head =
            "POST /p/proj/restore HTTP/1.1\r\n" +
            `host: 127.0.0.1:${h.port}\r\n` +
            `authorization: Bearer ${h.adminToken}\r\n` +
            "content-type: application/json\r\n" +
            `content-length: ${2 * 1024 * 1024 + 1}\r\n` +
            "\r\n";
          socket.write(head);
          socket.write(Buffer.alloc(1024, 0x78));
        });
      },
    );
    expect(result.closed).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
    const reply = parseHttpReply(result.raw);
    expect(reply.status).toBe(413);
    expect(JSON.parse(reply.body)).toMatchObject({
      error: { code: "RESTORE_TOO_LARGE" },
    });
    expect(h.calls).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 30_000);

test("shutdown finishes while a refused upload is still sending", async () => {
  const h = await harness({
    refusalDiscardMaxBytes: 100 * 1024 * 1024,
    refusalDiscardTimeoutMs: 30_000,
  });
  const gotReply = deferred();
  const socketClosed = deferred();
  const received: Buffer[] = [];
  const socket = netConnect({ host: "127.0.0.1", port: h.port });
  let timer: ReturnType<typeof setInterval> | undefined;
  const stopSending = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  socket.on("data", (data: Buffer) => {
    received.push(data);
    if (hasCompleteHttpReply(Buffer.concat(received).toString("utf8"))) {
      gotReply.resolve();
    }
  });
  socket.on("error", () => {
    stopSending();
    socketClosed.resolve();
  });
  socket.on("end", () => {
    stopSending();
    socketClosed.resolve();
  });
  socket.on("close", () => {
    stopSending();
    socketClosed.resolve();
  });
  socket.once("connect", () => {
    const chunk = Buffer.alloc(16 * 1024, 0x78);
    const head =
      "POST /p/proj/restore HTTP/1.1\r\n" +
      `host: 127.0.0.1:${h.port}\r\n` +
      `authorization: Bearer ${h.adminToken}\r\n` +
      "content-type: application/json\r\n" +
      `content-length: ${100 * 1024 * 1024}\r\n` +
      "\r\n";
    socket.write(head);
    socket.write(chunk);
    timer = setInterval(() => {
      if (!socket.destroyed) socket.write(chunk);
    }, 10);
  });
  try {
    await gotReply.promise;
    const reply = parseHttpReply(Buffer.concat(received).toString("utf8"));
    expect(reply.status).toBe(413);
    expect(JSON.parse(reply.body)).toMatchObject({
      error: { code: "RESTORE_TOO_LARGE" },
    });
    const started = performance.now();
    await h.close();
    expect(performance.now() - started).toBeLessThan(5_000);
    await socketClosed.promise;
  } finally {
    stopSending();
    socket.destroy();
    await h.close();
  }
}, 30_000);

const captureRequests = (onClose: () => void = () => undefined) => {
  const requests: IncomingMessage[] = [];
  const inherited = Reflect.get(Server.prototype, "emit") as (
    ...args: unknown[]
  ) => boolean;
  const replaceEmit = (emit: typeof inherited) =>
    Reflect.set(Server.prototype, "emit", emit);
  replaceEmit(function (this: Server, ...args: unknown[]) {
    if (args[0] === "request") {
      const request = args[1] as IncomingMessage;
      requests.push(request);
      request.once("close", onClose);
    }
    return Reflect.apply(inherited, this, args);
  });
  return {
    emitAborted: () => {
      expect(requests).toHaveLength(1);
      requests[0]!.emit("error", new Error("aborted"));
    },
    restore: () => replaceEmit(inherited),
  };
};

const openRefusedUpload = async (h: Harness) => {
  const socket = netConnect({ host: "127.0.0.1", port: h.port });
  const replied = deferred();
  let raw = "";
  socket.on("data", (data: Buffer) => {
    raw += data.toString("utf8");
    if (hasCompleteHttpReply(raw)) replied.resolve();
  });
  socket.on("error", () => undefined);
  socket.write(
    "POST /p/proj/restore HTTP/1.1\r\n" +
      `host: 127.0.0.1:${h.port}\r\n` +
      `authorization: Bearer ${h.adminToken}\r\n` +
      "content-type: application/json\r\n" +
      `content-length: ${100 * 1024 * 1024}\r\n` +
      "\r\n",
  );
  await replied.promise;
  const reply = parseHttpReply(raw);
  expect(reply.status).toBe(413);
  expect(JSON.parse(reply.body)).toMatchObject({
    error: { code: "RESTORE_TOO_LARGE" },
  });
  return socket;
};

test("a request error before the refusal is written does not escape or change the refusal", async () => {
  const captured = captureRequests();
  const escaped: unknown[] = [];
  const h = await harness({
    onBodyRead: () => {
      try {
        captured.emitAborted();
      } catch (error) {
        escaped.push(error);
      }
    },
  });
  let socket: Awaited<ReturnType<typeof openRefusedUpload>> | undefined;
  try {
    socket = await openRefusedUpload(h);
    if (escaped.length > 0) throw escaped[0];
  } finally {
    captured.restore();
    socket?.destroy();
    await h.close();
  }
}, 30_000);

test("a request error after a finished reply does not escape", async () => {
  const captured = captureRequests();
  const h = await harness();
  try {
    const response = await fetch(`${h.url}/healthz`);
    expect(await response.json()).toEqual({ ok: true });
    captured.emitAborted();
  } finally {
    captured.restore();
    await h.close();
  }
}, 30_000);

for (const [ending, limits, end] of [
  [
    "the client disconnects",
    { refusalDiscardTimeoutMs: 30_000 },
    (socket) => socket.resetAndDestroy(),
  ],
  [
    "the byte limit cuts the client off",
    { refusalDiscardMaxBytes: 1024, refusalDiscardTimeoutMs: 30_000 },
    (socket) => socket.write(Buffer.alloc(64 * 1024, 0x78)),
  ],
  [
    "the time limit cuts the client off",
    { refusalDiscardTimeoutMs: 200 },
    () => undefined,
  ],
  [
    "shutdown ends the discard",
    { refusalDiscardTimeoutMs: 30_000 },
    (_socket, h) => h.close(),
  ],
] as const satisfies readonly (readonly [
  string,
  Parameters<typeof harness>[0],
  (socket: ReturnType<typeof netConnect>, h: Harness) => unknown,
])[]) {
  test(`a request error does not escape after a refusal when ${ending}`, async () => {
    const closed = deferred();
    const captured = captureRequests(closed.resolve);
    const h = await harness(limits);
    let socket: Awaited<ReturnType<typeof openRefusedUpload>> | undefined;
    try {
      socket = await openRefusedUpload(h);
      await end(socket, h);
      await closed.promise;
      captured.emitAborted();
    } finally {
      captured.restore();
      socket?.destroy();
      await h.close();
    }
  }, 30_000);
}

test("device pairing limits each remote address so another address can still pair", async () => {
  const peers = [
    "10.0.0.1",
    "::ffff:10.0.0.1",
    "10.0.0.1",
    "10.0.0.2",
    "10.0.0.1",
  ];
  const entered = peers.map(() => deferred());
  let seen = 0;
  const inherited = Reflect.get(Server.prototype, "emit") as (
    ...args: unknown[]
  ) => boolean;
  Reflect.set(
    Server.prototype,
    "emit",
    function (this: Server, ...args: unknown[]) {
      if (args[0] === "request" && seen < peers.length) {
        const index = seen++;
        const req = args[1] as IncomingMessage;
        Object.defineProperty(req.socket, "remoteAddress", {
          configurable: true,
          get: () => peers[index],
        });
        const result = Reflect.apply(inherited, this, args);
        entered[index]!.resolve();
        return result;
      }
      return Reflect.apply(inherited, this, args);
    },
  );
  const h = await harness({
    uploadCap: 4,
    deviceRequests: {
      project: "proj",
      isPrivateOriginHost: () => true,
      handle: () =>
        Promise.resolve({ id: "req-1", expiresAt: 1, fingerprint: "fp" }),
    },
  });
  const sendDevice = (payload: string, hold: boolean) => {
    let finish = () => undefined;
    const response = new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: h.port,
            path: "/device/request",
            method: "POST",
            agent: false,
            headers: {
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(payload)),
              connection: "close",
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          },
        );
        req.on("error", reject);
        if (hold) {
          req.write(payload.slice(0, 1));
          finish = () => {
            if (!req.writableEnded) req.end(payload.slice(1));
          };
        } else {
          req.end(payload);
        }
      },
    );
    return { response, finish };
  };
  const first = sendDevice("{}", true);
  const second = sendDevice("{}", true);
  try {
    await entered[0]!.promise;
    await entered[1]!.promise;
    const refused = await sendDevice("{}", false).response;
    expect(refused.status).toBe(404);
    const other = await sendDevice("{}", false).response;
    expect(other.status).toBe(200);
    expect(JSON.parse(other.body)).toEqual({
      id: "req-1",
      expiresAt: 1,
      fingerprint: "fp",
    });
    first.finish();
    second.finish();
    expect((await first.response).status).toBe(200);
    expect((await second.response).status).toBe(200);
    const after = await sendDevice("{}", false).response;
    expect(after.status).toBe(200);
    expect(JSON.parse(after.body)).toEqual({
      id: "req-1",
      expiresAt: 1,
      fingerprint: "fp",
    });
  } finally {
    first.finish();
    second.finish();
    Reflect.set(Server.prototype, "emit", inherited);
    await h.close();
  }
}, 30_000);
