import { expect, mock, spyOn, test } from "bun:test";
import {
  entries,
  inspectIngress,
  stockIngress,
} from "../stock-ingress.fixture.ts";
import { sha256 } from "../../../cloud/src/tokens.ts";
import { Database } from "bun:sqlite";
import { Project } from "../../../cloud/src/project.ts";
import {
  OAuthConfigError,
  readOAuthConfig,
} from "../../../cloud/src/adapters/workers-oauth/config.ts";
import { createOAuthHarness } from "../../adapters/workers-oauth/harness.ts";
import { jwtFixture } from "../../adapters/clerk/jwt-fixture.ts";
import { durableRedemption } from "../../../cloud/src/adapters/workers-oauth/redemption.ts";
if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: crypto.timingSafeEqual.bind(crypto),
  });
await mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { OAuthAuthorizationServer } =
  await import("../../../cloud/node_modules/@cloudflare/workers-oauth-provider/dist/oauth-provider.js");
const { createConfiguredWorker } =
  await import("../../../cloud/src/adapters/workers-oauth/compose.ts");
const { composeAuth } = await import("../../../cloud/src/auth/compose.ts");
const issuer = "https://auth.example",
  redirect = "https://client.example/callback";
const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const vars = {
  CLERK_ISSUER: "https://clerk.example",
  CLERK_CLIENT_ID: "public-client",
  CLERK_REDIRECT_URI: `${issuer}/callback`,
  FORGE_API_RESOURCE: "https://api.example/a",
  OAUTH_TIMEOUT_MS: "5000",
};
const field = async (response: Response, key: string) =>
  ((await response.json()) as Record<string, string>)[key]!;
const status = async (response: Promise<Response>) => (await response).status;
const codeOf = (response: Response) =>
  new URL(response.headers.get("location")!).searchParams.get("code")!;
function sanitized(body: string, ...proofs: string[]) {
  for (const value of [
    ...Object.values(vars),
    verifier,
    "clerk-code",
    "private upstream",
    ...proofs,
  ])
    expect(body).not.toContain(value);
}
async function fixture(
  claims = {},
  alg = "RS256",
  admission = "refuse",
  ingress?: ReturnType<typeof stockIngress>,
) {
  const harness = createOAuthHarness();
  harness.advance(Date.now() - harness.options.clock.now());
  const now = Math.floor(harness.options.clock.now() / 1000);
  const { proof, jwk } = await jwtFixture(
    vars.CLERK_ISSUER,
    vars.CLERK_CLIENT_ID,
    {
      algorithm: alg,
      claims: {
        auth_time: now - 1,
        exp: now + 600,
        org_id: "untrusted-org",
        ...claims,
      },
    },
  );
  const cookies = new Map<string, string>();
  const admissions = mock(() => Promise.resolve(new Response()));
  const transport = {
    idFromName: (name: string) => name,
    get: () => ({ fetch: () => Promise.resolve(new Response("legacy")) }),
  };
  const env = {
    ...vars,
    FORGE_CLOUD_PROJECT: "a",
    FORGE_OAUTH_REDIRECTS: redirect,
    ADMIN_TOKEN: "fixture-admin",
    PROJECTS: transport,
    REGISTRATION_LIMITER: {
      ...transport,
      get: (name: string) =>
        name === "authorizations" ? { fetch: admissions } : transport.get(),
    },
    OAUTH_KV: harness.options.storage,
    GRANT_STATE: harness.grantNamespace,
    CODE_REDEMPTION: {
      idFromName: (hash: string) => hash,
      get: (hash: unknown) => ({
        fetch: async (request: Request) =>
          new Response(null, {
            status: (await harness.options.codeRedemption.claimOnce(
              String(hash),
              Number(new URL(request.url).searchParams.get("until")),
            ))
              ? 200
              : 400,
          }),
      }),
    },
  };
  let challenge = "",
    jwks = 0;
  const network = async (url: string, init?: RequestInit) => {
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    if (url === `${vars.CLERK_ISSUER}/.well-known/jwks.json`) {
      jwks++;
      return Response.json({ keys: [jwk] });
    }
    expect(url).toBe(`${vars.CLERK_ISSUER}/oauth/token`);
    expect(init?.method).toBe("POST");
    const body = init?.body;
    if (!(body instanceof URLSearchParams))
      throw new Error("Expected form body");
    expect(body.get("client_id")).toBe(vars.CLERK_CLIENT_ID);
    expect(body.get("redirect_uri")).toBe(vars.CLERK_REDIRECT_URI);
    const digest = Buffer.from(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(body.get("code_verifier")!),
      ),
    ).toString("base64url");
    return digest === challenge
      ? Response.json({ id_token: proof })
      : new Response("private upstream", { status: 400 });
  };
  const forward = mock((_request: Request, _project: string, access: unknown) =>
    Promise.resolve(Response.json(access)),
  );
  const worker = createConfiguredWorker(undefined, {
    fetch: network,
    clock: harness.options.clock,
    policy: { authorize: () => ({ allowed: true }) },
    forward,
  });
  const send = async (path: string, form?: Record<string, string>) => {
    const charged = admissions.mock.calls.length;
    const request = new Request(new URL(path, issuer).href, {
      headers: {
        cookie: [...cookies.values()].join("; "),
        "CF-Connecting-IP": "203.0.113.1",
      },
      ...(form ? { method: "POST", body: new URLSearchParams(form) } : {}),
    });
    await ingress?.observe(request, env);
    const response = await worker.fetch(request, env);
    if (form || new URL(path, issuer).pathname === "/callback")
      expect(admissions).toHaveBeenCalledTimes(charged);
    for (const cookie of response.headers.getSetCookie())
      cookies.set(cookie.split("=")[0]!, cookie.split(";")[0]!);
    return response;
  };
  async function start(allow = true) {
    const charged = admissions.mock.calls.length;
    admissions.mockResolvedValue(new Response());
    const request = new Request(`${issuer}/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "203.0.113.1",
      },
      body: JSON.stringify({
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        client_name: '<script>"',
      }),
    });
    await ingress?.observe(request, env);
    const registered = await worker.fetch(request, env);
    expect(registered.status).toBe(201);
    const client = await field(registered, "client_id");
    const auth = await send(
      `/authorize?${new URLSearchParams({ response_type: "code", client_id: client, redirect_uri: redirect, resource: vars.FORGE_API_RESOURCE, state: "client-state", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256" })}`,
    );
    expect(auth.status).toBe(200);
    expect(
      Object.fromEntries(
        [
          "content-type",
          "cache-control",
          "x-frame-options",
          "content-security-policy",
          "referrer-policy",
        ].map((key) => [key, auth.headers.get(key)]),
      ),
    ).toEqual({
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
    });
    const page = await auth.text();
    expect(page).toContain("&lt;script&gt;&quot;");
    expect(page).not.toContain('<script>"');
    expect(page).toContain(redirect);
    expect(page).toContain('<form method="post" action="/authorize">');
    expect(page).toContain('value="true">Allow</button>');
    expect(page).toContain('value="false">Deny</button>');
    expect(auth.headers.getSetCookie().length).toBeGreaterThan(0);
    const handle = /name="handle" value="([^"]+)"/.exec(page)?.[1];
    expect(handle).toBeDefined();
    if (admission === "throw") admissions.mockRejectedValue(new Error());
    else admissions.mockResolvedValue(new Response(null, { status: 429 }));
    const login = await send("/authorize", {
      handle: handle!,
      allow: String(allow),
    });
    expect(admissions).toHaveBeenCalledTimes(charged + 1);
    expect(login.status).toBe(302);
    const target = new URL(login.headers.get("location")!);
    expect(target.origin + target.pathname).toBe(
      allow ? `${vars.CLERK_ISSUER}/oauth/authorize` : redirect,
    );
    expect(
      target.searchParams.get(allow ? "code_challenge_method" : "error"),
    ).toBe(allow ? "S256" : "access_denied");
    challenge = target.searchParams.get("code_challenge")!;
    const callback = `${vars.CLERK_REDIRECT_URI}?${new URLSearchParams({ state: target.searchParams.get("state")!, code: "clerk-code" })}`;
    return {
      client,
      callback,
      finish: () => send(callback),
      exchange: (code: string) =>
        send("/oauth/token", {
          grant_type: "authorization_code",
          client_id: client,
          redirect_uri: redirect,
          resource: vars.FORGE_API_RESOURCE,
          code,
          code_verifier: verifier,
        }),
    };
  }
  const jwksCount = () => jwks;
  const configured = createConfiguredWorker(undefined, {
    fetch: network,
    clock: harness.options.clock,
  });
  return {
    env,
    worker,
    configured,
    start,
    send,
    proof,
    forward,
    network,
    jwksCount,
  };
}

async function plantAgentGrant(
  storage: Awaited<ReturnType<typeof fixture>>["env"]["OAUTH_KV"],
  client: string,
  agent: { id: string; taskId: string },
) {
  const now = Date.now();
  const api = new OAuthAuthorizationServer({
    issuer,
    resources: [vars.FORGE_API_RESOURCE],
  }).getOAuthApi({ OAUTH_KV: storage });
  const { redirectTo } = await api.completeAuthorization({
    request: {
      responseType: "code",
      clientId: client,
      redirectUri: redirect,
      scope: [],
      state: "client-state",
      codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      codeChallengeMethod: "S256",
      resource: vars.FORGE_API_RESOURCE,
      issuer,
    },
    userId: encodeURIComponent(
      JSON.stringify([vars.CLERK_ISSUER, "user_owner"]),
    ),
    metadata: {},
    scope: [],
    props: {
      issuer: vars.CLERK_ISSUER,
      subject: "user_owner",
      audience: vars.CLERK_CLIENT_ID,
      verifiedAudience: vars.CLERK_CLIENT_ID,
      authenticatedAt: now - 60_000,
      expiresAt: now + 3_600_000,
      agent,
    },
  });
  return new URL(redirectTo).searchParams.get("code")!;
}

async function ownerFixture(
  claims = {},
  agent?: { id: string; taskId: string },
) {
  const f = await fixture({ sub: "user_owner", ...claims });
  const flow = await f.start();
  const code = agent
    ? await plantAgentGrant(f.env.OAUTH_KV, flow.client, agent)
    : codeOf(await flow.finish());
  const exchange = await flow.exchange(code);
  expect(exchange.status).toBe(200);
  const issued = (await exchange.json()) as Record<string, string>;
  const token = issued.access_token!;
  const refreshToken = issued.refresh_token!;
  const db = new Database(":memory:"),
    values = new Map<string, unknown>();
  const project = new Project({
    storage: {
      sql: {
        exec: (sql, ...bindings) => {
          const rows = db
            .query(sql)
            .all(
              ...bindings.map((value) =>
                value instanceof ArrayBuffer ? new Uint8Array(value) : value,
              ),
            ) as Record<string, unknown>[];
          return { toArray: () => rows };
        },
      },
      transactionSync: (body) => db.transaction(body)(),
      get: (key) => Promise.resolve(values.get(key)),
      put: (key, value) => {
        values.set(key, value);
        return Promise.resolve();
      },
      delete: (key) => Promise.resolve(values.delete(key)),
    },
  });
  const names: string[] = [];
  const env = {
    ...f.env,
    FORGE_OWNER_SUBJECT: "user_owner",
    PROJECTS: {
      idFromName: (name: string) => {
        names.push(name);
        return name;
      },
      get: () => project,
    },
  };
  const request = (
    route = "holder?subject=issue",
    credential = token,
    extra = {},
  ) =>
    new Request(`${issuer}/p/a/${route}`, {
      headers: {
        ...(credential ? { authorization: `Bearer ${credential}` } : {}),
        ...extra,
      },
    });
  const post = async (
    route: string,
    body: unknown,
    credential = token,
    ingress?: ReturnType<typeof stockIngress>,
  ) => {
    const input = new Request(
      request(
        route,
        credential,
        ingress
          ? {
              "X-Forge-Owner": "user_attacker",
              "X-Forge-Owner-Expires": "1",
            }
          : {},
      ),
      {
        method: "POST",
        body: typeof body === "string" ? body : JSON.stringify(body),
      },
    );
    await ingress?.observe(input, env);
    return f.configured.fetch(input, env);
  };
  return {
    ...f,
    env,
    token,
    refreshToken,
    client: flow.client,
    request,
    names,
    post,
    db,
    values,
    close: () => db.close(),
  };
}

test("configured owner reaches the real project object without injected policy or forwarding", async () => {
  const f = await ownerFixture();
  try {
    const response = await f.configured.fetch(
      f.request(undefined, f.token, { "X-Forge-Owner": "user_attacker" }),
      f.env,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, value: null });
    expect(f.names).toEqual(["a"]);
    expect(f.forward).toHaveBeenCalledTimes(0);
    const status = await f.configured.fetch(
      f.request("status", "fixture-admin"),
      f.env,
    );
    expect(await status.json()).toMatchObject({
      value: { initialized: false },
    });
    const holder = {
      actor: { kind: "agent", id: "owner-agent" },
      session: {
        id: "owner-session",
        device: `oauth-owner:${await sha256(JSON.stringify([vars.CLERK_ISSUER, "user_owner"]))}`,
      },
    };
    const ingress = stockIngress();
    for (const route of ["claim", "renew", "release"]) {
      const written = await f.post(
        route,
        {
          subject: "issue",
          holder,
          requestId: route,
          ttlMs: 60_000,
          generation: 1,
        },
        f.token,
        ingress,
      );
      expect(written.status).toBe(200);
      expect(await written.json()).toMatchObject({
        ok: true,
        value: { holder },
      });
    }
    ingress.expect(["POST /p/a/claim", "POST /p/a/renew", "POST /p/a/release"]);
  } finally {
    f.close();
  }
}, 30_000);

test("owner matching requires both issuer and subject and keeps audience refusal", async () => {
  for (const [claims, overrides, expected] of [
    [{ sub: "user_attacker", org_id: "owner-org" }, {}, 403],
    [{}, { CLERK_ISSUER: "https://other-clerk.example" }, 403],
    [{}, { FORGE_OWNER_SUBJECT: undefined }, 403],
    [{}, { FORGE_API_RESOURCE: "https://api.example/b" }, 401],
  ] as const) {
    const f = await ownerFixture(claims);
    try {
      const response = await f.configured.fetch(
        f.request(undefined, f.token, { "X-Forge-Owner": "user_owner" }),
        { ...f.env, ...overrides },
      );
      expect(response.status).toBe(expected);
      expect(await response.json()).toMatchObject({
        error: { code: expected === 401 ? "AUTH_INVALID" : "AUTH_FORBIDDEN" },
      });
      expect(f.names).toEqual([]);
    } finally {
      f.close();
    }
  }
}, 30_000);

test("owner subject config is strict and refuses without echoing its value", async () => {
  for (const value of [
    "",
    "user_",
    "user_bad-id",
    " user_owner",
    "user_owner\n",
    123,
    null,
  ]) {
    expect(() =>
      readOAuthConfig({ ...vars, FORGE_OWNER_SUBJECT: value }, issuer),
    ).toThrow(OAuthConfigError);
    const f = await fixture();
    const response = await f.configured.fetch(
      new Request(`${issuer}/authorize`),
      { ...f.env, FORGE_OWNER_SUBJECT: value },
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: {
        code: "AUTH_CONFIG_UNAVAILABLE",
        variable: "FORGE_OWNER_SUBJECT",
        message: "OAuth configuration unavailable",
      },
    });
  }
}, 30_000);

test("forged owner headers grant nothing and OAuth cannot reach any admin route", async () => {
  const f = await ownerFixture();
  try {
    for (const [credential, expected] of [
      ["", 401],
      ["forged", 401],
      [`fct_${"0".repeat(16)}.${"x".repeat(43)}`, 401],
    ] as const) {
      const response = await f.configured.fetch(
        f.request(undefined, credential, { "X-Forge-Owner": "user_owner" }),
        f.env,
      );
      expect(response.status).toBe(expected);
      expect(await response.json()).toMatchObject({
        ok: false,
        error: { code: credential ? "AUTH_INVALID" : "AUTH_REQUIRED" },
      });
    }
    f.names.length = 0;
    for (const route of [
      "devices",
      "revoke",
      "status",
      "dump",
      "restore",
      "provision",
    ]) {
      expect((await f.configured.fetch(f.request(route), f.env)).status).toBe(
        401,
      );
    }
    expect(f.names).toEqual([]);
    const admin = await f.configured.fetch(
      f.request("status", "fixture-admin"),
      f.env,
    );
    expect(admin.status).toBe(200);
    expect(await admin.json()).toMatchObject({
      ok: true,
      value: { initialized: false },
    });
  } finally {
    f.close();
  }
}, 30_000);

test("a verified agent OAuth identity is denied on an admin route with hash-only audit", async () => {
  const agent = "agt_wired_agent";
  const task = "task_wired_agent";
  const f = await ownerFixture({}, { id: agent, taskId: task });
  const lines: string[] = [];
  const audit = spyOn(console, "log").mockImplementation((value: unknown) => {
    lines.push(String(value));
  });
  try {
    const refreshed = await f.send("/oauth/token", {
      grant_type: "refresh_token",
      client_id: f.client,
      refresh_token: f.refreshToken,
    });
    expect(refreshed.status).toBe(200);
    const renewed = await field(refreshed, "access_token");
    for (const credential of [f.token, renewed]) {
      const response = await f.configured.fetch(
        f.request("status", credential),
        f.env,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        ok: false,
        error: { code: "AUTH_FORBIDDEN" },
      });
    }
    expect(f.names).toEqual([]);
    const rows = lines.flatMap((line) => {
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        return row.audit === "agent-session" ? [row] : [];
      } catch {
        return [];
      }
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        source: "admin",
        action: "status",
        decision: "denied",
        agentHash: await sha256(agent),
        taskHash: await sha256(task),
      });
      expect(JSON.stringify(row)).not.toContain(agent);
      expect(JSON.stringify(row)).not.toContain(task);
    }
  } finally {
    audit.mockRestore();
    f.close();
  }
}, 30_000);

test("device issuance and project reads still require the issued device token", async () => {
  const f = await ownerFixture();
  const clock = spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    const issued = await f.post(
      "devices",
      { device: "laptop", ttlMs: 60_000 },
      "fixture-admin",
    );
    expect(issued.status).toBe(200);
    const body = (await issued.json()) as { value: { token: string } };
    const response = await f.configured.fetch(
      f.request(undefined, body.value.token),
      f.env,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, value: null });
    const holder = {
      actor: { kind: "agent", id: "device-agent" },
      session: { id: "device-session", device: "laptop" },
    };
    const input = {
      subject: "issue",
      holder,
      requestId: "device-claim",
      ttlMs: 60_000,
      generation: 1,
    };
    expect((await f.post("claim", input, body.value.token)).status).toBe(200);
    for (const route of ["renew", "release"]) {
      const denied = await f.post(route, { ...input, requestId: route });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({
        error: { code: "AUTH_DEVICE_MISMATCH" },
      });
    }
  } finally {
    clock.mockRestore();
    f.close();
  }
}, 30_000);

for (const version of [1, 2])
  test(`rejected owner writes preserve provisioning and a version ${version} paged admin restore`, async () => {
    const f = await ownerFixture();
    try {
      expect((await f.post("claim", "{")).status).toBe(400);
      expect(f.values.get("provisioned")).toBeUndefined();
      const dumped = await f.configured.fetch(
        f.request("dump", "fixture-admin"),
        f.env,
      );
      const {
        value: { tables },
      } = (await dumped.json()) as {
        value: { tables: Record<string, unknown[]> };
      };
      if (version === 1) delete tables.domain_cloud_command_receipts;
      tables.state_records = [
        { namespace: "n", key: "staged", revision: 1, body: "{}" },
      ];
      const page = {
        format: `forge-cloud-dump-page/${version}`,
        page: 0,
        last: false,
        next: "more",
        tables,
      };
      expect((await f.post("restore", page, "fixture-admin")).status).toBe(200);
      const staged = f.db.query("SELECT * FROM state_records").all();
      for (const body of ["{", { subject: "issue" }]) {
        expect((await f.post("claim", body)).status).toBe(409);
        expect(f.values.get("provisioned")).toBeUndefined();
        expect(f.values.get("restore:next")).toEqual({
          next: 1,
          format: page.format,
        });
        expect(f.db.query("SELECT * FROM state_records").all()).toEqual(staged);
      }
      tables.state_records = [];
      expect(
        (await f.post("restore", { ...page, page: 1 }, "fixture-admin")).status,
      ).toBe(200);
    } finally {
      f.close();
    }
  }, 30_000);

test("owner writes recheck credential expiry after the body finishes streaming", async () => {
  const expiresAt = Math.floor(Date.now() / 1000) * 1000 + 60_000;
  const f = await ownerFixture({ exp: expiresAt / 1000 });
  const now = spyOn(Date, "now");
  try {
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          now.mockReturnValue(expiresAt + 1);
          controller.enqueue(
            new TextEncoder().encode(
              '{"subject":"issue","holder":{"actor":{"kind":"agent","id":"owner"},"session":{"id":"owner-session"}},"ttlMs":60000,"requestId":"expired"}',
            ),
          );
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const response = await f.configured.fetch(
      new Request(
        f.request("claim", f.token, {
          "X-Forge-Owner-Expires": String(expiresAt + 60_000),
        }),
        { method: "POST", body },
      ),
      f.env,
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: "AUTH_EXPIRED" },
    });
    expect(
      f.db
        .query("SELECT name FROM sqlite_master WHERE name='state_leases'")
        .all(),
    ).toEqual([]);
  } finally {
    now.mockRestore();
    f.close();
  }
}, 30_000);
async function refused(
  response: Response,
  proof: string,
  error = "access_denied",
) {
  expect(response.status).toBe(400);
  const body = await response.text();
  expect(JSON.parse(body)).toEqual({ error });
  sanitized(body, proof);
}

async function configuredLogin(
  admission: string,
  ingress?: ReturnType<typeof stockIngress>,
) {
  const f = await fixture({}, "RS256", admission, ingress),
    a = await f.start(),
    callback = await a.finish();
  expect(callback.status).toBe(302);
  const issued = await a.exchange(codeOf(callback));
  expect(issued.status).toBe(200);
  const tokens = (await issued.json()) as Record<string, string>;
  const project = new Request(`${issuer}/p/a/holder`, {
    headers: { authorization: `Bearer ${tokens.access_token}` },
  });
  expect(await status(f.worker.fetch(project, f.env))).toBe(200);
  expect(f.forward).toHaveBeenCalledTimes(1);
  const defaultPolicy = createConfiguredWorker(undefined, {
    fetch: f.network,
  });
  expect(await status(defaultPolicy.fetch(project, f.env))).toBe(403);
  const b = await f.start();
  expect((await b.finish()).status).toBe(302);
  expect(f.jwksCount()).toBe(1);
  let token = tokens.refresh_token!;
  for (const path of ["/oauth/token", "/oauth/revoke"]) {
    const response = await f.send(path, {
      client_id: a.client,
      ...(path.endsWith("token")
        ? { grant_type: "refresh_token", refresh_token: token }
        : { token }),
    });
    expect(response.status).toBe(200);
    if (path.endsWith("token")) token = await field(response, "refresh_token");
    else expect(await response.text()).toBe("");
  }
  await f.start(false);
  if (ingress) {
    for (const metadata of [
      "oauth-authorization-server",
      "oauth-protected-resource",
    ])
      expect((await f.send("/.well-known/" + metadata)).status).toBe(200);
  }
}

test("stock Workers suspend the configured OAuth protocol from registration to revocation", async () => {
  const ingress = stockIngress();
  await configuredLogin("refuse", ingress);
  ingress.expect([
    "POST /register",
    "GET /authorize",
    "POST /authorize",
    "GET /callback",
    "POST /oauth/token",
    "POST /oauth/revoke",
    "GET /.well-known/oauth-authorization-server",
    "GET /.well-known/oauth-protected-resource",
  ]);
}, 30_000);

test.each(Object.entries(entries))(
  "%s stock Worker refuses other projects before reading the body or binding",
  async (_surface, worker) => {
    const f = await fixture();
    const env = {
      ...f.env,
      FORGE_CLOUD_PROJECT: "a",
      FORGE_CLOUD_ID_PREFIX: "forge",
      FORGE_OWNER_SUBJECT: "user_owner",
      DEVICE_LOGIN_HMAC_KEY: Buffer.alloc(32, 7).toString("base64url"),
    };
    expect(
      await status(
        f.configured.fetch(
          new Request(issuer + "/p/a/devices", {
            method: "POST",
            headers: { authorization: "Bearer fixture-admin" },
            body: JSON.stringify({ device: "seed", ttlMs: 60_000 }),
          }),
          env,
        ),
      ),
    ).toBe(200);
    const observed = [];
    for (const project of ["other", undefined]) {
      const settings = { ...env, FORGE_CLOUD_PROJECT: project };
      const stream = { reads: 0, cancels: 0 };
      const request = new Request(issuer + "/p/a/devices", {
        method: "POST",
        headers: { authorization: "Bearer fixture-admin" },
        duplex: "half",
        body: new ReadableStream(
          {
            pull(controller) {
              stream.reads++;
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({ device: "seed", ttlMs: 60_000 }),
                ),
              );
              controller.close();
            },
            cancel() {
              stream.cancels++;
            },
          },
          { highWaterMark: 0 },
        ),
      });
      const outcome = await inspectIngress(request, settings, worker);
      observed.push({ status: outcome.status, stream });
      expect(outcome.reads).not.toContain("PROJECTS");
      if (!request.bodyUsed) await request.body?.cancel();
    }
    expect(observed).toEqual(
      Array.from({ length: 2 }, () => ({
        status: 403,
        stream: { reads: 0, cancels: 1 },
      })),
    );
  },
  30_000,
);

test.each(Object.entries(entries))(
  "%s stock Worker cannot resolve the test-v3 probe",
  async (_surface, worker) => {
    for (const suffix of [
      "",
      "/checkpoint",
      "/commits",
      "/claim",
      "/renew",
      "/release",
      "/presence",
    ]) {
      const reply = await inspectIngress(
        new Request(issuer + "/p/a/test-v3" + suffix),
        { FORGE_CLOUD_PROJECT: "a" },
        worker,
      );
      expect(reply.status, suffix).toBe(404);
      expect(reply.reads).not.toContain("PROJECTS");
    }
  },
  30_000,
);

for (const mode of ["refuse", "throw"])
  test(
    `configured login with ${mode} admission`,
    () => configuredLogin(mode),
    30_000,
  );

test("configured token exchange permits one success and refuses races and replay", async () => {
  const f = await fixture(),
    a = await f.start(),
    callback = await a.finish();
  expect(callback.status).toBe(302);
  const code = codeOf(callback);
  expect((await a.exchange(code)).status).toBe(200);
  const replay = await a.exchange(code);
  expect(replay.status).toBe(400);
  sanitized(await replay.text(), code);
  const b = await f.start(),
    second = await b.finish();
  expect(second.status).toBe(302);
  const next = codeOf(second),
    results = await Promise.all([b.exchange(next), b.exchange(next)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
}, 30_000);

for (const phase of ["unconsumed", "late-save", "sweep-failure"] as const) {
  test(`configured code replay interleaving: ${phase}`, async () => {
    const f = await fixture(),
      other = await f.start();
    const otherToken = await field(
      await other.exchange(codeOf(await other.finish())),
      "access_token",
    );
    const flow = await f.start(),
      code = codeOf(await flow.finish());
    const [user, id] = code.split(":"),
      key = `grant:${user}:${id}`;
    const hash = await sha256(
      `forge:oauth-grant:1:${JSON.stringify([user, id])}`,
    );
    const active = async () =>
      (
        await f.env.GRANT_STATE.get(hash).fetch(
          new Request(`https://grant.internal/${hash}`),
        )
      ).status;
    const storage = f.env.OAUTH_KV,
      put = storage.put.bind(storage),
      remove = storage.delete.bind(storage);
    const reached = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    let paused = false,
      swept = false;
    storage.put = async (name, value, options) => {
      const pause =
        phase === "unconsumed"
          ? name === key
          : name.startsWith(`token:${user}:${id}:`);
      if (pause && !paused) {
        paused = true;
        reached.resolve();
        await resume.promise;
      }
      await put(name, value, options);
    };
    storage.delete = async (name) => {
      if (name === key) {
        expect(await active()).toBe(403);
        swept = true;
        if (phase === "sweep-failure") throw new Error("injected KV failure");
      }
      await remove(name);
    };
    const winner = flow.exchange(code);
    try {
      await reached.promise;
      await refused(await flow.exchange(code), code, "invalid_grant");
      expect(await active()).toBe(phase === "unconsumed" ? 200 : 403);
      expect(swept).toBe(phase !== "unconsumed");
    } finally {
      resume.resolve();
    }
    const issued = await winner;
    expect(issued.status).toBe(200);
    expect(
      (await storage.list({ prefix: `token:${user}:${id}:` })).keys,
    ).toHaveLength(1);
    for (const [token, expected] of [
      [await field(issued, "access_token"), phase === "unconsumed" ? 200 : 401],
      [otherToken, 200],
    ] as const) {
      expect(
        await status(
          f.worker.fetch(
            new Request(`${issuer}/p/a/holder`, {
              headers: { authorization: `Bearer ${token}` },
            }),
            f.env,
          ),
        ),
      ).toBe(expected);
    }
  }, 30_000);
}

test("configured callbacks refuse replay, foreign state and invalid ID tokens", async () => {
  for (const [claims, alg] of [
    [{ aud: "other" }, "RS256"],
    [{ iss: "https://lookalike.example" }, "RS256"],
    [{ exp: 0 }, "RS256"],
    [{}, "HS256"],
  ] as const) {
    const f = await fixture(claims, alg),
      flow = await f.start();
    await refused(await flow.finish(), f.proof);
  }
  const a = await fixture(),
    b = await fixture(),
    first = await a.start(),
    second = await b.start();
  await refused(await a.send(second.callback), a.proof, "invalid_request");
  expect((await first.finish()).status).toBe(302);
  await refused(await first.finish(), a.proof, "invalid_request");
}, 30_000);

test("missing redemption refuses while device/admin and unmarked composition remain safe", async () => {
  const f = await fixture();
  const bindings = [undefined, {}, { idFromName: "invalid", get: () => ({}) }];
  for (const [variable, binding] of ["CODE_REDEMPTION", "GRANT_STATE"].flatMap(
    (variable) => bindings.map((binding) => [variable, binding] as const),
  )) {
    const env = { ...f.env, [variable]: binding };
    const response = await f.worker.fetch(
      new Request(`${issuer}/oauth/token`),
      env,
    );
    expect(response.status).toBe(503);
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({
      error: { code: "AUTH_CONFIG_UNAVAILABLE", variable },
    });
    sanitized(body);
    for (const [path, token] of [
      ["status", "fixture-admin"],
      ["holder", `fct_${"0".repeat(16)}.${"x".repeat(43)}`],
    ]) {
      const request = new Request(`${issuer}/p/a/${path}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(await status(f.worker.fetch(request, env))).toBe(200);
    }
  }
  const route = mock(() => Promise.resolve(new Response("unsafe")));
  const auth = composeAuth(
    { verify: () => Promise.resolve(null) },
    vars.FORGE_API_RESOURCE,
    undefined,
    undefined,
    route,
  );
  expect((await auth.route(new Request(`${issuer}/callback`))).status).toBe(
    503,
  );
  expect(route).toHaveBeenCalledTimes(0);
  for (const [port, expected] of [
    [{ claimOnce: () => Promise.resolve(true) }, 503],
    [durableRedemption(f.env.CODE_REDEMPTION), 200],
  ] as const) {
    const marked = composeAuth(
      undefined,
      vars.FORGE_API_RESOURCE,
      undefined,
      undefined,
      route,
      port,
    );
    for (const path of ["/callback", "/oauth/token"])
      expect((await marked.route(new Request(`${issuer}${path}`))).status).toBe(
        expected,
      );
  }
}, 30_000);

test("malformed consent bodies return sanitized invalid_request", async () => {
  const f = await fixture();
  for (const type of [
    "application/json",
    "multipart/form-data; boundary=broken",
  ]) {
    const response = await f.worker.fetch(
      new Request(`${issuer}/authorize`, {
        method: "POST",
        headers: { "Content-Type": type },
        body: "clerk-code",
      }),
      f.env,
    );
    await refused(response, f.proof, "invalid_request");
  }
}, 30_000);

test("configured metadata uses the configured issuer despite a mismatched Host", async () => {
  const f = await fixture();
  for (const path of [
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-protected-resource",
  ]) {
    const response = await f.worker.fetch(
      new Request(`${issuer}${path}`, {
        headers: { Host: "lookalike.example" },
      }),
      f.env,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject(
      path.endsWith("protected-resource")
        ? { authorization_servers: [issuer] }
        : { issuer },
    );
    const mismatch = await f.worker.fetch(
      new Request(`https://lookalike.example${path}`),
      f.env,
    );
    expect(mismatch.status).toBe(503);
    expect(await mismatch.json()).toMatchObject({
      error: {
        code: "AUTH_CONFIG_UNAVAILABLE",
        variable: "CLERK_REDIRECT_URI",
      },
    });
  }
}, 30_000);
