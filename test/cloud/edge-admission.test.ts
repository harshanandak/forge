import { expect, mock, setDefaultTimeout, test } from "bun:test";
import { createWorker } from "../../cloud/src/worker.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: crypto.timingSafeEqual.bind(crypto),
  });
setDefaultTimeout(15_000);
await mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { createDefaultWorker, createConfiguredWorker } =
  await import("../../cloud/src/adapters/workers-oauth/compose.ts");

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

function env(selector: string, projects: unknown): Record<string, unknown> {
  return {
    ADMIN_TOKEN: ADMIN,
    CLERK_CLIENT_ID: "client",
    CLERK_ISSUER: "https://clerk.example",
    DEVICE_LOGIN_HMAC_KEY: Buffer.alloc(32, 7).toString("base64url"),
    FORGE_CLOUD_PROJECT: "alpha",
    FORGE_OWNER_SUBJECT: "user_owner",
    FORGE_V3_PROJECTS: selector,
    PROJECTS: projects,
  };
}

interface Row {
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly unadmitted: "forwards" | number;
  readonly admitted: "forwards" | number;
}

const EDGE_ROWS: readonly Row[] = [
  {
    name: "command",
    method: "POST",
    path: "/p/<n>/command",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "state/read",
    method: "POST",
    path: "/p/<n>/state/read",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "state/commit",
    method: "POST",
    path: "/p/<n>/state/commit",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "device",
    method: "GET",
    path: "/p/<n>/device",
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "device post",
    method: "POST",
    path: "/p/<n>/device",
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "device/approve",
    method: "POST",
    path: "/p/<n>/device/approve",
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "device/deny",
    method: "POST",
    path: "/p/<n>/device/deny",
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "loginstart",
    method: "POST",
    path: "/p/<n>/loginstart",
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "loginpoll",
    method: "POST",
    path: "/p/<n>/loginpoll",
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "loginmint",
    method: "POST",
    path: "/p/<n>/loginmint",
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "sync",
    method: "POST",
    path: "/p/<n>/sync",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "sync get",
    method: "GET",
    path: "/p/<n>/sync",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "holder",
    method: "GET",
    path: "/p/<n>/holder?subject=x",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "claim",
    method: "POST",
    path: "/p/<n>/claim",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "renew",
    method: "POST",
    path: "/p/<n>/renew",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "release",
    method: "POST",
    path: "/p/<n>/release",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "promotion",
    method: "POST",
    path: "/p/<n>/promotion",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "promote",
    method: "POST",
    path: "/p/<n>/promote",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "resume",
    method: "POST",
    path: "/p/<n>/resume",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "status",
    method: "GET",
    path: "/p/<n>/status",
    headers: ADMIN_BEARER,
    unadmitted: "forwards",
    admitted: "forwards",
  },
  {
    name: "status open",
    method: "GET",
    path: "/p/<n>/status",
    unadmitted: 401,
    admitted: 401,
  },
  {
    name: "devices",
    method: "POST",
    path: "/p/<n>/devices",
    headers: ADMIN_BEARER,
    unadmitted: "forwards",
    admitted: "forwards",
  },
  {
    name: "revoke",
    method: "POST",
    path: "/p/<n>/revoke",
    headers: ADMIN_BEARER,
    unadmitted: "forwards",
    admitted: "forwards",
  },
  {
    name: "dump",
    method: "GET",
    path: "/p/<n>/dump",
    headers: ADMIN_BEARER,
    unadmitted: "forwards",
    admitted: "forwards",
  },
  {
    name: "export",
    method: "GET",
    path: "/p/<n>/export",
    headers: ADMIN_BEARER,
    unadmitted: "forwards",
    admitted: "forwards",
  },
  {
    name: "restore",
    method: "POST",
    path: "/p/<n>/restore",
    headers: ADMIN_BEARER,
    unadmitted: "forwards",
    admitted: "forwards",
  },
  {
    name: "restore/verify",
    method: "POST",
    path: "/p/<n>/restore/verify",
    headers: ADMIN_BEARER,
    unadmitted: "forwards",
    admitted: "forwards",
  },
  {
    name: "upgrade",
    method: "GET",
    path: "/p/<n>/upgrade",
    headers: ADMIN_BEARER,
    unadmitted: "forwards",
    admitted: "forwards",
  },
  {
    name: "provision",
    method: "POST",
    path: "/p/<n>/provision",
    headers: ADMIN_BEARER,
    unadmitted: "forwards",
    admitted: "forwards",
  },
  {
    name: "hold",
    method: "POST",
    path: "/p/<n>/hold",
    headers: ADMIN_BEARER,
    unadmitted: "forwards",
    admitted: "forwards",
  },
  {
    name: "invites admin",
    method: "POST",
    path: "/p/<n>/invites",
    headers: ADMIN_BEARER,
    unadmitted: "forwards",
    admitted: "forwards",
  },
  {
    name: "members admin",
    method: "POST",
    path: "/p/<n>/members",
    headers: ADMIN_BEARER,
    unadmitted: "forwards",
    admitted: "forwards",
  },
  {
    name: "invites/revoke admin",
    method: "POST",
    path: "/p/<n>/invites/revoke",
    headers: ADMIN_BEARER,
    unadmitted: "forwards",
    admitted: "forwards",
  },
  {
    name: "members/revoke admin",
    method: "POST",
    path: "/p/<n>/members/revoke",
    headers: ADMIN_BEARER,
    unadmitted: "forwards",
    admitted: "forwards",
  },
  {
    name: "invites",
    method: "POST",
    path: "/p/<n>/invites",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "members",
    method: "POST",
    path: "/p/<n>/members",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "invites/revoke",
    method: "POST",
    path: "/p/<n>/invites/revoke",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "members/revoke",
    method: "POST",
    path: "/p/<n>/members/revoke",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "portallist",
    method: "POST",
    path: "/p/<n>/portallist",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "portalrevoke",
    method: "POST",
    path: "/p/<n>/portalrevoke",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "unknown route",
    method: "POST",
    path: "/p/<n>/anything",
    headers: DEVICE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
  {
    name: "mcp",
    method: "POST",
    path: "/p/<n>/mcp",
    headers: DEVICE_BEARER,
    unadmitted: 404,
    admitted: 404,
  },
  {
    name: "oauth forward",
    method: "POST",
    path: "/p/<n>/session",
    headers: OPAQUE_BEARER,
    unadmitted: 403,
    admitted: "forwards",
  },
];

const BOOTSTRAP_ROWS: readonly Omit<Row, "unadmitted" | "admitted">[] = [
  { name: "bare device", method: "GET", path: "/device" },
  { name: "bare device post", method: "POST", path: "/device" },
  { name: "bare device/approve", method: "POST", path: "/device/approve" },
  { name: "bare device/deny", method: "POST", path: "/device/deny" },
  { name: "promote", method: "GET", path: "/promote-approval" },
  { name: "promote post", method: "POST", path: "/promote-approval" },
  {
    name: "promote/approve",
    method: "POST",
    path: "/promote-approval/approve",
  },
  { name: "promote/deny", method: "POST", path: "/promote-approval/deny" },
];

const BOOTSTRAP_CALLBACKS: readonly Omit<Row, "unadmitted" | "admitted">[] = [
  {
    name: "device callback",
    method: "GET",
    path: "/callback?state=forge-device.alpha.n0",
  },
  {
    name: "promote callback",
    method: "GET",
    path: "/callback?state=forge-promote.n0",
  },
];

const WEB_ROWS: readonly Omit<Row, "unadmitted" | "admitted">[] = [
  { name: "invite", method: "POST", path: "/invite" },
  { name: "login", method: "POST", path: "/login" },
  { name: "portal", method: "GET", path: "/portal" },
  { name: "portal/revoke", method: "POST", path: "/portal/revoke" },
  { name: "portal/revoke-all", method: "POST", path: "/portal/revoke-all" },
  { name: "logout", method: "POST", path: "/logout" },
  {
    name: "login callback",
    method: "GET",
    path: "/callback?state=forge-login.n0",
  },
  {
    name: "invite callback",
    method: "GET",
    path: "/callback?state=forge-invite.n0",
  },
];

const send = (
  worker: { fetch: (request: Request, env: never) => Promise<Response> },
  bindings: Record<string, unknown>,
  row: { method: string; path: string; headers?: Record<string, string> },
  project: string,
) =>
  worker.fetch(
    new Request(`${ORIGIN}${row.path.replace("<n>", project)}`, {
      method: row.method,
      headers: row.headers,
    }),
    bindings as never,
  );

test("no route forwards an unadmitted project name to a project object", async () => {
  const { calls, projects } = recorded();
  const worker = createWorker(undefined, undefined, false);
  const bindings = env("alpha,beta", projects);
  for (const row of EDGE_ROWS) {
    const response = await send(worker, bindings, row, "gamma");
    if (row.unadmitted === "forwards") {
      expect([row.name, response.status, calls]).toEqual([
        row.name,
        200,
        ["idFromName:gamma", "get:gamma"],
      ]);
      calls.length = 0;
    } else {
      expect([row.name, response.status, calls]).toEqual([
        row.name,
        row.unadmitted,
        [],
      ]);
    }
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
      if (row.name === "oauth forward") {
        expect([row.name, forwarded, calls, response.status]).toEqual([
          row.name,
          ["beta"],
          [],
          200,
        ]);
      } else {
        expect([row.name, calls, forwarded, response.status]).toEqual([
          row.name,
          ["idFromName:beta", "get:beta"],
          [],
          200,
        ]);
      }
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
  const bindings = env("beta", projects) as never;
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
  const bindings = env("beta", projects) as never;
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
  const bindings = env("beta", projects) as never;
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

test("the report sign-in and page never resolve an unlisted or excluded bootstrap project", async () => {
  const { calls, projects } = recorded();
  const bindings = {
    ...env("beta", projects),
    CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
    FORGE_API_RESOURCE: `${ORIGIN}/api`,
    OAUTH_TIMEOUT_MS: "5000",
    CODE_REDEMPTION: projects,
    GRANT_STATE: projects,
  } as never;
  const worker = createConfiguredWorker(undefined, {
    fetch: () => Promise.resolve(new Response(null, { status: 502 })),
  });
  for (const path of ["/app/sign-in?project=gamma", "/app/sign-in", "/app/"]) {
    const response = await worker.fetch(
      new Request(`${ORIGIN}${path}`),
      bindings,
    );
    expect([path, response.status, calls]).toEqual([path, 400, []]);
  }
});

test("configured Worker refuses an unlisted admin route with a wrong token and forwards with the right token", async () => {
  const { calls, projects } = recorded();
  const bindings = env("alpha,beta", projects) as never;
  const worker = createConfiguredWorker();
  const wrong = await worker.fetch(
    new Request(`${ORIGIN}/p/gamma/status`, {
      headers: { authorization: "Bearer wrong-admin" },
    }),
    bindings,
  );
  expect([wrong.status, calls]).toEqual([401, []]);
  const right = await worker.fetch(
    new Request(`${ORIGIN}/p/gamma/status`, {
      headers: ADMIN_BEARER,
    }),
    bindings,
  );
  expect([right.status, calls]).toEqual([
    200,
    ["idFromName:gamma", "get:gamma"],
  ]);
});

const SESSION_COOKIE = `__Host-forge_session=${"a".repeat(43)}`;
const RECOVERY_PATHS = [
  "/logout",
  "/portal/revoke",
  "/portal/revoke-all",
] as const;
const UNADMITTED_SELECTORS = ["beta", "alpha,alpha", "BAD!"] as const;

test("recovery posts with a same-origin session cookie reach the unadmitted bootstrap object", async () => {
  for (const selector of UNADMITTED_SELECTORS) {
    for (const worker of [createDefaultWorker(), createConfiguredWorker()]) {
      const { calls, projects } = recorded();
      const bindings = env(selector, projects) as never;
      for (const path of RECOVERY_PATHS) {
        for (const headers of [
          { origin: ORIGIN, cookie: SESSION_COOKIE },
          { "sec-fetch-site": "same-origin", cookie: SESSION_COOKIE },
        ]) {
          const response = await worker.fetch(
            new Request(`${ORIGIN}${path}`, { method: "POST", headers }),
            bindings,
          );
          expect([selector, path, response.status, calls]).toEqual([
            selector,
            path,
            200,
            ["idFromName:alpha", "get:alpha"],
          ]);
          calls.length = 0;
        }
      }
    }
  }
});

test("unadmitted bootstrap keeps 403 without touching PROJECTS for non-recovery requests", async () => {
  const blocked: readonly {
    readonly name: string;
    readonly method: string;
    readonly path: string;
    readonly headers?: Record<string, string>;
  }[] = [
    ...RECOVERY_PATHS.flatMap((path) => [
      {
        name: `no cookie ${path}`,
        method: "POST",
        path,
        headers: { origin: ORIGIN },
      },
      {
        name: `empty cookie ${path}`,
        method: "POST",
        path,
        headers: { origin: ORIGIN, cookie: "__Host-forge_session=" },
      },
      {
        name: `malformed cookie ${path}`,
        method: "POST",
        path,
        headers: { origin: ORIGIN, cookie: "__Host-forge_session=short" },
      },
      {
        name: `cross-origin ${path}`,
        method: "POST",
        path,
        headers: { origin: "https://evil.example", cookie: SESSION_COOKIE },
      },
      {
        name: `cross-site ${path}`,
        method: "POST",
        path,
        headers: {
          origin: ORIGIN,
          "sec-fetch-site": "cross-site",
          cookie: SESSION_COOKIE,
        },
      },
      {
        name: `missing origin ${path}`,
        method: "POST",
        path,
        headers: { cookie: SESSION_COOKIE },
      },
      {
        name: `get ${path}`,
        method: "GET",
        path,
        headers: { origin: ORIGIN, cookie: SESSION_COOKIE },
      },
      {
        name: `put ${path}`,
        method: "PUT",
        path,
        headers: { origin: ORIGIN, cookie: SESSION_COOKIE },
      },
    ]),
    {
      name: "portal",
      method: "GET",
      path: "/portal",
      headers: { origin: ORIGIN, cookie: SESSION_COOKIE },
    },
    {
      name: "login post",
      method: "POST",
      path: "/login",
      headers: { origin: ORIGIN, cookie: SESSION_COOKIE },
    },
    {
      name: "login callback",
      method: "GET",
      path: "/callback?state=forge-login.n0",
      headers: { origin: ORIGIN, cookie: SESSION_COOKIE },
    },
    {
      name: "invite post",
      method: "POST",
      path: "/invite",
      headers: { origin: ORIGIN, cookie: SESSION_COOKIE },
    },
    {
      name: "invite callback",
      method: "GET",
      path: "/callback?state=forge-invite.n0",
      headers: { origin: ORIGIN, cookie: SESSION_COOKIE },
    },
  ];
  for (const selector of UNADMITTED_SELECTORS) {
    const { calls, projects } = recorded();
    const worker = createDefaultWorker();
    const bindings = env(selector, projects) as never;
    for (const row of blocked) {
      const response = await send(worker, bindings, row, "alpha");
      expect([selector, row.name, response.status, calls]).toEqual([
        selector,
        row.name,
        403,
        [],
      ]);
    }
  }
});
