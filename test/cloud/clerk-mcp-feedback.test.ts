import { afterEach, expect, test } from "bun:test";
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { rsaFixture } from "./clerk-mcp.fixture.ts";

const ORIGIN = "https://w.example";
const FRONTEND = "https://clerk.example.com";
const PROJECT = "acmeproj";
const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;
const originalFetch = globalThis.fetch;

interface ClerkCall {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | null;
  readonly contentType: string | null;
  readonly body: string;
  readonly signal: unknown;
  readonly redirect: unknown;
}

let clerkCalls: ClerkCall[] = [];
let clerkMode:
  | "ok"
  | "badRequest"
  | "serverError"
  | "timeout"
  | "limited"
  | "unauthorized"
  | "forbidden" = "ok";

function installClerkMock(): void {
  clerkCalls = [];
  clerkMode = "ok";
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    const init = args[1];
    const input = args[0];
    clerkCalls.push({
      url:
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      method: init?.method ?? "GET",
      authorization: new Headers(init?.headers).get("authorization"),
      contentType: new Headers(init?.headers).get("content-type"),
      body: typeof init?.body === "string" ? init.body : "",
      signal: init?.signal,
      redirect: init?.redirect,
    });
    if (clerkMode === "timeout")
      return Promise.reject(new DOMException("timed out", "TimeoutError"));
    if (clerkMode === "unauthorized")
      return Promise.resolve(Response.json({ error: "no" }, { status: 401 }));
    if (clerkMode === "forbidden")
      return Promise.resolve(Response.json({ error: "no" }, { status: 403 }));
    if (clerkMode === "badRequest")
      return Promise.resolve(Response.json({ error: "bad" }, { status: 422 }));
    if (clerkMode === "limited")
      return Promise.resolve(
        Response.json({ error: "slow down" }, { status: 429 }),
      );
    if (clerkMode === "serverError")
      return Promise.resolve(Response.json({ error: "down" }, { status: 503 }));
    return Promise.resolve(
      Response.json(
        { id: "fbk_fixture123", created_at: "2026-12-11T00:00:00.000Z" },
        { status: 200 },
      ),
    );
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const rpc = (method: string, params?: unknown, id: number | null = 1) =>
  JSON.stringify({
    jsonrpc: "2.0",
    ...(id === null ? {} : { id }),
    method,
    ...(params === undefined ? {} : { params }),
  });

const post = (token: string, body: string, project = PROJECT): Request =>
  new Request(`${ORIGIN}/p/${project}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body,
  });

async function setupWorker(members: readonly string[] = ["user_member"]) {
  const { pem, sign } = await rsaFixture();
  const objectCalls: { url: string }[] = [];
  const bucketCalls: { project: string; subject: string }[] = [];
  const bucketStores = new Map<string, Map<string, number>>();
  const memberSet = new Set(members);
  const env = {
    FORGE_CLOUD_PROJECT: PROJECT,
    FORGE_V3_PROJECTS: `${PROJECT},otherproj`,
    CLERK_PUBLISHABLE_KEY: publishableKey,
    CLERK_SECRET_KEY: "fixture-secret",
    CLERK_ISSUER: FRONTEND,
    CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
    FORGE_OWNER_SUBJECT: "user_owner",
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (request: Request) => {
          if (new URL(request.url).pathname.endsWith("/feedback-bucket")) {
            const body = JSON.parse(await request.clone().text()) as {
              subject: string;
            };
            const project = new URL(request.url).pathname.split("/")[2]!;
            bucketCalls.push({ project, subject: body.subject });
            let store = bucketStores.get(project);
            if (store === undefined) {
              store = new Map();
              bucketStores.set(project, store);
            }
            const hour = Math.floor(Date.now() / 3_600_000);
            const key = `${body.subject}:${hour}`;
            const count = store.get(key) ?? 0;
            if (count >= 20)
              return Response.json({ ok: true, value: { allowed: false } });
            store.set(key, count + 1);
            return Response.json({ ok: true, value: { allowed: true } });
          }
          objectCalls.push({ url: request.url });
          return Response.json({
            ok: true,
            op: "x",
            status: "OK",
            result: { id: "forge-1" },
            warnings: [],
          });
        },
      }),
    },
    DIRECTORY: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (request: Request) => {
          const url = new URL(request.url);
          return Promise.resolve(
            Response.json({
              ok: true,
              value: {
                active: memberSet.has(url.searchParams.get("subject") ?? ""),
              },
            }),
          );
        },
      }),
    },
  };
  const port = createClerkMcpPort(publishableKey, "sk_test_x", { jwtKey: pem });
  const worker = createWorker(undefined, undefined, false, () => port);
  const call = (request: Request) => worker.fetch(request, env);
  const token = (sub = "user_member", project = PROJECT) =>
    sign({ aud: `${ORIGIN}/p/${project}/mcp`, sub });
  return { call, token, objectCalls, bucketCalls };
}

const feedbackCall = (name: string, arguments_: unknown) =>
  rpc("tools/call", { name, arguments: arguments_ });

async function callFeedback(
  f: Awaited<ReturnType<typeof setupWorker>>,
  token: string,
  arguments_: unknown,
  project = PROJECT,
): Promise<Response> {
  return f.call(
    post(token, feedbackCall("submit_feedback", arguments_), project),
  );
}

interface McpReply {
  readonly result: {
    readonly isError: boolean;
    readonly structuredContent?: unknown;
    readonly content: readonly { readonly text: string }[];
  };
}

test("tools/list shows submit_feedback with the Clerk feedback schema", async () => {
  const f = await setupWorker();
  const response = await f.call(post(await f.token(), rpc("tools/list")));
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result: {
      tools: {
        name: string;
        inputSchema: {
          properties: Record<
            string,
            { enum?: readonly string[]; description?: string }
          >;
          required?: readonly string[];
        };
        annotations: { readOnlyHint: boolean };
      }[];
    };
  };
  const tool = body.result.tools.find(
    (entry) => entry.name === "submit_feedback",
  );
  expect(tool).toBeDefined();
  expect(tool!.annotations.readOnlyHint).toBe(false);
  expect(Object.keys(tool!.inputSchema.properties)).toEqual([
    "kind",
    "task",
    "description",
    "impact",
    "operation",
    "error",
    "suggestion",
  ]);
  expect(tool!.inputSchema.required).toEqual(["kind", "task", "description"]);
  expect(tool!.inputSchema.properties.kind!.enum).toEqual([
    "missing",
    "broken",
    "confusing",
    "idea",
  ]);
  expect(tool!.inputSchema.properties.impact!.enum).toEqual([
    "blocked",
    "worked_around",
    "friction",
  ]);
  for (const property of Object.values(tool!.inputSchema.properties))
    expect(property.description?.trim().length).toBeGreaterThan(0);
  expect(f.objectCalls).toHaveLength(1);
}, 30_000);

test("submit_feedback redacts planted secrets, paths and names before one Clerk call", async () => {
  installClerkMock();
  const f = await setupWorker(["user_feedback_redact"]);
  const token = await f.token("user_feedback_redact");
  const longTail = "The tool kept failing in the same place. ".repeat(12);
  const response = await callFeedback(f, token, {
    kind: "broken",
    task: "PlantTaskValue in acmeproj",
    description:
      "Cannot open C:\\Users\\alice\\acmeproj\\secret.txt in the acmeproj forge repo " +
      "with token=sk-PlantSecret12345 and API_KEY=HardcodedPlantValue plus " +
      "sk_live_PlantLiveSecret999 sk_test_PlantTestSecret888 pk_live_PlantPub777 " +
      "user_PlantUser8888 org_PlantOrg7777 hex 0123456789abcdef0123456789abcdef01234567 " +
      "long PlantLongTokenValue1234567890 base64 QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWY= " +
      `slug acme-proj acme_proj acme.proj ${longTail}`,
    impact: "blocked",
    operation:
      "acme-proj list command failed at sk_live_PlantLiveSecret999 today",
    error: "request user_PlantUser8888 with pk_live_PlantPub777 failed badly",
    suggestion: "please improve acme_proj messages for org_PlantOrg7777 users",
  });
  expect(response.status).toBe(200);
  const reply = (await response.json()) as McpReply;
  expect(reply.result.isError).toBe(false);
  expect(reply.result.structuredContent).toEqual({
    feedback_id: "fbk_fixture123",
  });
  expect(clerkCalls).toHaveLength(1);
  expect(clerkCalls[0]!.url).toBe("https://api.clerk.com/v1/feedback");
  expect(clerkCalls[0]!.method).toBe("POST");
  expect(clerkCalls[0]!.authorization).toBe("Bearer fixture-secret");
  expect(clerkCalls[0]!.contentType).toBe("application/json");
  expect(clerkCalls[0]!.signal).toBeInstanceOf(AbortSignal);
  expect(clerkCalls[0]!.redirect).toBe("manual");
  const payloadText = clerkCalls[0]!.body;
  for (const planted of [
    "PlantSecret12345",
    "HardcodedPlantValue",
    "ghp_PlantSecret987",
    "sk_live_PlantLiveSecret999",
    "sk_test_PlantTestSecret888",
    "pk_live_PlantPub777",
    "user_PlantUser8888",
    "org_PlantOrg7777",
    "0123456789abcdef0123456789abcdef01234567",
    "PlantLongTokenValue1234567890",
    "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWY=",
    "acme-proj",
    "acme_proj",
    "acme.proj",
    "PlantTaskValue",
    "alice",
    "secret.txt",
    "acmeproj",
    "forge",
    "/var/lib/private",
    "output.log",
    "C:\\Private",
    "error.txt",
  ]) {
    expect(payloadText.toLowerCase()).not.toContain(planted.toLowerCase());
  }
  const payload = JSON.parse(payloadText) as {
    kind: string;
    task: string;
    description: string;
    impact: string;
    operation: string;
    error: string;
    suggestion: string;
    source: unknown;
    reporter: unknown;
  };
  expect(payload.source).toEqual({ type: "mcp" });
  expect(payload.reporter).toEqual({ type: "agent" });
  expect(payload.kind).toBe("broken");
  expect(payload.task).toBe("Using the hosted MCP server");
  expect(payload.impact).toBe("blocked");
  expect(Array.from(payload.description).length).toBeLessThanOrEqual(300);
  expect(payload.description).toContain("Cannot open");
  expect(payload.operation).not.toBe("[redacted]");
  expect(payload.operation).toContain("list command failed");
  expect(payload.operation).toContain("today");
  expect(payload.error).not.toBe("[redacted]");
  expect(payload.error).toContain("request");
  expect(payload.error).toContain("failed badly");
  expect(payload.suggestion).not.toBe("[redacted]");
  expect(payload.suggestion).toContain("please improve");
  expect(payload.suggestion).toContain("messages");
  expect(f.objectCalls).toHaveLength(0);
  expect(f.bucketCalls).toEqual([
    { project: PROJECT, subject: "user_feedback_redact" },
  ]);
}, 30_000);

test("buckets are separate per subject and per project and the 21st call makes no Clerk fetch", async () => {
  installClerkMock();
  const f = await setupWorker(["user_feedback_alpha", "user_feedback_beta"]);
  const valid = {
    kind: "idea",
    task: "anything",
    description: "A small suggestion",
  };
  const alpha = await f.token("user_feedback_alpha");
  for (let index = 0; index < 20; index += 1) {
    const reply = (await (
      await callFeedback(f, alpha, valid)
    ).json()) as McpReply;
    expect(reply.result.structuredContent).toEqual({
      feedback_id: "fbk_fixture123",
    });
  }
  const limited = (await (
    await callFeedback(f, alpha, valid)
  ).json()) as McpReply;
  expect(limited.result.isError).toBe(true);
  expect(limited.result.structuredContent).toEqual({
    status: "rate_limited",
    reason: "local_rate_limit",
  });
  expect(clerkCalls).toHaveLength(20);
  const beta = (await (
    await callFeedback(f, await f.token("user_feedback_beta"), valid)
  ).json()) as McpReply;
  expect(beta.result.structuredContent).toEqual({
    feedback_id: "fbk_fixture123",
  });
  const otherProject = (await (
    await callFeedback(
      f,
      await f.token("user_feedback_alpha", "otherproj"),
      valid,
      "otherproj",
    )
  ).json()) as McpReply;
  expect(otherProject.result.structuredContent).toEqual({
    feedback_id: "fbk_fixture123",
  });
  expect(clerkCalls).toHaveLength(22);
  expect(f.objectCalls).toHaveLength(0);
  expect(
    f.bucketCalls.filter((entry) => entry.project === PROJECT),
  ).toHaveLength(22);
  expect(
    f.bucketCalls.filter((entry) => entry.project === "otherproj"),
  ).toEqual([{ project: "otherproj", subject: "user_feedback_alpha" }]);
}, 30_000);

test("a 60 KB pathological description is clipped before redaction", async () => {
  installClerkMock();
  const f = await setupWorker(["user_feedback_pathological"]);
  const token = await f.token("user_feedback_pathological");
  const response = await callFeedback(f, token, {
    kind: "broken",
    task: "anything",
    description: `Broken ${"a/".repeat(30_000)} tail`,
  });
  expect(response.status).toBe(200);
  const reply = (await response.json()) as McpReply;
  expect(reply.result.structuredContent).toEqual({
    feedback_id: "fbk_fixture123",
  });
  expect(clerkCalls).toHaveLength(1);
  const payload = JSON.parse(clerkCalls[0]!.body) as { description: string };
  expect(payload.description).toContain("Broken");
  expect(Array.from(payload.description).length).toBeLessThanOrEqual(300);
  expect(payload.description).not.toContain("a/".repeat(50));
}, 30_000);

test("a token for another project audience makes no Clerk or bucket call", async () => {
  installClerkMock();
  const f = await setupWorker(["user_feedback_alpha"]);
  const response = await callFeedback(
    f,
    await f.token("user_feedback_alpha", "otherproj"),
    {
      kind: "broken",
      task: "anything",
      description: "Something broke",
    },
  );
  expect(response.status).toBe(401);
  expect(clerkCalls).toHaveLength(0);
  expect(f.bucketCalls).toHaveLength(0);
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);

test("a non-member gets 403 and no Clerk call", async () => {
  installClerkMock();
  const f = await setupWorker([]);
  const response = await callFeedback(
    f,
    await f.token("user_feedback_stranger"),
    {
      kind: "broken",
      task: "anything",
      description: "Something broke",
    },
  );
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: "forbidden" });
  expect(clerkCalls).toHaveLength(0);
  expect(f.bucketCalls).toHaveLength(0);
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);

test("Clerk 401 and 403 are unconfirmed, other 4xx rejected, 5xx and timeout unconfirmed, each with one call only", async () => {
  installClerkMock();
  const f = await setupWorker(["user_feedback_outcomes"]);
  const token = await f.token("user_feedback_outcomes");
  const valid = {
    kind: "confusing",
    task: "anything",
    description: "The message was confusing",
  };
  const invalidReply = (await (
    await callFeedback(f, token, { ...valid, kind: "bogus" })
  ).json()) as McpReply;
  expect(invalidReply.result.structuredContent).toEqual({
    status: "rejected",
    reason: "invalid_input",
    invalidField: "kind",
  });
  expect(clerkCalls).toHaveLength(0);
  const segments = [
    [
      "badRequest",
      { status: "rejected", reason: "upstream_status", upstreamStatus: 422 },
    ],
    [
      "unauthorized",
      { status: "unconfirmed", reason: "upstream_auth", upstreamStatus: 401 },
    ],
    [
      "forbidden",
      { status: "unconfirmed", reason: "upstream_auth", upstreamStatus: 403 },
    ],
    [
      "serverError",
      {
        status: "unconfirmed",
        reason: "upstream_status",
        upstreamStatus: 503,
      },
    ],
    ["timeout", { status: "unconfirmed", reason: "upstream_timeout" }],
    [
      "limited",
      {
        status: "rate_limited",
        reason: "upstream_rate_limit",
        upstreamStatus: 429,
      },
    ],
  ] as const;
  for (const [mode, outcome] of segments) {
    clerkMode = mode;
    const before = clerkCalls.length;
    const reply = (await (
      await callFeedback(f, token, valid)
    ).json()) as McpReply;
    expect(reply.result.isError).toBe(true);
    expect(reply.result.structuredContent).toEqual(outcome);
    expect(clerkCalls).toHaveLength(before + 1);
  }
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);
