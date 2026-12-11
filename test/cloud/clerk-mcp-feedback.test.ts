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
}

let clerkCalls: ClerkCall[] = [];
let clerkMode: "ok" | "badRequest" | "serverError" | "timeout" | "limited" =
  "ok";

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
    });
    if (clerkMode === "timeout") return Promise.reject(new Error("timed out"));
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

const post = (token: string, body: string): Request =>
  new Request(`${ORIGIN}/p/${PROJECT}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body,
  });

async function setupWorker(members: readonly string[] = ["user_member"]) {
  const { pem, sign } = await rsaFixture();
  const objectCalls: { url: string }[] = [];
  const memberSet = new Set(members);
  const env = {
    FORGE_CLOUD_PROJECT: PROJECT,
    FORGE_V3_PROJECTS: `${PROJECT},otherproj`,
    CLERK_PUBLISHABLE_KEY: publishableKey,
    CLERK_SECRET_KEY: "fixture-secret",
    CLERK_ISSUER: FRONTEND,
    FORGE_OWNER_SUBJECT: "user_owner",
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (request: Request) => {
          objectCalls.push({ url: request.url });
          return Promise.resolve(
            Response.json({
              ok: true,
              op: "x",
              status: "OK",
              result: { id: "forge-1" },
              warnings: [],
            }),
          );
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
  const token = (sub = "user_member") =>
    sign({ aud: `${ORIGIN}/p/${PROJECT}/mcp`, sub });
  return { call, token, objectCalls };
}

const feedbackCall = (name: string, arguments_: unknown) =>
  rpc("tools/call", { name, arguments: arguments_ });

async function callFeedback(
  f: Awaited<ReturnType<typeof setupWorker>>,
  token: string,
  arguments_: unknown,
): Promise<Response> {
  return f.call(post(token, feedbackCall("submit_feedback", arguments_)));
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
          properties: Record<string, { enum?: readonly string[] }>;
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
  expect(f.objectCalls).toHaveLength(0);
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
      `with token=sk-PlantSecret12345 and API_KEY=HardcodedPlantValue ${longTail}`,
    impact: "blocked",
    operation: "acmeproj forge list at /var/lib/private/output.log",
    error: "failed ghp_PlantSecret987 at C:\\Private\\error.txt",
    suggestion:
      "fix the acmeproj forge repo without leaking sk-PlantSecret12345",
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
  const payloadText = clerkCalls[0]!.body;
  for (const planted of [
    "PlantSecret12345",
    "HardcodedPlantValue",
    "ghp_PlantSecret987",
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
  };
  expect(payload.kind).toBe("broken");
  expect(payload.task).toBe("Using the hosted MCP server");
  expect(payload.impact).toBe("blocked");
  expect(Array.from(payload.description).length).toBeLessThanOrEqual(300);
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);

test("the per subject and project bucket returns rate_limited on the 21st call with no Clerk fetch", async () => {
  installClerkMock();
  const f = await setupWorker(["user_feedback_bucket"]);
  const token = await f.token("user_feedback_bucket");
  const outcomes: unknown[] = [];
  for (let index = 0; index < 21; index += 1) {
    const response = await callFeedback(f, token, {
      kind: "idea",
      task: "anything",
      description: "A small suggestion",
    });
    expect(response.status).toBe(200);
    const reply = (await response.json()) as McpReply;
    outcomes.push(reply.result.structuredContent);
    if (index === 20) expect(reply.result.isError).toBe(true);
  }
  expect(outcomes.slice(0, 20)).toEqual(
    Array.from({ length: 20 }, () => ({ feedback_id: "fbk_fixture123" })),
  );
  expect(outcomes[20]).toEqual({ status: "rate_limited" });
  expect(clerkCalls).toHaveLength(20);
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
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);

test("Clerk 4xx is rejected, 5xx and timeout are unconfirmed, each with one call only", async () => {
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
  });
  expect(clerkCalls).toHaveLength(0);
  const segments = [
    ["badRequest", "rejected"],
    ["serverError", "unconfirmed"],
    ["timeout", "unconfirmed"],
    ["limited", "rate_limited"],
  ] as const;
  for (const [mode, status] of segments) {
    clerkMode = mode;
    const before = clerkCalls.length;
    const reply = (await (
      await callFeedback(f, token, valid)
    ).json()) as McpReply;
    expect(reply.result.isError).toBe(true);
    expect(reply.result.structuredContent).toEqual({ status });
    expect(clerkCalls).toHaveLength(before + 1);
  }
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);
