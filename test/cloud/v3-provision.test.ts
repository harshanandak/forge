import { timingSafeEqual } from "node:crypto";
import { expect, test } from "bun:test";
import { Project } from "../../cloud/src/project.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import {
  guardFixture,
  noWrites,
  portableOf,
  portableUpload,
  probe,
} from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const actor = { kind: "agent", id: "fixture" };
const create = {
  op: "issue.create",
  requestId: "create",
  input: { title: "Before" },
  context: { actor },
};
type Fixture = ReturnType<typeof guardFixture>;
type Json = Record<string, unknown>;

const selectedProject = (f: Fixture) =>
  new Project(
    {
      storage: f.storage,
      ...(f.context.id === undefined ? {} : { id: f.context.id }),
    },
    f.env,
  );

const send = async (
  project: Project,
  f: Fixture,
  route: string,
  body?: unknown,
  headers?: Record<string, string>,
) => {
  const response = await project.fetch(f.request(route, body, headers));
  return { status: response.status, body: (await response.json()) as Json };
};

const v3Tables = (f: Fixture) =>
  f.db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'cloud_v3_*' ORDER BY name",
    )
    .all()
    .map(({ name }) => name);

test(
  "admin provision gives a selected empty project its first v3 root",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    const project = selectedProject(f);
    const provisioned = await send(project, f, "provision", {});
    expect(provisioned.status).toBe(200);
    expect(provisioned.body).toMatchObject({
      ok: true,
      value: { coveredHead: 0, image: { head: 0, eventWatermark: 0 } },
    });
    const device = await send(project, f, "devices", {
      device: "laptop",
      session: "fixture",
      ttlMs: 60_000,
    });
    expect(device.status).toBe(200);
    const token = (device.body.value as { token: string }).token;
    const created = await send(project, f, "command", create, {
      authorization: `Bearer ${token}`,
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({
      ok: true,
      op: "issue.create",
      result: { id: "forge-1", title: "Before", revision: 1 },
    });
    const status = await send(project, f, "status");
    expect(status.body).toMatchObject({
      ok: true,
      value: { initialized: true, selected: true, v3: { activated: false } },
    });
  },
  timeout,
);

test(
  "a second provision returns the same summary and writes nothing",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    const first = await send(selectedProject(f), f, "provision", {});
    expect(first.status).toBe(200);
    const image = (first.body.value as Json).image as Json;
    const effects = f.observeEffects();
    const again = await send(selectedProject(f), f, "provision", {});
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect((again.body.value as Json).image).toMatchObject({
      head: image.head,
      eventWatermark: image.eventWatermark,
    });
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "the provision summary carries no incarnation",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    const project = selectedProject(f);
    const first = await send(project, f, "provision", {});
    const again = await send(project, f, "provision", {});
    const stored = JSON.parse(
      f.db.query<{ body: string }, []>("SELECT body FROM cloud_v3_root").get()!
        .body,
    ) as { incarnation: string };
    expect(typeof stored.incarnation).toBe("string");
    for (const reply of [first, again]) {
      expect(reply.status).toBe(200);
      const value = reply.body.value as Json;
      expect(value).not.toHaveProperty("incarnation");
      expect(value).not.toHaveProperty("activationDigest");
    }
  },
  timeout,
);

const checkpointed = async (f: Fixture) => {
  expect((await f.send(probe, {})).status).toBe(200);
  const checkpoint = async () => {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    return (reply.body as { value: { more: boolean } }).value;
  };
  while ((await checkpoint()).more) continue;
};

const activated = async () => {
  const source = guardFixture(env);
  using _sourceDb = source.db;
  await checkpointed(source);
  const target = guardFixture(env);
  const upload = portableUpload(target, portableOf(source));
  for (const page of [0, 1, 2]) expect((await upload(page)).status).toBe(200);
  return target;
};

test(
  "an activated root refuses provision and writes nothing",
  async () => {
    const f = await activated();
    using _db = f.db;
    const effects = f.observeEffects();
    const refused = await send(selectedProject(f), f, "provision", {});
    expect(refused).toEqual({
      status: 409,
      body: {
        ok: false,
        error: {
          code: "INPUT_CONFLICT",
          message: "The restored project is stopped",
          retry: "never",
        },
      },
    });
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

const SUMMARY_KEYS = [
  "counts",
  "coveredHead",
  "eventWatermark",
  "format",
  "generation",
  "image",
];

const occupied = {
  "a project holding v2 data": {
    occupy: (f: Fixture) =>
      f.db.run(
        "CREATE TABLE state_records (id TEXT PRIMARY KEY, body TEXT NOT NULL)",
      ),
    status: 409,
    code: "INPUT_CONFLICT",
    message: "Cloud v3 requires a fresh project",
  },
  "a project with a v3 restore stage": {
    occupy: (f: Fixture) =>
      f.db.run(
        "CREATE TABLE cloud_v3_restore (id TEXT PRIMARY KEY, body TEXT NOT NULL, pin TEXT)",
      ),
    status: 409,
    code: "INPUT_CONFLICT",
    message: "An admin restore is under way",
  },
  "a project with v3 tokens and no root": {
    occupy: (f: Fixture) =>
      f.db.run("CREATE TABLE cloud_v3_tokens (id TEXT PRIMARY KEY)"),
    status: 503,
    code: "UNAVAILABLE",
    message: "Cloud v3 root is unavailable",
  },
  "a project with a v3 approvals table and no root": {
    occupy: (f: Fixture) =>
      f.db.run("CREATE TABLE cloud_v3_approvals (id TEXT PRIMARY KEY)"),
    status: 503,
    code: "UNAVAILABLE",
    message: "Cloud v3 root is unavailable",
  },
  "a project with an approval browser and no root": {
    occupy: (f: Fixture) =>
      f.db.run("CREATE TABLE cloud_v3_approval_browser (id TEXT PRIMARY KEY)"),
    status: 503,
    code: "UNAVAILABLE",
    message: "Cloud v3 root is unavailable",
  },
  "an orphan checkpoint stage table and no root": {
    occupy: (f: Fixture) =>
      f.db.run("CREATE TABLE cloud_v3_checkpoint (id TEXT PRIMARY KEY)"),
    status: 503,
    code: "UNAVAILABLE",
    message: "Cloud v3 root is unavailable",
  },
  "an orphan checkpoint page table and no root": {
    occupy: (f: Fixture) =>
      f.db.run("CREATE TABLE cloud_v3_checkpoint_pages (id TEXT PRIMARY KEY)"),
    status: 503,
    code: "UNAVAILABLE",
    message: "Cloud v3 root is unavailable",
  },
  "an orphan retired page table and no root": {
    occupy: (f: Fixture) =>
      f.db.run("CREATE TABLE cloud_v3_retired_pages (id TEXT PRIMARY KEY)"),
    status: 503,
    code: "UNAVAILABLE",
    message: "Cloud v3 root is unavailable",
  },
} as const;

for (const [label, { occupy, status, code, message }] of Object.entries(
  occupied,
))
  test(
    `provision refuses ${label} and creates no v3 table`,
    async () => {
      const f = guardFixture(env);
      using _db = f.db;
      occupy(f);
      const project = selectedProject(f);
      const before = v3Tables(f);
      const effects = f.observeEffects();
      const refused = await send(project, f, "provision", {});
      expect(refused).toEqual({
        status,
        body: {
          ok: false,
          error: { code, message, retry: "never" },
        },
      });
      expect(effects()).toEqual(noWrites);
      expect(v3Tables(f)).toEqual(before);
      expect(v3Tables(f)).not.toContain("cloud_v3_root");
    },
    timeout,
  );

test(
  "a tampered root refuses provision as unavailable and writes nothing",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    expect((await send(selectedProject(f), f, "provision", {})).status).toBe(
      200,
    );
    f.db.run("UPDATE cloud_v3_root SET seal='forged'");
    const effects = f.observeEffects();
    const refused = await send(selectedProject(f), f, "provision", {});
    expect(refused).toEqual({
      status: 503,
      body: {
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: "Cloud v3 root is unavailable",
          retry: "never",
        },
      },
    });
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "a valid root with a leftover restore stage still returns the summary",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    const first = await send(selectedProject(f), f, "provision", {});
    expect(first.status).toBe(200);
    f.db.run(
      "CREATE TABLE cloud_v3_restore (id TEXT PRIMARY KEY, body TEXT NOT NULL, pin TEXT)",
    );
    const effects = f.observeEffects();
    const again = await send(selectedProject(f), f, "provision", {});
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "the provision summary is exactly the allowlisted keys on both calls",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    const first = await send(selectedProject(f), f, "provision", {});
    const again = await send(selectedProject(f), f, "provision", {});
    for (const reply of [first, again]) {
      expect(reply.status).toBe(200);
      const value = reply.body.value as Json;
      expect(Object.keys(value).sort()).toEqual(SUMMARY_KEYS);
      expect(Object.keys(value.image as Json).sort()).toEqual([
        "eventWatermark",
        "head",
      ]);
      expect(value).not.toHaveProperty("restoreEpoch");
      expect(value).not.toHaveProperty("bytes");
      expect(value).not.toHaveProperty("pages");
    }
  },
  timeout,
);

test(
  "an unselected project is not provisioned",
  async () => {
    const f = guardFixture({ ...env, FORGE_V3_PROJECTS: "deselected" });
    using _db = f.db;
    const project = selectedProject(f);
    const refused = await send(project, f, "provision", {});
    expect(refused).toMatchObject({
      status: 404,
      body: { ok: false, error: { code: "UNKNOWN_COMMAND" } },
    });
    expect(v3Tables(f)).toEqual([]);
  },
  timeout,
);

test(
  "provision refuses a non-empty body and writes nothing",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    const project = selectedProject(f);
    const effects = f.observeEffects();
    const refused = await send(project, f, "provision", { anything: true });
    expect(refused).toEqual({
      status: 400,
      body: {
        ok: false,
        error: {
          code: "INPUT_INVALID",
          message: "Expected an empty provision body",
          retry: "never",
        },
      },
    });
    expect(effects()).toEqual(noWrites);
    expect(v3Tables(f)).toEqual([]);
  },
  timeout,
);

test(
  "the stock worker hands a valid admin bearer to the selected project",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    const project = selectedProject(f);
    const reached: string[] = [];
    const response = await createWorker().fetch(
      new Request("https://fixture.example/p/a/provision", {
        method: "POST",
        headers: { authorization: "Bearer fixture-admin" },
        body: "{}",
      }),
      {
        FORGE_CLOUD_PROJECT: "a",
        ADMIN_TOKEN: "fixture-admin",
        PROJECTS: {
          idFromName: (name: string) => name,
          get: (id: unknown) => {
            reached.push(String(id));
            return { fetch: (request: Request) => project.fetch(request) };
          },
        },
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      value: { coveredHead: 0, image: { head: 0, eventWatermark: 0 } },
    });
    expect(reached).toEqual(["a"]);
  },
  timeout,
);

test(
  "the stock worker requires the admin token for provision and reads no object",
  async () => {
    const names: string[] = [];
    const worker = createWorker();
    const bindings = {
      FORGE_CLOUD_PROJECT: "a",
      ADMIN_TOKEN: "fixture-admin",
      PROJECTS: {
        idFromName: (name: string) => name,
        get: (id: unknown) => {
          names.push(String(id));
          return { fetch: () => Promise.resolve(new Response()) };
        },
      },
    };
    for (const [authorization, code] of [
      [undefined, "AUTH_REQUIRED"],
      [`Bearer fct_${"0".repeat(16)}.${"x".repeat(43)}`, "AUTH_INVALID"],
    ] as const) {
      const response = await worker.fetch(
        new Request("https://fixture.example/p/a/provision", {
          method: "POST",
          headers: authorization === undefined ? {} : { authorization },
          body: "{}",
        }),
        bindings,
      );
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({
        ok: false,
        error: { code },
      });
    }
    expect(names).toEqual([]);
  },
  timeout,
);

test(
  "the second selected project refuses MCP commands until provisioned, then lists",
  async () => {
    const secondId = "second-project";
    const f = guardFixture(
      {
        ...env,
        FORGE_V3_PROJECTS: "a,b",
        PROJECTS: {
          idFromName: (name: string) =>
            name === "b" ? { toString: () => secondId } : `other:${name}`,
        },
      },
      { id: secondId },
    );
    using _db = f.db;
    const project = selectedProject(f);
    const mcpList = async () => {
      const response = await project.fetch(
        new Request("https://fixture.example/p/b/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forge-Owner": "oauth-owner:fixture",
            "X-Forge-Owner-Expires": String(Date.now() + 60_000),
          },
          body: JSON.stringify({
            requestId: "mcp-list",
            op: "issue.list",
            input: {},
            context: {
              actor: { kind: "agent", id: "oauth-owner:fixture" },
              session: { id: "oauth-owner:fixture" },
            },
          }),
        }),
      );
      return { status: response.status, body: (await response.json()) as Json };
    };
    const refused = await mcpList();
    expect(refused).toMatchObject({
      status: 409,
      body: {
        ok: false,
        error: {
          code: "INPUT_CONFLICT",
          message: "MCP commands require a provisioned v3 project",
          retry: "never",
        },
      },
    });
    const provisioned = await project.fetch(
      new Request("https://fixture.example/p/b/provision", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
    );
    expect(provisioned.status).toBe(200);
    const listed = await mcpList();
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({
      ok: true,
      result: { items: [], truncated: false },
    });
  },
  timeout,
);
