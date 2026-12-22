import { Database } from "bun:sqlite";
import { expect, mock, setDefaultTimeout, test } from "bun:test";
import { createWorker } from "../../cloud/src/worker.ts";
import { Project } from "../../cloud/src/project.ts";
import { browserStorage } from "./browser-storage.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: crypto.timingSafeEqual.bind(crypto),
  });
setDefaultTimeout(15_000);
await mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { createDefaultWorker, createConfiguredWorker } = await import(
  "../../cloud/src/adapters/workers-oauth/compose.ts"
);

const ORIGIN = "https://w.example";
const DEVICE = `fct_${"0".repeat(16)}.${"a".repeat(43)}`;
const ADMIN = "fixture-admin";
const DEVICE_BEARER = { authorization: `Bearer ${DEVICE}` };
const ADMIN_BEARER = { authorization: `Bearer ${ADMIN}` };
const OPAQUE_BEARER = { authorization: "Bearer opaque-grant" };

function recorded() {
  const calls: string[] = [];
  const projects = {
    idFromName: (name: string) => {
      calls.push(`idFromName:${name}`);
      return name;
    },
    get: (id: unknown) => {
      calls.push(`get:${String(id)}`);
      return {
        fetch: () => Promise.resolve(Response.json({ ok: true })),
      };
    },
  };
  return { calls, projects };
}

function env(selector: string, projects: unknown) {
  return {
    ADMIN_TOKEN: ADMIN,
    CLERK_CLIENT_ID: "client",
    CLERK_ISSUER: "https://clerk.example",
    DEVICE_LOGIN_HMAC_KEY: Buffer.alloc(32, 7).toString("base64url"),
    FORGE_CLOUD_PROJECT: "alpha",
    FORGE_OWNER_SUBJECT: "user_owner",
    FORGE_V3_PROJECTS: selector,
    PROJECTS: projects,
  } as never;
}

interface Row {
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly unadmitted: number;
  readonly admitted: "forwards" | number;
}

const EDGE_ROWS: readonly Row[] = [
  { name: "command", method: "POST", path: "/p/<n>/command", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "state/read", method: "POST", path: "/p/<n>/state/read", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "state/commit", method: "POST", path: "/p/<n>/state/commit", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "device", method: "GET", path: "/p/<n>/device", unadmitted: 403, admitted: "forwards" },
  { name: "device post", method: "POST", path: "/p/<n>/device", unadmitted: 403, admitted: "forwards" },
  { name: "device/approve", method: "POST", path: "/p/<n>/device/approve", unadmitted: 403, admitted: "forwards" },
  { name: "device/deny", method: "POST", path: "/p/<n>/device/deny", unadmitted: 403, admitted: "forwards" },
  { name: "loginstart", method: "POST", path: "/p/<n>/loginstart", unadmitted: 403, admitted: "forwards" },
  { name: "loginpoll", method: "POST", path: "/p/<n>/loginpoll", unadmitted: 403, admitted: "forwards" },
  { name: "loginmint", method: "POST", path: "/p/<n>/loginmint", unadmitted: 403, admitted: "forwards" },
  { name: "sync", method: "POST", path: "/p/<n>/sync", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "sync get", method: "GET", path: "/p/<n>/sync", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "holder", method: "GET", path: "/p/<n>/holder?subject=x", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "claim", method: "POST", path: "/p/<n>/claim", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "renew", method: "POST", path: "/p/<n>/renew", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "release", method: "POST", path: "/p/<n>/release", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "promotion", method: "POST", path: "/p/<n>/promotion", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "promote", method: "POST", path: "/p/<n>/promote", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "resume", method: "POST", path: "/p/<n>/resume", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "status", method: "GET", path: "/p/<n>/status", headers: ADMIN_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "status open", method: "GET", path: "/p/<n>/status", unadmitted: 403, admitted: 401 },
  { name: "devices", method: "POST", path: "/p/<n>/devices", headers: ADMIN_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "revoke", method: "POST", path: "/p/<n>/revoke", headers: ADMIN_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "dump", method: "GET", path: "/p/<n>/dump", headers: ADMIN_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "export", method: "GET", path: "/p/<n>/export", headers: ADMIN_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "restore", method: "POST", path: "/p/<n>/restore", headers: ADMIN_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "restore/verify", method: "POST", path: "/p/<n>/restore/verify", headers: ADMIN_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "upgrade", method: "GET", path: "/p/<n>/upgrade", headers: ADMIN_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "provision", method: "POST", path: "/p/<n>/provision", headers: ADMIN_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "hold", method: "POST", path: "/p/<n>/hold", headers: ADMIN_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "invites admin", method: "POST", path: "/p/<n>/invites", headers: ADMIN_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "members admin", method: "POST", path: "/p/<n>/members", headers: ADMIN_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "invites/revoke admin", method: "POST", path: "/p/<n>/invites/revoke", headers: ADMIN_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "members/revoke admin", method: "POST", path: "/p/<n>/members/revoke", headers: ADMIN_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "invites", method: "POST", path: "/p/<n>/invites", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "members", method: "POST", path: "/p/<n>/members", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "invites/revoke", method: "POST", path: "/p/<n>/invites/revoke", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "members/revoke", method: "POST", path: "/p/<n>/members/revoke", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "portallist", method: "POST", path: "/p/<n>/portallist", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "portalrevoke", method: "POST", path: "/p/<n>/portalrevoke", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "unknown route", method: "POST", path: "/p/<n>/anything", headers: DEVICE_BEARER, unadmitted: 403, admitted: "forwards" },
  { name: "mcp", method: "POST", path: "/p/<n>/mcp", headers: DEVICE_BEARER, unadmitted: 404, admitted: 404 },
  { name: "oauth forward", method: "POST", path: "/p/<n>/session", headers: OPAQUE_BEARER, unadmitted: 403, admitted: 403 },
];

const BOOTSTRAP_ROWS: readonly Omit<Row, "unadmitted" | "admitted">[] = [
  { name: "bare device", method: "GET", path: "/device" },
  { name: "bare device post", method: "POST", path: "/device" },
  { name: "bare device/approve", method: "POST", path: "/device/approve" },
  { name: "bare device/deny", method: "POST", path: "/device/deny" },
  { name: "promote", method: "GET", path: "/promote-approval" },
  { name: "promote post", method: "POST", path: "/promote-approval" },
  { name: "promote/approve", method: "POST", path: "/promote-approval/approve" },
  { name: "promote/deny", method: "POST", path: "/promote-approval/deny" },
];

const BOOTSTRAP_CALLBACKS: readonly Omit<Row, "unadmitted" | "admitted">[] = [
  { name: "device callback", method: "GET", path: "/callback?state=forge-device.alpha.n0" },
  { name: "promote callback", method: "GET", path: "/callback?state=forge-promote.n0" },
];

const WEB_ROWS: readonly Omit<Row, "unadmitted" | "admitted">[] = [
  { name: "invite", method: "POST", path: "/invite" },
  { name: "login", method: "POST", path: "/login" },
  { name: "portal", method: "GET", path: "/portal" },
  { name: "portal/revoke", method: "POST", path: "/portal/revoke" },
  { name: "portal/revoke-all", method: "POST", path: "/portal/revoke-all" },
  { name: "logout", method: "POST", path: "/logout" },
  { name: "login callback", method: "GET", path: "/callback?state=forge-login.n0" },
  { name: "invite callback", method: "GET", path: "/callback?state=forge-invite.n0" },
];

const send = (
  worker: { fetch: (request: Request, env: never) => Promise<Response> },
  bindings: never,
  row: { method: string; path: string; headers?: Record<string, string> },
  project: string,
) =>
  worker.fetch(
    new Request(`${ORIGIN}${row.path.replace("<n>", project)}`, {
      method: row.method,
      headers: row.headers,
    }),
    bindings,
  );

test("no route forwards an unadmitted project name to a project object", async () => {
  const { calls, projects } = recorded();
  const worker = createWorker(undefined, undefined, false);
  const bindings = env("alpha,beta", projects);
  for (const row of EDGE_ROWS) {
    const response = await send(worker, bindings, row, "gamma");
    expect([row.name, response.status, calls]).toEqual([
      row.name,
      row.unadmitted,
      [],
    ]);
  }
});

test("every listed route still forwards an admitted project name to its object", async () => {
  for (const row of EDGE_ROWS) {
    const { calls, projects } = recorded();
    const bindings = env("alpha,beta", projects);
    const forwarded: string[] = [];
    const auth = {
      authorize: () =>
        Promise.resolve({
          principal: {
            kind: "person",
            identity: {
              issuer: "i",
              subject: "s",
              audience: "a",
              authenticatedAt: 1,
              expiresAt: 2,
            },
          },
          decision: { allowed: true },
        }),
      route: () => Promise.resolve(new Response(null, { status: 503 })),
    };
    const worker = createWorker(
      auth as never,
      (_request, project) => {
        forwarded.push(project);
        return Promise.resolve(Response.json({ ok: true }));
      },
      false,
    );
    const response = await send(worker, bindings, row, "beta");
    if (row.admitted === "forwards") {
      const target =
        row.name === "oauth forward" ? forwarded : calls;
      expect([row.name, target, response.status]).toEqual([
        row.name,
        ["beta"],
        200,
      ]);
    } else {
      expect([row.name, response.status, calls, forwarded]).toEqual([
        row.name,
        row.admitted,
        [],
        [],
      ]);
    }
  }
});

test("the bootstrap project pages refuse when the selector leaves it out", async () => {
  const { calls, projects } = recorded();
  const worker = createWorker(undefined, undefined, false);
  const bindings = env("beta", projects);
  for (const row of [...BOOTSTRAP_ROWS, ...BOOTSTRAP_CALLBACKS]) {
    const response = await send(worker, bindings, row, "alpha");
    expect([row.name, response.status, calls]).toEqual([row.name, 403, []]);
  }
});

test("the bootstrap project pages forward while it is admitted", async () => {
  const { calls, projects } = recorded();
  const worker = createWorker(undefined, undefined, false);
  const bindings = env("alpha,beta", projects);
  for (const row of [...BOOTSTRAP_ROWS, ...BOOTSTRAP_CALLBACKS]) {
    const response = await send(worker, bindings, row, "alpha");
    expect([row.name, response.status, calls]).toEqual([
      row.name,
      200,
      ["idFromName:alpha", "get:alpha"],
    ]);
    calls.length = 0;
  }
});

test("a device callback reaches the admitted project its state names, never an unlisted one", async () => {
  const { calls, projects } = recorded();
  const worker = createWorker(undefined, undefined, false);
  const bindings = env("beta", projects);
  const admitted = await worker.fetch(
    new Request(`${ORIGIN}/callback?state=forge-device.beta.n0`),
    bindings,
  );
  expect([admitted.status, calls]).toEqual([
    200,
    ["idFromName:beta", "get:beta"],
  ]);
  calls.length = 0;
  const unlisted = await worker.fetch(
    new Request(`${ORIGIN}/callback?state=forge-device.gamma.n0`),
    bindings,
  );
  expect([unlisted.status, calls]).toEqual([403, []]);
});

test("the composed web pages refuse when the selector leaves the bootstrap project out", async () => {
  const { calls, projects } = recorded();
  const worker = createDefaultWorker();
  const bindings = env("beta", projects);
  for (const row of WEB_ROWS) {
    const response = await send(worker, bindings, row, "alpha");
    expect([row.name, response.status, calls]).toEqual([row.name, 403, []]);
  }
});

test("the composed web pages forward while the bootstrap project is admitted", async () => {
  const { calls, projects } = recorded();
  const worker = createDefaultWorker();
  const bindings = env("alpha,beta", projects);
  for (const row of WEB_ROWS) {
    const response = await send(worker, bindings, row, "alpha");
    expect([row.name, response.status, calls]).toEqual([
      row.name,
      200,
      ["idFromName:alpha", "get:alpha"],
    ]);
    calls.length = 0;
  }
});

test("the report sign-in never resolves an unlisted project", async () => {
  const { calls, projects } = recorded();
  const bindings = {
    ...env("beta", projects),
    CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
    FORGE_API_RESOURCE: `${ORIGIN}/api`,
    CODE_REDEMPTION: projects,
    GRANT_STATE: projects,
  } as never;
  const worker = createConfiguredWorker(undefined, {
    fetch: () => Promise.resolve(new Response(null, { status: 502 })),
  });
  const response = await worker.fetch(
    new Request(`${ORIGIN}/app/sign-in?project=gamma`),
    bindings,
  );
  expect([response.status, calls]).toEqual([400, []]);
});

test("a project object refuses a device route derived for a name it does not own", async () => {
  const db = new Database(":memory:");
  const { storage } = browserStorage(db);
  try {
    const object = new Project(
      { storage, id: { toString: () => "id-beta" } },
      {
        FORGE_V3_PROJECTS: "beta",
        FORGE_CLOUD_PROJECT: "gamma",
        PROJECTS: { idFromName: (name: string) => `id-${name}` },
      },
      {},
    );
    const foreign = await object.fetch(
      new Request(`${ORIGIN}/callback?state=forge-device.gamma.zzz`),
    );
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toMatchObject({
      error: { message: "The requested project does not match this object" },
    });
    const own = await object.fetch(
      new Request(`${ORIGIN}/callback?state=forge-device.beta.zzz`),
    );
    expect(own.status).toBe(403);
    expect(await own.json()).toMatchObject({
      error: { message: "Login is not available for this project" },
    });
  } finally {
    db.close();
  }
});
