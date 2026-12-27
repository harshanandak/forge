import { CLOUD_REPLY_FRESH_MS } from "../../src/assembly/cloud-reply-reads.ts";
import { timingSafeEqual } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  beforeAll,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import type { ForgeHandleStore } from "../../src/ports/secret-provider.ts";
import type { CloudFetch } from "../../src/ports/cloud-http.ts";
import { combinedSearch } from "../../src/assembly/cloud-memory.ts";
import {
  INTENT_CONFLICT_MESSAGE,
  INTENT_EXPIRED_MESSAGE,
} from "../../src/contract/retry-key.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { blockCapture } from "../../src/assembly/capture.ts";
import {
  credentialStore,
  openCloudFiles,
} from "../../src/assembly/cloud-profile.ts";
import { firstPartyBlocks } from "../../src/assembly/first-party.ts";
import { createAssembly, localContext } from "../../src/assembly/index.ts";
import { collectStableDecisions } from "../../src/assembly/project-preflight.ts";
import { LocalState } from "../../src/assembly/state.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { runCli } from "../../src/surface/cli.ts";
import { dispatch } from "../../src/surface/dispatch.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import {
  decisionItems,
  done,
  ownerApproval,
  stageBlock,
  stateRows,
} from "../blocks/memory/lib.ts";
import { MEMORY_ADD_INVALID } from "../../cloud/src/v3-refusals.ts";
import { guardFixture, newKey, probe } from "../cloud/v3-project.fixture.ts";
import { relay } from "../fixtures/owner-approval.ts";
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

const shippedPath = (id: string) => fileURLToPath(firstPartyBlocks[id]!);
function stageCloudBlock(into: string): string {
  const source = shippedPath("forge/cloud");
  const target = join(into, "cloud");
  cpSync(source, target, {
    recursive: true,
    filter: (path) => !path.endsWith(".cts"),
  });
  writeFileSync(
    join(target, "entry.cjs"),
    new Bun.Transpiler({ loader: "ts" }).transformSync(
      readFileSync(join(source, "entry.cts"), "utf8"),
    ),
  );
  return target;
}

let staging: string;
let capture: ReturnType<typeof spyOn<typeof blockCapture, "open">>;
beforeAll(() => {
  staging = mkdtempSync(join(tmpdir(), "forge-cloud-memory-"));
  const staged = new Map([
    [shippedPath("forge/memory"), stageBlock("memory", staging)],
    [shippedPath("forge/cloud"), stageCloudBlock(staging)],
  ]);
  const open = blockCapture.open.bind(blockCapture);
  capture = spyOn(blockCapture, "open").mockImplementation((path, ...rest) =>
    open(staged.get(path) ?? path, ...rest),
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

const memoryConfig = (
  searchMs?: number,
  decisions?: object,
  writeMs?: number,
) =>
  JSON.stringify({
    schemaVersion: "forge.config/1",
    blocks: {
      memory: {
        source: { builtin: "forge/memory" },
        operationTimeouts: writeMs
          ? { "memory.add": writeMs, "decision.propose": writeMs }
          : searchMs === undefined
            ? undefined
            : { "memory.search": searchMs },
        config: { decisions, levels: { human: "nearest", agent: "project" } },
      },
      cloud: { source: { builtin: "forge/cloud" } },
    },
  });

const CONFIG = memoryConfig();

async function machine(
  device: string,
  target: { project: string; fetch: CloudFetch },
  token: { id: string; token: string },
  searchMs?: number,
  decisions?: object,
  writeMs?: number,
  handles?: ForgeHandleStore,
) {
  const s = fx.sandbox();
  writeFileSync(
    join(s.root, ".forge", "config.yaml"),
    memoryConfig(searchMs, decisions, writeMs),
  );
  const bind = async (now = Date.now()) => {
    writeFileSync(
      s.binding,
      JSON.stringify(fx.bindingFor({ project: target.project })),
    );
    await credentialStore(
      openCloudFiles(s.home),
      handles ? { handles } : {},
    ).save(
      fx.entry(now, {
        project: target.project,
        device,
        localDevice: device,
        id: token.id,
        token: token.token,
      }),
    );
  };
  const calls: { op: string; body: string }[] = [];
  const start = () =>
    createAssembly({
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
        cloudLogin: Object.assign(
          {
            fetch: ((url, init) => {
              const body = init.body ?? "";
              calls.push({ op: (JSON.parse(body) as { op: string }).op, body });
              return target.fetch(url, init);
            }) satisfies CloudFetch,
            wait: () => Promise.resolve(),
            progress: () => undefined,
            healthCheck: () => Promise.resolve(true),
            readTokenFile: () => fx.tokenFor(),
          },
          {
            handles: handles ?? {
              kind: "unavailable",
              reason: "no store in this test",
              remedy: "none",
            },
          },
        ),
      },
    });
  let assembly = await start();
  const context = localContext(assembly, agent);
  return {
    home: s.home,
    async restart() {
      await assembly.close();
      assembly = await start();
    },
    calls,
    bind,
    context,
    assembly,
    root: s.root,
    store: join(s.root, ".forge", "state.sqlite"),
    device: join(s.deviceRoot, "records.sqlite"),
    connect: (op: string, input: object): Promise<ResultEnvelope> =>
      dispatch(assembly.catalog, op, input, {
        caller: "human",
        context: localContext(assembly, { kind: "human", id: "h1" }),
      }),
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
    { ...note, coexistsWith: ["device/note-1"], reason: "r" },
    "coexistsWith",
  ],
  [
    "memory.add",
    { ...note, coexistsWith: ["project/0123456789abcdef/note-1"], reason: "r" },
    "coexistsWith",
  ],
  ["memory.add", { ...note, reason: "r".repeat(1001) }, "reason"],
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

for (const [reasonId, message] of [
  ["intent.conflict", INTENT_CONFLICT_MESSAGE],
  ["intent.expired", INTENT_EXPIRED_MESSAGE],
  ["intent.unknown", "The request conflicts with current cloud state."],
  [undefined, "The request conflicts with current cloud state."],
] as const)
  test(`CLI and MCP use only checked shared write reasons (${reasonId ?? "missing"})`, () =>
    lone(
      () =>
        Promise.resolve(
          Response.json(
            {
              ok: false,
              status: "FAIL",
              warnings: [],
              error: {
                code: "INPUT_CONFLICT",
                retry: "never",
                reasonId,
                message: "untrusted refusal text",
              },
            },
            { status: 409 },
          ),
        ),
      async (m) => {
        const input = { ...note, intent_id: "note-retry" };
        const cli = await memoryCli(m, "add", "--input", JSON.stringify(input));
        const mcp = await createMcpHandlers(
          m.assembly.catalog,
          { expose: ["memory.add"] },
          { context: m.context },
        ).callTool("catalog_call", { op: "memory.add", input });
        for (const reply of [cli, mcp]) {
          expect(reply).toMatchObject({
            ok: false,
            error: { code: "INPUT_CONFLICT", message },
          });
          expect(JSON.stringify(reply)).not.toContain("untrusted refusal text");
        }
      },
    ));

const tier =
  "Owner 2026-10-24: always use the fast service tier for Sol, Terra and Codex delegates; speed matters more than usage right now.";
const newTier =
  "Owner 2026-11-13: use the default service tier for every model and delegate; do not use fast or priority tiers.";
const keepBoth = {
  text: newTier,
  level: "project",
  coexistsWith: [`${PREFIX}/note-1`],
  reason: "Both rules still apply.",
};
const sent = (m: Machine) =>
  m.calls
    .filter(({ op }) => op === "memory.add")
    .map(
      ({ body }) =>
        JSON.parse(body) as {
          requestId: string;
          dryRun?: boolean;
          input: Record<string, unknown>;
        },
    );
const refusal = (message: string) =>
  Response.json(
    {
      ok: false,
      status: "FAIL",
      warnings: [],
      error: { code: "INPUT_INVALID", retry: "never", message },
    },
    { status: 400 },
  );
const olderServer =
  (fetch: CloudFetch): CloudFetch =>
  (url, init) =>
    (init.body ?? "").includes("checkVersion")
      ? Promise.resolve(refusal(MEMORY_ADD_INVALID))
      : fetch(url, init);

for (const [name, open] of [
  ["Forge Cloud", cloudHost],
  ["forge serve", serveHost],
] as const)
  test(`the CLI names and acknowledges a similar shared note through ${name}`, () =>
    pair(open, async (a, b) => {
      const add = (m: Machine, input: object) =>
        memoryCli(m, "add", "--input", JSON.stringify(input));
      done(await add(a, { text: tier, level: "project" }));
      expect(await add(b, { text: tier, level: "project" })).toMatchObject({
        error: {
          code: "INPUT_INVALID",
          message: `Note ${PREFIX}/note-1 says the same thing. Nothing was saved.`,
        },
      });
      expect(await add(b, { text: newTier, level: "project" })).toMatchObject({
        error: {
          code: "INPUT_INVALID",
          message: `Notes ${PREFIX}/note-1 cover the same topic. Pass coexistsWith to keep both, with a nonblank single-line reason.`,
        },
      });
      const missing = [`${PREFIX}/note-1`, `${PREFIX}/note-9`];
      expect(
        await add(b, { ...keepBoth, coexistsWith: missing }),
      ).toMatchObject({
        error: {
          message: `Notes ${PREFIX}/note-9 in coexistsWith do not exist in this project. Nothing was saved.`,
        },
      });
      const kept = await add(b, keepBoth);
      expect(done(kept)).toMatchObject({ id: `${PREFIX}/note-2` });
      expect(kept.warnings).toEqual([]);
      expect(sent(b).at(-1)?.input).toEqual({
        ...keepBoth,
        checkVersion: 1,
        coexistsWith: ["note-1"],
      });
      expect(sent(b)).toHaveLength(4);
    }));

test("an older server gets the note once more without the check fields", () =>
  pair(
    cloudHost,
    async (a) => {
      const plain = { text: tier, level: "project" };
      for (const [index, input] of [plain, keepBoth].entries()) {
        a.calls.length = 0;
        const reply = await a.call("memory.add", input);
        expect(done(reply)).toMatchObject({
          id: `${PREFIX}/note-${index + 1}`,
        });
        expect(reply.warnings.map(({ code }) => code)).toEqual([
          "SHARED_NOTES_UNCHECKED",
        ]);
        const [first, second, ...more] = sent(a);
        expect(more).toEqual([]);
        expect(first?.input.checkVersion).toBe(1);
        expect(second?.input).toEqual({ text: input.text, level: "project" });
        expect(second?.requestId).not.toBe(first?.requestId);
      }
      const keyed = { ...plain, text: "keyed", intent_id: "keep-1" };
      const first = done(await a.call("memory.add", keyed));
      expect(done(await a.call("memory.add", keyed))).toEqual(first);
      expect(first).toMatchObject({ id: `${PREFIX}/note-3` });
    },
    olderServer,
  ));

test("lost replies from an older server are recovered as one note", () => {
  let upgraded = false;
  const drops = new Set([1, 3]);
  let replies = 0;
  return pair(
    cloudHost,
    async (a) => {
      const input = { text: tier, level: "project" };
      const lost = { error: { code: "UNAVAILABLE", retry: "reconcile_first" } };
      expect(await a.call("memory.add", input)).toMatchObject(lost);
      expect(sent(a)).toHaveLength(1);
      expect(await a.call("memory.add", input)).toMatchObject(lost);
      expect(sent(a)).toHaveLength(3);
      const reply = await a.call("memory.add", input);
      expect(done(reply)).toMatchObject({ id: `${PREFIX}/note-1` });
      expect(reply.warnings.map(({ code }) => code)).toContain(
        "WRITE_RECOVERED",
      );
      expect(openCloudFiles(a.home).read("pending-writes.json")).toBe("[]");

      drops.add(replies + 2);
      const next = { ...input, text: "Saved before the server was updated" };
      expect(await a.call("memory.add", next)).toMatchObject(lost);
      upgraded = true;
      expect(await a.call("memory.add", next)).toMatchObject({
        error: {
          message: `Note ${PREFIX}/note-2 says the same thing. Nothing was saved.`,
        },
      });
    },
    (fetch) => async (url, init) => {
      const reply = await (upgraded ? fetch : olderServer(fetch))(url, init);
      if (drops.has(++replies)) throw new Error("reply lost");
      return reply;
    },
  );
});

test("an unchecked note the older server also refuses is not sent again", () =>
  lone(
    () => Promise.resolve(refusal(MEMORY_ADD_INVALID)),
    async (m) => {
      expect(await m.call("memory.add", keepBoth)).toMatchObject({
        error: { code: "INPUT_INVALID", message: MEMORY_ADD_INVALID },
      });
      expect(sent(m)).toHaveLength(2);
    },
  ));

test.each([
  ["a lost reply", () => Promise.reject(new Error("lost")), "UNAVAILABLE"],
  [
    "an unreadable answer",
    () => Promise.resolve(new Response(MEMORY_ADD_INVALID, { status: 400 })),
    "UNAVAILABLE",
  ],
  [
    "another refusal",
    () => Promise.resolve(refusal(`${MEMORY_ADD_INVALID}. Run this.`)),
    "INPUT_INVALID",
  ],
] as const)("%s never sends a shared note again", (_name, fetch, code) =>
  lone(fetch, async (m) => {
    const reply = await m.call("memory.add", keepBoth);
    expect(reply).toMatchObject({ ok: false, error: { code } });
    expect(JSON.stringify(reply)).not.toContain("Run this");
    expect(sent(m)).toHaveLength(1);
  }),
);

test("a timed out shared note is not sent again", async () => {
  const m = await machine(
    "laptop",
    { project: "a", fetch: () => new Promise<never>(() => undefined) },
    fx.entry(Date.now()),
    undefined,
    undefined,
    500,
  );
  try {
    await m.bind();
    expect(await m.call("memory.add", keepBoth)).toMatchObject({
      error: { code: "INVOCATION_TIMEOUT", retry: "reconcile_first" },
    });
    expect(sent(m)).toHaveLength(1);
  } finally {
    await m.close();
  }
});

const previewCli = (m: Machine, input: object) =>
  memoryCli(m, "add", "--input", JSON.stringify(input), "--dry-run");
const pendingWrites = (m: Machine) =>
  openCloudFiles(m.home).read("pending-writes.json");
const dryFlags = (m: Machine) => sent(m).map(({ dryRun }) => dryRun);

for (const [name, open] of [
  ["Forge Cloud", cloudHost],
  ["forge serve", serveHost],
] as const) {
  test(`a preview through ${name} runs the server's checks and saves nothing`, () =>
    pair(open, async (a) => {
      const input = { text: tier, level: "project" };
      const preview = await previewCli(a, input);
      expect(done(preview)).toEqual({
        connected: true,
        status: "preview",
        notice:
          "Preview only: the server accepts this note and nothing was saved. Run the command without --dry-run to save it.",
      });
      expect(JSON.stringify(preview)).not.toContain("note-");
      expect(pendingWrites(a)).toBeUndefined();
      expect((await search(a, "tier")).hits).toEqual([]);

      const keyed = { ...input, intent_id: "keep-1" };
      done(await previewCli(a, keyed));
      const saved = done(await a.call("memory.add", keyed));
      expect(saved).toMatchObject({ id: `${PREFIX}/note-1` });
      const repeat = {
        error: {
          code: "INPUT_INVALID",
          message: `Note ${PREFIX}/note-1 says the same thing. Nothing was saved.`,
        },
      };
      expect(await previewCli(a, input)).toMatchObject(repeat);
      expect(await previewCli(a, keyed)).toMatchObject(repeat);
      expect(
        await previewCli(a, { text: newTier, level: "project" }),
      ).toMatchObject({
        error: {
          code: "INPUT_INVALID",
          message: `Notes ${PREFIX}/note-1 cover the same topic. Pass coexistsWith to keep both, with a nonblank single-line reason.`,
        },
      });
      expect(done(await previewCli(a, keepBoth))).toMatchObject({
        status: "preview",
      });
      expect(dryFlags(a)).toEqual([
        true,
        true,
        undefined,
        true,
        true,
        true,
        true,
      ]);
      expect((await search(a, "tier")).hits).toHaveLength(1);
    }));

  test(`${name} without note previews gets one dry run and no write`, () =>
    pair(
      open,
      async (a) => {
        expect(await previewCli(a, keepBoth)).toMatchObject({
          ok: false,
          error: {
            code: "UNAVAILABLE",
            retry: "never",
            message: "This server cannot preview notes. Nothing was saved.",
          },
        });
        expect(dryFlags(a)).toEqual([true]);
        expect(pendingWrites(a)).toBeUndefined();
        expect((await search(a, "tier")).hits).toEqual([]);
      },
      (fetch) => (url, init) =>
        fetch(url, {
          ...init,
          ...(init.body?.includes('"dryRun":true')
            ? { body: init.body.replace("memory.add", "memory.propose-forget") }
            : {}),
        }),
    ));
}

test("a preview is never sent again without the check fields", () =>
  lone(
    () => Promise.resolve(refusal(MEMORY_ADD_INVALID)),
    async (m) => {
      expect(await previewCli(m, keepBoth)).toMatchObject({
        error: {
          message: "This server cannot preview notes. Nothing was saved.",
        },
      });
      expect(dryFlags(m)).toEqual([true]);
    },
  ));

test("a preview with a lost reply leaves the pending record of a real add alone", () => {
  let drop = true;
  return pair(
    cloudHost,
    async (a) => {
      const input = { text: tier, level: "project" };
      expect(await previewCli(a, input)).toMatchObject({
        error: {
          code: "UNAVAILABLE",
          retry: "safe",
          repair: "This was only a preview, so nothing was saved. Try again.",
        },
      });
      expect(dryFlags(a)).toEqual([true]);
      expect(pendingWrites(a)).toBeUndefined();

      expect((await a.call("memory.add", input)).ok).toBe(false);
      const record = pendingWrites(a);
      expect(record).toContain(sent(a)[1]!.requestId);
      expect((await previewCli(a, input)).ok).toBe(false);
      drop = false;
      expect(await previewCli(a, input)).toMatchObject({
        error: { code: "INPUT_INVALID" },
      });
      expect(pendingWrites(a)).toBe(record);

      const recovered = await a.call("memory.add", input);
      expect(done(recovered)).toMatchObject({ id: `${PREFIX}/note-1` });
      expect(recovered.warnings.map(({ code }) => code)).toContain(
        "WRITE_RECOVERED",
      );
      expect(dryFlags(a)).toEqual([true, undefined, true, true, undefined]);
      const ids = sent(a).map(({ requestId }) => requestId);
      expect(ids[4]).toBe(ids[1]);
      expect(new Set(ids).size).toBe(4);
    },
    (fetch) => async (url, init) => {
      const reply = await fetch(url, init);
      if (drop) throw new Error("reply lost");
      return reply;
    },
  );
});

test("a timed out preview says nothing was saved", async () => {
  const m = await machine(
    "laptop",
    { project: "a", fetch: () => new Promise<never>(() => undefined) },
    fx.entry(Date.now()),
    undefined,
    undefined,
    500,
  );
  try {
    await m.bind();
    const reply = await previewCli(m, keepBoth);
    expect(reply).toMatchObject({
      error: {
        code: "INVOCATION_TIMEOUT",
        repair: "This was only a preview, so nothing was saved. Try again.",
      },
    });
    expect(JSON.stringify(reply)).not.toContain("outcome is unknown");
    expect(dryFlags(m)).toEqual([true]);
  } finally {
    await m.close();
  }
});

test("other memory dry runs on a connected project stay refused before any request", () =>
  lone(never, async (m) => {
    const id = `${PREFIX}/note-1`;
    for (const [verb, input] of [
      ["add", { text: "x", level: "device" }],
      ["search", { query: "x", level: "project" }],
      ["propose-forget", { id, source: "shared" }],
    ] as const)
      expect(
        await memoryCli(m, verb, "--input", JSON.stringify(input), "--dry-run"),
      ).toMatchObject({
        error: {
          code: "UNAVAILABLE",
          message: "this profile has no dry-run execution contract",
        },
      });
    expect(m.calls).toEqual([]);
  }));

test("a device note keeps its own check on a connected project", () =>
  lone(never, async (m) => {
    const device = { level: "device", scope: "general" };
    done(await m.call("memory.add", { text: tier, ...device }));
    expect(
      await m.call("memory.add", { text: newTier, ...device }),
    ).toMatchObject({
      error: {
        message:
          "Notes device/note-1 cover the same topic. Pass replaces to retire them or coexistsWith to keep both. Either option needs a nonblank single-line reason.",
      },
    });
    const coexistsWith = ["device/note-1"];
    done(await m.call("memory.add", { ...keepBoth, ...device, coexistsWith }));
    expect(m.calls).toEqual([]);
  }));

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
      ).toMatchObject({
        ok: false,
        error: { code: "INPUT_CONFLICT", message: INTENT_CONFLICT_MESSAGE },
      });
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

test("a cancelled shared proposal asks for a mark check, and a missing shared note is not an outage", () => {
  const cancel = new AbortController();
  let armed = false;
  return pair(
    cloudHost,
    async (a) => {
      const { id } = done(
        await a.call("memory.add", { ...note, text: "cancelled proposal" }),
      ) as { id: string };
      armed = true;
      const input = { id, source: "shared" };
      expect(
        await a.call("memory.propose-forget", input, cancel.signal),
      ).toMatchObject({
        ok: false,
        error: { code: "INVOCATION_CANCELLED", retry: "reconcile_first" },
      });
      expect(done(await a.call("memory.show", input))).toMatchObject({
        note: { proposedForget: true },
      });
      expect(
        await a.call("memory.show", { ...input, id: `${PREFIX}/note-99` }),
      ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    },
    (fetch) => async (url, init) => {
      const reply = await fetch(url, init);
      if (!armed || cancel.signal.aborted) return reply;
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

const SHARED_ID = `${PREFIX}/note-1`;
const LOCAL_READ = "MEMORY_THIS_DEVICE_ONLY";
const memoryCodes = ({ warnings }: ResultEnvelope) =>
  warnings.map(({ code }) => code).filter((code) => code.startsWith("MEMORY_"));
async function openStore(m: Machine, identity?: string) {
  const state = new LocalState(m.store);
  try {
    const owner = (await state.open(true))!;
    if (identity !== undefined)
      owner.put(
        "forge/core-project",
        "identity",
        { id: identity },
        { kind: "agent", id: "a1" },
        { expectRevision: 0 },
      );
  } finally {
    await state.close();
  }
}
const localReads = (id: string) =>
  [
    ["memory.list", { level: "project" }],
    ["memory.show", { id }],
    ["memory.export", { level: "project" }],
  ] as const;
const readAll = async (m: Machine, id: string) => {
  const answers: ResultEnvelope[] = [];
  for (const [op, input] of localReads(id))
    answers.push(await m.call(op, input));
  return answers;
};

test("older notes that share a number with a shared note read and export unchanged, offline, and say they are only on this device", () => {
  let down = false;
  return pair(
    cloudHost,
    async (a, b) => {
      await openStore(a, PREFIX.slice("project/".length));
      for (const input of [
        {
          text: "older alpha",
          tags: ["older-tag"],
          kind: "brainstorm",
          rawTrail: ["older-trail"],
        },
        { text: "older beta", links: [SHARED_ID] },
        { text: "older gamma" },
      ])
        done(await a.call("memory.add", { ...input, level: "project" }));
      const before = await readAll(a, SHARED_ID);
      expect(before.map(memoryCodes)).toEqual([[], [], []]);
      expect(done(before[0]!)).toMatchObject({ notes: { length: 3 } });
      const rows = await stateRows(a.store, "forge/memory");

      await b.bind();
      done(await b.call("memory.add", { ...note, text: "shared words" }));
      await a.bind();
      expect((await search(a, "shared")).hits).toMatchObject([
        { id: SHARED_ID, text: { text: "shared words" } },
      ]);

      expect(
        done(await a.call("memory.show", { id: SHARED_ID, source: "shared" })),
      ).toMatchObject({
        connected: true,
        note: { text: { text: "shared words" } },
      });
      down = true;
      const sent = a.calls.length;
      const after = await readAll(a, SHARED_ID);
      expect(after.map(done)).toEqual(before.map(done));
      expect(done(after[1]!)).toMatchObject({
        note: { id: SHARED_ID, text: { text: "older alpha" } },
      });
      expect(after.map(memoryCodes)).toEqual([
        [LOCAL_READ],
        [LOCAL_READ],
        [LOCAL_READ],
      ]);
      expect(after[1]!.warnings[0]!.message).toContain(
        "memory search level=project",
      );
      const unlevelled = await a.call("memory.list", {});
      expect(memoryCodes(unlevelled)).toEqual([LOCAL_READ]);
      const viaMcp = (await createMcpHandlers(
        a.assembly.catalog,
        { expose: ["memory.show"] },
        { context: a.context },
      ).callTool("catalog_call", {
        op: "memory.show",
        input: { id: SHARED_ID },
      }))!;
      expect(memoryCodes(viaMcp)).toEqual([LOCAL_READ]);

      expect(a.calls).toHaveLength(sent);
      const outgoing = a.calls.map(({ body }) => body).join("\n");
      for (const kept of ["older", SHARED_ID])
        expect(outgoing).not.toContain(kept);
      expect(await stateRows(a.store, "forge/memory")).toEqual(rows);
    },
    (fetch) => (url, init) =>
      down ? Promise.reject(new Error("no network")) : fetch(url, init),
    false,
  );
});

test("device notes on a connected project carry no project note warning", () =>
  lone(never, async (m) => {
    const { id } = done(
      await m.call("memory.add", { text: "private", level: "device" }),
    ) as { id: string };
    for (const [op, input] of [
      ["memory.list", { level: "device" }],
      ["memory.show", { id }],
      ["memory.export", { level: "device" }],
    ] as const)
      expect(memoryCodes(await m.call(op, input))).toEqual([]);
  }));

test("an export of more than one page walks to the same notes after connecting", () =>
  pair(
    cloudHost,
    async (a) => {
      for (let i = 1; i <= 27; i++)
        done(await a.call("memory.add", { ...note, text: `older page ${i}` }));
      const walk = async () => {
        const pages: Record<string, unknown>[] = [];
        let after: unknown;
        do {
          const page = done(
            await a.call("memory.export", {
              level: "project",
              ...(after === undefined ? {} : { after }),
            }),
          ) as Record<string, unknown>;
          pages.push(page);
          after = page.next;
        } while (after !== undefined);
        return pages;
      };
      const before = await walk();
      expect(before.map(({ count }) => count)).toEqual([25, 2]);
      await a.bind();
      expect(await walk()).toEqual(before);
      expect(a.calls).toEqual([]);
    },
    undefined,
    false,
  ));

const loginAnswers = () =>
  fx.network(
    () => fx.json(fx.startBody({ device: "laptop" })),
    () => fx.approved(fx.credentialJson(Date.now(), { device: "laptop" })),
  ).fetch;
const CONNECTS = [
  ["cloud.login", { origin: fx.ORIGIN, project: fx.PROJECT }],
  [
    "cloud.remote-connect",
    {
      url: "http://192.168.1.10:8787",
      project: fx.PROJECT,
      tokenFile: "device-token.txt",
    },
  ],
] as const;
async function unconnected(run: (m: Machine) => Promise<void>) {
  const m = await machine(
    "laptop",
    { project: fx.PROJECT, fetch: loginAnswers() },
    fx.entry(Date.now()),
  );
  try {
    await run(m);
  } finally {
    await m.close();
  }
}

const added = async (m: Machine, input: object) =>
  (done(await m.call("memory.add", input)) as { id: string }).id;

const forgetApproval = { by: "agent", reason: "remove fixture" };
async function memoryCli(m: Machine, ...args: string[]) {
  return (
    await runCli(m.assembly.catalog, ["memory", ...args], {
      caller: "human",
      context: localContext(m.assembly, { kind: "human", id: "h1" }),
    })
  ).envelope;
}
const forgetCli = (m: Machine, id: string) =>
  memoryCli(
    m,
    "forget",
    "--input",
    JSON.stringify({ id, approval: forgetApproval }),
  );

test("CLI forget refuses a shared note and gives a working proposal command", () =>
  pair(serveHost, async (a, b) => {
    const id = await added(a, note);
    const command = ["propose-forget", id, "--source", "shared"];
    expect(await forgetCli(b, id)).toMatchObject({
      ok: false,
      error: {
        code: "INPUT_INVALID",
        message: `This note is shared. Run forge memory ${command.join(" ")}. Nothing was changed.`,
      },
    });
    expect(
      done(await b.call("memory.show", { id, source: "shared" })),
    ).toMatchObject({
      status: "found",
    });
    expect(done(await memoryCli(b, ...command))).toMatchObject({
      status: "proposed",
    });
  }));

test("CLI forget preserves both copies when connected project writes are blocked", () =>
  pair(
    serveHost,
    async (a, b) => {
      await openStore(a, PREFIX.slice("project/".length));
      const id = await added(a, note);
      await b.bind();
      expect(await added(b, { ...note, text: "shared" })).toBe(id);
      await a.bind();
      expect(await forgetCli(a, id)).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: expect.stringContaining(
            "Local project-state writes",
          ) as unknown,
        },
      });
      expect(done(await a.call("memory.show", { id }))).toMatchObject({
        status: "found",
      });
      expect(
        done(await b.call("memory.show", { id, source: "shared" })),
      ).toMatchObject({ status: "found" });
    },
    undefined,
    false,
  ));

test("CLI forget keeps unconnected and device writes local", () =>
  unconnected(async (m) => {
    expect(done(await forgetCli(m, await added(m, note)))).toMatchObject({
      status: "forgotten",
    });
    await m.bind();
    const id = await added(m, { ...note, level: "device" });
    expect(done(await forgetCli(m, id))).toMatchObject({ status: "forgotten" });
    expect(m.calls).toHaveLength(0);
  }));

test("CLI forget retains a genuine miss and MCP forget stays local", () =>
  pair(serveHost, async (a, b) => {
    expect(done(await forgetCli(b, SHARED_ID))).toMatchObject({
      status: "not_found",
    });
    const id = await added(a, note);
    const before = b.calls.length;
    const answer = await createMcpHandlers(
      b.assembly.mcpCatalog,
      { expose: ["memory.forget"] },
      { context: b.context },
    ).callTool("catalog_call", {
      op: "memory.forget",
      input: { id, approval: forgetApproval },
    });
    expect(answer).toMatchObject({ ok: true, result: { status: "not_found" } });
    expect(b.calls).toHaveLength(before);
  }));

test("CLI forget reports an outage instead of a miss", () =>
  lone(never, async (m) => {
    expect(await forgetCli(m, SHARED_ID)).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
  }));

test("every local answer that shows an older project note says it is only on this device", () =>
  unconnected(async (m) => {
    const id = await added(m, {
      text: "heron nests by the river",
      level: "project",
      tags: ["on:heron"],
    });
    const rule = await added(m, {
      text: "always sign release archives",
      level: "project",
      tags: ["rule"],
    });
    done(
      await relay(m.connect, "memory.accept", {
        items: await decisionItems(
          async (op, input) => done(await m.call(op, input)),
          [rule],
        ),
        approval: ownerApproval,
      }),
    );
    const proposed = await added(m, {
      text: "prefer short branch names",
      level: "project",
      tags: ["rule"],
    });
    await added(m, { text: "heron on this laptop", level: "device" });
    const approval = { by: "agent", reason: "not needed" };
    const reads = [
      ["memory.search", { query: "heron" }, { hits: [{ id }] }],
      [
        "memory.rules",
        { notes: true },
        { receipt: { selected: [{ id: rule }] } },
      ],
      [
        "memory.attach",
        { labels: ["heron"] },
        { receipt: { selected: [{ id }] } },
      ],
      ["memory.proposals", {}, { groups: [{ items: [{ id: proposed }] }] }],
    ] as const;
    for (const [op, input] of reads)
      expect([op, memoryCodes(await m.call(op, input))]).toEqual([op, []]);
    await m.bind();
    const answers: [string, ResultEnvelope][] = [];
    for (const [op, input, shown] of reads) {
      const answer = await m.call(op, input);
      const result = done(answer) as { hits?: { id: string }[] };
      expect(
        result.hits === undefined
          ? result
          : { hits: result.hits.filter((hit) => hit.id === id) },
      ).toMatchObject(shown);
      answers.push([op, answer]);
    }
    const kept = await stateRows(m.store, "forge/memory");
    for (const [op, input] of [
      ["memory.propose-forget", { id }],
      ["memory.forget", { id, approval }],
      ["memory.forget", { id, undo: true, approval }],
    ] as const) {
      expect([op, await m.call(op, input)]).toMatchObject([
        op,
        {
          ok: false,
          error: {
            code: "UNAVAILABLE",
            message: expect.stringContaining(
              "Local project-state writes are unavailable",
            ) as unknown,
          },
        },
      ]);
      expect(await stateRows(m.store, "forge/memory")).toEqual(kept);
    }
    expect(answers.map(([op, answer]) => [op, memoryCodes(answer)])).toEqual(
      answers.map(([op]) => [op, [LOCAL_READ]]),
    );
    for (const [, { warnings }] of answers) {
      const { message } = warnings.find(({ code }) => code === LOCAL_READ)!;
      expect(message).toContain(
        "includes project notes kept only on this device",
      );
      expect(message).toContain("memory search level=project");
    }
    expect(m.calls).toEqual([]);
  }));

test("local answers that show no project note carry no warning while older project notes exist", () =>
  unconnected(async (m) => {
    const id = await added(m, {
      text: "older heron words",
      level: "project",
      tags: ["on:heron"],
    });
    await added(m, {
      text: "private otter",
      level: "device",
      scope: "general",
      tags: ["on:otter"],
    });
    await added(m, {
      text: "always sign archives",
      level: "device",
      tags: ["rule"],
    });
    await m.bind();
    for (const [op, input, shown] of [
      ["memory.search", { query: "otter" }, { matched: 1 }],
      ["memory.search", { query: "nothingmatches" }, { matched: 0 }],
      ["memory.search", { query: "heron", level: "device" }, { matched: 0 }],
      ["memory.rules", {}, { receipt: { selected: [] } }],
      ["memory.rules", { notes: true }, { receipt: { selected: [] } }],
      [
        "memory.attach",
        { labels: ["otter"] },
        { receipt: { selected: [{ id: "device/note-1" }] } },
      ],
      [
        "memory.attach",
        { labels: ["heron"], seen: [{ id, revision: 1 }] },
        { receipt: { selected: [], omitted: [{ id, reason: "seen" }] } },
      ],
      ["memory.proposals", {}, { total: 1 }],
    ] as const) {
      const answer = await m.call(op, input);
      expect(done(answer)).toMatchObject(shown);
      expect([op, input, memoryCodes(answer)]).toEqual([op, input, []]);
    }
  }));

test("a search that names another project warns only for this project's own notes", () =>
  unconnected(async (m) => {
    const root = join(dirname(m.root), "neighbour");
    mkdirSync(join(root, ".forge"), { recursive: true });
    writeFileSync(join(root, ".forge", "config.yaml"), CONFIG);
    const other = await createAssembly({
      root,
      deviceRoot: dirname(m.device),
      providers: {
        env: {
          PATH: process.env.PATH ?? "",
          SystemRoot: process.env.SystemRoot ?? "",
          HOME: join(dirname(m.root), "home"),
        },
      },
    });
    let theirs: string;
    try {
      const saved = await dispatch(
        other.catalog,
        "memory.add",
        { ...note, text: "kestrel next door" },
        { caller: "agent", context: localContext(other, agent) },
      );
      theirs = (done(saved) as { id: string }).id;
    } finally {
      await other.close();
    }
    const ours = await added(m, { ...note, text: "plover at home" });
    await m.bind();
    const projects = [theirs.split("/")[1]];
    for (const [words, hit, codes] of [
      ["kestrel", { id: theirs, readOnly: true }, []],
      ["plover", { id: ours }, [LOCAL_READ]],
    ] as const) {
      const found = await m.call("memory.search", { query: words, projects });
      expect(done(found)).toMatchObject({ hits: [hit] });
      expect([words, memoryCodes(found)]).toEqual([words, [...codes]]);
    }
  }));

test.each(CONNECTS)(
  "%s warns about older project notes and names the commands that read and export them",
  (op, input) =>
    unconnected(async (m) => {
      done(await m.call("memory.add", { ...note, text: "older words" }));
      const rows = await stateRows(m.store, "forge/memory");
      const connected = await m.connect(op, input);
      expect(done(connected)).toMatchObject({ binding: "created" });
      expect(memoryCodes(connected)).toEqual(["MEMORY_LOCAL_ONLY_NOTES"]);
      const { message } = connected.warnings.find(({ code }) =>
        code.startsWith("MEMORY_"),
      )!;
      expect(message).toContain("forge memory list --level project");
      expect(message).toContain("forge memory export --level project");
      expect(m.calls.map(({ body }) => body).join("\n")).not.toContain("older");
      expect(await stateRows(m.store, "forge/memory")).toEqual(rows);
    }),
);

test("connecting with only forgotten notes does not warn, and reads still say they cover this device only", () =>
  unconnected(async (m) => {
    const { id } = done(await m.call("memory.add", note)) as { id: string };
    done(
      await m.call("memory.forget", {
        id,
        approval: { by: "agent", reason: "not needed" },
      }),
    );
    const connected = await m.connect(...CONNECTS[0]);
    done(connected);
    expect(memoryCodes(connected)).toEqual([]);
    const listed = await m.call("memory.list", { level: "project" });
    expect(done(listed)).toMatchObject({ notes: [] });
    expect(memoryCodes(listed)).toEqual([LOCAL_READ]);
  }));

test.each([
  ["no local store", false],
  ["a store with no project identity", true],
] as const)(
  "connecting with %s does not warn, and reads are empty and say they cover this device only",
  (_name, store) =>
    unconnected(async (m) => {
      if (store) await openStore(m);
      const connected = await m.connect(...CONNECTS[0]);
      done(connected);
      expect(memoryCodes(connected)).toEqual([]);
      const [listed, shown, exported] = await readAll(m, SHARED_ID);
      expect(done(listed!)).toMatchObject({ notes: [], truncated: false });
      expect(done(shown!)).toEqual({ status: "not_found" });
      expect(done(exported!)).toMatchObject({ count: 0, notes: [] });
      for (const answer of [listed!, shown!, exported!])
        expect(memoryCodes(answer)).toEqual([LOCAL_READ]);
      expect(existsSync(m.store)).toBe(store);
    }),
);

test.each(CONNECTS)(
  "%s succeeds and says so when the local store cannot be read",
  (op, input) =>
    unconnected(async (m) => {
      writeFileSync(m.store, "not a database ".repeat(100));
      const connected = await m.connect(op, input);
      expect(done(connected)).toMatchObject({ binding: "created" });
      expect(memoryCodes(connected)).toEqual([
        "MEMORY_LOCAL_ONLY_NOTES_UNKNOWN",
      ]);
      expect(JSON.stringify(connected.warnings)).not.toContain(m.root);
      expect(await m.call("memory.list", { level: "project" })).toMatchObject({
        ok: false,
      });
    }),
);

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

for (const [name, open] of [
  ["Forge Cloud", cloudHost],
  ["forge serve", serveHost],
] as const)
  test(
    `shared show and proposal round trip across two clients through ${name}`,
    () =>
      pair(open, async (a, b) => {
        const input = { id: SHARED_ID, source: "shared" };
        done(await a.call("memory.add", { ...note, text: "shared kestrel" }));
        const { envelope } = await runCli(
          b.assembly.catalog,
          ["memory", "show", SHARED_ID, "--source", "shared"],
          {
            caller: "human",
            context: localContext(b.assembly, { kind: "human", id: "h1" }),
          },
        );
        expect(done(envelope)).toMatchObject({
          connected: true,
          status: "found",
          note: { id: SHARED_ID, text: { text: "shared kestrel" } },
        });
        expect(
          done(await b.call("memory.propose-forget", input)),
        ).toMatchObject({ status: "proposed" });
        const show = async () =>
          done(
            (await createMcpHandlers(
              a.assembly.catalog,
              { expose: ["memory.show"] },
              { context: a.context },
            ).callTool("catalog_call", { op: "memory.show", input }))!,
          );
        expect(await show()).toMatchObject({ note: { proposedForget: true } });
        expect(
          done(
            await a.call("memory.propose-forget", { ...input, withdraw: true }),
          ),
        ).toMatchObject({ status: "withdrawn" });
        expect(done(await b.call("memory.show", input))).not.toHaveProperty(
          "note.proposedForget",
        );
        const count = b.calls.length;
        for (const op of ["memory.show", "memory.propose-forget"])
          expect(
            await b.call(op, { ...input, id: "device/note-1" }),
          ).toMatchObject({ ok: false });
        expect(b.calls).toHaveLength(count);
      }),
    30000,
  );

test(
  "shared show names the offline retry",
  () =>
    lone(never, async (m) => {
      expect(
        await m.call("memory.show", { id: SHARED_ID, source: "shared" }),
      ).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: expect.stringContaining("Retry memory show") as unknown,
        },
      });
    }),
  30000,
);

for (const [name, open] of [
  ["Forge Cloud", cloudHost],
  ["forge serve", serveHost],
] as const)
  test(
    `combined search pages shared and private hits through ${name}`,
    () =>
      pair(open, async (a, b) => {
        await added(a, { ...note, text: "harbour gull" });
        await added(a, { ...note, text: "harbour tern" });
        await added(b, { level: "device", text: "harbour private puffin" });
        const find = async (cursor?: string) =>
          done(
            await b.call("memory.search", {
              query: "harbour",
              source: "all",
              limit: 1,
              ...(cursor ? { cursor } : {}),
            }),
          ) as Found & { next?: string };
        const first = await find();
        expect(first.hits).toMatchObject([
          { id: `${PREFIX}/note-2`, source: "shared" },
        ]);
        expect(first.next).toBeDefined();
        const second = await find(first.next);
        expect(second.hits).toMatchObject([
          { id: SHARED_ID, source: "shared" },
        ]);
        expect(second.next).toBeDefined();
        const third = await find(second.next);
        expect(third.hits).toMatchObject([{ source: "device" }]);
        expect(third.next).toBeUndefined();
        expect(third.truncated).toBe(false);
        expect(JSON.stringify(b.calls)).not.toContain("private puffin");
      }),
    30000,
  );

test(
  "search keeps distinct same-id notes and collapses identical copies",
  () =>
    pair(
      cloudHost,
      async (a, b) => {
        await openStore(a, PREFIX.slice("project/".length));
        await added(a, { ...note, text: "island local" });
        await added(a, { ...note, text: "island duplicate" });
        await b.bind();
        await added(b, { ...note, text: "island shared" });
        await added(b, { ...note, text: "island duplicate" });
        await a.bind();
        const found = done(
          await a.call("memory.search", { query: "island", source: "all" }),
        ) as Found;
        expect(found.hits).toMatchObject([
          { source: "shared", id: `${PREFIX}/note-2` },
          { source: "shared", id: SHARED_ID },
          { source: "local", id: SHARED_ID },
        ]);
        expect(JSON.stringify(a.calls)).not.toContain("island local");
      },
      undefined,
      false,
    ),
  30000,
);

test(
  "offline combined search retains labelled device hits and names the retry",
  () =>
    lone(never, async (m) => {
      await added(m, { text: "private petrel", level: "device" });
      const result = await m.call("memory.search", {
        query: "petrel",
        source: "all",
      });
      expect(done(result)).toMatchObject({ hits: [{ source: "device" }] });
      expect(result.warnings.map((w) => w.message).join(" ")).toContain(
        "Retry memory search",
      );
      expect(JSON.stringify(m.calls)).not.toContain("private petrel");
    }),
  30000,
);

test(
  "an explicit shared proposal never marks an unconnected local note",
  () =>
    unconnected(async (m) => {
      const id = await added(m, { ...note, text: "unconnected local" });
      const before = await stateRows(m.store, "forge/memory");
      for (const op of ["memory.show", "memory.propose-forget"])
        expect(await m.call(op, { id, source: "shared" })).toMatchObject({
          ok: false,
          error: { code: "UNAVAILABLE" },
        });
      expect(await stateRows(m.store, "forge/memory")).toEqual(before);
      expect(m.calls).toEqual([]);
    }),
  30000,
);

test(
  "an uncertain proposal or withdrawal asks for a mark check first",
  () =>
    lone(never, async (m) => {
      for (const withdraw of [false, true]) {
        const result = await m.call("memory.propose-forget", {
          id: SHARED_ID,
          source: "shared",
          withdraw,
        });
        expect(result).toMatchObject({
          ok: false,
          error: {
            code: "UNAVAILABLE",
            retry: "reconcile_first",
            message: withdraw
              ? "The server did not confirm the withdrawal."
              : "The server did not confirm the proposal.",
          },
        });
        if (!result.ok)
          expect(result.error.repair).toContain(
            "check whether it is marked for forgetting",
          );
      }
    }),
  30000,
);

for (const [code, message, repair] of [
  [
    "AUTH_EXPIRED",
    "The cloud credential has expired.",
    "Run forge auth login again.",
  ],
  ["AUTH_FORBIDDEN", "Permission denied.", "Ask the owner for read access."],
  ["UNKNOWN_COMMAND", "Unsupported command.", "Upgrade the host."],
  ["INPUT_INVALID", "Invalid query.", "Correct the query."],
] as const) {
  test(`combined search handles thrown and returned ${code}`, async () => {
    const local = () =>
      Promise.resolve({
        ok: true,
        op: "memory.search",
        status: "OK",
        warnings: [],
        result: { hits: [{ level: "device" }], truncated: false },
      } as const);
    const error = {
      code,
      message,
      retry: "never",
      repair,
      observed: "raw server output",
    } as const;
    for (const thrown of [true, false]) {
      const result = combinedSearch(
        { query: "petrel" },
        () =>
          thrown
            ? Promise.reject(new ForgeFailure(error))
            : Promise.resolve({
                ok: false,
                status: "FAIL",
                error,
                warnings: [],
              }),
        local,
      );
      if (code === "INPUT_INVALID") {
        if (thrown) await expect(result).rejects.toThrow(message);
        else expect(await result).toMatchObject({ ok: false, error });
      } else {
        const answer = await result;
        expect(done(answer)).toMatchObject({ hits: [{ source: "device" }] });
        expect(answer.warnings).toEqual([
          {
            code: "SHARED_NOTES_UNAVAILABLE",
            message: `Shared notes are missing. ${message} ${repair}`,
          },
        ]);
      }
    }
  }, 30000);
}

function controlledDeadline(ms: number) {
  const original = AbortSignal.timeout.bind(AbortSignal);
  const deadline = new AbortController();
  const timer = spyOn(AbortSignal, "timeout").mockImplementation((delay) =>
    delay === ms ? deadline.signal : original(delay),
  );
  return {
    expire: () => {
      deadline.abort();
      return new Promise<never>(() => undefined);
    },
    [Symbol.dispose]() {
      const requested = timer.mock.calls.some(([delay]) => delay === ms);
      timer.mockRestore();
      expect(requested && deadline.signal.aborted).toBe(true);
    },
  };
}

test("a silent shared host releases device results within the cloud read window", async () => {
  using window = controlledDeadline(CLOUD_REPLY_FRESH_MS);
  await lone(window.expire, async (m) => {
    await added(m, { text: "private tern", level: "device" });
    const result = await m.call("memory.search", {
      query: "tern",
      source: "all",
    });
    expect(done(result)).toMatchObject({ hits: [{ source: "device" }] });
    expect(result.warnings.map((w) => w.message).join(" ")).toContain(
      "Retry memory search when connected.",
    );
  });
}, 10000);

const answered = (result: object) =>
  ({
    ok: true,
    op: "memory.search",
    status: "OK",
    warnings: [],
    result,
  }) as const;
const sharedHit = (number: number, text: string) => ({
  id: `${PREFIX}/note-${number}`,
  text: { text },
});

test("shared paging refuses to continue once the shared matches changed", async () => {
  let hits = [sharedHit(2, "gull"), sharedHit(1, "tern")];
  const find = async (query: string, cursor?: string) =>
    combinedSearch(
      { query, limit: 1, ...(cursor === undefined ? {} : { cursor }) },
      () => Promise.resolve(answered({ hits, truncated: false })),
      () =>
        Promise.resolve(
          answered({ hits: [], matched: 0, scanned: 0, truncated: false }),
        ),
    );
  const first = done(await find("sea")) as Found & { next: string };
  expect(first.hits).toMatchObject([{ id: `${PREFIX}/note-2` }]);
  expect(done(await find("sea", first.next))).toMatchObject({
    hits: [{ id: `${PREFIX}/note-1` }],
  });
  await expect(find("lake", first.next)).rejects.toThrow("Search again");
  hits = [sharedHit(3, "petrel"), ...hits];
  await expect(find("sea", first.next)).rejects.toThrow("Search again");
}, 5000);

test("a local note with a pending proposal is kept beside its shared copy", async () => {
  const shared = sharedHit(1, "baseline policy");
  const search = (pending: object) =>
    combinedSearch(
      { query: "release" },
      () => Promise.resolve(answered({ hits: [shared], truncated: false })),
      (_input, show) =>
        Promise.resolve(
          answered(
            show
              ? { note: shared }
              : {
                  hits: [{ id: shared.id, level: "project", ...pending }],
                  truncated: false,
                },
          ),
        ),
    );
  expect((done(await search({})) as Found).hits).toHaveLength(1);
  expect(
    (done(await search({ pendingProposal: true })) as Found).hits,
  ).toMatchObject([
    { source: "shared" },
    { source: "local", pendingProposal: true },
  ]);
}, 5000);

test("a shared copy made while paging never hides a local note", async () => {
  const notes = [sharedHit(1, "gull"), sharedHit(2, "tern")];
  const cursors = ["a".repeat(16) + ":0:1", "a".repeat(16) + ":0:2"];
  let shared: object[] = [];
  let online = true;
  let asked = 0;
  const find = async (cursor?: string) =>
    combinedSearch(
      { query: "sea", limit: 1, ...(cursor === undefined ? {} : { cursor }) },
      () => {
        asked++;
        return online
          ? Promise.resolve(answered({ hits: shared, truncated: false }))
          : Promise.reject(
              new ForgeFailure({
                code: "UNAVAILABLE",
                message: "offline",
                retry: "safe",
              }),
            );
      },
      (input, show) => {
        if (show)
          return Promise.resolve(
            answered({ note: notes.find(({ id }) => id === input.id) }),
          );
        const at = cursors.indexOf(String(input.cursor)) + 1;
        const hit = notes[at];
        const next = at + 1 < notes.length ? cursors[at] : undefined;
        return Promise.resolve(
          answered({
            hits: hit ? [{ id: hit.id, level: "project" }] : [],
            truncated: next !== undefined,
            ...(next === undefined ? {} : { next }),
          }),
        );
      },
    );
  const page = async (cursor?: string) =>
    done(await find(cursor)) as Found & { next?: string };
  const first = await page();
  expect(first.hits).toMatchObject([{ id: notes[0]!.id }]);
  const second = await page(first.next);
  expect(second.hits).toMatchObject([{ id: notes[1]!.id }]);
  expect(second.next).toBeUndefined();
  shared = [notes[1]!];
  await expect(find(first.next)).rejects.toThrow("Search again");
  online = false;
  expect((await page(first.next)).hits).toMatchObject([{ id: notes[1]!.id }]);
  const offline = await page();
  online = true;
  asked = 0;
  const resumed = await find(offline.next);
  expect((done(resumed) as Found).hits).toMatchObject([{ id: notes[1]!.id }]);
  expect(asked).toBe(0);
  expect(resumed.warnings).toMatchObject([
    { code: "SHARED_NOTES_UNAVAILABLE" },
  ]);
}, 5000);

test("a plain search on a connected project sends nothing", () =>
  lone(never, async (m) => {
    await added(m, { text: "private avocet", level: "device" });
    const found = await m.call("memory.search", { query: "avocet" });
    expect(done(found)).toMatchObject({ hits: [{ level: "device" }] });
    expect(m.calls).toEqual([]);
    for (const more of [
      { level: "device" },
      { projects: ["other"] },
      { trust: "owner" },
    ])
      expect(
        await m.call("memory.search", {
          query: "avocet",
          source: "all",
          ...more,
        }),
      ).toMatchObject({ ok: false, error: { code: "INPUT_INVALID" } });
    expect(m.calls).toEqual([]);
  }));

test("a combined search needs a connected project", () =>
  unconnected(async (m) => {
    expect(
      await m.call("memory.search", { query: "avocet", source: "all" }),
    ).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(m.calls).toEqual([]);
  }));

test("a stalled credential lookup releases device results", async () => {
  const start = performance.now();
  const result = await combinedSearch(
    { query: "tern" },
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return undefined;
    },
    () =>
      Promise.resolve(
        answered({ hits: [{ level: "device" }], truncated: false }),
      ),
  );
  expect(performance.now() - start).toBeLessThan(2500);
  expect(done(result)).toMatchObject({ hits: [{ source: "device" }] });
}, 5000);

test("shared paging warns when device search restarts", async () => {
  const hit = sharedHit(1, "tern");
  const local = () =>
    Promise.resolve(answered({ hits: [hit], truncated: false }));
  const first = done(
    await combinedSearch(
      { query: "tern", limit: 1 },
      () =>
        Promise.resolve(
          answered({ hits: [hit, sharedHit(2, "tern")], truncated: false }),
        ),
      local,
    ),
  ) as { next: string };
  const second = await combinedSearch(
    { query: "tern", cursor: first.next },
    () => Promise.resolve(undefined),
    local,
  );
  expect(done(second)).toMatchObject({ hits: [{ id: hit.id }] });
  expect(second.warnings[0]?.message).toContain("Device search restarted");
}, 5000);

test("combined search charges shared time to the configured deadline", async () => {
  const m = await machine(
    "laptop",
    { project: "a", fetch: () => new Promise<never>(() => undefined) },
    fx.entry(Date.now()),
    300,
  );
  try {
    await m.bind();
    const result = await m.call("memory.search", {
      query: "tern",
      source: "all",
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "INVOCATION_TIMEOUT" },
    });
  } finally {
    await m.close();
  }
}, 5000);

const proposal = { title: "Build once", text: "Reuse the tested artifact" };
const projectLevel = { level: "project" };

for (const [name, open] of [
  ["Forge Cloud", cloudHost],
  ["forge serve", serveHost],
] as const)
  test("shared decisions round trip through CLI and MCP on " + name, () =>
    pair(open, async (a, b) => {
      const input = { ...proposal, ...projectLevel, intent_id: "adr-1" };
      const cli = async (m: Machine, verb: string, args: object) =>
        done(
          (
            await runCli(
              m.assembly.catalog,
              ["decision", verb, "--input", JSON.stringify(args)],
              {
                caller: "human",
                context: localContext(m.assembly, { kind: "human", id: "h1" }),
              },
            )
          ).envelope,
        );
      const mcp = async (m: Machine, op: string, input: object) =>
        done(
          (await createMcpHandlers(
            m.assembly.catalog,
            { expose: [op] },
            { context: m.context },
          ).callTool("catalog_call", { op, input }))!,
        );
      const first = { id: "ADR-001", status: "proposed", revision: 1 };
      expect(await cli(a, "propose", input)).toMatchObject(first);
      expect(await cli(a, "propose", input)).toMatchObject(first);
      expect(await mcp(b, "decision.list", projectLevel)).toMatchObject({
        decisions: [{ ...first, text: { text: proposal.text } }],
        truncated: false,
      });
      expect(
        await mcp(a, "decision.propose", {
          ...proposal,
          ...projectLevel,
          text: "Second decision",
        }),
      ).toMatchObject({ id: "ADR-002" });
      expect(await cli(b, "list", { ...projectLevel, after: 1 })).toMatchObject(
        {
          decisions: [{ id: "ADR-002", text: { text: "Second decision" } }],
        },
      );
      const before = [a.calls.length, b.calls.length];
      const filter = { ...projectLevel, status: "superseded" };
      const empty = { decisions: [], truncated: false };
      expect(await cli(a, "list", filter)).toEqual(empty);
      expect(await mcp(b, "decision.list", filter)).toEqual(empty);
      expect([a.calls.length, b.calls.length]).toEqual(before);
    }),
  );

test("decision show distinguishes a local ADR from shared text with the same id", async () => {
  const host = await cloudHost();
  const m = await machine(
    "laptop",
    host,
    await host.issue("laptop"),
    undefined,
    {
      idPattern: "ADR-NNN",
    },
  );
  try {
    const id = "ADR-001";
    expect(done(await m.call("decision.propose", proposal))).toMatchObject({
      id,
    });
    expect((await m.call("decision.show", { id })).warnings).toEqual([]);
    await m.bind();
    const shared = { ...proposal, ...projectLevel, text: "Build separately" };
    expect(done(await m.call("decision.propose", shared))).toMatchObject({
      id,
    });
    const before = m.calls.length;
    const local = await m.call("decision.show", { id });
    expect(done(local)).toMatchObject({ id, text: { text: proposal.text } });
    expect(m.calls).toHaveLength(before);
    expect(local.warnings).toMatchObject([{ code: "MEMORY_THIS_DEVICE_ONLY" }]);
    expect(local.warnings[0]?.message).toContain(
      "forge decision list --level project",
    );
    const { envelope } = await runCli(
      m.assembly.catalog,
      ["decision", "list", "--level", "project"],
      {
        caller: "human",
        context: localContext(m.assembly, { kind: "human", id: "h1" }),
      },
    );
    expect(done(envelope)).toMatchObject({
      decisions: [{ id, text: { text: shared.text } }],
    });
  } finally {
    await m.close();
    await host.close();
  }
});

test("local decisions remain readable offline and only explicit project proposals can leave", async () => {
  const m = await machine(
    "laptop",
    { project: "a", fetch: never },
    fx.entry(Date.now()),
    undefined,
    { idPattern: "ADR-NNN" },
  );
  try {
    expect(done(await m.call("decision.propose", proposal))).toMatchObject({
      id: "ADR-001",
    });
    const local = await m.call("decision.list", {});
    expect(done(local)).toMatchObject({ decisions: [{ id: "ADR-001" }] });
    expect(local.warnings).toEqual([]);
    await m.bind();
    for (const status of ["adopted", "superseded"] as const)
      expect(
        await collectStableDecisions(
          "decision.list",
          async (op, input) => done(await m.call(op, input as object)),
          status,
        ),
      ).toEqual([]);
    for (const input of [{}, { level: "device" }]) {
      const listed = await m.call("decision.list", input);
      expect(done(listed)).toEqual(done(local));
      expect(
        done(await m.call("decision.list", { ...input, status: "superseded" })),
      ).toEqual({ decisions: [], truncated: false });
      expect(JSON.stringify(listed.warnings)).toContain("level=project");
      const refused = await m.call("decision.propose", {
        ...proposal,
        ...input,
      });
      expect(refused.ok).toBe(false);
      expect(JSON.stringify(refused)).toContain("level=project");
    }
    expect(
      JSON.stringify(await m.call("decision.adopt", { id: "ADR-001" })),
    ).toContain("not supported yet for shared decisions");
    expect(m.calls).toEqual([]);
  } finally {
    await m.close();
  }
});

for (const decisions of [{ idPattern: "D-NNN" }, { highest: 5 }, { count: 1 }])
  test(
    "incompatible decision numbering sends nothing " +
      JSON.stringify(decisions),
    async () => {
      const m = await machine(
        "laptop",
        { project: "a", fetch: never },
        fx.entry(Date.now()),
        undefined,
        decisions,
      );
      try {
        await m.bind();
        for (const [op, input] of [
          ["decision.propose", { ...proposal, ...projectLevel }],
          ["decision.list", projectLevel],
        ] as const) {
          const result = await m.call(op, input);
          expect(result.ok).toBe(false);
          expect(JSON.stringify(result)).toContain("ADR-NNN");
        }
        expect(m.calls).toEqual([]);
      } finally {
        await m.close();
      }
    },
  );

test("unreachable and expired decision reads never return empty success", () =>
  lone(never, async (m) => {
    expect(await m.call("decision.list", projectLevel)).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
    await m.bind(Date.now() - 40 * 86_400_000);
    expect(await m.call("decision.list", projectLevel)).toMatchObject({
      ok: false,
      error: {
        code: "AUTH_REQUIRED",
        message:
          "No usable cloud credential is stored. Check FORGE_DEVICE_ROOT and run forge auth login or forge remote connect.",
      },
    });
    expect(m.calls).toHaveLength(1);
  }));

test("a server-expired decision login keeps the authentication error", () =>
  lone(
    fx.network(() => {
      return fx.json(
        {
          ok: false,
          status: "FAIL",
          error: { code: "AUTH_EXPIRED", message: "expired" },
          warnings: [],
        },
        401,
      );
    }).fetch,
    async (m) => {
      expect(await m.call("decision.list", projectLevel)).toMatchObject({
        ok: false,
        error: { code: "AUTH_EXPIRED" },
      });
    },
  ));

for (const [name, open] of [
  ["Forge Cloud", cloudHost],
  ["forge serve", serveHost],
] as const)
  for (const [op, input] of [
    ["memory.add", { ...note, text: "recovery" }],
    ["decision.propose", { ...proposal, ...projectLevel }],
  ] as const)
    test(`pending write recovery on ${name} for ${op}`, () => {
      let drop = true;
      return pair(
        open,
        async (a, b) => {
          expect((await a.call(op, input)).ok).toBe(false);
          await a.restart();
          const replies = await Promise.all([
            a.call(op, input),
            a.call(op, input),
          ]);
          const ids = a.calls.map(
            ({ body }) => (JSON.parse(body) as { requestId: string }).requestId,
          );
          expect(new Set(ids).size).toBe(1);
          for (const reply of replies) {
            expect(done(reply)).toMatchObject({
              id: op === "memory.add" ? `${PREFIX}/note-1` : "ADR-001",
            });
            expect(
              reply.warnings.some((w) => w.code === "WRITE_RECOVERED"),
            ).toBe(true);
          }
          if (op === "memory.add")
            expect((await search(b, "recovery")).hits).toHaveLength(1);
          else
            expect(
              (
                done(await b.call("decision.list", projectLevel)) as {
                  decisions: unknown[];
                }
              ).decisions,
            ).toHaveLength(1);
          const again = await a.call(op, input);
          if (op === "memory.add")
            expect(again).toMatchObject({ error: { code: "INPUT_INVALID" } });
          else expect(done(again)).toMatchObject({ id: "ADR-002" });
        },
        (fetch) => async (url, init) => {
          const reply = await fetch(url, init);
          if (drop) {
            drop = false;
            throw new Error("lost");
          }
          return reply;
        },
      );
    });

for (const [name, open] of [
  ["Forge Cloud", cloudHost],
  ["forge serve", serveHost],
] as const) {
  test(`pending write recovery refuses stale retries once on ${name}`, () => {
    let drop = true;
    return pair(
      open,
      async (a) => {
        const files = openCloudFiles(a.home);
        const path = "pending-writes.json";
        for (const change of [
          { expires: 0 },
          { tokenId: "changed" },
          { context: "changed" },
        ]) {
          drop = true;
          const lost = { ...note, text: `Lost with ${JSON.stringify(change)}` };
          expect((await a.call("memory.add", lost)).ok).toBe(false);
          const rows = JSON.parse(files.read(path)!) as object[];
          files.write(path, JSON.stringify([{ ...rows[0], ...change }]));
          const before = a.calls.length;
          expect(await a.call("memory.add", lost)).toMatchObject({
            ok: false,
            error: { retry: "reconcile_first" },
          });
          expect(a.calls).toHaveLength(before);
          expect(files.read(path)).toBe("[]");
          const again = await a.call("memory.add", lost);
          expect(again).toMatchObject({ error: { code: "INPUT_INVALID" } });
        }
        files.remove(path);
        mkdirSync(join(a.home, ".forge", "cloud", path));
        const reply = await a.call("memory.add", note);
        done(reply);
        expect(
          reply.warnings.some((w) => w.code === "WRITE_RECOVERY_OFF"),
        ).toBe(true);
      },
      (fetch) => async (url, init) => {
        const reply = await fetch(url, init);
        if (drop) {
          drop = false;
          throw new Error("lost");
        }
        return reply;
      },
    );
  });
  test(`pending write recovery after timeout on ${name}`, async () => {
    const host = await open();
    let loseReply: (() => Promise<never>) | undefined;
    const m = await machine(
      "laptop",
      {
        project: host.project,
        fetch: async (url, init) => {
          const reply = await host.fetch(url, init);
          return loseReply ? loseReply() : reply;
        },
      },
      await host.issue("laptop"),
    );
    try {
      await m.bind();
      for (const [op, input] of [
        ["memory.add", note],
        ["decision.propose", { ...proposal, ...projectLevel }],
      ] as const) {
        let timeout: ResultEnvelope;
        {
          using deadline = controlledDeadline(15_000);
          loseReply = deadline.expire;
          timeout = await m.call(op, input);
        }
        expect(!timeout.ok && timeout.error.repair).toContain(
          "may have been saved",
        );
        expect(timeout).toMatchObject({
          ok: false,
          error: {
            code: "INVOCATION_TIMEOUT",
            retry: "reconcile_first",
          },
        });
        loseReply = undefined;
        const reply = await m.call(op, input);
        done(reply);
        expect(reply.warnings.some((w) => w.code === "WRITE_RECOVERED")).toBe(
          true,
        );
      }
    } finally {
      await m.close();
      await host.close();
    }
  });
}

test("overlapping refusal preserves recovery after a lost note reply", () => {
  const started = Promise.withResolvers<void>();
  const refuse = Promise.withResolvers<void>();
  let calls = 0;
  return pair(
    serveHost,
    async (a, b) => {
      const first = a.call("memory.add", { ...note, text: "overlap" });
      await started.promise;
      const lost = await a.call("memory.add", { ...note, text: "overlap" });
      refuse.resolve();
      expect(await first).toMatchObject({ error: { code: "RATE_LIMITED" } });
      expect(lost).toMatchObject({ error: { code: "UNAVAILABLE" } });
      done(await a.call("memory.add", { ...note, text: "overlap" }));
      expect((await search(b, "overlap")).hits).toHaveLength(1);
    },
    (fetch) => async (url, init) => {
      const call = ++calls;
      if (call === 1) {
        started.resolve();
        await refuse.promise;
        return Response.json(
          {
            ok: false,
            status: "FAIL",
            warnings: [],
            error: {
              code: "RATE_LIMITED",
              message: "slow down",
              retry: "safe",
            },
          },
          { status: 429 },
        );
      }
      const reply = await fetch(url, init);
      if (call === 2) throw new Error("lost");
      return reply;
    },
  );
});

test("slow write credential lookup times out before sending or recording", async () => {
  const values = new Map<string, string>();
  let slow = false;
  const handles: ForgeHandleStore = {
    backend: "memory",
    async get(name) {
      if (slow) await new Promise((resolve) => setTimeout(resolve, 1000));
      return values.get(name);
    },
    set(name, value) {
      values.set(name, value);
      return Promise.resolve(true);
    },
    delete(name) {
      values.delete(name);
      return Promise.resolve(true);
    },
  };
  const m = await machine(
    "laptop",
    { project: "a", fetch: () => Promise.reject(new Error("unexpected send")) },
    fx.entry(Date.now()),
    undefined,
    undefined,
    100,
    handles,
  );
  try {
    await m.bind();
    slow = true;
    const start = performance.now();
    const result = await m.call("memory.add", note);
    expect(result).toMatchObject({
      error: { code: "INVOCATION_TIMEOUT", retry: "never" },
    });
    expect(performance.now() - start).toBeLessThan(750);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(m.calls).toHaveLength(0);
    expect(openCloudFiles(m.home).read("pending-writes.json")).toBeUndefined();
  } finally {
    await m.close();
  }
});

test("a sent note timeout keeps reconcile_first with a recovery warning", async () => {
  const host = await cloudHost();
  const m = await machine(
    "laptop",
    {
      project: host.project,
      fetch: async (_url, init) =>
        new Promise<never>((_, reject) =>
          init.signal?.addEventListener("abort", () =>
            reject(new Error("timeout")),
          ),
        ),
    },
    await host.issue("laptop"),
    undefined,
    undefined,
    500,
  );
  try {
    await m.bind();
    mkdirSync(join(m.home, ".forge", "cloud", "pending-writes.json"));
    const reply = await m.call("memory.add", note);
    expect(reply).toMatchObject({
      ok: false,
      error: { code: "INVOCATION_TIMEOUT", retry: "reconcile_first" },
    });
    expect(reply.warnings.some((w) => w.code === "WRITE_RECOVERY_OFF")).toBe(
      true,
    );
  } finally {
    await m.close();
    await host.close();
  }
}, 30000);

test("shared forget suggests the configured memory noun", () =>
  pair(serveHost, async (a, b) => {
    const id = await added(a, note);
    const config = JSON.parse(CONFIG) as {
      blocks: { memory: { rename?: { memory: string } } };
    };
    config.blocks.memory.rename = { memory: "notes" };
    writeFileSync(
      join(b.root, ".forge", "config.yaml"),
      JSON.stringify(config),
    );
    await b.restart();
    expect(
      await b.connect("notes.forget", { id, approval: forgetApproval }),
    ).toMatchObject({
      ok: false,
      error: {
        code: "INPUT_INVALID",
        message: `This note is shared. Run forge notes propose-forget ${id} --source shared. Nothing was changed.`,
      },
    });
  }));

test(
  "connection and local decision warnings use renamed commands",
  () =>
    unconnected(async (m) => {
      const config = JSON.parse(
        memoryConfig(undefined, { idPattern: "ADR-NNN" }),
      ) as { blocks: { memory: { rename?: Record<string, string> } } };
      config.blocks.memory.rename = { memory: "notes", decision: "ruling" };
      writeFileSync(
        join(m.root, ".forge", "config.yaml"),
        JSON.stringify(config),
      );
      await m.restart();
      done(await m.call("notes.add", note));
      const { id } = done(await m.call("ruling.propose", proposal)) as {
        id: string;
      };
      const connected = await m.connect(...CONNECTS[0]);
      done(connected);
      const local = await m.call("ruling.show", { id });
      done(local);
      expect(connected.warnings[0]?.message).toContain(
        "forge notes list --level project; export them with forge notes export --level project",
      );
      expect(local.warnings[0]?.message).toContain(
        "forge ruling list --level project",
      );
    }),
  30000,
);
