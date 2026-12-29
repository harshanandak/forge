import { timingSafeEqual } from "node:crypto";
import { expect, setDefaultTimeout, test } from "bun:test";
import { createV3Host } from "../../cloud/src/serve-bridge.ts";
import { MAX_SCAN_ROWS } from "../../cloud/src/issue-list.ts";
import {
  checkSharedNote,
  NOTE_CHECK_INVALID,
} from "../../cloud/src/v3-memory-check.ts";
import { MEMORY_ADD_INVALID } from "../../cloud/src/v3-refusals.ts";
import type { V3Image } from "../../cloud/src/v3-store.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { ProjectStore } from "../../src/serve/project-store.ts";
import { Registry } from "../../src/serve/registry.ts";
import { createServeServer } from "../../src/serve/server.ts";
import { loadEntry, memoryState } from "../blocks/memory/lib.ts";
import {
  makeDatabase,
  makeOpener,
  type TestDatabase,
} from "../serve/support.ts";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

type Json = Record<string, unknown>;
interface Reply {
  readonly status: number;
  readonly body: {
    readonly result?: Json;
    readonly error?: { readonly code: string; readonly message: string };
  };
}
interface Server {
  send(body: object): Promise<Reply>;
  close(): Promise<void>;
}
const device = { device: "laptop", session: "fixture", ttlMs: 3_600_000 };

async function hosted(): Promise<Server> {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    ADMIN_TOKEN: newKey(),
  });
  await f.send(probe, {});
  const issued = await f.send("devices", device);
  const { token } = (issued.body as { value: { token: string } }).value;
  return {
    async send(body) {
      const reply = await f.sendText("command", body, {
        authorization: `Bearer ${token}`,
      });
      return {
        status: reply.status,
        body: JSON.parse(reply.text) as Reply["body"],
      };
    },
    close: () => Promise.resolve(f.db.close()),
  };
}

async function selfHosted(): Promise<Server> {
  const registryDb = makeDatabase();
  const registry = new Registry(registryDb);
  const adminToken = registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  const projects = new ProjectStore(
    registry,
    "/data",
    makeOpener().open,
    (db) => (db as TestDatabase).close(),
  );
  const host = createV3Host({});
  const server = createServeServer({
    registry,
    projects,
    handler: (call) => host.handler(call),
    tokens: host.tokens,
    closeRegistry: () => registryDb.close(),
  });
  const { port } = await server.listen(0);
  const post = async (path: string, token: string, body: object) => {
    const reply = await fetch(`http://127.0.0.1:${port}/p/proj/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    return { status: reply.status, body: await reply.json() };
  };
  await post("provision", adminToken, {});
  const issued = await post("devices", adminToken, device);
  const { token } = (issued.body as { value: { token: string } }).value;
  return {
    send: (body) => post("command", token, body) as Promise<Reply>,
    close: async () => {
      await server.close();
      await host.close();
    },
  };
}

const older =
  "Owner 2026-10-24: always use the fast service tier for Sol, Terra and Codex delegates; speed matters more than usage right now.";
const later =
  "Owner 2026-11-13: use the default service tier for every model and delegate; do not use fast or priority tiers.";
const third =
  "Owner 2026-11-21: service tier rule for every model and delegate (Sol, Terra, Codex). Default tier always. Use a fast or priority tier only when the owner says there are spare limits, and never turn it on from an older note where speed matters more than usage right now.";
const same = (ids: string) =>
  `Notes ${ids} cover the same topic. Pass coexistsWith to keep both, with a nonblank single-line reason.`;

const actor = { kind: "agent", id: "fixture" };
function client(server: Server) {
  let sent = 0;
  const call = (op: string, input: object, rest: object = {}) =>
    server.send({
      op,
      requestId: `request-${++sent}`,
      input,
      context: { actor },
      ...rest,
    });
  return {
    add: (input: object, rest?: object) => call("memory.add", input, rest),
    async refused(input: object, message: string, rest?: object) {
      const reply = await call("memory.add", input, rest);
      expect(reply.body.error).toMatchObject({
        code: "INPUT_INVALID",
        message,
      });
    },
    async ids() {
      const reply = await call("cloud.memory-list", {});
      return (reply.body.result?.notes as { id: string }[]).map(({ id }) => id);
    },
  };
}

for (const [name, open] of [
  ["hosted", hosted],
  ["self-hosted", selfHosted],
] as const) {
  const check = (
    title: string,
    run: (api: ReturnType<typeof client>) => Promise<void>,
  ) =>
    test(`${name}: ${title}`, async () => {
      const server = await open();
      try {
        await run(client(server));
      } finally {
        await server.close();
      }
    });

  check("an exact duplicate is refused in its own scope only", async (api) => {
    expect((await api.add({ text: older, scope: "one" })).status).toBe(200);
    const text = `  ${older.toUpperCase()} `;
    const message = "Note note-1 says the same thing. Nothing was saved.";
    await api.refused({ text, scope: "one" }, message);
    await api.refused(
      {
        text,
        scope: "one",
        checkVersion: 1,
        coexistsWith: ["note-1"],
        reason: "Keep both.",
      },
      message,
    );
    expect((await api.add({ text, scope: "two" })).status).toBe(200);
    expect((await api.add({ text, checkVersion: 1 })).status).toBe(200);
    expect(await api.ids()).toEqual(["note-3", "note-2", "note-1"]);
  });

  check("similar notes are saved and named in the answer", async (api) => {
    const checked = { checkVersion: 1, reason: "Both still apply." };
    await api.add({ text: older });
    for (const reason of ["", "  ", "one\ntwo", "one\u2028two"])
      await api.refused(
        { text: later, checkVersion: 1, coexistsWith: ["note-1"], reason },
        same("note-1"),
      );
    await api.refused(
      {
        text: later,
        ...checked,
        coexistsWith: ["note-1", "note-9"],
      },
      "Notes note-9 in coexistsWith do not exist in this project. Nothing was saved.",
    );
    const kept = await api.add({
      text: later,
      ...checked,
      coexistsWith: ["note-1"],
    });
    expect(kept.status).toBe(200);
    expect(kept.body.result).toMatchObject({
      id: "note-2",
      similar: [
        {
          id: "note-1",
          firstLine: {
            kind: "untrusted",
            source: "memory:note-1",
            text: older,
          },
          scope: null,
        },
      ],
    });
    for (const field of ["checkVersion", "coexistsWith", "reason"])
      expect(kept.body.result).not.toHaveProperty(field);
    const both = await api.add({ text: third, checkVersion: 1 });
    expect(both.status).toBe(200);
    expect(both.body.result).toMatchObject({ id: "note-3" });
    const named = ((both.body.result?.similar ?? []) as { id: string }[]).map(
      ({ id }) => id,
    );
    expect(named.toSorted()).toEqual(["note-1", "note-2"]);
    const fourth = `${third} Extra.`;
    expect(
      (await api.add({ text: fourth, ...checked, coexistsWith: named })).status,
    ).toBe(200);
  });

  check("a caller without checkVersion can add a similar note", async (api) => {
    expect((await api.add({ text: older, level: "project" })).status).toBe(200);
    const reply = await api.add({ text: later, level: "project" });
    expect(reply.status).toBe(200);
    expect(reply.body.result).toMatchObject({
      id: "note-2",
      similar: [{ id: "note-1" }],
    });
  });

  check("two adds at once leave one note", async (api) => {
    const replies = await Promise.all([
      api.add({ text: older }),
      api.add({ text: older }),
    ]);
    expect(replies.map(({ status }) => status).toSorted()).toEqual([200, 400]);
    expect(await api.ids()).toEqual(["note-1"]);
  });

  check("a retry replays a success and rechecks a refusal", async (api) => {
    const retry = { requestId: "saved" };
    const first = await api.add({ text: older }, retry);
    expect(await api.add({ text: older }, retry)).toEqual(first);
    const refused = { requestId: "refused" };
    await api.refused(
      {
        text: later,
        checkVersion: 1,
        coexistsWith: ["note-9"],
        reason: "Both still apply.",
      },
      "Notes note-9 in coexistsWith do not exist in this project. Nothing was saved.",
      refused,
    );
    const fixed = {
      text: later,
      checkVersion: 1,
      coexistsWith: ["note-1"],
      reason: "Both still apply.",
    };
    expect((await api.add(fixed, refused)).status).toBe(200);
    const changed = await api.add({ ...fixed, reason: "Other." }, refused);
    expect(changed.body.error?.code).toBe("INPUT_CONFLICT");
  });

  check("a dry run answers like a real run and saves nothing", async (api) => {
    const dry = { requestId: "dry", dryRun: true };
    const planned = await api.add({ text: older }, dry);
    expect(planned.body.result).toMatchObject({ id: "note-1", text: older });
    expect(await api.ids()).toEqual([]);
    expect((await api.add({ text: older }, { requestId: "dry" })).status).toBe(
      200,
    );
    const plannedSimilar = await api.add(
      { text: later, checkVersion: 1 },
      {
        dryRun: true,
      },
    );
    expect(plannedSimilar.status).toBe(200);
    expect(plannedSimilar.body.result).toMatchObject({
      id: "note-2",
      similar: [{ id: "note-1" }],
    });
    expect(await api.ids()).toEqual(["note-1"]);
    const invalid = { requestId: "invalid" };
    await api.refused({ text: "" }, MEMORY_ADD_INVALID, {
      ...invalid,
      dryRun: true,
    });
    expect((await api.add({ text: third }, invalid)).status).toBe(200);
    expect(await api.ids()).toEqual(["note-2", "note-1"]);
  });

  check("bad check fields get their own unrecorded refusal", async (api) => {
    const retry = { requestId: "retry" };
    for (const fields of [
      { checkVersion: 2 },
      { reason: "No version." },
      { coexistsWith: [] },
      { checkVersion: 1, coexistsWith: ["device/note-1"] },
      { checkVersion: 1, coexistsWith: Array(17).fill("note-1") },
      { checkVersion: 1, reason: "x".repeat(1001) },
      { checkVersion: 1, replaces: ["note-1"] },
    ])
      await api.refused({ text: older, ...fields }, NOTE_CHECK_INVALID, retry);
    expect((await api.add({ text: older }, retry)).status).toBe(200);
  });

  check("more matches than can be acknowledged say so", async (api) => {
    const words = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    for (let i = 0; i < 17; i++) await api.add({ text: `${words} v${i}` });
    const reply = await api.add({ text: `${words} next`, checkVersion: 1 });
    expect(reply.body.error?.message).toStartWith(
      "17 notes cover the same topic, including note-",
    );
  });

  check("the local check and the server name the same notes", async (api) => {
    const state = memoryState();
    const entry = loadEntry("memory");
    const local = async (input: object) =>
      (await entry["memory.add"]!({
        input: { level: "device", ...input },
        config: {},
        services: { state, levels: state },
      })) as {
        status: string;
        id: string;
        similar?: {
          id: string;
          firstLine: { text: string };
          scope: string | null;
        }[];
      };
    const near = `${older} It holds for each project and machine we own today, with no exception for anyone.`;
    const notes = [
      { text: older, tags: ["fact"] },
      { text: later },
      { text: third },
      { text: near },
      { text: `${near} Ok` },
      { text: near.toUpperCase() },
      { text: "Build once, then deploy the same artifact.", tags: ["deploy"] },
      { text: "Rotate keys monthly.", tags: ["tier", "delegate", "service"] },
      { text: "Deploy the artifact that CI built.", tags: ["deploy"] },
      { text: "The fast service tier is billed per delegate.", scope: "other" },
      { text: "Which delegate uses the default service tier?" },
    ];
    const found: string[][] = [];
    for (const { scope = "general", ...note } of notes) {
      const input = { ...note, scope };
      const saved = await local(input);
      const reply = await api.add(input);
      if (reply.status === 400) {
        const message = reply.body.error?.message ?? "";
        expect(saved.status).toBe("exists");
        expect(
          `Note ${saved.id.replace(/^device\//, "")} says the same thing. Nothing was saved.`,
        ).toBe(message);
        found.push([]);
        continue;
      }
      expect(reply.status).toBe(200);
      expect(saved.status).toBe("added");
      const similar = (reply.body.result?.similar ?? []) as {
        id: string;
        firstLine: { text: string };
        scope: string | null;
      }[];
      const ids = similar.map(({ id }) => id);
      expect(ids).toEqual(
        (saved.similar ?? []).map(({ id }) => id.replace(/^device\//, "")),
      );
      expect(
        similar.map(({ firstLine, scope }) => ({
          text: firstLine.text,
          scope,
        })),
      ).toEqual(
        (saved.similar ?? []).map(({ firstLine, scope }) => ({
          text: firstLine.text,
          scope,
        })),
      );
      found.push(ids);
    }
    expect(found.filter((ids) => ids.length > 1).length).toBeGreaterThan(1);
    expect(found.filter((ids) => ids.length === 0).length).toBeGreaterThan(1);
  });
}

test("a project over the row limit is refused before any note is read", () => {
  const image = (count: number) =>
    ({
      entries: {
        memory: new Map(
          Array.from({ length: count }, (_, i) => [`note-${i + 1}`, {}]),
        ),
      },
      values: new Map(),
    }) as unknown as V3Image;
  const note = { kind: "note", text: older, tags: [], links: [] } as const;
  const run = (count: number) => () =>
    checkSharedNote({} as SqlDatabase, image(count), note, undefined);
  expect(run(MAX_SCAN_ROWS + 1)).toThrow(
    `UNAVAILABLE: This project has more than ${MAX_SCAN_ROWS} shared notes`,
  );
  expect(run(MAX_SCAN_ROWS)).not.toThrow("more than");
});
