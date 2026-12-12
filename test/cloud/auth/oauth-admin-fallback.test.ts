import { expect, mock, test } from "bun:test";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: crypto.timingSafeEqual.bind(crypto),
  });
await mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
await mock.module("@cloudflare/workers-oauth-provider", () => {
  class AuthorizationError extends Error {
    readonly code: string;
    constructor(code: string) {
      super(code);
      this.code = code;
    }
  }
  class OAuthAuthorizationServer {
    constructor() {
      throw new Error("injected OAuth protocol failure");
    }
  }
  return { AuthorizationError, OAuthAuthorizationServer };
});
const { createConfiguredWorker } =
  await import("../../../cloud/src/adapters/workers-oauth/compose.ts");

const issuer = "https://auth.example";

function fixture() {
  const projectCalls: string[] = [];
  const durable = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: () => Promise.resolve(new Response(null, { status: 200 })),
    }),
  };
  const env = {
    CLERK_ISSUER: "https://clerk.example",
    CLERK_CLIENT_ID: "public-client",
    CLERK_REDIRECT_URI: `${issuer}/callback`,
    FORGE_API_RESOURCE: "https://api.example/a",
    OAUTH_TIMEOUT_MS: "5000",
    FORGE_CLOUD_PROJECT: "a",
    ADMIN_TOKEN: "fixture-admin",
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (request: Request) => {
          projectCalls.push(request.url);
          return Promise.resolve(
            Response.json({ ok: true, value: { initialized: false } }),
          );
        },
      }),
    },
    OAUTH_KV: {
      get: () => Promise.resolve(null),
      put: () => Promise.resolve(),
      delete: () => Promise.resolve(),
      list: () => Promise.resolve({ keys: [], list_complete: true }),
    },
    GRANT_STATE: durable,
    CODE_REDEMPTION: durable,
  };
  return { env, projectCalls };
}

test("an opaque admin bearer survives OAuth protocol misconfiguration", async () => {
  const f = fixture();
  const worker = createConfiguredWorker();
  const response = await worker.fetch(
    new Request(`${issuer}/p/a/status`, {
      headers: { authorization: "Bearer fixture-admin" },
    }),
    f.env,
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    ok: true,
    value: { initialized: false },
  });
  expect(f.projectCalls).toEqual([`${issuer}/p/a/status`]);
}, 30_000);

test("a non-admin OAuth request keeps the protocol refusal", async () => {
  const f = fixture();
  const worker = createConfiguredWorker();
  const response = await worker.fetch(
    new Request(`${issuer}/oauth/token`, { method: "POST" }),
    f.env,
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: { code: "AUTH_CONFIG_UNAVAILABLE", variable: "OAUTH_PROTOCOL" },
  });
  expect(f.projectCalls).toEqual([]);
}, 30_000);

test("a JWT-shaped bearer under OAuth protocol misconfiguration is refused as unavailable and makes no project call", async () => {
  const f = fixture();
  const worker = createConfiguredWorker();
  const response = await worker.fetch(
    new Request(`${issuer}/p/a/status`, {
      headers: {
        authorization:
          "Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyX2F0dGFja2VyIn0.c2ln",
      },
    }),
    f.env,
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: { code: "AUTH_CONFIG_UNAVAILABLE", variable: "OAUTH_PROTOCOL" },
  });
  expect(f.projectCalls).toEqual([]);
}, 30_000);
