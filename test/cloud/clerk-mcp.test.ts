import { expect, mock, test } from "bun:test";
import {
  clerkFrontendApiUrl,
  clerkMcpConfig,
  clerkMcpRoute,
  isClerkMcpRoute,
  isClerkPublishableKey,
  type ClerkMcpPort,
} from "../../cloud/src/clerk-mcp.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";

await mock.module("cloudflare:workers", () => ({
  WorkerEntrypoint: class {},
}));
const { createConfiguredWorker } =
  await import("../../cloud/src/adapters/workers-oauth/compose.ts");
const { default: productionWorker } = await import("../../cloud/entry.ts");

const publishableKey = (host: string): string =>
  `pk_test_${btoa(`${host}$`).replaceAll("=", "")}`;
const ORIGIN = "https://w.example";
const FRONTEND = "https://clerk.example.com";

const envFor = (project: string) => ({
  FORGE_CLOUD_PROJECT: project,
  CLERK_PUBLISHABLE_KEY: publishableKey("clerk.example.com"),
  CLERK_SECRET_KEY: "fixture-secret",
});

const audiencePort = (seen: string[]): ClerkMcpPort => ({
  verify: (request, resourceUrl) => {
    seen.push(resourceUrl);
    const token = request.headers.get("authorization")?.slice(7) ?? "";
    return Promise.resolve(
      token === `aud:${resourceUrl}`
        ? { kind: "verified" }
        : { kind: "invalid_token" },
    );
  },
});

const post = (project: string, token?: string): Request =>
  new Request(`${ORIGIN}/p/${project}/mcp`, {
    method: "POST",
    headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
    body: "{}",
  });

test("metadata is exact for two project paths with distinct resources", async () => {
  for (const project of ["a", "b"]) {
    const response = await clerkMcpRoute(
      new Request(
        `${ORIGIN}/.well-known/oauth-protected-resource/p/${project}/mcp`,
      ),
      envFor(project),
    );
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({
      resource: `${ORIGIN}/p/${project}/mcp`,
      authorization_servers: [FRONTEND],
      bearer_methods_supported: ["header"],
    });
    expect(response!.headers.get("Cache-Control")).toBe("max-age=3600");
    expect(response!.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response!.headers.get("Access-Control-Allow-Methods")).toContain(
      "GET",
    );
    expect(response!.headers.get("Access-Control-Allow-Methods")).toContain(
      "OPTIONS",
    );
  }
  const options = await clerkMcpRoute(
    new Request(`${ORIGIN}/.well-known/oauth-protected-resource/p/a/mcp`, {
      method: "OPTIONS",
    }),
    envFor("a"),
  );
  expect(options?.status).toBe(200);
  expect(await options!.json()).toEqual({
    resource: `${ORIGIN}/p/a/mcp`,
    authorization_servers: [FRONTEND],
    bearer_methods_supported: ["header"],
  });
}, 5_000);

test("metadata for a non-admitted project is 404", async () => {
  const response = await clerkMcpRoute(
    new Request(`${ORIGIN}/.well-known/oauth-protected-resource/p/b/mcp`),
    envFor("a"),
  );
  expect(response?.status).toBe(404);
}, 5_000);

test("a multi-project selector admits each listed MCP metadata resource only", async () => {
  const env = { ...envFor("a"), FORGE_V3_PROJECTS: "a,b" };
  const admitted = await clerkMcpRoute(
    new Request(`${ORIGIN}/.well-known/oauth-protected-resource/p/b/mcp`),
    env,
  );
  expect(admitted?.status).toBe(200);
  expect(await admitted!.json()).toEqual({
    resource: `${ORIGIN}/p/b/mcp`,
    authorization_servers: [FRONTEND],
    bearer_methods_supported: ["header"],
  });
  const unlisted = await clerkMcpRoute(
    new Request(`${ORIGIN}/.well-known/oauth-protected-resource/p/c/mcp`),
    env,
  );
  expect(unlisted?.status).toBe(404);
}, 5_000);

test("an invalid project name never reaches the MCP handler", async () => {
  const worker = createWorker();
  const response = await worker.fetch(
    new Request(`${ORIGIN}/.well-known/oauth-protected-resource/p/a!/mcp`),
    envFor("a") as never,
  );
  expect(response.status).toBe(404);
  expect(
    isClerkMcpRoute(
      new Request(`${ORIGIN}/.well-known/oauth-protected-resource/p/a!/mcp`),
    ),
  ).toBe(false);
}, 5_000);

test("missing authorization is a 401 challenge without an error", async () => {
  const response = await clerkMcpRoute(
    post("a"),
    envFor("a"),
    audiencePort([]),
  );
  expect(response?.status).toBe(401);
  expect(response!.headers.get("WWW-Authenticate")).toBe(
    `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/p/a/mcp"`,
  );
  expect(response!.headers.get("WWW-Authenticate")).not.toContain("error=");
}, 5_000);

test("a rejected token is a 401 with invalid_token", async () => {
  const response = await clerkMcpRoute(
    post("a", "not-a-token"),
    envFor("a"),
    audiencePort([]),
  );
  expect(response?.status).toBe(401);
  expect(response!.headers.get("WWW-Authenticate")).toBe(
    `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/p/a/mcp", error="invalid_token"`,
  );
}, 5_000);

test("Clerk unavailable is a 500 server_error without a challenge", async () => {
  const port: ClerkMcpPort = {
    verify: () => Promise.resolve({ kind: "unavailable" }),
  };
  const response = await clerkMcpRoute(
    post("a", "some-token"),
    envFor("a"),
    port,
  );
  expect(response?.status).toBe(500);
  expect(await response!.json()).toEqual({ error: "server_error" });
  expect(response!.headers.get("WWW-Authenticate")).toBeNull();
}, 5_000);

test("GET and DELETE on the MCP route are 405", async () => {
  for (const method of ["GET", "DELETE"]) {
    const response = await clerkMcpRoute(
      new Request(`${ORIGIN}/p/a/mcp`, { method }),
      envFor("a"),
      audiencePort([]),
    );
    expect(response?.status).toBe(405);
  }
}, 5_000);

test("missing either key turns every MCP route off with 404", async () => {
  const noSecret = {
    FORGE_CLOUD_PROJECT: "a",
    CLERK_PUBLISHABLE_KEY: publishableKey("clerk.example.com"),
  };
  const neither = { FORGE_CLOUD_PROJECT: "a" };
  for (const env of [noSecret, neither]) {
    expect(
      (
        await clerkMcpRoute(
          new Request(`${ORIGIN}/.well-known/oauth-protected-resource/p/a/mcp`),
          env,
        )
      )?.status,
    ).toBe(404);
    expect(
      (await clerkMcpRoute(post("a", "tok"), env, audiencePort([])))?.status,
    ).toBe(404);
  }
}, 5_000);

test("a verified token is 501 until tools land", async () => {
  const response = await clerkMcpRoute(
    post("a", `aud:${ORIGIN}/p/a/mcp`),
    envFor("a"),
    audiencePort([]),
  );
  expect(response?.status).toBe(501);
  expect(await response!.json()).toEqual({ error: "not_implemented" });
}, 5_000);

test("a token for one project audience is rejected on another project", async () => {
  const seen: string[] = [];
  const response = await clerkMcpRoute(
    post("b", `aud:${ORIGIN}/p/a/mcp`),
    envFor("b"),
    audiencePort(seen),
  );
  expect(response?.status).toBe(401);
  expect(response!.headers.get("WWW-Authenticate")).toContain(
    'error="invalid_token"',
  );
  expect(seen).toEqual([`${ORIGIN}/p/b/mcp`]);
}, 5_000);

test("the bare protected-resource route is not intercepted", async () => {
  const request = new Request(`${ORIGIN}/.well-known/oauth-protected-resource`);
  expect(isClerkMcpRoute(request)).toBe(false);
  expect(await clerkMcpRoute(request, envFor("a"))).toBeUndefined();
}, 5_000);

test("publishable keys decode to the frontend API URL", () => {
  const key = publishableKey("clerk.example.com");
  expect(isClerkPublishableKey(key)).toBe(true);
  expect(clerkFrontendApiUrl(key)).toBe(FRONTEND);
  expect(isClerkPublishableKey("pk_test_garbage")).toBe(false);
  expect(isClerkPublishableKey("sk_test_abc")).toBe(false);
  expect(
    clerkMcpConfig({ CLERK_PUBLISHABLE_KEY: "nope", CLERK_SECRET_KEY: "x" }),
  ).toBeUndefined();
  expect(clerkMcpConfig(envFor("a"))?.frontendApiUrl).toBe(FRONTEND);
}, 5_000);

test("the adapter maps authenticate results without network calls", async () => {
  const calls: { resourceUrl: string }[] = [];
  const make = (
    result:
      | {
          isAuthenticated: boolean;
          reason?: string | null;
          message?: string | null;
        }
      | Error,
  ) =>
    createClerkMcpPort(publishableKey("clerk.example.com"), "fixture-secret", {
      authenticate: (_request, options) => {
        calls.push({ resourceUrl: options.audience });
        expect(options.acceptsToken).toBe("oauth_token");
        return result instanceof Error
          ? Promise.reject(result)
          : Promise.resolve(result);
      },
    });
  const request = post("a", "tok");
  const resource = `${ORIGIN}/p/a/mcp`;
  expect(
    await make({ isAuthenticated: true }).verify(request, resource),
  ).toEqual({
    kind: "verified",
  });
  expect(
    await make({
      isAuthenticated: false,
      reason: "token-verification-failed",
      message: "Token verification failed",
    }).verify(request, resource),
  ).toEqual({ kind: "invalid_token" });
  expect(
    await make({
      isAuthenticated: false,
      reason: "token-verification-failed",
      message: "fetch failed",
    }).verify(request, resource),
  ).toEqual({ kind: "unavailable" });
  expect(
    await make({
      isAuthenticated: false,
      reason: "jwk-remote-failed-to-load",
    }).verify(request, resource),
  ).toEqual({ kind: "unavailable" });
  const unavailableError = Object.assign(new Error("down"), { status: 503 });
  expect(await make(unavailableError).verify(request, resource)).toEqual({
    kind: "unavailable",
  });
  const rejectedError = Object.assign(new Error("bad"), { status: 401 });
  expect(await make(rejectedError).verify(request, resource)).toEqual({
    kind: "invalid_token",
  });
  const kidError = Object.assign(new Error("Unable to find a signing key"), {
    reason: "jwk-kid-mismatch",
  });
  expect(await make(kidError).verify(request, resource)).toEqual({
    kind: "invalid_token",
  });
  const networkError = Object.assign(new Error("connect failed"), {
    code: "ECONNRESET",
  });
  expect(await make(networkError).verify(request, resource)).toEqual({
    kind: "unavailable",
  });
  expect(calls.every((call) => call.resourceUrl === resource)).toBe(true);
}, 5_000);

test("token-controlled verification messages stay invalid_token", async () => {
  const portFor = (message: string): ClerkMcpPort =>
    createClerkMcpPort(publishableKey("clerk.example.com"), "fixture-secret", {
      authenticate: () =>
        Promise.resolve({
          isAuthenticated: false,
          reason: "token-verification-failed",
          message,
        }),
    });
  const messages = [
    "Unable to find a signing key in JWKS that matches the kid='forged' of the provided session token.",
    'Invalid JWT audience claim (aud) "https://evil/fetch". Is not included in "https://network-x.example/p/a/mcp".',
  ];
  for (const message of messages) {
    const response = await clerkMcpRoute(
      post("a", "tok"),
      envFor("a"),
      portFor(message),
    );
    expect(response?.status).toBe(401);
    expect(response!.headers.get("WWW-Authenticate")).toContain(
      'error="invalid_token"',
    );
  }
}, 5_000);

test("the legacy worker runs MCP before the device-token gate", async () => {
  const worker = createWorker(undefined, undefined, false, () =>
    audiencePort([]),
  );
  const metadata = await worker.fetch(
    new Request(`${ORIGIN}/.well-known/oauth-protected-resource/p/a/mcp`),
    envFor("a") as never,
  );
  expect(metadata.status).toBe(200);
  const verified = await worker.fetch(
    post("a", `aud:${ORIGIN}/p/a/mcp`),
    envFor("a") as never,
  );
  expect(verified.status).toBe(501);
  const missing = await worker.fetch(post("a"), envFor("a") as never);
  expect(missing.status).toBe(401);
  expect(missing.headers.get("WWW-Authenticate")).toContain(
    "resource_metadata=",
  );
}, 5_000);

test("the configured worker runs MCP before OAuth handling", async () => {
  const configured = createConfiguredWorker(undefined, {
    clerkMcp: () => audiencePort([]),
  });
  const env = {
    ...envFor("a"),
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () => Promise.resolve(new Response("unused")),
      }),
    },
  } as never;
  const metadata = await configured.fetch(
    new Request(`${ORIGIN}/.well-known/oauth-protected-resource/p/a/mcp`),
    env,
  );
  expect(metadata.status).toBe(200);
  expect(await metadata.json()).toEqual({
    resource: `${ORIGIN}/p/a/mcp`,
    authorization_servers: [FRONTEND],
    bearer_methods_supported: ["header"],
  });
  const verified = await configured.fetch(
    post("a", `aud:${ORIGIN}/p/a/mcp`),
    env,
  );
  expect(verified.status).toBe(501);
  const missing = await configured.fetch(post("a"), env);
  expect(missing.status).toBe(401);
  expect(missing.headers.get("WWW-Authenticate")).toBe(
    `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/p/a/mcp"`,
  );
}, 30_000);

const b64url = (value: string | Uint8Array): string =>
  Buffer.from(value).toString("base64url");

async function rsaFixture() {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const spki = new Uint8Array(
    await crypto.subtle.exportKey("spki", pair.publicKey),
  );
  const pem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(spki)
    .toString("base64")
    .replace(/(.{64})/g, "$1\n")}\n-----END PUBLIC KEY-----`;
  const sign = async (
    claims: Record<string, unknown>,
    typ = "at+jwt",
  ): Promise<string> => {
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: "RS256", typ, kid: "local" }));
    const payload = b64url(
      JSON.stringify({
        iss: FRONTEND,
        sub: "user_test",
        iat: now - 60,
        nbf: now - 60,
        exp: now + 3600,
        ...claims,
      }),
    );
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    return `${header}.${payload}.${b64url(new Uint8Array(signature))}`;
  };
  return { pem, sign };
}

test("the real client verifies locally signed oauth tokens by audience", async () => {
  const { pem, sign } = await rsaFixture();
  const port = createClerkMcpPort(
    publishableKey("clerk.example.com"),
    "sk_test_x",
    {
      jwtKey: pem,
    },
  );
  const resourceA = `${ORIGIN}/p/a/mcp`;
  const valid = await clerkMcpRoute(
    post("a", await sign({ aud: resourceA })),
    envFor("a"),
    port,
  );
  expect(valid?.status).toBe(501);
  const wrongAudience = await clerkMcpRoute(
    post("a", await sign({ aud: `${ORIGIN}/p/b/mcp` })),
    envFor("a"),
    port,
  );
  expect(wrongAudience?.status).toBe(401);
  expect(wrongAudience!.headers.get("WWW-Authenticate")).toContain(
    'error="invalid_token"',
  );
  const noAudience = await clerkMcpRoute(
    post("a", await sign({})),
    envFor("a"),
    port,
  );
  expect(noAudience?.status).toBe(401);
  expect(noAudience!.headers.get("WWW-Authenticate")).toContain(
    'error="invalid_token"',
  );
  const now = Math.floor(Date.now() / 1000);
  const expired = await clerkMcpRoute(
    post(
      "a",
      await sign({
        aud: resourceA,
        exp: now - 3600,
        iat: now - 7200,
        nbf: now - 7200,
      }),
    ),
    envFor("a"),
    port,
  );
  expect(expired?.status).toBe(401);
  expect(expired!.headers.get("WWW-Authenticate")).toContain(
    'error="invalid_token"',
  );
  const sessionStyle = await clerkMcpRoute(
    post("a", await sign({ aud: resourceA }, "JWT")),
    envFor("a"),
    port,
  );
  expect(sessionStyle?.status).toBe(401);
  expect(sessionStyle!.headers.get("WWW-Authenticate")).toContain(
    'error="invalid_token"',
  );
}, 30_000);

test("a JWKS load failure is a 500 without a challenge", async () => {
  const port = createClerkMcpPort(
    publishableKey("clerk.example.com"),
    "sk_test_x",
    {
      authenticate: () =>
        Promise.resolve({
          isAuthenticated: false,
          reason: "token-verification-failed",
          message: "Failed to load JWKS from Clerk Backend or Frontend API.",
        }),
    },
  );
  const response = await clerkMcpRoute(post("a", "tok"), envFor("a"), port);
  expect(response?.status).toBe(500);
  expect(await response!.json()).toEqual({ error: "server_error" });
  expect(response!.headers.get("WWW-Authenticate")).toBeNull();
}, 5_000);

test("the production default export serves MCP metadata and challenges", async () => {
  const env = {
    FORGE_CLOUD_PROJECT: "a",
    CLERK_PUBLISHABLE_KEY: publishableKey("clerk.example.com"),
    CLERK_SECRET_KEY: "sk_test_fixture",
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () => Promise.resolve(new Response("unused")),
      }),
    },
  } as never;
  const metadata = await productionWorker.fetch(
    new Request(`${ORIGIN}/.well-known/oauth-protected-resource/p/a/mcp`),
    env,
  );
  expect(metadata.status).toBe(200);
  expect(await metadata.json()).toEqual({
    resource: `${ORIGIN}/p/a/mcp`,
    authorization_servers: [FRONTEND],
    bearer_methods_supported: ["header"],
  });
  const missing = await productionWorker.fetch(post("a"), env);
  expect(missing.status).toBe(401);
  expect(missing.headers.get("WWW-Authenticate")).toBe(
    `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/p/a/mcp"`,
  );
  const invalid = await productionWorker.fetch(post("a", "not-a-token"), env);
  expect(invalid.status).toBe(401);
  expect(invalid.headers.get("WWW-Authenticate")).toBe(
    `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/p/a/mcp", error="invalid_token"`,
  );
  expect(await invalid.json()).toEqual({ error: "invalid_token" });
  const off = await productionWorker.fetch(
    new Request(`${ORIGIN}/.well-known/oauth-protected-resource/p/a/mcp`),
    { FORGE_CLOUD_PROJECT: "a" } as never,
  );
  expect(off.status).toBe(404);
}, 30_000);
