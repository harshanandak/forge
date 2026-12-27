import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { makeDatabase, type TestDatabase } from "./support.ts";

const { ProjectStore } = (await import(
  new URL("../../dist/src/serve/project-store.js", import.meta.url).href
)) as typeof import("../../src/serve/project-store.ts");
const { Registry } = (await import(
  new URL("../../dist/src/serve/registry.js", import.meta.url).href
)) as typeof import("../../src/serve/registry.ts");
const { createServeServer } = (await import(
  new URL("../../dist/src/serve/server.js", import.meta.url).href
)) as typeof import("../../src/serve/server.ts");
const { serveStorageFor } = (await import(
  new URL("../../dist/cloud/src/serve-bridge.js", import.meta.url).href
)) as typeof import("../../cloud/src/serve-bridge.ts");
const { createServeV3Host } = (await import(
  new URL("../../dist/src/assembly/serve/commands.js", import.meta.url).href
)) as typeof import("../../src/assembly/serve/commands.ts");

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function pair() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "forge-serve-pair-"));
  const registry = new Registry(makeDatabase());
  const adminToken = registry.init();
  registry.register("proj", join(dir, "proj.sqlite"), 1);
  const start = async () => {
    const queries: string[] = [];
    let writes = 0;
    const projects = new ProjectStore(
      registry,
      dir,
      (path) => {
        const db = makeDatabase(path);
        db.exec("PRAGMA busy_timeout=5000");
        return Promise.resolve({
          ...db,
          get: (sql, params) => (queries.push(sql), db.get(sql, params)),
          all: (sql, params) => (queries.push(sql), db.all(sql, params)),
          run: (sql, params) => ((writes += 1), db.run(sql, params)),
        } satisfies TestDatabase);
      },
      (db) => (db as TestDatabase).close(),
    );
    const host = await createServeV3Host();
    const server = createServeServer({
      registry,
      projects,
      handler: host.handler,
      tokens: host.tokens,
      testV3: true,
      closeRegistry: () => undefined,
    });
    const { port } = await server.listen(0);
    const post = async (
      path: string,
      token: string,
      body: unknown = {},
    ): Promise<Reply> => {
      const response = await fetch(`http://127.0.0.1:${port}/p/proj/${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        body: (await response.json()) as Record<string, unknown>,
      };
    };
    const { db, seal } = await projects.open("proj");
    return {
      db,
      post,
      sync: {
        info: () => host.sync.info(db, seal)!,
        catchUp: (head: number, epoch = "") =>
          host.sync.catchUp(db, seal, "proj", { epoch, head }),
      },
      checkpoint: async () => {
        const reply = await post("test-v3/checkpoint", adminToken);
        expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      },
      measure: (body: () => void) => {
        queries.length = 0;
        writes = 0;
        body();
        return { queries: [...queries], writes };
      },
      close: () => server.close(),
    };
  };
  const a = await start();
  const b = await start();
  expect((await a.post("provision", adminToken)).status).toBe(200);
  const minted = await a.post("devices", adminToken, {
    device: "laptop",
    session: "s1",
    agent: "agent-1",
    harness: "test",
    ttlMs: 3_600_000,
  });
  const { token } = minted.body.value as { token: string };
  let request = 0;
  const command = (
    server: typeof a,
    op: string,
    input: Record<string, unknown>,
  ) =>
    server.post("command", token, {
      requestId: `pair-${++request}`,
      op,
      input,
      context: { actor: { kind: "agent", id: "agent-1" } },
    });
  const create = async (server: typeof a, title: string) => {
    const reply = await command(server, "issue.create", { title });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return (reply.body.result as { id: string }).id;
  };
  return {
    a,
    b,
    command,
    create,
    close: async () => {
      await a.close();
      await b.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const rootOf = (db: SqlDatabase) =>
  JSON.parse(String(db.get("SELECT body FROM cloud_v3_root")?.body)) as {
    coveredHead: number;
    pages: { kind: string }[];
  };

test("a warm server sees a commit another server wrote and checkpointed", async () => {
  const { a, b, command, create, close } = await pair();
  try {
    await create(a, "First");
    await a.checkpoint();
    const before = a.sync.info();
    const id = await create(b, "Second");
    await b.checkpoint();
    expect(rootOf(a.db).coveredHead).toBe(before.head + 1);

    expect(a.sync.info()).toEqual({ ...before, head: before.head + 1 });
    expect(a.sync.catchUp(before.head, before.epoch)).toMatchObject({
      kind: "changed",
      head: before.head + 1,
      issues: expect.arrayContaining([id]) as unknown,
    });
    expect((await command(a, "issue.show", { id })).status).toBe(200);
    await create(a, "Third");
    expect(b.sync.info().head).toBe(before.head + 2);
  } finally {
    await close();
  }
}, 30_000);

test("a warm server reads and writes after another server regroups its pages at the same head", async () => {
  const { a, b, command, create, close } = await pair();
  try {
    const ids: string[] = [];
    for (const title of ["First", "Second", "Third", "Fourth"])
      ids.push(await create(a, title));
    await a.checkpoint();
    const before = a.sync.info();
    const { pages } = rootOf(a.db);
    await serveStorageFor(b.db).put("v3.growth_request", {
      buckets: pages.filter(({ kind }) => kind === "directory").length,
    });
    await b.checkpoint();
    expect(rootOf(a.db).coveredHead).toBe(before.head);
    expect(rootOf(a.db).pages.length).toBeGreaterThan(pages.length);

    expect(a.sync.info()).toEqual(before);
    expect(a.sync.catchUp(before.head, before.epoch).kind).toBe("current");
    for (const id of ids)
      expect((await command(a, "issue.show", { id })).status).toBe(200);
    await create(a, "Fifth");
    await a.checkpoint();
  } finally {
    await close();
  }
}, 30_000);

test("a warm server checkpoints after another server regroups its pages at the same head", async () => {
  const { a, b, create, close } = await pair();
  try {
    const ids: string[] = [];
    for (const title of ["First", "Second", "Third", "Fourth"])
      ids.push(await create(a, title));
    await a.checkpoint();
    const before = a.sync.info();
    const { pages } = rootOf(a.db);
    await serveStorageFor(b.db).put("v3.growth_request", {
      buckets: pages.filter(({ kind }) => kind === "directory").length,
    });
    await b.checkpoint();
    expect(rootOf(a.db).coveredHead).toBe(before.head);
    expect(rootOf(a.db).pages.length).toBeGreaterThan(pages.length);

    await a.checkpoint();
    expect(a.sync.info()).toEqual(before);
  } finally {
    await close();
  }
}, 30_000);

test("checking a warm image costs one query and no write", async () => {
  const { a, create, close } = await pair();
  try {
    await create(a, "First");
    a.sync.info();
    const idle = a.measure(() => a.sync.info());
    expect(idle.writes).toBe(0);
    const touching = idle.queries.filter((sql) =>
      /cloud_v3_(root|commits|pages)/.test(sql),
    );
    expect(touching).toHaveLength(1);
    const plan = a.db
      .all(`EXPLAIN QUERY PLAN ${touching[0]}`, [""])
      .map(({ detail }) => String(detail));
    expect(plan.join("; ")).not.toMatch(/SCAN cloud_v3_root/);
    expect(plan.join("; ")).not.toMatch(/TEMP B-TREE/);
  } finally {
    await close();
  }
}, 30_000);
