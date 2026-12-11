import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const time = Date.parse("2026-11-20T12:00:00.000Z");
const owner = "oauth-owner:fixture";
const actor = { kind: "agent", id: owner };

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

const command = (op: string, input: object = {}) => ({
  op,
  requestId: "mcp-fixture",
  input,
  context: { actor },
});

const ownerHeaders = (expiresAt = time + 60_000) => ({
  "X-Forge-Owner": owner,
  "X-Forge-Owner-Expires": String(expiresAt),
});

async function open() {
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
  const created = await f.send(
    "command",
    {
      op: "issue.create",
      requestId: "create-1",
      input: { title: "Seeded" },
      context: { actor: { kind: "agent", id: "fixture" } },
    },
    { authorization: `Bearer ${token}` },
  );
  expect(created.status).toBe(200);
  return f;
}

test("the object serves issue list and issue show to the injected owner", async () => {
  const f = await open();
  const listed = await f.send("mcp", command("issue.list"), ownerHeaders());
  expect(listed.status).toBe(200);
  const items = (
    listed.body as { result: { items: { id: string; title: string }[] } }
  ).result.items;
  expect(items.map((item) => item.title)).toEqual(["Seeded"]);
  const shown = await f.send(
    "mcp",
    command("issue.show", { id: items[0]!.id }),
    ownerHeaders(),
  );
  expect(shown.status).toBe(200);
  expect((shown.body as { result: { title: string } }).result.title).toBe(
    "Seeded",
  );
}, 30_000);

test("no operation beyond the six MCP tools is served on the MCP route", async () => {
  const f = await open();
  const before = f.snapshot();
  for (const op of [
    "issue.close",
    "issue.update",
    "issue.renew",
    "issue.link",
  ]) {
    const reply = await f.send(
      "mcp",
      command(op, { title: "x" }),
      ownerHeaders(),
    );
    expect([
      reply.status,
      (reply.body as { error: { code: string } }).error.code,
    ]).toEqual([404, "UNKNOWN_COMMAND"]);
  }
  expect(Buffer.from(f.snapshot().sql).equals(Buffer.from(before.sql))).toBe(
    true,
  );
}, 30_000);

test("the read route refuses a caller that did not come through the Worker", async () => {
  const f = await open();
  const body = command("issue.list");
  const noOwner = await f.send("mcp", body);
  expect(noOwner.status).toBe(403);
  const withBearer = await f.send("mcp", body, {
    ...ownerHeaders(),
    authorization: "Bearer client-token",
  });
  expect(withBearer.status).toBe(403);
  const expired = await f.send("mcp", body, ownerHeaders(time - 1));
  expect(expired.status).toBeGreaterThanOrEqual(400);
}, 30_000);
