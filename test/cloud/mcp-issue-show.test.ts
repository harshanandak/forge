import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { LIST_PROJECTS_TOOL, MCP_TOOLS } from "../../cloud/src/mcp-project.ts";
import { MEMORY_TOOLS } from "../../cloud/src/hosted-registration.ts";
import { BLOCK_TOOLS } from "../../cloud/src/hosted-registration.ts";
import { FEEDBACK_TOOL } from "../../cloud/src/hosted-registration.ts";
import { mcpCommandBody } from "../../cloud/src/mcp-project.ts";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const time = Date.parse("2026-11-20T12:00:00.000Z");
const holder = "oauth-owner:first";
const other = "oauth-owner:second";

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Reply = { status: number; body: unknown };

async function openProject() {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    ADMIN_TOKEN: newKey(),
  });
  expect((await f.send(probe, {})).status).toBe(200);
  let sequence = 0;
  const mcp = async (
    owner: string,
    op: string,
    input: object,
  ): Promise<Reply> => {
    sequence += 1;
    return f.send(
      "mcp",
      JSON.parse(
        mcpCommandBody(op, input, owner, `mcp-show-${sequence}`),
      ) as object,
      {
        "X-Forge-Owner": owner,
        "X-Forge-Owner-Expires": String(Date.now() + 60_000),
      },
    );
  };
  return mcp;
}

const resultOf = <T>(reply: Reply): T => {
  expect(reply.status).toBe(200);
  return (reply.body as { result: T }).result;
};

type Shown = {
  id: string;
  body: string;
  lease?: unknown;
  leaseState?: Record<string, unknown>;
  comments: {
    items: { commentId: string; body: string }[];
    total: number;
    truncated: boolean;
  };
};

test("MCP issue_show returns body, comments and an expired unreleased lease", async () => {
  const mcp = await openProject();
  resultOf(
    await mcp(holder, "issue.create", { title: "Handoff", body: "Do it" }),
  );
  resultOf(await mcp(holder, "issue.claim", { id: "forge-1", ttlSeconds: 60 }));
  resultOf(await mcp(holder, "issue.comment", { id: "forge-1", body: "one" }));
  resultOf(await mcp(holder, "issue.comment", { id: "forge-1", body: "two" }));
  const live = resultOf<Shown>(
    await mcp(other, "issue.show", { id: "forge-1" }),
  );
  expect(live.body).toBe("Do it");
  expect(live.comments.items.map((comment) => comment.body)).toEqual([
    "one",
    "two",
  ]);
  expect(live.comments).toMatchObject({ total: 2, truncated: false });
  expect(live.leaseState).toMatchObject({
    generation: 1,
    expiresAt: new Date(time + 60_000).toISOString(),
    released: false,
    expired: false,
  });
  expect(JSON.stringify(live.leaseState)).toContain(holder);
  setSystemTime(time + 120_000);
  const stale = resultOf<Shown>(
    await mcp(other, "issue.show", { id: "forge-1" }),
  );
  expect(stale.lease).toBeUndefined();
  expect(stale.leaseState).toMatchObject({ released: false, expired: true });
});

test("MCP issue_show keeps the newest 20 comments in order", async () => {
  const mcp = await openProject();
  resultOf(await mcp(holder, "issue.create", { title: "Chatty" }));
  for (let index = 1; index <= 21; index += 1)
    resultOf(
      await mcp(holder, "issue.comment", { id: "forge-1", body: `c${index}` }),
    );
  const shown = resultOf<Shown>(
    await mcp(other, "issue.show", { id: "forge-1" }),
  );
  expect(shown.comments.items.map((comment) => comment.body)).toEqual(
    Array.from({ length: 20 }, (_, index) => `c${index + 2}`),
  );
  expect(shown.comments).toMatchObject({ total: 21, truncated: true });
});

test("MCP issue_list rows carry compact lease state until release", async () => {
  const mcp = await openProject();
  resultOf(await mcp(holder, "issue.create", { title: "Held" }));
  resultOf(await mcp(holder, "issue.create", { title: "Free" }));
  resultOf(await mcp(holder, "issue.claim", { id: "forge-1", ttlSeconds: 60 }));
  type Listed = {
    items: { id: string; leaseState?: Record<string, unknown> }[];
  };
  const byId = (listed: Listed) =>
    new Map(listed.items.map((item) => [item.id, item.leaseState]));
  const held = byId(resultOf<Listed>(await mcp(other, "issue.list", {})));
  expect(held.get("forge-1")).toEqual({
    holder: expect.anything(),
    expiresAt: new Date(time + 60_000).toISOString(),
    expired: false,
  });
  expect(held.get("forge-2")).toBeUndefined();
  resultOf(
    await mcp(holder, "issue.release", { id: "forge-1", leaseGeneration: 1 }),
  );
  const released = byId(resultOf<Listed>(await mcp(other, "issue.list", {})));
  expect(released.get("forge-1")).toBeUndefined();
  const shown = resultOf<Shown>(
    await mcp(other, "issue.show", { id: "forge-1" }),
  );
  expect(shown.leaseState).toMatchObject({ released: true, expired: false });
});

test("cloud refuses claim reason and reopen, so issue_claim does not publish them", async () => {
  const mcp = await openProject();
  resultOf(await mcp(holder, "issue.create", { title: "Seeded" }));
  for (const extra of [{ reason: "why" }, { reopen: "why" }]) {
    const refused = await mcp(holder, "issue.claim", {
      id: "forge-1",
      ...extra,
    });
    expect((refused.body as { error: { code: string } }).error.code).toBe(
      "INPUT_INVALID",
    );
  }
  const claim = MCP_TOOLS.find((tool) => tool.name === "issue_claim")!;
  expect(Object.keys(claim.inputSchema.properties as object)).toEqual([
    "id",
    "ttlSeconds",
  ]);
});

test("MCP decision_list pages newest first with a limit", async () => {
  const mcp = await openProject();
  for (const n of [1, 2, 3])
    resultOf(
      await mcp(holder, "decision.propose", {
        title: `Decision ${n}`,
        text: `Text ${n}`,
      }),
    );
  type Decisions = {
    decisions: { number: number }[];
    truncated: boolean;
    next?: number;
  };
  const numbers = (listed: Decisions) =>
    listed.decisions.map((decision) => decision.number);
  const first = resultOf<Decisions>(
    await mcp(holder, "decision.list", { order: "newest", limit: 2 }),
  );
  expect(numbers(first)).toEqual([3, 2]);
  expect(first).toMatchObject({ truncated: true, next: 2 });
  const rest = resultOf<Decisions>(
    await mcp(holder, "decision.list", {
      order: "newest",
      limit: 2,
      after: first.next,
    }),
  );
  expect(numbers(rest)).toEqual([1]);
  expect(rest.truncated).toBe(false);
  const oldest = resultOf<Decisions>(await mcp(holder, "decision.list", {}));
  expect(numbers(oldest)).toEqual([1, 2, 3]);
});

test("MCP memory_list pages newest first with an opaque cursor", async () => {
  const mcp = await openProject();
  for (const n of Array.from({ length: 51 }, (_value, index) => index + 1))
    resultOf(await mcp(holder, "memory.add", { text: `Memory ${n}` }));
  type Notes = {
    notes: { id: string }[];
    truncated: boolean;
    next?: string;
  };
  const ids: string[] = [];
  let after: string | undefined;
  let pages = 0;
  for (let page = 0; page < 4; page += 1) {
    const listed = resultOf<Notes>(
      await mcp(
        holder,
        "cloud.memory-list",
        after === undefined ? {} : { after },
      ),
    );
    pages += 1;
    ids.push(...listed.notes.map((note) => note.id));
    if (!listed.truncated) {
      expect(listed.next).toBeUndefined();
      break;
    }
    expect(typeof listed.next).toBe("string");
    after = listed.next;
  }
  expect(pages).toBe(2);
  expect(ids).toEqual(
    Array.from({ length: 51 }, (_value, index) => `note-${51 - index}`),
  );
  expect(new Set(ids).size).toBe(51);
});

test("MCP memory_list filters by kind, scope and tag", async () => {
  const mcp = await openProject();
  resultOf(
    await mcp(holder, "memory.add", {
      text: "Alpha note",
      scope: "repo:forge",
      tags: ["alpha"],
    }),
  );
  resultOf(
    await mcp(holder, "memory.add", {
      text: "Beta note",
      scope: "repo:other",
      tags: ["beta"],
    }),
  );
  resultOf(
    await mcp(holder, "memory.add", {
      kind: "brainstorm",
      text: "Alpha brainstorm",
      scope: "repo:forge",
      tags: ["alpha"],
    }),
  );
  type Notes = { notes: { id: string }[] };
  const ids = (listed: Notes) => listed.notes.map((note) => note.id);
  expect(
    ids(
      resultOf<Notes>(await mcp(holder, "cloud.memory-list", { tag: "alpha" })),
    ),
  ).toEqual(["note-3", "note-1"]);
  expect(
    ids(
      resultOf<Notes>(
        await mcp(holder, "cloud.memory-list", { scope: "repo:forge" }),
      ),
    ),
  ).toEqual(["note-3", "note-1"]);
  expect(
    ids(
      resultOf<Notes>(
        await mcp(holder, "cloud.memory-list", { kind: "brainstorm" }),
      ),
    ),
  ).toEqual(["note-3"]);
});

test("MCP decision_show returns a full decision and refuses an unknown id", async () => {
  const mcp = await openProject();
  resultOf(
    await mcp(holder, "decision.propose", {
      title: "Keep cloud memory typed",
      text: "Cloud memory records keep their typed fields",
      premises: ["Memory reads are project scoped"],
      evidence: ["forge-2796"],
      revisitTrigger: "Memory records gain a richer lifecycle",
    }),
  );
  type Decisions = { decisions: Record<string, unknown>[] };
  const listed = resultOf<Decisions>(
    await mcp(holder, "decision.list", { limit: 1 }),
  );
  const item = listed.decisions[0]!;
  const shown = resultOf<Record<string, unknown>>(
    await mcp(holder, "cloud.decision-show", { id: "ADR-001" }),
  );
  for (const [key, value] of Object.entries(item))
    expect(shown[key]).toEqual(value);
  expect(shown).toMatchObject({
    id: "ADR-001",
    number: 1,
    status: "proposed",
    revision: 1,
    text: "Cloud memory records keep their typed fields",
    premises: ["Memory reads are project scoped"],
    evidence: ["forge-2796"],
    revisitTrigger: "Memory records gain a richer lifecycle",
  });
  const missing = await mcp(holder, "cloud.decision-show", { id: "ADR-999" });
  expect(missing.status).toBe(404);
  expect((missing.body as { error: { code: string } }).error.code).toBe(
    "NOT_FOUND",
  );
});

test("every property of every static MCP tool is described", () => {
  for (const tool of [
    LIST_PROJECTS_TOOL,
    ...MCP_TOOLS,
    ...MEMORY_TOOLS,
    ...BLOCK_TOOLS,
    FEEDBACK_TOOL,
  ]) {
    const properties = (tool.inputSchema.properties ?? {}) as Record<
      string,
      { description?: unknown }
    >;
    for (const [field, property] of Object.entries(properties))
      expect(
        `${tool.name}.${field}:${typeof property.description === "string" && property.description.trim() !== ""}`,
      ).toBe(`${tool.name}.${field}:true`);
  }
});

test("published memory schemas match cloud behavior", () => {
  const text = JSON.stringify(
    MEMORY_TOOLS.filter((tool) =>
      ["memory_add", "memory_show"].includes(tool.name),
    ).map((tool) => tool.inputSchema),
  );
  for (const stale of [
    "On an edit",
    "New device notes default",
    "every output id is qualified",
  ])
    expect(text).not.toContain(stale);
});
