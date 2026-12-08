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
import { readV3Value } from "../../cloud/src/v3-store.ts";
import {
  authenticateManifest,
  type Manifest,
  sealOf,
  verifyManifest,
} from "../../cloud/src/v3-seal.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
import {
  guardFixture,
  newKey,
  noWrites,
  portableOf,
  portableUpload,
  probe,
  recovered,
} from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-11-20T12:00:00.000Z");
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const actor = { kind: "agent", id: "fixture" };
const session = { id: "fixture" };
const holder = { actor, session };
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
  context: holder,
};
const update = {
  op: "issue.update",
  requestId: "update",
  input: { id: "forge-1", expectRevision: 1, title: "After" },
  context: { ...holder, leaseGeneration: 1 },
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
type Reply = { status: number; body: Json };
type Exported = {
  manifest: Manifest;
  pin: string;
  pages: { id: string; body: string }[];
};

const exportRequest = (body?: unknown, headers: Record<string, string> = {}) =>
  new Request("https://fixture.example/p/a/export", {
    method: "POST",
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const post = async (
  f: Fixture,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<Reply> => {
  const response = await f.fetch(exportRequest(body, headers));
  return { status: response.status, body: (await response.json()) as Json };
};
const typed = (f: Fixture, call: object) =>
  f.send(`${probe}/command`, call, ownerHeaders);
const rows = (f: Fixture) =>
  f.db
    .query<{ sequence: number }, []>(
      "SELECT sequence FROM cloud_v3_commits ORDER BY sequence",
    )
    .all();

async function provision(f: Fixture) {
  expect((await f.send(probe, {})).status).toBe(200);
}

async function checkpoint(f: Fixture) {
  for (let i = 0; i < 8; i++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    const value = (reply.body as { value: { more: boolean } }).value;
    if (!value.more) break;
  }
  expect(rows(f)).toEqual([]);
}

async function exportBackup(f: Fixture): Promise<Exported> {
  const effects = f.observeEffects();
  const reply = await post(f);
  expect(reply.status).toBe(200);
  expect(reply.body).toMatchObject({ ok: true });
  expect(effects()).toEqual(noWrites);
  return (reply.body as unknown as { value: Exported }).value;
}

async function populated() {
  const f = guardFixture(env);
  await provision(f);
  for (const call of [create, claim, update])
    expect((await typed(f, call)).status).toBe(200);
  await checkpoint(f);
  return f;
}

async function restoredTarget(source: Fixture, exported: Exported) {
  const target = guardFixture(env, {
    key: source.env.V3_SEAL_KEY as string,
  });
  for (const page of [0, 1, 2]) {
    const member = exported.pages[page]!;
    const reply = await target.send(
      "restore",
      {
        page,
        ...member,
        ...(page === 0 ? { manifest: exported.manifest } : {}),
      },
      page === 0 ? { "X-Forge-Manifest-Digest": exported.pin } : {},
    );
    expect(reply).toMatchObject({
      status: 200,
      body: { ok: true, value: { page, verified: page === 2 } },
    });
  }
  return target;
}

test(
  "v3 export round-trips through restore with matching show list and lease holder",
  async () => {
    const source = await populated();
    using _source = source.db;
    const exported = await exportBackup(source);
    expect(exported.manifest.source).toBe(String(source.context.id));
    const target = await restoredTarget(source, exported);
    using _target = target.db;
    setSystemTime(time + 120_000);
    expect(await typed(target, show)).toEqual(await typed(source, show));
    expect(await typed(target, list)).toEqual(await typed(source, list));
    const leaseOf = (f: Fixture) => {
      const db = writableStore(f.storage);
      const image = recovered(db, f.seal());
      return readV3Value(db, image, "lease", "issue:work-1") as {
        holder: unknown;
        releasedAt?: string;
      };
    };
    const before = leaseOf(source);
    const after = leaseOf(target);
    expect(after.holder).toEqual(before.holder);
    expect(after.releasedAt).toBeDefined();
  },
  timeout,
);

test(
  "v3 export pin and mac verify under the production seal and fail under another key",
  async () => {
    const source = await populated();
    using _source = source.db;
    const exported = await exportBackup(source);
    const { manifest, pin } = exported;
    expect(pin).toBe(digestBytes(canonicalJson(manifest)));
    expect(verifyManifest(source.seal(), manifest)).toBe(true);
    expect(authenticateManifest(source.seal(), manifest, pin)).toBeDefined();
    const other = sealOf(
      { V3_SEAL_KEY: newKey() },
      { toString: () => "another-project" },
    );
    expect(verifyManifest(other, manifest)).toBe(false);
    expect(authenticateManifest(other, manifest, pin)).toBeUndefined();
  },
  timeout,
);

async function activatedFixture() {
  const source = guardFixture(env);
  await provision(source);
  await checkpoint(source);
  const target = guardFixture(env);
  const upload = portableUpload(target, portableOf(source));
  for (const page of [0, 1, 2]) expect((await upload(page)).status).toBe(200);
  source.db.close();
  return target;
}

async function refusalFixture(kind: string) {
  if (kind === "generation 0") {
    const f = guardFixture(env);
    await provision(f);
    return f;
  }
  if (kind === "a non-empty tail") {
    const f = await populated();
    expect(
      (
        await typed(f, {
          ...create,
          requestId: "tail-create",
          input: { title: "Tail" },
        })
      ).status,
    ).toBe(200);
    return f;
  }
  if (kind === "a staged restore") {
    const f = await populated();
    f.db.exec(
      "CREATE TABLE cloud_v3_restore (id TEXT PRIMARY KEY, body TEXT NOT NULL, request TEXT NOT NULL, manifest TEXT, pin TEXT, verified INTEGER NOT NULL) WITHOUT ROWID",
    );
    return f;
  }
  return activatedFixture();
}

test.each([
  ["generation 0", "the checkpoint roster is not portable"],
  ["a non-empty tail", "commits follow the covered head"],
  ["a staged restore", "an admin restore is under way"],
  ["an activated restore", "the root is an activated restore"],
] as const)(
  "v3 export refuses %s with no signature and no writes",
  async (kind, reason) => {
    const f = await refusalFixture(kind);
    using _db = f.db;
    const effects = f.observeEffects();
    const reply = await post(f);
    expect(reply.status).toBe(409);
    expect(reply.body).not.toHaveProperty("value");
    expect(reply.body.error).toMatchObject({
      code: "INPUT_CONFLICT",
      retry: "reconcile_first",
    });
    expect((reply.body.error as { message: string }).message).toContain(reason);
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "v3 export refuses a tampered page row without returning a manifest",
  async () => {
    const f = await populated();
    using _db = f.db;
    f.db.run(
      "UPDATE cloud_v3_pages SET body=body||' ' WHERE id='transcript:0'",
    );
    const effects = f.observeEffects();
    const reply = await post(f);
    expect(reply.status).toBe(503);
    expect(reply.body).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
    expect(reply.body).not.toHaveProperty("value");
    expect(JSON.stringify(reply.body)).not.toContain("forge-cloud-portable/4");
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "v3 export carries no device token id hash mac or secret",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    const issuedReply = await f.send("devices", {
      device: "laptop",
      session: "fixture",
      ttlMs: 3_600_000,
    });
    expect(issuedReply.status).toBe(200);
    const issued = (
      issuedReply.body as { value: { id: string; token: string } }
    ).value;
    const row = () =>
      f.db
        .query<{ hash: string; mac: string }, [string]>(
          "SELECT hash, mac FROM cloud_v3_tokens WHERE id=?",
        )
        .get(issued.id)!;
    const before = row();
    expect((await f.send("revoke", { id: issued.id })).status).toBe(200);
    const after = row();
    expect(after.hash).toBe(before.hash);
    expect(after.mac).not.toBe(before.mac);
    await checkpoint(f);
    const exported = await exportBackup(f);
    const artifact =
      canonicalJson(exported.manifest) +
      exported.pages.map(({ body }) => body).join("");
    for (const material of [
      issued.id,
      before.hash,
      before.mac,
      after.mac,
      issued.token,
      issued.token.split(".")[1]!,
    ])
      expect(artifact).not.toContain(material);
  },
  timeout,
);

test(
  "the worker requires an admin token for v3 export and a nonempty body is refused",
  async () => {
    const target = await populated();
    using _target = target.db;
    const fetch = mock(target.fetch);
    const bindings = {
      ADMIN_TOKEN: "fixture-admin",
      PROJECTS: { idFromName: (name: string) => name, get: () => ({ fetch }) },
    };
    const worker = createWorker();
    const staged = target.snapshot();
    const effects = target.observeEffects();
    for (const [headers, code] of [
      [{}, "AUTH_REQUIRED"],
      [{ authorization: "Bearer fixture-device" }, "AUTH_INVALID"],
    ] as const) {
      const response = await worker.fetch(
        exportRequest(undefined, headers),
        bindings,
      );
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({
        ok: false,
        error: { code },
      });
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(target.snapshot()).toEqual(staged);
    const admin = { authorization: "Bearer fixture-admin" };
    const withBody = await worker.fetch(exportRequest({}, admin), bindings);
    expect(withBody.status).toBe(400);
    expect(await withBody.json()).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
    const empty = await worker.fetch(exportRequest(undefined, admin), bindings);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);
