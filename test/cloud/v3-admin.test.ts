import { spawnSync } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";
import { createWorker } from "../../cloud/src/worker.ts";
import { signToken, type TokenFields } from "../../cloud/src/v3-seal.ts";
import { digestBytes } from "../../src/core/config/pointer.ts";
import { guardFixture, noWrites, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-11-20T12:00:00.000Z");
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const actor = { kind: "agent", id: "fixture" };
const session = { id: "fixture" };
const ownerHeaders = {
  "X-Forge-Owner": "laptop",
  "X-Forge-Owner-Expires": String(time + 7_200_000),
};
const create = {
  op: "issue.create",
  requestId: "create",
  input: { title: "Before", body: "Details" },
  context: { actor },
};
const claim = {
  op: "issue.claim",
  requestId: "claim",
  input: { id: "forge-1", ttlSeconds: 60 },
  context: { actor, session },
};
const update = {
  op: "issue.update",
  requestId: "update",
  input: { id: "forge-1", expectRevision: 1, title: "After" },
  context: { actor, session, leaseGeneration: 1 },
};
const show = {
  op: "issue.show",
  requestId: "show",
  input: { id: "forge-1" },
  context: { actor },
};
const list = {
  op: "issue.list",
  requestId: "list",
  input: {},
  context: { actor },
};

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Json = Record<string, unknown>;
type Backup = {
  manifest: { head: number } & Json;
  pin: string;
  pages: { id: string; body: string }[];
};
type SendInit = {
  method: string;
  body?: string;
  headers?: Record<string, string>;
};
type Send = (
  route: string,
  init: SendInit,
) => Promise<{ status: number; body: unknown }>;
type Tool = {
  readonly exportBackup: (send: Send) => Promise<Backup>;
  readonly uploadBackup: (
    send: Send,
    backup: Backup,
  ) => Promise<{ done: true }>;
  readonly pageRequest: (backup: Backup, page: number) => string;
};

const toolPath = "../../cloud/scripts/v3-backup.mjs";
const tool = () => import(toolPath) as Promise<Tool>;
const value = <T>(reply: { body: unknown }): T =>
  (reply.body as { value: T }).value;
const errorOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error("expected a failure");
};
const typed = (f: Fixture, call: object) =>
  f.send(`${probe}/command`, call, ownerHeaders);

async function provision(f: Fixture) {
  expect((await f.send(probe, {})).status).toBe(200);
}

async function checkpoint(f: Fixture) {
  for (let i = 0; i < 8; i++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    if (!value<{ more: boolean }>(reply).more) break;
  }
  expect(
    f.db.query("SELECT sequence FROM cloud_v3_commits LIMIT 1").all(),
  ).toEqual([]);
}

async function populated() {
  const f = guardFixture(env);
  await provision(f);
  for (const call of [create, claim, update])
    expect((await typed(f, call)).status).toBe(200);
  await checkpoint(f);
  return f;
}

async function postExport(f: Fixture): Promise<Backup> {
  const response = await f.fetch(
    new Request("https://fixture.example/p/a/export", { method: "POST" }),
  );
  expect(response.status).toBe(200);
  return value<Backup>({ body: await response.json() });
}

async function backup() {
  const source = await populated();
  try {
    return {
      exported: await postExport(source),
      key: source.env.V3_SEAL_KEY as string,
    };
  } finally {
    source.db.close();
  }
}

async function uploadPage(target: Fixture, exported: Backup, page: number) {
  const member = exported.pages[page]!;
  return await target.send(
    "restore",
    {
      page,
      ...member,
      ...(page === 0 ? { manifest: exported.manifest } : {}),
    },
    { "X-Forge-Manifest-Digest": exported.pin },
  );
}

async function uploadPages(
  target: Fixture,
  exported: Backup,
  pages: readonly number[],
) {
  for (const page of pages)
    expect(await uploadPage(target, exported, page)).toMatchObject({
      status: 200,
      body: { ok: true, value: { page, verified: page === 2 } },
    });
}

async function readOnly(f: Fixture, route: string) {
  const effects = f.observeEffects();
  const reply = await f.send(route);
  expect(effects()).toEqual(noWrites);
  return reply;
}

const projectSend = (f: Fixture, dropRestore = 0) => {
  const calls: { route: string; init: SendInit }[] = [];
  let restores = 0;
  const send: Send = async (route, init) => {
    calls.push({ route, init });
    const response = await f.fetch(
      new Request(`https://fixture.example/p/a/${route}`, init),
    );
    const body = await response.json();
    if (route === "restore") {
      restores++;
      if (restores === dropRestore) throw new Error("lost reply");
    }
    return { status: response.status, body };
  };
  return { calls, send };
};
const restoreBodies = (calls: { route: string; init: SendInit }[]) =>
  calls
    .filter((call) => call.route === "restore")
    .map((call) => call.init.body);

test(
  "v3 status reports an ordinary root without writes",
  async () => {
    const f = await populated();
    using _db = f.db;
    const root = JSON.parse(
      f.db.query<{ body: string }, []>("SELECT body FROM cloud_v3_root").get()!
        .body,
    ) as { coveredHead: number };
    const reply = await readOnly(f, "status");
    expect(reply).toEqual({
      status: 200,
      body: {
        ok: true,
        value: {
          initialized: true,
          v3: { coveredHead: root.coveredHead, activated: false },
        },
      },
    });
  },
  timeout,
);

test(
  "v3 status reports one then two staged pages with pin and next",
  async () => {
    const { exported, key } = await backup();
    const target = guardFixture(env, { key });
    using _db = target.db;
    expect(await uploadPage(target, exported, 0)).toMatchObject({
      status: 200,
    });
    const one = await readOnly(target, "status");
    expect(await uploadPage(target, exported, 1)).toMatchObject({
      status: 200,
    });
    const two = await readOnly(target, "status");
    for (const [reply, staged] of [
      [one, 1],
      [two, 2],
    ] as const)
      expect(reply).toEqual({
        status: 200,
        body: {
          ok: true,
          value: {
            initialized: false,
            restore: { staged, next: staged, pin: exported.pin },
          },
        },
      });
  },
  timeout,
);

test(
  "v3 status reports an activated restore from the retained stage",
  async () => {
    const { exported, key } = await backup();
    const target = guardFixture(env, { key });
    using _db = target.db;
    await uploadPages(target, exported, [0, 1, 2]);
    target.restart();
    const reply = await readOnly(target, "status");
    expect(reply).toEqual({
      status: 200,
      body: {
        ok: true,
        value: {
          initialized: true,
          stopped: true,
          v3: { coveredHead: exported.manifest.head, activated: true },
          restore: { staged: 3, next: 3, pin: exported.pin },
        },
      },
    });
  },
  timeout,
);

test(
  "fresh and v2 status shapes stay unchanged",
  async () => {
    const fresh = guardFixture(env);
    using _fresh = fresh.db;
    const ordinary = guardFixture(env);
    using _ordinary = ordinary.db;
    ordinary.restart(false);
    expect(await fresh.send("status")).toEqual(await ordinary.send("status"));
    const issued = await ordinary.send("devices", {
      device: "laptop",
      ttlMs: 60_000,
    });
    expect(issued.status).toBe(200);
    const reply = await ordinary.send("status");
    expect(reply.status).toBe(200);
    const status = value<Json>(reply);
    expect(status.initialized).toBe(true);
    expect(Object.keys(status).sort()).toEqual(["dump", "initialized"]);
  },
  timeout,
);

test(
  "v3 status refuses a broken root seal without writes",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    f.db.run("UPDATE cloud_v3_root SET seal='broken'");
    const effects = f.observeEffects();
    const reply = await f.send("status");
    expect(reply).toMatchObject({
      status: 503,
      body: { ok: false, error: { code: "UNAVAILABLE" } },
    });
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "v3 status refuses a root with an unactivated stage and a non-contiguous stage",
  async () => {
    const rooted = guardFixture(env);
    using _rooted = rooted.db;
    await provision(rooted);
    rooted.db.exec(
      "CREATE TABLE cloud_v3_restore (id TEXT PRIMARY KEY, body TEXT NOT NULL, request TEXT NOT NULL, manifest TEXT, pin TEXT, verified INTEGER NOT NULL) WITHOUT ROWID",
    );
    rooted.db.run(
      "INSERT INTO cloud_v3_restore VALUES (?, '', '', NULL, ?, 0)",
      ["directory:0", digestBytes("manifest")],
    );
    expect(await rooted.send("status")).toMatchObject({
      status: 503,
      body: { ok: false, error: { code: "UNAVAILABLE" } },
    });
    const staged = guardFixture(env);
    using _staged = staged.db;
    staged.db.exec(
      "CREATE TABLE cloud_v3_restore (id TEXT PRIMARY KEY, body TEXT NOT NULL, request TEXT NOT NULL, manifest TEXT, pin TEXT, verified INTEGER NOT NULL) WITHOUT ROWID",
    );
    staged.db.run(
      "INSERT INTO cloud_v3_restore VALUES (?, '', '', NULL, ?, 0)",
      ["snapshot:0", digestBytes("manifest")],
    );
    expect(await staged.send("status")).toMatchObject({
      status: 503,
      body: { ok: false, error: { code: "UNAVAILABLE" } },
    });
  },
  timeout,
);

test(
  "dump refuses v2 access on ordinary and activated v3 roots before a staged restore",
  async () => {
    const ordinary = guardFixture(env);
    using _ordinary = ordinary.db;
    await provision(ordinary);
    const v3 = await readOnly(ordinary, "dump");
    expect(v3).toMatchObject({
      status: 409,
      body: {
        ok: false,
        error: {
          code: "INPUT_CONFLICT",
          message: "Cloud v3 projects cannot use v2 routes",
        },
      },
    });
    const { exported, key } = await backup();
    const target = guardFixture(env, { key });
    using _target = target.db;
    await uploadPages(target, exported, [0, 1, 2]);
    const activatedReply = await readOnly(target, "dump");
    expect(activatedReply).toMatchObject({
      status: 409,
      body: {
        ok: false,
        error: {
          code: "INPUT_CONFLICT",
          message: "Cloud v3 projects cannot use v2 routes",
        },
      },
    });
    const staging = guardFixture(env, { key });
    using _staging = staging.db;
    expect(await uploadPage(staging, exported, 0)).toMatchObject({
      status: 200,
    });
    const stagedReply = await readOnly(staging, "dump");
    expect(stagedReply).toMatchObject({
      status: 409,
      body: {
        ok: false,
        error: {
          code: "INPUT_CONFLICT",
          message: "An admin restore is under way",
        },
      },
    });
  },
  timeout,
);

test(
  "v3 devices lists issued and revoked tokens with only allowed fields and no secret material",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    const input = {
      session: "fixture",
      agent: "agent-a",
      harness: "harness-a",
      ttlMs: 3_600_000,
    };
    const issue = async (device: string) => {
      const reply = await f.send("devices", { ...input, device });
      expect(reply.status).toBe(200);
      return value<{ id: string; token: string }>(reply);
    };
    const first = await issue("laptop-a");
    const second = await issue("laptop-b");
    expect((await f.send("revoke", { id: first.id })).status).toBe(200);
    const reply = await readOnly(f, "devices");
    expect(reply.status).toBe(200);
    const inventory = value<{ tokens: Json[] }>(reply).tokens;
    expect(inventory.map((token) => token.id)).toEqual(
      [first.id, second.id].sort(),
    );
    const allowed = [
      "id",
      "device",
      "session",
      "agent",
      "harness",
      "approver",
      "expiresAt",
      "revokedAt",
    ].sort();
    for (const token of inventory) {
      expect(Object.keys(token).sort()).toEqual(allowed);
      expect(token.session).toBe("fixture");
      expect(token.agent).toBe("agent-a");
      expect(token.harness).toBe("harness-a");
      expect(token.approver).toBeNull();
      expect(token.expiresAt).toBe(time + 3_600_000);
    }
    expect(inventory.find((token) => token.id === first.id)?.revokedAt).toBe(
      time,
    );
    expect(
      inventory.find((token) => token.id === second.id)?.revokedAt,
    ).toBeNull();
    const rows = f.db
      .query<{ hash: string; mac: string }, []>(
        "SELECT hash, mac FROM cloud_v3_tokens ORDER BY id",
      )
      .all();
    const artifact = JSON.stringify(reply.body);
    for (const material of [
      first.token.split(".")[1]!,
      second.token.split(".")[1]!,
      ...rows.flatMap(({ hash, mac }) => [hash, mac]),
    ])
      expect(artifact).not.toContain(material);
  },
  timeout,
);

test(
  "v3 devices reads a legacy table without adding the approver column",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    const fields = {
      id: "0".repeat(16),
      hash: "1".repeat(64),
      device: "legacy-laptop",
      session: "legacy-session",
      agent: null,
      harness: null,
      expiresAt: time + 60_000,
      revokedAt: null,
      approver: null,
    } satisfies TokenFields;
    f.db.exec(
      "CREATE TABLE cloud_v3_tokens (id TEXT PRIMARY KEY, hash TEXT NOT NULL, device TEXT NOT NULL, session TEXT NOT NULL, agent TEXT, harness TEXT, expires_at INTEGER NOT NULL, revoked_at INTEGER, mac TEXT NOT NULL) WITHOUT ROWID",
    );
    f.db.run("INSERT INTO cloud_v3_tokens VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
      fields.id,
      fields.hash,
      fields.device,
      fields.session,
      fields.agent,
      fields.harness,
      fields.expiresAt,
      fields.revokedAt,
      signToken(f.seal(), fields),
    ]);
    const reply = await readOnly(f, "devices");
    expect(reply.status).toBe(200);
    const { hash: _hash, ...listed } = fields;
    expect(value(reply)).toEqual({ tokens: [listed] });
  },
  timeout,
);

test(
  "v3 status fields and devices are unreachable without the test gate",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    f.restart(false);
    const devices = await f.send("devices");
    expect(devices).toMatchObject({
      status: 409,
      body: {
        ok: false,
        error: {
          code: "INPUT_CONFLICT",
          message: "Cloud v3 projects cannot use v2 routes",
        },
      },
    });
    const status = await f.send("status");
    expect(status.status).toBe(200);
    expect(value<Json>(status)).not.toHaveProperty("v3");
    expect(value<Json>(status)).not.toHaveProperty("restore");
  },
  timeout,
);

test(
  "the worker requires the admin token for v3 devices and status",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    const fetch = mock(f.fetch);
    const worker = createWorker();
    const bindings = {
      ADMIN_TOKEN: "fixture-admin",
      PROJECTS: { idFromName: (name: string) => name, get: () => ({ fetch }) },
    };
    for (const route of ["devices", "status"]) {
      for (const headers of [
        {},
        { authorization: "Bearer fixture-device" },
      ] as const) {
        const response = await worker.fetch(
          new Request(`https://fixture.example/p/a/${route}`, { headers }),
          bindings,
        );
        expect(response.status).toBe(401);
      }
    }
    expect(fetch).not.toHaveBeenCalled();
    for (const route of ["devices", "status"]) {
      const response = await worker.fetch(
        new Request(`https://fixture.example/p/a/${route}`, {
          headers: { authorization: "Bearer fixture-admin" },
        }),
        bindings,
      );
      expect(response.status).toBe(200);
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  },
  timeout,
);

test(
  "the backup tool round-trips export and upload with matching show and list",
  async () => {
    const { exportBackup, uploadBackup } = await tool();
    const source = await populated();
    using _source = source.db;
    const exported = await exportBackup(projectSend(source).send);
    const target = guardFixture(env, {
      key: source.env.V3_SEAL_KEY as string,
    });
    using _target = target.db;
    const upload = projectSend(target);
    await expect(uploadBackup(upload.send, exported)).resolves.toEqual({
      done: true,
    });
    for (const call of upload.calls.filter(({ route }) => route === "restore"))
      expect(
        new Headers(call.init.headers).get("X-Forge-Manifest-Digest"),
      ).toBe(exported.pin);
    setSystemTime(time + 120_000);
    expect(await typed(target, show)).toEqual(await typed(source, show));
    expect(await typed(target, list)).toEqual(await typed(source, list));
  },
  timeout,
);

test(
  "the backup tool re-sends page one byte-identically after a lost reply",
  async () => {
    const { uploadBackup } = await tool();
    const { exported, key } = await backup();
    const target = guardFixture(env, { key });
    using _target = target.db;
    const upload = projectSend(target, 2);
    await expect(uploadBackup(upload.send, exported)).resolves.toEqual({
      done: true,
    });
    const bodies = restoreBodies(upload.calls);
    expect(
      bodies.map((body) => (JSON.parse(body!) as { page: number }).page),
    ).toEqual([0, 1, 1, 2]);
    expect(bodies[1]).toBe(bodies[2]);
  },
  timeout,
);

test(
  "the backup tool re-sends the final page byte-identically and reports success",
  async () => {
    const { uploadBackup } = await tool();
    const { exported, key } = await backup();
    const target = guardFixture(env, { key });
    using _target = target.db;
    const upload = projectSend(target, 3);
    await expect(uploadBackup(upload.send, exported)).resolves.toEqual({
      done: true,
    });
    const bodies = restoreBodies(upload.calls);
    expect(
      bodies.map((body) => (JSON.parse(body!) as { page: number }).page),
    ).toEqual([0, 1, 2, 2]);
    expect(bodies[2]).toBe(bodies[3]);
  },
  timeout,
);

test(
  "the backup tool refuses to switch a started restore to another pin",
  async () => {
    const { uploadBackup } = await tool();
    const { exported, key } = await backup();
    const target = guardFixture(env, { key });
    using _target = target.db;
    expect(await uploadPage(target, exported, 0)).toMatchObject({
      status: 200,
    });
    const upload = projectSend(target);
    const other = { ...exported, pin: digestBytes("another backup") };
    const failure = await errorOf(uploadBackup(upload.send, other));
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      "use a fresh project object; a started restore cannot switch backups",
    );
    expect(upload.calls.map(({ route }) => route)).toEqual(["status"]);
  },
  timeout,
);

test(
  "page requests are canonical and byte-identical across node processes",
  async () => {
    const { pageRequest } = await tool();
    const exported: Backup = {
      manifest: { z: 1, head: 0, a: 2 },
      pin: `sha256:${"0".repeat(64)}`,
      pages: [
        { id: "directory:0", body: "[]" },
        { id: "snapshot:0", body: "" },
        { id: "transcript:0", body: "[]" },
      ],
    };
    const zero = pageRequest(exported, 0);
    const one = pageRequest(exported, 1);
    expect(zero).toBe(pageRequest(exported, 0));
    expect(one).toBe(pageRequest(exported, 1));
    expect(zero).toBe(
      '{"body":"[]","id":"directory:0","manifest":{"a":2,"head":0,"z":1},"page":0}',
    );
    expect(one).toBe('{"body":"","id":"snapshot:0","page":1}');
    const href = new URL("../../cloud/scripts/v3-backup.mjs", import.meta.url)
      .href;
    const program = `const tool = await import(${JSON.stringify(href)}); process.stdout.write(tool.pageRequest(${JSON.stringify(exported)}, 0));`;
    const outputs = [0, 1].map(() => {
      const run = spawnSync(
        process.execPath,
        ["--input-type=module", "--eval", program],
        { encoding: "utf8" },
      );
      expect(run.status).toBe(0);
      return run.stdout;
    });
    expect(outputs).toEqual([zero, zero]);
  },
  timeout,
);

test(
  "exportBackup maps a checkpoint conflict and never checkpoints",
  async () => {
    const { exportBackup } = await tool();
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    const exportCall = projectSend(f);
    const failure = await errorOf(exportBackup(exportCall.send));
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("checkpoint first");
    expect(exportCall.calls.map(({ route }) => route)).toEqual(["export"]);
  },
  timeout,
);
