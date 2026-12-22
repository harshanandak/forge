import { timingSafeEqual } from "node:crypto";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  COMMAND_PROJECT_LIMIT,
  COMMAND_RATE_WINDOW_MS,
  COMMAND_TOKEN_LIMIT,
  createCommandRateLimiter,
} from "../../cloud/src/command-rate-limit.ts";
import { Project } from "../../cloud/src/project.ts";
import type { DurableStorage } from "../../cloud/src/store.ts";
import { guardFixture, noWrites } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const baseTime = Date.parse("2026-12-22T09:00:00.000Z");
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const actor = { kind: "agent", id: "tester" };
const sqlMutation = /^\s*(ALTER|CREATE|DELETE|DROP|INSERT|REPLACE|UPDATE)\b/i;

function makeV2Fixture() {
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
    transactionSync: (body) => db.transaction(body)(),
    get: (key) => Promise.resolve(kv.get(key)),
    put: (key, value) => {
      kvWrites += 1;
      kv.set(key, value);
      return Promise.resolve();
    },
    delete: (key) => {
      kvWrites += 1;
      return Promise.resolve(kv.delete(key));
    },
    setAlarm: () => Promise.resolve(),
  };
  const project = new Project({ storage }, env, {}, { clock: () => now });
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
          input: op === "issue.create" ? { title: requestId } : {},
          context: { actor },
        }),
      }),
    );
  const resetWrites = () => {
    sqlWrites = 0;
    kvWrites = 0;
  };
  return {
    project,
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

function makeV3Fixture() {
  const base = guardFixture(env);
  let now = Date.now();
  const project = new Project(base.context, base.env, {}, { clock: () => now });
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
  const command = (bearer: string, requestId: string, op = "issue.list") =>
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
          context: { actor },
        }),
      }),
    );
  return {
    base,
    project,
    provision,
    issue,
    command,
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
    error: { code: string; retry: string };
  };
  expect(body.ok).toBe(false);
  expect(body.status).toBe("FAIL");
  expect(body.error.code).toBe("RATE_LIMITED");
  expect(body.error.retry).toBe("safe");
}

test(
  "default limits match 120 per token and 600 per project per minute",
  () => {
    expect(COMMAND_TOKEN_LIMIT).toBe(120);
    expect(COMMAND_PROJECT_LIMIT).toBe(600);
    expect(COMMAND_RATE_WINDOW_MS).toBe(60_000);
  },
  { timeout },
);

test(
  "limiter enforces per-token, per-project, rollover and bounded tracking",
  () => {
    const limiter = createCommandRateLimiter({ maxTrackedTokens: 6 });
    const start = baseTime + 15_000;
    for (let i = 0; i < COMMAND_TOKEN_LIMIT; i += 1)
      expect(limiter.take("tok-a", start)).toEqual({ allowed: true });
    const refused = limiter.take("tok-a", start);
    expect(refused.allowed).toBe(false);
    if (!refused.allowed) expect(refused.retryAfter).toBe(45);
    expect(limiter.take("tok-b", start)).toEqual({ allowed: true });
    for (let i = 1; i < COMMAND_TOKEN_LIMIT; i += 1)
      expect(limiter.take("tok-b", start)).toEqual({ allowed: true });
    for (const id of ["tok-c", "tok-d", "tok-e"])
      for (let i = 0; i < COMMAND_TOKEN_LIMIT; i += 1)
        expect(limiter.take(id, start)).toEqual({ allowed: true });
    expect(limiter.take("tok-f", start).allowed).toBe(false);
    expect(limiter.trackedTokens).toBe(5);
    expect(limiter.take("tok-a", baseTime + COMMAND_RATE_WINDOW_MS)).toEqual({
      allowed: true,
    });
    expect(limiter.trackedTokens).toBe(1);
    const bounded = createCommandRateLimiter({
      tokenLimit: 10,
      projectLimit: 100,
      maxTrackedTokens: 2,
    });
    expect(bounded.take("t1", start)).toEqual({ allowed: true });
    expect(bounded.take("t2", start)).toEqual({ allowed: true });
    expect(bounded.take("t3", start).allowed).toBe(false);
    expect(bounded.trackedTokens).toBe(2);
    expect(bounded.take("t1", start)).toEqual({ allowed: true });
  },
  { timeout },
);

test(
  "v2 command refuses request 121 without writing, isolates tokens, ignores bad tokens, caps project at 600 and replays after rollover",
  async () => {
    const f = makeV2Fixture();
    const tokens = await Promise.all([
      f.issue("dev-1"),
      f.issue("dev-2"),
      f.issue("dev-3"),
      f.issue("dev-4"),
      f.issue("dev-5"),
      f.issue("dev-6"),
    ]);
    const forged = `fct_${tokens[0].id}.${"A".repeat(43)}`;
    expect((await f.command(forged, "bad-hash")).status).toBe(401);
    expect(
      (await f.command("fct_0000000000000000.invalid", "bad-1")).status,
    ).toBe(401);
    for (let i = 0; i < COMMAND_TOKEN_LIMIT; i += 1)
      expect((await f.command(tokens[0].token, `t1-${i}`)).status).toBe(200);
    const seed = await f.command(
      tokens[1].token,
      "seed-create",
      "issue.create",
    );
    expect(seed.status).toBe(200);
    const receiptsBefore = f.receiptCount();
    f.resetWrites();
    await expectRateLimited(
      await f.command(tokens[0].token, "blocked-create", "issue.create"),
    );
    expect(f.writes()).toEqual({ sqlWrites: 0, kvWrites: 0 });
    expect(f.receiptCount()).toBe(receiptsBefore);
    for (let i = 1; i < COMMAND_TOKEN_LIMIT; i += 1)
      expect((await f.command(tokens[1].token, `t2-${i}`)).status).toBe(200);
    for (const token of tokens.slice(2, 5))
      for (let i = 0; i < COMMAND_TOKEN_LIMIT; i += 1)
        expect((await f.command(token.token, `${token.id}-${i}`)).status).toBe(
          200,
        );
    f.resetWrites();
    await expectRateLimited(await f.command(tokens[5].token, "proj-601"));
    expect(f.writes()).toEqual({ sqlWrites: 0, kvWrites: 0 });
    f.advance(COMMAND_RATE_WINDOW_MS);
    const after = await f.command(
      tokens[0].token,
      "blocked-create",
      "issue.create",
    );
    expect(after.status).toBe(200);
    expect(f.receiptCount()).toBe(receiptsBefore + 1);
    const replay = await f.command(
      tokens[0].token,
      "blocked-create",
      "issue.create",
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(await after.json());
  },
  { timeout },
);

test(
  "v3 command refuses request 121 without writing, ignores bad tokens, caps project at 600 and allows same requestId after rollover",
  async () => {
    const f = makeV3Fixture();
    await f.provision();
    const tokens = await Promise.all([
      f.issue("dev-1"),
      f.issue("dev-2"),
      f.issue("dev-3"),
      f.issue("dev-4"),
      f.issue("dev-5"),
      f.issue("dev-6"),
    ]);
    const forged = `fct_${tokens[0].id}.${"A".repeat(43)}`;
    expect((await f.command(forged, "v3-bad")).status).toBe(401);
    for (let i = 0; i < COMMAND_TOKEN_LIMIT; i += 1)
      expect((await f.command(tokens[0].token, `v3-t1-${i}`)).status).toBe(200);
    const checkTokenLimit = f.base.observeEffects();
    await expectRateLimited(
      await f.command(tokens[0].token, "v3-blocked", "issue.create"),
    );
    expect(checkTokenLimit()).toEqual(noWrites);
    for (const entry of tokens.slice(1, 5))
      for (let i = 0; i < COMMAND_TOKEN_LIMIT; i += 1)
        expect(
          (await f.command(entry.token, `v3-${entry.id}-${i}`)).status,
        ).toBe(200);
    const checkProjectLimit = f.base.observeEffects();
    await expectRateLimited(await f.command(tokens[5].token, "v3-601"));
    expect(checkProjectLimit()).toEqual(noWrites);
    f.advance(COMMAND_RATE_WINDOW_MS);
    const after = await f.command(
      tokens[0].token,
      "v3-blocked",
      "issue.create",
    );
    expect(after.status).toBe(200);
  },
  { timeout },
);
