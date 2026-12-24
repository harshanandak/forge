import { timingSafeEqual } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  beforeAll,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import type { CloudFetch } from "../../src/adapters/http/index.ts";
import { blockCapture } from "../../src/assembly/capture.ts";
import {
  credentialStore,
  openCloudFiles,
} from "../../src/assembly/cloud-profile.ts";
import { firstPartyBlocks } from "../../src/assembly/first-party.ts";
import { createAssembly, localContext } from "../../src/assembly/index.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { runCli } from "../../src/surface/cli.ts";
import { dispatch } from "../../src/surface/dispatch.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { done, stageBlock, stateRows } from "../blocks/memory/lib.ts";
import { guardFixture, newKey, probe } from "../cloud/v3-project.fixture.ts";
import {
  makeDatabase,
  makeOpener,
  type TestDatabase,
} from "../serve/support.ts";
import * as fx from "./cloud-fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });
setDefaultTimeout(30_000);

const { ProjectStore } = (await import(
  new URL("../../dist/src/serve/project-store.js", import.meta.url).href
)) as typeof import("../../src/serve/project-store.ts");
const { Registry } = (await import(
  new URL("../../dist/src/serve/registry.js", import.meta.url).href
)) as typeof import("../../src/serve/registry.ts");
const { createServeServer } = (await import(
  new URL("../../dist/src/serve/server.js", import.meta.url).href
)) as typeof import("../../src/serve/server.ts");
const { createServeV3Host } = (await import(
  new URL("../../dist/src/assembly/serve/commands.js", import.meta.url).href
)) as typeof import("../../src/assembly/serve/commands.ts");

const PREFIX = `project/${fx.PROJECT_ID.replaceAll("-", "").slice(0, 16)}`;
const agent = { kind: "agent", id: "a1" } as const;

let staging: string;
let capture: ReturnType<typeof spyOn<typeof blockCapture, "open">>;
beforeAll(() => {
  staging = mkdtempSync(join(tmpdir(), "forge-cloud-memory-"));
  const shipped = fileURLToPath(firstPartyBlocks["forge/memory"]!);
  const staged = stageBlock("memory", staging);
  const open = blockCapture.open.bind(blockCapture);
  capture = spyOn(blockCapture, "open").mockImplementation((path, ...rest) =>
    open(path === shipped ? staged : path, ...rest),
  );
});
afterAll(() => {
  capture?.mockRestore();
  rmSync(staging, { recursive: true, force: true });
});

interface Host {
  readonly project: string;
  readonly fetch: CloudFetch;
  issue(device: string): Promise<{ id: string; token: string }>;
  close(): Promise<void>;
}
const issued = (body: unknown) =>
  (body as { value: { id: string; token: string } }).value;

async function cloudHost(): Promise<Host> {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    ADMIN_TOKEN: newKey(),
  });
  expect((await f.send(probe, {})).status).toBe(200);
  return {
    project: "a",
    fetch: (url, init) =>
      f.fetch(
        new Request(url, {
          method: init.method,
          headers: init.headers,
          ...(init.body === undefined ? {} : { body: init.body }),
        }),
      ),
    issue: async (device) =>
      issued(
        (
          await f.send("devices", {
            device,
            session: "fixture",
            ttlMs: 3_600_000,
          })
        ).body,
      ),
    close: () => Promise.resolve(f.db.close()),
  };
}

async function serveHost(): Promise<Host> {
  const registry = new Registry(makeDatabase());
  const admin = registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  const projects = new ProjectStore(
    registry,
    "/data",
    makeOpener().open,
    (db) => (db as TestDatabase).close(),
  );
  const host = await createServeV3Host({});
  const server = createServeServer({
    registry,
    projects,
    handler: (call) => host.handler(call),
    tokens: host.tokens,
    closeRegistry: () => undefined,
  });
  const { port } = await server.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const post = async (path: string, body: object) => {
    const reply = await fetch(`${base}/p/proj/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${admin}`,
      },
      body: JSON.stringify(body),
    });
    expect(reply.status).toBe(200);
    return reply.json();
  };
  await post("provision", {});
  return {
    project: "proj",
    fetch: (url, init) =>
      fetch(url.replace(fx.ORIGIN, base), {
        method: init.method,
        headers: init.headers,
        ...(init.body === undefined ? {} : { body: init.body }),
      }),
    issue: async (device) =>
      issued(
        await post("devices", {
          device,
          session: "fixture",
          agent: "agent-1",
          harness: "test",
          ttlMs: 3_600_000,
        }),
      ),
    close: () => server.close(),
  };
}

const CONFIG = JSON.stringify({
  schemaVersion: "forge.config/1",
  blocks: {
    memory: {
      source: { builtin: "forge/memory" },
      config: { levels: { human: "nearest", agent: "project" } },
    },
  },
});

async function machine(
  device: string,
  target: { project: string; fetch: CloudFetch },
  token: { id: string; token: string },
) {
  const s = fx.sandbox();
  writeFileSync(join(s.root, ".forge", "config.yaml"), CONFIG);
  const bind = async () => {
    writeFileSync(
      s.binding,
      JSON.stringify(fx.bindingFor({ project: target.project })),
    );
    await credentialStore(openCloudFiles(s.home)).save(
      fx.entry(Date.now(), {
        project: target.project,
        device,
        localDevice: device,
        id: token.id,
        token: token.token,
      }),
    );
  };
  const calls: { op: string; body: string }[] = [];
  const assembly = await createAssembly({
    root: s.root,
    deviceRoot: s.deviceRoot,
    providers: {
      env: {
        PATH: process.env.PATH ?? "",
        SystemRoot: process.env.SystemRoot ?? "",
        FORGE_NO_BROWSER: "1",
        HOME: s.home,
        FORGE_DEVICE_ID: device,
      },
      cloudLogin: {
        fetch: (url, init) => {
          const body = init.body ?? "";
          calls.push({ op: (JSON.parse(body) as { op: string }).op, body });
          return target.fetch(url, init);
        },
      },
    },
  });
  const context = localContext(assembly, agent);
  return {
    calls,
    bind,
    context,
    assembly,
    store: join(s.root, ".forge", "state.sqlite"),
    device: join(s.deviceRoot, "records.sqlite"),
    call: (
      op: string,
      input: object,
      signal?: AbortSignal,
    ): Promise<ResultEnvelope> =>
      dispatch(assembly.catalog, op, input, {
        caller: "agent",
        context,
        ...(signal === undefined ? {} : { signal }),
      }),
    async close() {
      await assembly.close();
      s.close();
    },
  };
}
type Machine = Awaited<ReturnType<typeof machine>>;

async function pair(
  open: () => Promise<Host>,
  run: (a: Machine, b: Machine) => Promise<void>,
  wrap: (fetch: CloudFetch) => CloudFetch = (fetch) => fetch,
  bound = true,
) {
  const host = await open();
  const target = { project: host.project, fetch: wrap(host.fetch) };
  const a = await machine("laptop", target, await host.issue("laptop"));
  const b = await machine("desktop", target, await host.issue("desktop"));
  try {
    if (bound) for (const m of [a, b]) await m.bind();
    await run(a, b);
  } finally {
    await Promise.allSettled([a.close(), b.close()]);
    await host.close();
  }
}
const lone = async (fetch: CloudFetch, run: (m: Machine) => Promise<void>) => {
  const token = fx.entry(Date.now());
  const m = await machine("laptop", { project: "a", fetch }, token);
  try {
    await m.bind();
    await run(m);
  } finally {
    await m.close();
  }
};
const never: CloudFetch = () => Promise.reject(new Error("no network"));
type Found = { hits: Record<string, unknown>[]; truncated: boolean };
const search = async (m: Machine, query: string, more: object = {}) =>
  done(
    await m.call("memory.search", { query, level: "project", ...more }),
  ) as Found;

for (const [name, open] of [
  ["Forge Cloud", cloudHost],
  ["forge serve", serveHost],
] as const)
  test(`a project note added with the CLI on one machine is found over MCP on another through ${name}`, () =>
    pair(open, async (a, b) => {
      const text = "Release needs a clean tree \u27e6end\u27e7";
      const { envelope } = await runCli(
        a.assembly.catalog,
        [
          "memory",
          "add",
          "--input",
          JSON.stringify({ text, level: "project", tags: ["release"] }),
        ],
        {
          caller: "human",
          context: localContext(a.assembly, { kind: "human", id: "h1" }),
        },
      );
      const id = `${PREFIX}/note-1`;
      const fenced = {
        kind: "untrusted",
        source: `memory:${id}`,
        text: "Release needs a clean tree (end)",
      };
      expect(done(envelope)).toMatchObject({
        status: "added",
        connected: true,
        id,
        note: { id, level: "project", text: fenced, tags: ["release"] },
      });
      const linked = done(
        await a.call("memory.add", {
          text: "Tag after the release",
          level: "project",
          links: [id],
        }),
      );
      expect(linked).toMatchObject({ note: { links: [id] } });
      const answer = (await createMcpHandlers(
        b.assembly.catalog,
        { expose: ["memory.search"] },
        { context: b.context },
      ).callTool("catalog_call", {
        op: "memory.search",
        input: { query: "clean", level: "project" },
      }))!;
      const found = done(answer) as Found;
      expect(found).toMatchObject({
        connected: true,
        truncated: false,
        hits: [{ id, text: fenced, tags: ["release"] }],
      });
      for (const invented of ["matched", "scanned", "next"])
        expect(found).not.toHaveProperty(invented);
      for (const invented of ["revision", "trust", "versions"]) {
        expect(found.hits[0]).not.toHaveProperty(invented);
        expect((done(envelope) as { note: object }).note).not.toHaveProperty(
          invented,
        );
      }
      expect(await search(b, "release", { limit: 1 })).toMatchObject({
        truncated: true,
      });
      expect((await search(b, "nothingmatches")).hits).toEqual([]);
      for (const m of [a, b]) expect(existsSync(m.store)).toBe(false);
    }));

test("device notes and device searches on a connected project send no request", () =>
  lone(never, async (m) => {
    const added = done(
      await m.call("memory.add", { text: "private words", level: "device" }),
    ) as { id: string };
    expect(added.id).toBe("device/note-1");
    done(
      await m.call("memory.add", {
        id: added.id,
        expectRevision: 1,
        text: "private words again",
      }),
    );
    expect(
      done(
        await m.call("memory.search", { query: "private", level: "device" }),
      ),
    ).toMatchObject({ matched: 1, hits: [{ revision: 2 }] });
    expect(m.calls).toEqual([]);
  }));

const note = { text: "x", level: "project" };
const query = { query: "x", level: "project" };
test.each([
  ["memory.add", { text: "x" }, "level"],
  ["memory.add", { text: "x", scope: "repo:forge" }, "level"],
  ["memory.add", { ...note, tags: ["rule"] }, "rule"],
  ["memory.add", { ...note, links: ["device/note-1"] }, "links"],
  ["memory.add", { ...note, links: ["note-1"] }, "links"],
  [
    "memory.add",
    { ...note, links: ["project/0123456789abcdef/note-1"] },
    "links",
  ],
  ["memory.add", { ...note, id: `${PREFIX}/note-1`, expectRevision: 1 }, "id"],
  [
    "memory.add",
    { text: "x", id: `${PREFIX}/note-1`, expectRevision: 1 },
    "id",
  ],
  [
    "memory.add",
    { ...note, replaces: [`${PREFIX}/note-1`], reason: "r" },
    "replaces",
  ],
  [
    "memory.add",
    { ...note, coexistsWith: [`${PREFIX}/note-1`], reason: "r" },
    "coexistsWith",
  ],
  ["memory.add", { ...note, reason: "r" }, "reason"],
  [
    "memory.add",
    { ...note, approval: { by: "agent", reason: "r" } },
    "approval",
  ],
  ["memory.search", { ...query, trust: "owner" }, "trust"],
  ["memory.search", { ...query, projects: ["other"] }, "projects"],
  ["memory.search", { ...query, cursor: "0123456789abcdef:1:0" }, "cursor"],
] as const)(
  "connected %s refuses %j before any request and names %s",
  (op, input, named) =>
    lone(never, async (m) => {
      const refused = await m.call(op, input);
      expect(refused).toMatchObject({
        ok: false,
        error: { code: named === "level" ? "LEVEL_REQUIRED" : "INPUT_INVALID" },
      });
      if (refused.ok) throw new Error("expected a refusal");
      expect(refused.error.message).toContain(named);
      expect(m.calls).toEqual([]);
      expect(existsSync(m.store)).toBe(false);
      expect(await stateRows(m.device, "forge/memory")).toEqual([]);
    }),
);

test("a reply lost after the save, then a retry with the same intent_id, leaves one note", () => {
  let drops = 1;
  return pair(
    cloudHost,
    async (a, b) => {
      const input = { ...note, text: "lost reply", intent_id: "keep-1" };
      const lost = await a.call("memory.add", input);
      expect(lost).toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE", retry: "reconcile_first" },
      });
      expect(JSON.stringify(lost)).toContain("intent_id");
      expect(done(await a.call("memory.add", input))).toMatchObject({
        id: `${PREFIX}/note-1`,
      });
      expect((await search(b, "lost")).hits).toHaveLength(1);
      expect(
        await a.call("memory.add", { ...input, text: "other words" }),
      ).toMatchObject({ ok: false, error: { code: "INPUT_CONFLICT" } });
      const ids = a.calls.map(
        ({ body }) => (JSON.parse(body) as { requestId: string }).requestId,
      );
      expect(new Set(ids).size).toBe(1);
    },
    (fetch) => async (url, init) => {
      const reply = await fetch(url, init);
      if (drops-- > 0) throw new Error("reply lost");
      return reply;
    },
  );
});

test("a shared add cancelled after the save says the note may exist and how to retry", () => {
  const cancel = new AbortController();
  return pair(
    cloudHost,
    async (a, b) => {
      const input = { ...note, text: "cancelled reply", intent_id: "keep-2" };
      const lost = await a.call("memory.add", input, cancel.signal);
      expect(lost).toMatchObject({
        ok: false,
        error: { code: "INVOCATION_CANCELLED", retry: "reconcile_first" },
      });
      expect(JSON.stringify(lost)).toContain("may have been saved");
      expect(done(await a.call("memory.add", input))).toMatchObject({
        id: `${PREFIX}/note-1`,
      });
      expect((await search(b, "cancelled")).hits).toHaveLength(1);
    },
    (fetch) => async (url, init) => {
      const reply = await fetch(url, init);
      if (cancel.signal.aborted) return reply;
      cancel.abort();
      throw new Error("reply lost");
    },
  );
});

test("a full page of shared hits says more remain and offers no next page", () =>
  pair(cloudHost, async (a, b) => {
    for (let n = 1; n <= 51; n++)
      done(await a.call("memory.add", { ...note, text: `page ${n}` }));
    const found = await search(b, "page", { limit: 50 });
    expect(found.hits).toHaveLength(50);
    expect(found.truncated).toBe(true);
    expect(found).not.toHaveProperty("next");
  }));

test("the largest valid note is an answer, not a failure", () =>
  pair(cloudHost, async (a, b) => {
    const text = `big ${"\u00e9".repeat(7996)}`;
    done(
      await a.call("memory.add", {
        text,
        level: "project",
        kind: "brainstorm",
        scope: "s".repeat(64),
        tags: Array.from({ length: 16 }, (_, i) => `${i}`.padEnd(40, "t")),
        rawTrail: ["forge-1"],
      }),
    );
    const { hits } = await search(b, "big", { limit: 50 });
    expect(hits).toMatchObject([
      { kind: "brainstorm", text: { text }, rawTrail: ["forge-1"] },
    ]);
    expect(hits[0]).toHaveProperty("date");
  }));

test("older local project notes are reported as local only and stay in place", () =>
  pair(
    cloudHost,
    async (a) => {
      const older = done(
        await a.call("memory.add", { ...note, text: "older local" }),
      ) as { id: string };
      expect(older).toMatchObject({ note: { revision: 1 } });
      expect(older.id).toEndWith("/note-1");
      expect(older.id.startsWith(`${PREFIX}/`)).toBe(false);
      expect(await a.call("memory.add", { text: "unlevelled" })).toMatchObject({
        ok: true,
        result: { note: { level: "project" } },
      });
      expect(
        done(
          await a.call("memory.search", { query: "older", level: "project" }),
        ),
      ).toMatchObject({ matched: 1, hits: [{ id: older.id }] });
      expect(a.calls).toEqual([]);
      const before = await stateRows(a.store, "forge/memory");
      await a.bind();
      const added = await a.call("memory.add", { ...note, text: "newer" });
      const found = await a.call("memory.search", {
        query: "older",
        level: "project",
      });
      expect(done(added)).toMatchObject({ id: `${PREFIX}/note-1` });
      expect(done(found)).toMatchObject({ hits: [] });
      for (const answer of [added, found])
        expect(answer.warnings).toMatchObject([
          { code: "MEMORY_LOCAL_ONLY_NOTES" },
        ]);
      expect(await stateRows(a.store, "forge/memory")).toEqual(before);
    },
    undefined,
    false,
  ));

test("an unreachable server fails project add and search and writes nothing locally", () =>
  lone(never, async (m) => {
    for (const [op, input] of [
      ["memory.add", note],
      ["memory.search", query],
    ] as const)
      expect(await m.call(op, input)).toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE" },
      });
    expect(m.calls.map(({ op }) => op)).toEqual([
      "memory.add",
      "memory.search",
    ]);
    expect(existsSync(m.store)).toBe(false);
    expect(await stateRows(m.device, "forge/memory")).toEqual([]);
  }));
