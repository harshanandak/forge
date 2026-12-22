import { timingSafeEqual } from "node:crypto";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  COMMAND_PROJECT_LIMIT,
  COMMAND_RATE_WINDOW_MS,
  COMMAND_TOKEN_LIMIT,
  COMMAND_WRITE_PROJECT_LIMIT,
  COMMAND_WRITE_TOKEN_LIMIT,
  createCommandRateLimiter,
} from "../../cloud/src/command-rate-limit.ts";
import { isReadCommand } from "../../cloud/src/issue-commands.ts";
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
  "isReadCommand classifies declared zero-effect exposed ops as reads and unknown or unparseable ops as writes",
  () => {
    expect(isReadCommand(JSON.stringify({ op: "issue.list" }))).toBe(true);
    expect(isReadCommand(JSON.stringify({ op: "lane.control" }))).toBe(true);
    expect(isReadCommand(JSON.stringify({ op: "issue.create" }))).toBe(false);
    expect(isReadCommand(JSON.stringify({ op: "issue.unknown" }))).toBe(false);
    expect(isReadCommand("not-json")).toBe(false);
  },
  { timeout },
);

test(
  "limiter enforces separate write and total budgets, project 3000 cap, zero charge on refusal, rollover and bounded tracking",
  () => {
    const limiter = createCommandRateLimiter();
    const start = baseTime + 15_000;
    for (let i = 0; i < COMMAND_WRITE_TOKEN_LIMIT; i += 1)
      expect(limiter.take("tok-w", start, true)).toEqual({ allowed: true });
    const refusedWrite = limiter.take("tok-w", start, true);
    expect(refusedWrite.allowed).toBe(false);
    if (!refusedWrite.allowed) expect(refusedWrite.retryAfter).toBe(45);
    expect(limiter.take("tok-w", start, false)).toEqual({ allowed: true });
    for (let i = 1; i < COMMAND_TOKEN_LIMIT - COMMAND_WRITE_TOKEN_LIMIT; i += 1)
      expect(limiter.take("tok-w", start, false)).toEqual({ allowed: true });
    expect(limiter.take("tok-w", start, false).allowed).toBe(false);
    for (let t = 1; t < 5; t += 1)
      for (let i = 0; i < COMMAND_TOKEN_LIMIT; i += 1)
        expect(limiter.take(`tok-${t}`, start, false)).toEqual({
          allowed: true,
        });
    expect(limiter.take("tok-extra", start, false).allowed).toBe(false);
    expect(limiter.trackedTokens).toBe(5);
    expect(
      limiter.take("tok-w", baseTime + COMMAND_RATE_WINDOW_MS, true),
    ).toEqual({ allowed: true });
    expect(limiter.trackedTokens).toBe(1);
    const bounded = createCommandRateLimiter({
      writeTokenLimit: 10,
      writeProjectLimit: 100,
      tokenLimit: 10,
      projectLimit: 100,
      maxTrackedTokens: 2,
    });
    expect(bounded.take("t1", start, false)).toEqual({ allowed: true });
    expect(bounded.take("t2", start, false)).toEqual({ allowed: true });
    expect(bounded.take("t3", start, false).allowed).toBe(false);
    expect(bounded.trackedTokens).toBe(2);
    expect(bounded.take("t1", start, false)).toEqual({ allowed: true });
  },
  { timeout },
);

test(
  "v2 allows 240 reads, refuses write 121 without writing while reads succeed, caps token at 600 and project writes at 600, and replays after rollover",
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
    for (let i = 0; i < COMMAND_WRITE_TOKEN_LIMIT; i += 1)
      expect(
        (await f.command(tokens[0].token, `w1-${i}`, "issue.create")).status,
      ).toBe(200);
    const receiptsBefore = f.receiptCount();
    f.resetWrites();
    await expectRateLimited(
      await f.command(tokens[0].token, "blocked-create", "issue.create"),
    );
    expect(f.writes()).toEqual({ sqlWrites: 0, kvWrites: 0 });
    expect(f.receiptCount()).toBe(receiptsBefore);
    await expectRateLimited(
      await f.command(tokens[0].token, "unknown-as-write", "issue.nope"),
    );
    expect(f.writes()).toEqual({ sqlWrites: 0, kvWrites: 0 });
    for (let i = 0; i < 240; i += 1)
      expect((await f.command(tokens[0].token, `r1-${i}`)).status).toBe(200);
    for (
      let i = 240;
      i < COMMAND_TOKEN_LIMIT - COMMAND_WRITE_TOKEN_LIMIT;
      i += 1
    )
      expect((await f.command(tokens[0].token, `r1-${i}`)).status).toBe(200);
    f.resetWrites();
    await expectRateLimited(await f.command(tokens[0].token, "r1-601"));
    expect(f.writes()).toEqual({ sqlWrites: 0, kvWrites: 0 });
    for (const token of tokens.slice(1, 5))
      for (let i = 0; i < COMMAND_WRITE_TOKEN_LIMIT; i += 1)
        expect(
          (await f.command(token.token, `${token.id}-${i}`, "issue.create"))
            .status,
        ).toBe(200);
    f.resetWrites();
    await expectRateLimited(
      await f.command(tokens[5].token, "proj-w601", "issue.create"),
    );
    expect(f.writes()).toEqual({ sqlWrites: 0, kvWrites: 0 });
    expect((await f.command(tokens[5].token, "proj-read-ok")).status).toBe(200);
    f.advance(COMMAND_RATE_WINDOW_MS);
    const after = await f.command(
      tokens[0].token,
      "blocked-create",
      "issue.create",
    );
    expect(after.status).toBe(200);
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
  "v3 refuses write 121 without writing while 240 reads succeed, caps project writes at 600 and allows same requestId after rollover",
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
    for (let i = 0; i < COMMAND_WRITE_TOKEN_LIMIT; i += 1)
      expect(
        (await f.command(tokens[0].token, `v3-w1-${i}`, "issue.create")).status,
      ).toBe(200);
    const checkTokenLimit = f.base.observeEffects();
    await expectRateLimited(
      await f.command(tokens[0].token, "v3-blocked", "issue.create"),
    );
    expect(checkTokenLimit()).toEqual(noWrites);
    for (let i = 0; i < 240; i += 1)
      expect((await f.command(tokens[0].token, `v3-r1-${i}`)).status).toBe(200);
    for (const entry of tokens.slice(1, 5))
      for (let i = 0; i < COMMAND_WRITE_TOKEN_LIMIT; i += 1)
        expect(
          (await f.command(entry.token, `v3-${entry.id}-${i}`, "issue.create"))
            .status,
        ).toBe(200);
    const checkProjectLimit = f.base.observeEffects();
    await expectRateLimited(
      await f.command(tokens[5].token, "v3-w601", "issue.create"),
    );
    expect(checkProjectLimit()).toEqual(noWrites);
    expect((await f.command(tokens[5].token, "v3-read-ok")).status).toBe(200);
    f.advance(COMMAND_RATE_WINDOW_MS);
    expect(
      (await f.command(tokens[0].token, "v3-blocked", "issue.create")).status,
    ).toBe(200);
  },
  { timeout },
);
