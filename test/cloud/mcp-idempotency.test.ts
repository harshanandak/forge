import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { commandV3 } from "../../cloud/src/v3-commands.ts";
import {
  guardFixture,
  newKey,
  probe,
  recovered,
} from "./v3-project.fixture.ts";
import {
  explainIntentConflict,
  INTENT_CONFLICT_MESSAGE,
  resolveIntent,
  withIntentId,
} from "../../cloud/src/mcp-idempotency.ts";
import { MCP_TOOLS } from "../../cloud/src/mcp-read.ts";
import { MEMORY_TOOLS } from "../../cloud/src/mcp-memory.ts";
import { BLOCK_TOOLS } from "../../cloud/src/mcp-blocks.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

afterEach(() => setSystemTime());

setDefaultTimeout(30_000);

const keyed = async (
  project: string,
  op: string,
  input: Record<string, unknown>,
) => {
  const resolved = await resolveIntent(project, op, input);
  if (resolved.kind !== "keyed") throw new Error("expected a keyed intent");
  return resolved;
};

test("the same project, tool and intent_id give the same request id whatever the payload", async () => {
  const a = await keyed("p", "issue.create", { title: "A", intent_id: "k1" });
  const b = await keyed("p", "issue.create", { title: "B", intent_id: "k1" });
  expect(a.requestId).toBe(b.requestId);
  expect(a.input).toEqual({ title: "A" });
});

test("the request id is scoped to project and tool", async () => {
  const base = await keyed("p", "issue.create", { intent_id: "k1" });
  const otherProject = await keyed("q", "issue.create", { intent_id: "k1" });
  const otherTool = await keyed("p", "issue.comment", { intent_id: "k1" });
  const otherKey = await keyed("p", "issue.create", { intent_id: "k2" });
  expect(
    new Set([
      base.requestId,
      otherProject.requestId,
      otherTool.requestId,
      otherKey.requestId,
    ]).size,
  ).toBe(4);
  expect(base.requestId).toMatch(/^mcp-intent-[0-9a-f]{64}$/);
});

test("input without intent_id passes through untouched", async () => {
  const input = { title: "A" };
  expect(await resolveIntent("p", "issue.create", input)).toEqual({
    kind: "none",
    input,
  });
});

test("a malformed intent_id is invalid", async () => {
  for (const bad of ["", " x", "a b", "x".repeat(129), 7, null])
    expect(
      (await resolveIntent("p", "issue.create", { intent_id: bad })).kind,
    ).toBe("invalid");
});

test("block invocation never takes an intent_id", async () => {
  expect(
    await resolveIntent("p", "cloud.block-invoke", { intent_id: "k" }),
  ).toEqual({ kind: "none", input: { intent_id: "k" } });
});

test("only write tools advertise intent_id", () => {
  for (const tool of [...MCP_TOOLS, ...MEMORY_TOOLS, ...BLOCK_TOOLS]) {
    const properties = withIntentId(tool).inputSchema.properties as Record<
      string,
      unknown
    >;
    expect("intent_id" in properties).toBe(!tool.annotations.readOnlyHint);
  }
});

test("a receipt conflict is explained and other failures are untouched", async () => {
  const conflict = Response.json(
    {
      ok: false,
      error: {
        code: "INPUT_CONFLICT",
        message: "Request ID belongs to a different input",
      },
    },
    { status: 409 },
  );
  const explained = await explainIntentConflict(conflict);
  expect(explained.status).toBe(409);
  expect(
    ((await explained.json()) as { error: { message: string } }).error.message,
  ).toBe(INTENT_CONFLICT_MESSAGE);
  const other = Response.json(
    { ok: false, error: { code: "INPUT_CONFLICT", message: "Revision moved" } },
    { status: 409 },
  );
  expect(await explainIntentConflict(other)).toBe(other);
});

const time = Date.parse("2026-11-20T12:00:00.000Z");
const leaseMs = 60_000;
const actor = { kind: "agent", id: "fixture" } as const;
const session = { id: "fixture" } as const;

async function leased() {
  setSystemTime(time);
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    ADMIN_TOKEN: newKey(),
  });
  expect((await f.send(probe, {})).status).toBe(200);
  const device = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: 3_600_000,
  });
  const token = (device.body as { value: { token: string } }).value.token;
  const run = async (body: object) => {
    const reply = await f.sendText("command", body, {
      authorization: `Bearer ${token}`,
    });
    expect(reply.status).toBe(200);
  };
  await run({
    op: "issue.create",
    requestId: "create",
    input: { title: "Before" },
    context: { actor },
  });
  await run({
    op: "issue.claim",
    requestId: "claim",
    input: { id: "forge-1", ttlSeconds: leaseMs / 1000 },
    context: { actor, session },
  });
  const mcp = (body: object, now: number) =>
    commandV3(
      writableStore(f.storage),
      f.seal(),
      recovered(writableStore(f.storage), f.seal()),
      JSON.stringify({ ...body, context: { actor, session } }),
      {
        project: "a",
        device: "laptop",
        principal: ["owner", "owner", "owner"],
        prefix: "forge",
        expiresAt: now + 3_600_000,
        now,
        fillHeldLease: true,
        mcp: true,
      },
    );
  return { f, mcp };
}

const expired = time + leaseMs + 1000;
const bodyText = async (response: Response) => response.clone().text();

const heldCalls: readonly (readonly [string, object])[] = [
  ["issue.release", { id: "forge-1" }],
  ["issue.close", { id: "forge-1", withoutReceipt: "manual" }],
  ["issue.update", { id: "forge-1", expectRevision: 1, title: "After" }],
];

for (const [op, input] of heldCalls)
  test(`a keyed ${op} replays its recorded result after the lease is gone`, async () => {
    const { f, mcp } = await leased();
    using _db = f.db;
    const call = { op, requestId: "keyed", input };
    const first = mcp(call, time);
    expect(first.status).toBe(200);
    const replay = mcp(call, expired);
    expect(replay.status).toBe(200);
    expect(await bodyText(replay)).toBe(await bodyText(first));
  });

test("a keyed replay with different arguments is still refused after the lease is gone", async () => {
  const { f, mcp } = await leased();
  using _db = f.db;
  const first = mcp(
    {
      op: "issue.update",
      requestId: "keyed",
      input: { id: "forge-1", expectRevision: 1, title: "After" },
    },
    time,
  );
  expect(first.status).toBe(200);
  const mismatch = () =>
    mcp(
      {
        op: "issue.update",
        requestId: "keyed",
        input: { id: "forge-1", expectRevision: 1, title: "Other" },
      },
      expired,
    );
  expect(mismatch).toThrow(ForgeFailure);
});

test("an unkeyed write still needs a live lease once the lease has expired", async () => {
  const { f, mcp } = await leased();
  using _db = f.db;
  const fresh = () =>
    mcp(
      {
        op: "issue.update",
        requestId: "never-seen",
        input: { id: "forge-1", expectRevision: 1, title: "After" },
      },
      expired,
    );
  expect(fresh).toThrow(ForgeFailure);
});
