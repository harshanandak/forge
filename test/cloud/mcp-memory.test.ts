import { timingSafeEqual } from "node:crypto";
import { expect, test } from "bun:test";
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";
import { MEMORY_TOOLS } from "../../cloud/src/hosted-registration.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { rsaFixture } from "./clerk-mcp.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const ORIGIN = "https://w.example";
const FRONTEND = "https://clerk.example.com";
const RESOURCE = `${ORIGIN}/mcp`;
const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;

const rpc = (method: string, params?: unknown) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method,
    ...(params === undefined ? {} : { params }),
  });
const callTool = (name: string, args: unknown) =>
  rpc("tools/call", { name, arguments: args });

interface Reply {
  readonly result: {
    readonly isError: boolean;
    readonly structuredContent?: Record<string, unknown>;
    readonly content: readonly { readonly text: string }[];
  };
}

type Json = Record<string, unknown>;

async function setup() {
  const { pem, sign } = await rsaFixture();
  const stores = new Map<string, { notes: Json[]; decisions: Json[] }>();
  const forwarded: { url: string; body: Json }[] = [];
  const storeFor = (project: string) => {
    let store = stores.get(project);
    if (store === undefined) {
      store = { notes: [], decisions: [] };
      stores.set(project, store);
    }
    return store;
  };
  const fail = (code: string, message: string) =>
    Response.json(
      {
        ok: false,
        status: "FAIL",
        error: { code, message, retry: "never" },
        warnings: [],
      },
      { status: code === "NOT_FOUND" ? 404 : 400 },
    );
  const env = {
    FORGE_CLOUD_PROJECT: "a",
    FORGE_V3_PROJECTS: "a,b",
    CLERK_PUBLISHABLE_KEY: publishableKey,
    CLERK_SECRET_KEY: "fixture-secret",
    CLERK_ISSUER: FRONTEND,
    CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
    FORGE_OWNER_SUBJECT: "user_owner",
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (request: Request) => {
          const project = new URL(request.url).pathname.split("/")[2]!;
          const body = JSON.parse(await request.clone().text()) as Json;
          forwarded.push({ url: request.url, body });
          const store = storeFor(project);
          const input = body.input as Json;
          const ok = (result: unknown) =>
            Response.json({
              ok: true,
              op: body.op,
              status: "OK",
              result,
              warnings: [],
            });
          if (body.op === "memory.add") {
            const note = {
              id: `note-${store.notes.length + 1}`,
              revision: 1,
              ...input,
            };
            store.notes.push(note);
            return ok(note);
          }
          if (body.op === "memory.search") {
            const hits = store.notes.filter((note) =>
              String(note.text)
                .toLowerCase()
                .includes(String(input.query).toLowerCase()),
            );
            return ok({ hits, truncated: false });
          }
          if (body.op === "memory.show") {
            const note = store.notes.find((entry) => entry.id === input.id);
            return note === undefined
              ? fail("NOT_FOUND", "Note was not found")
              : ok(note);
          }
          if (body.op === "memory.propose-forget") {
            const note = store.notes.find((entry) => entry.id === input.id);
            if (note === undefined)
              return ok({ status: "not_found", id: input.id });
            if (input.withdraw === true) delete note.proposedForget;
            else note.proposedForget = true;
            return ok({
              status: input.withdraw === true ? "withdrawn" : "proposed",
              id: note.id,
              note,
            });
          }
          if (body.op === "decision.propose") {
            const decision = {
              id: `ADR-${String(store.decisions.length + 1).padStart(3, "0")}`,
              number: store.decisions.length + 1,
              status: "proposed",
              revision: 1,
              ...input,
            };
            store.decisions.push(decision);
            return ok(decision);
          }
          if (body.op === "decision.list")
            return ok({ truncated: false, decisions: store.decisions });
          return ok({ items: [], truncated: false });
        },
      }),
    },
    DIRECTORY: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () =>
          Promise.resolve(Response.json({ ok: true, value: { active: true } })),
      }),
    },
  };
  const port = createClerkMcpPort(publishableKey, "sk_test_x", { jwtKey: pem });
  const worker = createWorker(undefined, undefined, false, () => port);
  const token = await sign({ aud: RESOURCE, sub: "user_member" });
  const call = (body: string) =>
    worker.fetch(
      new Request(RESOURCE, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body,
      }),
      env,
    );
  return { call, forwarded };
}

test("memory tools combine the memory block catalog with cloud reads", async () => {
  const f = await setup();
  const response = await f.call(rpc("tools/list"));
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result: {
      tools: {
        name: string;
        description: string;
        inputSchema: Json & { properties: Record<string, Json> };
        annotations: {
          readOnlyHint: boolean;
          destructiveHint: boolean;
          idempotentHint: boolean;
        };
      }[];
    };
  };
  const byName = new Map(
    body.result.tools.map((tool) => [tool.name, tool] as const),
  );
  for (const name of [
    "memory_add",
    "memory_search",
    "memory_list",
    "memory_show",
    "memory_propose-forget",
    "decision_propose",
    "decision_list",
    "decision_show",
  ]) {
    const tool = byName.get(name);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema.type).toBe("object");
    expect(tool!.inputSchema.properties.project).toBeDefined();
    const defs = (tool!.inputSchema.$defs ?? {}) as Record<string, Json>;
    const resolve = (property: Json): Json => {
      const ref = property.$ref;
      return typeof ref === "string" && ref.startsWith("#/$defs/")
        ? (defs[ref.slice("#/$defs/".length)] ?? property)
        : property;
    };
    for (const property of Object.values(tool!.inputSchema.properties)) {
      const resolved = resolve(property);
      expect(resolved.type ?? resolved.enum ?? resolved.anyOf).toBeDefined();
    }
  }
  expect(byName.get("memory_add")!.inputSchema.properties.kind).toMatchObject({
    type: "string",
    enum: ["note", "brainstorm"],
  });
  const addSchema = byName.get("memory_add")!.inputSchema;
  const addDefs = (addSchema.$defs ?? {}) as Record<string, Json>;
  const tagsRef = addSchema.properties.tags as Json;
  const tags =
    typeof tagsRef.$ref === "string" && tagsRef.$ref.startsWith("#/$defs/")
      ? (addDefs[tagsRef.$ref.slice("#/$defs/".length)] ?? tagsRef)
      : tagsRef;
  const tagItems = tags.items as Json;
  const resolvedTagItems =
    typeof tagItems.$ref === "string" && tagItems.$ref.startsWith("#/$defs/")
      ? (addDefs[tagItems.$ref.slice("#/$defs/".length)] ?? tagItems)
      : tagItems;
  expect(resolvedTagItems).toMatchObject({
    pattern: "^[a-z0-9][a-z0-9._:-]*$",
  });
  expect(
    byName.get("decision_list")!.inputSchema.properties.status,
  ).toMatchObject({
    type: "string",
    enum: ["proposed", "adopted"],
  });
  expect(
    byName.get("decision_list")!.inputSchema.properties.after,
  ).toMatchObject({ type: "integer", minimum: 0 });
  expect(byName.get("memory_list")!.inputSchema.properties.after).toMatchObject(
    { type: "string", maxLength: 256 },
  );
  expect(byName.get("memory_list")!.inputSchema.properties.limit).toMatchObject(
    { type: "integer", minimum: 1, maximum: 1000 },
  );
  expect(
    Object.keys(byName.get("memory_list")!.inputSchema.properties),
  ).not.toContain("status");
  const forgetTool = byName.get("memory_propose-forget")!;
  expect(Object.keys(forgetTool.inputSchema.properties).sort()).toEqual([
    "id",
    "intent_id",
    "project",
    "snapshot_rev",
    "withdraw",
  ]);
  expect(forgetTool.inputSchema.required).toEqual(["id"]);
  expect(forgetTool.inputSchema.additionalProperties).toBe(false);
  expect(forgetTool.annotations).toEqual({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  });
  expect(forgetTool.description).toContain("does not delete or hide");
  expect(forgetTool.description).toContain("owner decides");
  expect(forgetTool.description).toContain("withdraw: true");
  expect(forgetTool.inputSchema.properties.id!.description).toBeDefined();
  expect(forgetTool.inputSchema.properties.withdraw!.description).toBeDefined();
  const declaredForget = MEMORY_TOOLS.find(
    (tool) => tool.op === "memory.propose-forget",
  )!;
  expect(Object.keys(declaredForget.inputSchema.properties ?? {})).toEqual([
    "id",
    "withdraw",
  ]);
  expect(byName.get("decision_show")!.inputSchema.required).toEqual(["id"]);
  expect(byName.get("memory_add")!.inputSchema.properties.level).toMatchObject({
    enum: ["project"],
  });
  expect(
    Object.keys(byName.get("memory_show")!.inputSchema.properties),
  ).not.toContain("revision");
}, 30_000);

test("memory and decision tools stay inside their project on /mcp", async () => {
  const f = await setup();
  const added = await f.call(
    callTool("memory_add", {
      project: "a",
      text: "Alpha memory about workspaces",
    }),
  );
  expect(added.status).toBe(200);
  const addedBody = (await added.json()) as Reply;
  expect(addedBody.result.isError).toBe(false);
  expect(addedBody.result.structuredContent).toMatchObject({ id: "note-1" });
  expect(f.forwarded.at(-1)).toMatchObject({
    url: "https://project.internal/p/a/mcp",
  });
  expect(f.forwarded.at(-1)!.body.op).toBe("memory.add");
  expect(f.forwarded.at(-1)!.body.input).toEqual({
    text: "Alpha memory about workspaces",
  });

  const foundInA = (await (
    await f.call(
      callTool("memory_search", { project: "a", query: "workspaces" }),
    )
  ).json()) as Reply;
  expect(
    (foundInA.result.structuredContent!.hits ?? []) as Json[],
  ).toHaveLength(1);

  const foundInB = (await (
    await f.call(
      callTool("memory_search", { project: "b", query: "workspaces" }),
    )
  ).json()) as Reply;
  expect(foundInB.result.structuredContent).toEqual({
    hits: [],
    truncated: false,
  });

  const shownInB = await f.call(
    callTool("memory_show", { project: "b", id: "note-1" }),
  );
  expect(shownInB.status).toBe(200);
  const shownBody = (await shownInB.json()) as Reply;
  expect(shownBody.result.isError).toBe(true);
  expect(shownBody.result.content[0]!.text).toContain("NOT_FOUND");

  const proposedForget = (await (
    await f.call(
      callTool("memory_propose-forget", { project: "a", id: "note-1" }),
    )
  ).json()) as Reply;
  expect(proposedForget.result.isError).toBe(false);
  expect(proposedForget.result.structuredContent).toMatchObject({
    status: "proposed",
    id: "note-1",
    note: { proposedForget: true },
  });
  expect(f.forwarded.at(-1)!.body).toMatchObject({
    op: "memory.propose-forget",
    input: { id: "note-1" },
  });
  const withdrawn = (await (
    await f.call(
      callTool("memory_propose-forget", {
        project: "a",
        id: "note-1",
        withdraw: true,
      }),
    )
  ).json()) as Reply;
  expect(withdrawn.result.structuredContent).toMatchObject({
    status: "withdrawn",
    id: "note-1",
  });
  expect(
    (withdrawn.result.structuredContent!.note as Json).proposedForget,
  ).toBeUndefined();

  const proposed = (await (
    await f.call(
      callTool("decision_propose", {
        project: "a",
        title: "Typed collection",
        text: "Notes live in a typed collection",
        premises: ["Outcome slots expire"],
        evidence: ["forge-42"],
        rejectedAlternatives: [
          { alternative: "Outcome slots", reason: "They expire" },
        ],
        revisitTrigger: "Retention keeps results durably",
        rawTrail: ["forge-42"],
      }),
    )
  ).json()) as Reply;
  expect(proposed.result.structuredContent).toMatchObject({
    id: "ADR-001",
    premises: ["Outcome slots expire"],
    rejectedAlternatives: [
      { alternative: "Outcome slots", reason: "They expire" },
    ],
    revisitTrigger: "Retention keeps results durably",
  });
  const listedB = (await (
    await f.call(callTool("decision_list", { project: "b" }))
  ).json()) as Reply;
  expect(listedB.result.structuredContent).toEqual({
    truncated: false,
    decisions: [],
  });
}, 30_000);

test("bad and missing projects are 200 tool errors with no object call", async () => {
  const f = await setup();
  for (const [name, args] of [
    ["memory_search", { query: "workspaces" }],
    ["memory_list", {}],
    ["decision_show", { id: "ADR-001" }],
  ] as const) {
    const missing = await f.call(callTool(name, args));
    expect(missing.status).toBe(200);
    const missingBody = (await missing.json()) as Reply;
    expect(missingBody.result.isError).toBe(true);
    expect(missingBody.result.content[0]!.text).toContain("PROJECT_REQUIRED");
  }
  const unknown = await f.call(
    callTool("memory_search", { project: "nope", query: "workspaces" }),
  );
  expect(unknown.status).toBe(200);
  const unknownBody = (await unknown.json()) as Reply;
  expect(unknownBody.result.isError).toBe(true);
  expect(unknownBody.result.content[0]!.text).toContain("PROJECT_NOT_FOUND");
  expect(f.forwarded).toHaveLength(0);
}, 30_000);
