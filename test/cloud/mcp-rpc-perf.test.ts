import { timingSafeEqual } from "node:crypto";
import { expect, spyOn, test } from "bun:test";
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";
import { MAX_MCP_BODY, mcpRpc } from "../../cloud/src/mcp-rpc.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { rsaFixture } from "./clerk-mcp.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const FRONTEND = "https://clerk.example.com";
const ORIGIN = "https://w.example";
const PINNED = `${ORIGIN}/p/a/mcp`;
const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;

async function pinnedEnv() {
  const { pem, sign } = await rsaFixture();
  const port = createClerkMcpPort(publishableKey, "sk_test_x", { jwtKey: pem });
  const worker = createWorker(undefined, undefined, false, () => port);
  const env = {
    FORGE_CLOUD_PROJECT: "a",
    FORGE_V3_PROJECTS: "a",
    CLERK_PUBLISHABLE_KEY: publishableKey,
    CLERK_SECRET_KEY: "fixture-secret",
    CLERK_ISSUER: FRONTEND,
    CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
    FORGE_OWNER_SUBJECT: "user_owner",
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () =>
          Promise.resolve(
            Response.json({
              ok: true,
              op: "cloud.block-list",
              status: "OK",
              result: { blocks: [], truncated: false },
              warnings: [],
            }),
          ),
      }),
    },
  };
  const token = await sign({ aud: PINNED, sub: "user_owner" });
  return { worker, env, token };
}

test(
  "pinned /p/<project>/mcp parses the request body once without cloning and preserves 413 and parse errors",
  async () => {
    const { worker, env, token } = await pinnedEnv();
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const request = new Request(PINNED, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body,
    });
    const cloneSpy = spyOn(request, "clone");
    const parseSpy = spyOn(JSON, "parse");
    try {
      const reply = await worker.fetch(request, env);
      expect(reply.status).toBe(200);
      expect(cloneSpy).not.toHaveBeenCalled();
      expect(
        parseSpy.mock.calls.filter(([input]) => input === body),
      ).toHaveLength(1);
    } finally {
      cloneSpy.mockRestore();
      parseSpy.mockRestore();
    }

    const oversized = await worker.fetch(
      new Request(PINNED, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: "x".repeat(MAX_MCP_BODY + 1),
      }),
      env,
    );
    expect(oversized.status).toBe(413);

    const malformed = await worker.fetch(
      new Request(PINNED, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: "{bad json",
      }),
      env,
    );
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
  },
  timeout,
);

test(
  "mcpRpc caches tools/list projections and ETags per tool array, mode, cursor, and policy",
  async () => {
    const run = () => Promise.resolve(Response.json({ ok: true, result: {} }));
    const makeList = (params: Record<string, unknown>, ifNoneMatch?: string) =>
      new Request("https://w.example/mcp", {
        method: "POST",
        headers:
          ifNoneMatch === undefined ? {} : { "If-None-Match": ifNoneMatch },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params,
        }),
      });

    const firstCompact = await mcpRpc(makeList({ mode: "compact" }), run);
    expect(firstCompact.status).toBe(200);
    const compactTag = firstCompact.headers.get("etag");
    expect(compactTag).toMatch(/^W\/"[0-9a-f]+"$/);

    const hit304 = await mcpRpc(
      makeList({ mode: "compact" }, compactTag!),
      run,
    );
    expect(hit304.status).toBe(304);
    expect(hit304.headers.get("etag")).toBe(compactTag);

    const full = await mcpRpc(makeList({ mode: "full" }, compactTag!), run);
    expect(full.status).toBe(200);
    expect(full.headers.get("etag")).not.toBe(compactTag);

    const narrowedPolicy = {
      allows: (name: string) => name === "issue_list",
      called: () => undefined,
    };
    const filtered = await mcpRpc(
      makeList({ mode: "compact" }, compactTag!),
      run,
      narrowedPolicy,
    );
    expect(filtered.status).toBe(200);
    const filteredBody = (await filtered.json()) as {
      result: { tools: { name: string }[] };
    };
    expect(filteredBody.result.tools.map((tool) => tool.name)).toEqual([
      "issue_list",
    ]);

    const denyAllPolicy = {
      allows: () => false,
      called: () => undefined,
    };
    const denied = await mcpRpc(
      makeList({ mode: "compact" }, compactTag!),
      run,
      denyAllPolicy,
    );
    expect(denied.status).toBe(200);
    expect(denied.headers.get("etag")).not.toBe(compactTag);
    const deniedBody = (await denied.json()) as {
      result: { tools: { name: string }[] };
    };
    expect(deniedBody.result.tools).toEqual([]);
  },
  timeout,
);
