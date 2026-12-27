import { transactionalKv } from "../../cloud/conformance/storage.ts";
import { timingSafeEqual } from "node:crypto";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  clerkMcpRoute,
  type ClerkMcpEnv,
  type ClerkMcpPort,
} from "../../cloud/src/clerk-mcp.ts";
import {
  COMMAND_PROJECT_LIMIT,
  COMMAND_RATE_WINDOW_MS,
  COMMAND_TOKEN_LIMIT,
  COMMAND_WRITE_PROJECT_LIMIT,
  COMMAND_WRITE_TOKEN_LIMIT,
  createCommandRateLimiter,
  mcpRateLimitKey,
  type CommandRateLimitOptions,
} from "../../cloud/src/command-rate-limit.ts";
import { commandKind } from "../../cloud/src/issue-commands.ts";
import { Project } from "../../cloud/src/project.ts";
import type { DurableStorage } from "../../cloud/src/store.ts";
import { approverOf } from "../../cloud/src/tokens.ts";
import { guardFixture, noWrites } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const baseTime = Date.parse("2026-12-22T09:00:00.000Z");
const issuer = "https://clerk.example.test";
const publishableKey = `pk_test_${btoa("clerk.example.test$")}`;
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const actor = { kind: "agent", id: "tester" };
const sqlMutation = /^\s*(ALTER|CREATE|DELETE|DROP|INSERT|REPLACE|UPDATE)\b/i;

function makeV2Fixture(commandRateLimit?: CommandRateLimitOptions) {
  const db = new Database(":memory:");
  const kv = new Map<string, unknown>();
  let sqlWrites = 0;
  let kvWrites = 0;
  let now = Date.now();
  const storage: DurableStorage = {
    sql: {
      exec: (statement, ...bindings) => {
        if (sqlMutation.test(statement)) sqlWrites += 1;
        const rows = db
          .query(statement)
          .all(...(bindings as (string | number | Uint8Array | null)[]));
        return { toArray: () => rows as Record<string, unknown>[] };
      },
    },
    ...transactionalKv(
      kv,
      (body) => db.transaction(body)(),
      () => {
        kvWrites += 1;
      },
    ),
    get: (key) => Promise.resolve(kv.get(key)),
    delete: (key) => {
      kvWrites += 1;
      return Promise.resolve(kv.delete(key));
    },
    setAlarm: () => Promise.resolve(),
  };
  const project = new Project(
    { storage },
    env,
    {},
    {
      clock: () => now,
      ...(commandRateLimit === undefined ? {} : { commandRateLimit }),
    },
  );
  const issue = async (device: string) => {
    const res = await project.fetch(
      new Request("https://cloud.test/p/a/devices", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device, ttlMs: 86_400_000 }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { value: { id: string; token: string } };
    return body.value;
  };
  const command = (token: string, requestId: string, op = "issue.list") =>
    project.fetch(
      new Request("https://cloud.test/p/a/command", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          requestId,
          op,
          input:
            op === "issue.create"
              ? { title: requestId }
              : op === "lane.stop"
                ? { all: true }
                : {},
          context: { actor },
        }),
      }),
    );
  const resetWrites = () => {
    sqlWrites = 0;
    kvWrites = 0;
  };
  return {
    issue,
    command,
    resetWrites,
    writes: () => ({ sqlWrites, kvWrites }),
    advance: (ms: number) => {
      now += ms;
    },
    receiptCount: () =>
      Number(
        (
          db
            .query("SELECT COUNT(*) AS n FROM domain_cloud_command_receipts")
            .get() as { n: number }
        ).n,
      ),
  };
}

function makeV3Fixture(commandRateLimit?: CommandRateLimitOptions) {
  const base = guardFixture(env);
  let now = Date.now();
  const project = new Project(
    base.context,
    base.env,
    {},
    {
      clock: () => now,
      ...(commandRateLimit === undefined ? {} : { commandRateLimit }),
    },
  );
  const provision = async () => {
    const res = await project.fetch(
      new Request("https://cloud.test/p/a/provision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(200);
  };
  const issue = async (device: string, session = device) => {
    const res = await project.fetch(
      new Request("https://cloud.test/p/a/devices", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device, session, ttlMs: 86_400_000 }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { value: { id: string; token: string } };
    return { ...body.value, session };
  };
  const command = (
    bearer: string,
    requestId: string,
    op = "issue.list",
    session = "dev-1",
  ) =>
    project.fetch(
      new Request("https://cloud.test/p/a/command", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify({
          requestId,
          op,
          input: op === "issue.create" ? { title: requestId } : {},
          context: { actor, session: { id: session } },
        }),
      }),
    );
  const mcp = async (
    subject: string,
    op: string,
    input: unknown,
    requestId: string,
    extraContext: Readonly<Record<string, unknown>> = {},
  ) => {
    const owner = `oauth-owner:${await approverOf({ issuer, subject })}`;
    return project.fetch(
      new Request("https://cloud.test/p/a/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Forge-Owner": owner,
          "X-Forge-Owner-Expires": String(now + 60_000),
        },
        body: JSON.stringify({
          requestId,
          op,
          input,
          context: {
            actor: { kind: "agent", id: owner },
            session: { id: owner },
            ...extraContext,
          },
        }),
      }),
    );
  };
  const mcpEnv: ClerkMcpEnv = {
    ...base.env,
    CLERK_PUBLISHABLE_KEY: publishableKey,
    CLERK_SECRET_KEY: "sk_test_stub",
    CLERK_ISSUER: issuer,
    CLERK_REDIRECT_URI: "https://cloud.test/callback",
    FORGE_OWNER_SUBJECT: "user_owner",
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: (req: Request) => project.fetch(req) }),
    },
  };
  const mcpMethod = async (
    subject: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    sessionTag = "session-1",
  ) => {
    const port: ClerkMcpPort = {
      verify: () =>
        Promise.resolve({
          kind: "verified",
          subject,
          agent: { id: `agt_${sessionTag}` },
        }),
    };
    const response = await clerkMcpRoute(
      new Request("https://cloud.test/p/a/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer oauth-${subject}-${sessionTag}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params,
        }),
      }),
      mcpEnv,
      port,
    );
    expect(response).toBeDefined();
    return response!;
  };
  const mcpCall = (
    subject: string,
    name: string,
    args: Readonly<Record<string, unknown>>,
    sessionTag?: string,
  ) => mcpMethod(subject, "tools/call", { name, arguments: args }, sessionTag);
  return {
    base,
    project,
    provision,
    issue,
    command,
    mcp,
    mcpCall,
    mcpMethod,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

async function expectRateLimited(response: Response) {
  expect(response.status).toBe(429);
  const retryAfter = response.headers.get("retry-after");
  expect(retryAfter).toMatch(/^[1-9][0-9]*$/);
  expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = (await response.json()) as {
    ok: boolean;
    status: string;
    error: { code: string; message: string; retry: string };
  };
  expect(body.ok).toBe(false);
  expect(body.status).toBe("FAIL");
  expect(body.error.code).toBe("RATE_LIMITED");
  expect(body.error.retry).toBe("safe");
  expect(body.error.message).toMatch(
    new RegExp(`wait ${retryAfter} seconds? and retry`),
  );
}

async function expectMcpRateLimited(response: Response) {
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result?: {
      isError?: boolean;
      content?: { type: string; text: string }[];
    };
    error?: unknown;
  };
  expect(body.error).toBeUndefined();
  expect(body.result?.isError).toBe(true);
  const text = body.result?.content?.[0]?.text ?? "";
  expect(text).toMatch(/^RATE_LIMITED:.*wait [1-9][0-9]* seconds? and retry$/);
}

test(
  "default limits match write 120/600 and command 600/3000 per minute",
  () => {
    expect(COMMAND_WRITE_TOKEN_LIMIT).toBe(120);
    expect(COMMAND_WRITE_PROJECT_LIMIT).toBe(600);
    expect(COMMAND_TOKEN_LIMIT).toBe(600);
    expect(COMMAND_PROJECT_LIMIT).toBe(3000);
    expect(COMMAND_RATE_WINDOW_MS).toBe(60_000);
  },
  { timeout },
);

test(
  "commandKind classifies declared zero-effect exposed ops as reads and unknown, cloud.block-invoke or unparseable ops as writes",
  () => {
    expect(commandKind(JSON.stringify({ op: "issue.list" }))).toBe("read");
    expect(commandKind(JSON.stringify({ op: "lane.control" }))).toBe("read");
    expect(commandKind(JSON.stringify({ op: "memory.search" }))).toBe("read");
    expect(commandKind(JSON.stringify({ op: "issue.create" }))).toBe("write");
    expect(commandKind(JSON.stringify({ op: "cloud.block-invoke" }))).toBe(
      "write",
    );
    expect(commandKind(JSON.stringify({ op: "issue.unknown" }))).toBe("write");
    expect(commandKind("not-json")).toBe("write");
    expect(commandKind(JSON.stringify({ op: "lane.stop" }))).toBe("stop");
  },
  { timeout },
);

test(
  "mcpRateLimitKey uses oauth-owner prefix that cannot match a 16-char hex token id",
  () => {
    const tokenId = "0123456789abcdef";
    const key = mcpRateLimitKey(tokenId);
    expect(key).toBe(`oauth-owner:${tokenId}`);
    expect(key).not.toMatch(/^[0-9a-f]{16}$/);
  },
  { timeout },
);

test(
  "limiter enforces separate write and total budgets, zero charge on refusal, rollover and bounded tracking",
  () => {
    const limiter = createCommandRateLimiter({
      windowMs: 60_000,
      writeTokenLimit: 2,
      writeProjectLimit: 3,
      tokenLimit: 4,
      projectLimit: 6,
      maxTrackedTokens: 2,
    });
    const start = baseTime + 15_000;
    expect(limiter.take("tok-w", start, true)).toEqual({ allowed: true });
    expect(limiter.take("tok-w", start, true)).toEqual({ allowed: true });
    const refusedWrite = limiter.take("tok-w", start, true);
    expect(refusedWrite.allowed).toBe(false);
    if (!refusedWrite.allowed) expect(refusedWrite.retryAfter).toBe(45);
    expect(limiter.take("tok-w", start, false)).toEqual({ allowed: true });
    expect(limiter.take("tok-w", start, false)).toEqual({ allowed: true });
    expect(limiter.take("tok-w", start, false).allowed).toBe(false);
    expect(limiter.take("tok-2", start, true)).toEqual({ allowed: true });
    expect(limiter.take("tok-2", start, true).allowed).toBe(false);
    expect(limiter.take("tok-3", start, false).allowed).toBe(false);
    expect(limiter.trackedTokens).toBe(2);
    expect(limiter.take("tok-w", baseTime + 60_000, true)).toEqual({
      allowed: true,
    });
    expect(limiter.trackedTokens).toBe(1);
  },
  { timeout },
);

test(
  "v2 refuses write past limit without writing while reads succeed, caps token and project totals, and replays after rollover",
  async () => {
    const f = makeV2Fixture({
      windowMs: 1_000,
      writeTokenLimit: 2,
      writeProjectLimit: 3,
      tokenLimit: 4,
      projectLimit: 6,
    });
    const [t1, t2] = await Promise.all([f.issue("dev-1"), f.issue("dev-2")]);
    const forged = `fct_${t1.id}.${"A".repeat(43)}`;
    expect((await f.command(forged, "bad-hash")).status).toBe(401);
    for (let i = 0; i < 2; i += 1)
      expect(
        (await f.command(t1.token, `w1-${i}`, "issue.create")).status,
      ).toBe(200);
    const receiptsBefore = f.receiptCount();
    f.resetWrites();
    await expectRateLimited(
      await f.command(t1.token, "blocked-create", "issue.create"),
    );
    expect(f.writes()).toEqual({ sqlWrites: 0, kvWrites: 0 });
    expect(f.receiptCount()).toBe(receiptsBefore);
    await expectRateLimited(
      await f.command(t1.token, "unknown-as-write", "issue.nope"),
    );
    expect(f.writes()).toEqual({ sqlWrites: 0, kvWrites: 0 });
    for (let i = 0; i < 2; i += 1)
      expect((await f.command(t1.token, `r1-${i}`)).status).toBe(200);
    f.resetWrites();
    await expectRateLimited(await f.command(t1.token, "r1-over"));
    expect(f.writes()).toEqual({ sqlWrites: 0, kvWrites: 0 });
    expect((await f.command(t2.token, "w2-0", "issue.create")).status).toBe(
      200,
    );
    f.resetWrites();
    await expectRateLimited(
      await f.command(t2.token, "proj-over", "issue.create"),
    );
    expect(f.writes()).toEqual({ sqlWrites: 0, kvWrites: 0 });
    expect((await f.command(t2.token, "proj-read-ok")).status).toBe(200);
    f.advance(1_000);
    const after = await f.command(t1.token, "blocked-create", "issue.create");
    expect(after.status).toBe(200);
    const replay = await f.command(t1.token, "blocked-create", "issue.create");
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(await after.json());
  },
  { timeout },
);

test(
  "v3 refuses write past limit without writing while reads succeed, caps project writes and allows same requestId after rollover",
  async () => {
    const f = makeV3Fixture({
      windowMs: 1_000,
      writeTokenLimit: 2,
      writeProjectLimit: 3,
      tokenLimit: 4,
      projectLimit: 6,
    });
    await f.provision();
    const [t1, t2] = await Promise.all([f.issue("dev-1"), f.issue("dev-2")]);
    for (let i = 0; i < 2; i += 1)
      expect(
        (await f.command(t1.token, `v3-w1-${i}`, "issue.create")).status,
      ).toBe(200);
    const checkTokenLimit = f.base.observeEffects();
    await expectRateLimited(
      await f.command(t1.token, "v3-blocked", "issue.create"),
    );
    expect(checkTokenLimit()).toEqual(noWrites);
    expect((await f.command(t1.token, "v3-r1-0")).status).toBe(200);
    expect(
      (await f.command(t2.token, "v3-w2-0", "issue.create", t2.session)).status,
    ).toBe(200);
    const checkProjectLimit = f.base.observeEffects();
    await expectRateLimited(
      await f.command(t2.token, "v3-w-proj-over", "issue.create", t2.session),
    );
    expect(checkProjectLimit()).toEqual(noWrites);
    expect(
      (await f.command(t2.token, "v3-read-ok", "issue.list", t2.session))
        .status,
    ).toBe(200);
    f.advance(1_000);
    expect(
      (await f.command(t1.token, "v3-blocked", "issue.create")).status,
    ).toBe(200);
  },
  { timeout },
);

test(
  "hosted MCP enforces per-person write limit without writing, isolates another person, shares limit across sessions, allows reads, resets window, and returns RATE_LIMITED through clerkMcpRoute",
  async () => {
    const f = makeV3Fixture({
      windowMs: 1_000,
      writeTokenLimit: 2,
      writeProjectLimit: 4,
      tokenLimit: 5,
      projectLimit: 10,
    });
    await f.provision();
    const token = await f.issue("dev-1");
    expect(
      (await f.mcpCall("user_owner", "issue_create", { title: "m1" }, "sess-a"))
        .status,
    ).toBe(200);
    expect(
      (await f.mcpCall("user_owner", "issue_create", { title: "m2" }, "sess-b"))
        .status,
    ).toBe(200);
    const checkBlocked = f.base.observeEffects();
    const refused = await f.mcpCall(
      "user_owner",
      "issue_create",
      { title: "m3", intent_id: "intent-blocked-1" },
      "sess-c",
    );
    await expectMcpRateLimited(refused);
    expect(checkBlocked()).toEqual(noWrites);

    const checkFeedback = f.base.observeEffects();
    const refusedFeedback = await f.mcpCall(
      "user_owner",
      "submit_feedback",
      { kind: "broken", task: "testing", description: "blocked feedback" },
      "sess-c",
    );
    await expectMcpRateLimited(refusedFeedback);
    expect(checkFeedback()).toEqual(noWrites);

    const readWhileWriteLimited = await f.mcpCall(
      "user_owner",
      "issue_list",
      {},
      "sess-a",
    );
    expect(readWhileWriteLimited.status).toBe(200);
    const readBody = (await readWhileWriteLimited.json()) as {
      result?: { isError?: boolean };
    };
    expect(readBody.result?.isError).toBe(false);

    expect(
      (
        await f.mcp(
          "user_other",
          "issue.create",
          { title: "other-1" },
          "mcp-other-1",
        )
      ).status,
    ).toBe(200);
    expect(
      (await f.command(token.token, "cmd-proj-4", "issue.create")).status,
    ).toBe(200);
    const checkShared = f.base.observeEffects();
    await expectRateLimited(
      await f.mcp(
        "user_other",
        "issue.create",
        { title: "other-2" },
        "mcp-other-2",
      ),
    );
    expect(checkShared()).toEqual(noWrites);

    f.advance(1_000);
    const afterReset = await f.mcpCall(
      "user_owner",
      "issue_create",
      { title: "m3", intent_id: "intent-blocked-1" },
      "sess-a",
    );
    expect(afterReset.status).toBe(200);
    const afterBody = (await afterReset.json()) as {
      result?: { isError?: boolean };
    };
    expect(afterBody.result?.isError).toBe(false);
  },
  { timeout },
);

test(
  "a rate-limited tool registry is reported as RATE_LIMITED, never as a shorter tool list or an unknown tool",
  async () => {
    const f = makeV3Fixture({ windowMs: 60_000, tokenLimit: 1 });
    await f.provision();
    const list = async (method = "tools/list") =>
      (await (await f.mcpMethod("user_owner", method, {})).json()) as {
        result?: { tools?: unknown[] };
        error?: { code: number; message: string };
      };
    const first = await list();
    expect(first.error).toBeUndefined();
    expect(first.result?.tools?.length).toBeGreaterThan(0);
    for (const method of ["tools/list", "prompts/list", "resources/list"]) {
      const refused = await list(method);
      expect(refused.result).toBeUndefined();
      expect(refused.error?.code).toBe(-32000);
      expect(refused.error?.message).toMatch(
        /^RATE_LIMITED: .*wait [1-9][0-9]* seconds? and retry$/,
      );
    }
    await expectMcpRateLimited(
      await f.mcpCall("user_owner", "hello_say", { name: "a" }),
    );
    expect((await list("initialize")).error).toBeUndefined();
    f.advance(60_000);
    expect((await list()).result).toEqual(first.result);
  },
  { timeout },
);

test(
  "a lane stop passes full project limits but still counts against its own caller",
  () => {
    const limiter = createCommandRateLimiter({
      windowMs: 60_000,
      writeTokenLimit: 2,
      writeProjectLimit: 1,
      tokenLimit: 3,
      projectLimit: 1,
      maxTrackedTokens: 1,
    });
    expect(limiter.take("busy", baseTime, true).allowed).toBe(true);
    expect(limiter.take("operator", baseTime, true).allowed).toBe(false);
    expect(limiter.take("operator", baseTime, true, true).allowed).toBe(true);
    expect(limiter.take("operator", baseTime, true, true).allowed).toBe(true);
    expect(limiter.take("operator", baseTime, true, true).allowed).toBe(false);
  },
  { timeout },
);

test(
  "lane.stop succeeds on v2 while another caller holds the whole project budget",
  async () => {
    const f = makeV2Fixture({
      windowMs: 60_000,
      writeProjectLimit: 1,
      projectLimit: 1,
    });
    const [busy, operator] = await Promise.all([
      f.issue("dev-1"),
      f.issue("dev-2"),
    ]);
    expect((await f.command(busy.token, "busy")).status).toBe(200);
    await expectRateLimited(await f.command(operator.token, "blocked"));
    const stop = await f.command(operator.token, "stop", "lane.stop");
    expect(stop.status).toBe(200);
    expect(((await stop.json()) as { ok: boolean }).ok).toBe(true);
  },
  { timeout },
);
