import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import outputSchema from "../../src/blocks/cloud/schemas/orient-and-claim.output.json" with { type: "json" };
import { validateWithSchema } from "../../src/contract/schema.ts";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const time = Date.parse("2026-11-20T12:00:00.000Z");
const OP = "cloud.orient-and-claim";
const first = "oauth-owner:first";
const second = "oauth-owner:second";

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Reply = { status: number; body: unknown };
type Oriented = {
  id: string;
  pack: string;
  claimed: boolean;
  lease?: { generation: number; expiresAt: string; holder?: unknown };
  refusal?: { code: string; message: string };
};

async function openProjectFixture() {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    ADMIN_TOKEN: newKey(),
  });
  expect((await f.send(probe, {})).status).toBe(200);
  let sequence = 0;
  const mcp = (
    owner: string,
    op: string,
    input: object,
    requestId = `orient-claim-${++sequence}`,
    context: object = {},
  ): Promise<Reply> =>
    f.send(
      "mcp",
      {
        op,
        requestId,
        input,
        context: {
          ...context,
          actor: { kind: "agent", id: owner },
          session: { id: owner },
        },
      },
      {
        "X-Forge-Owner": owner,
        "X-Forge-Owner-Expires": String(Date.now() + 60_000),
      },
    );
  return { f, mcp };
}

const openProject = async () => (await openProjectFixture()).mcp;

const importedIssue = (number: number, dependsOn: string[]) => ({
  key: `r${number}`,
  revision: 1,
  value: {
    id: `work-${number}`,
    prefix: "forge",
    title: `Issue ${number}`,
    status: "open",
    labels: [],
    dependsOn,
    createdAt: "2026-11-20T12:00:00.000Z",
  },
});

const resultOf = <T = Oriented>(reply: Reply): T => {
  expect(reply.status).toBe(200);
  return (reply.body as { result: T }).result;
};
const startedWork = (reply: Reply): Oriented => {
  const result = resultOf(reply);
  expect(validateWithSchema(outputSchema, result)).toEqual([]);
  return result;
};
const errorOf = (reply: Reply) =>
  (reply.body as { error: { code: string; message: string } }).error;

test("one call returns the orientation packet and the same claim issue_claim grants", async () => {
  const mcp = await openProject();
  resultOf(
    await mcp(first, "issue.create", { title: "Ship it", body: "Details" }),
  );
  const oriented = resultOf<Oriented>(
    await mcp(first, "issue.orient", { id: "forge-1" }),
  );
  const started = startedWork(
    await mcp(first, OP, { id: "forge-1", ttlSeconds: 60 }),
  );
  expect(started).toMatchObject({
    ...oriented,
    claimed: true,
    lease: { generation: 1, expiresAt: "2026-11-20T12:01:00.000Z" },
  });
  expect(started.refusal).toBeUndefined();
  const closed = await mcp(
    first,
    "issue.close",
    { id: "forge-1", withoutReceipt: "done" },
    undefined,
    { leaseGeneration: started.lease!.generation },
  );
  expect(closed.status).toBe(200);
});

test("an issue someone else holds still returns the packet, with the holder", async () => {
  const mcp = await openProject();
  resultOf(await mcp(first, "issue.create", { title: "Busy" }));
  startedWork(await mcp(first, OP, { id: "forge-1", ttlSeconds: 60 }));
  const refused = startedWork(await mcp(second, OP, { id: "forge-1" }));
  expect(refused).toMatchObject({
    id: "forge-1",
    claimed: false,
    refusal: { code: "LEASE_HELD" },
    lease: {
      generation: 1,
      expiresAt: "2026-11-20T12:01:00.000Z",
      holder: { actor: { id: first }, session: { id: first } },
    },
  });
  expect(refused.pack).toContain("# forge-1: Busy");
  setSystemTime(time + 61_000);
  expect(
    startedWork(await mcp(second, OP, { id: "forge-1" })).lease?.generation,
  ).toBe(2);
});

test("an issue waiting on open work names the blocker and takes no lease", async () => {
  const { f, mcp } = await openProjectFixture();
  const events = [importedIssue(1, ["work-2"]), importedIssue(2, [])];
  const imported = await f.send(`${probe}/commits`, {
    frames: [
      {
        operation: "fixture.put",
        time,
        events,
        changes: events.map(({ key, revision, value }) => ({
          key,
          value: { revision, value },
        })),
      },
    ],
  });
  expect(imported.status).toBe(200);
  const refused = startedWork(await mcp(first, OP, { id: "forge-1" }));
  expect(refused).toMatchObject({
    claimed: false,
    refusal: { code: "CLAIM_BLOCKED" },
  });
  expect(refused.refusal!.message).toContain("forge-2");
  expect(refused.lease).toBeUndefined();
});

test("repeating a request returns the same claim and never takes a second one", async () => {
  const mcp = await openProject();
  resultOf(await mcp(first, "issue.create", { title: "Retry" }));
  const input = { id: "forge-1", ttlSeconds: 60 };
  const original = startedWork(await mcp(first, OP, input, "same"));
  expect(startedWork(await mcp(first, OP, input, "same")).lease).toEqual(
    original.lease,
  );
  const changed = await mcp(first, OP, { id: "forge-1" }, "same");
  expect(changed.status).toBe(409);
  expect(errorOf(changed).code).toBe("INPUT_CONFLICT");
  setSystemTime(time + 61_000);
  expect(errorOf(await mcp(first, OP, input, "same")).code).toBe("LEASE_STALE");
  setSystemTime(time + 25 * 60 * 60 * 1000);
  expect(errorOf(await mcp(first, OP, input, "same")).code).toBe(
    "INPUT_CONFLICT",
  );
});

test("missing, closed and malformed requests fail instead of reporting a held issue", async () => {
  const mcp = await openProject();
  resultOf(await mcp(first, "issue.create", { title: "Done" }));
  expect(errorOf(await mcp(first, OP, { id: "forge-9" })).code).toBe(
    "NOT_FOUND",
  );
  for (const input of [{}, { id: 1 }, { id: "forge-1", cursor: "body:0:0" }])
    expect(errorOf(await mcp(first, OP, input)).code).toBe("INPUT_INVALID");
  const { lease } = startedWork(await mcp(first, OP, { id: "forge-1" }));
  resultOf(
    await mcp(
      first,
      "issue.close",
      { id: "forge-1", withoutReceipt: "done" },
      undefined,
      { leaseGeneration: lease!.generation },
    ),
  );
  expect(errorOf(await mcp(first, OP, { id: "forge-1" })).code).toBe(
    "INPUT_CONFLICT",
  );
});
