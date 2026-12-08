import { timingSafeEqual } from "node:crypto";
import { expect, test } from "bun:test";
import { Project } from "../../cloud/src/project.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { guardFixture, noWrites } from "./v3-project.fixture.ts";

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
  "a provisioned project refuses a second provision and writes nothing",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    const project = selectedProject(f);
    expect((await send(project, f, "provision", {})).status).toBe(200);
    const effects = f.observeEffects();
    const again = await send(project, f, "provision", {});
    expect(again).toEqual({
      status: 409,
      body: {
        ok: false,
        error: {
          code: "INPUT_CONFLICT",
          message: "Cloud v3 project is already provisioned",
          retry: "never",
        },
      },
    });
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

const occupied = {
  "a project holding v2 data": (f: Fixture) =>
    f.db.run(
      "CREATE TABLE state_records (id TEXT PRIMARY KEY, body TEXT NOT NULL)",
    ),
  "a project with a v3 restore stage": (f: Fixture) =>
    f.db.run(
      "CREATE TABLE cloud_v3_restore (id TEXT PRIMARY KEY, body TEXT NOT NULL, pin TEXT)",
    ),
  "a project with v3 tokens and no root": (f: Fixture) =>
    f.db.run("CREATE TABLE cloud_v3_tokens (id TEXT PRIMARY KEY)"),
  "a project with a v3 approvals table and no root": (f: Fixture) =>
    f.db.run("CREATE TABLE cloud_v3_approvals (id TEXT PRIMARY KEY)"),
} as const;

for (const [label, occupy] of Object.entries(occupied))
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
        status: 409,
        body: {
          ok: false,
          error: {
            code: "INPUT_CONFLICT",
            message: "Cloud v3 provision needs an empty project",
            retry: "never",
          },
        },
      });
      expect(effects()).toEqual(noWrites);
      expect(v3Tables(f)).toEqual(before);
      expect(v3Tables(f)).not.toContain("cloud_v3_root");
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
