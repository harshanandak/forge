import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Project } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { appendStreams } from "../../cloud/src/stream-store.ts";
import { exportV3 } from "./v3-export-helper.ts";
import type { Portable6 } from "../../cloud/src/v3-portable.ts";
import { isAdminRoute, routeOf } from "../../cloud/src/worker.ts";
import { ADMIN_ROUTES } from "../../src/serve/router.ts";
import { guardFixture, noWrites, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-12-15T03:00:00.000Z");
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const identity = "7d2e4f60-1b3a-4c5d-8e9f-a0b1c2d3e4f5";
const actor = { kind: "agent", id: "fixture" };
const owner = {
  "X-Forge-Owner": "laptop",
  "X-Forge-Owner-Expires": String(time + 7_200_000),
};
const create = {
  op: "issue.create",
  requestId: "create",
  input: { title: "Before", body: "Details" },
  context: { actor },
};

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Json = Record<string, unknown>;

async function populated() {
  const f = guardFixture(env);
  expect((await f.send(probe, {})).status).toBe(200);
  expect((await f.send(`${probe}/command`, create, owner)).status).toBe(200);
  for (let i = 0; i < 8; i++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    if (!(reply.body as { value: { more: boolean } }).value.more) break;
  }
  return f;
}

async function restored() {
  const source = await populated();
  const { manifest, pin, pages } = exportV3(
    writableStore(source.storage),
    source.seal(),
    String(source.context.id),
    Project.admitLeaseRequest,
    undefined,
    undefined,
    undefined,
    identity,
  );
  source.db.close();
  const target = guardFixture(env);
  for (const [page, member] of pages.entries()) {
    const reply = await target.send(
      "restore",
      { page, ...member, ...(page === 0 ? { manifest } : {}) },
      page === 0 ? { "X-Forge-Manifest-Digest": pin } : {},
    );
    expect(reply.status).toBe(200);
  }
  return { target, manifest: manifest as Portable6, pin };
}

async function readback(f: Fixture) {
  const response = await f.fetch(
    new Request("https://fixture.example/p/a/restore/verify"),
  );
  return { status: response.status, body: (await response.json()) as Json };
}

test(
  "restore verify reads back the stopped restore's pages, pin and public digest without writes",
  async () => {
    const { target, manifest, pin } = await restored();
    using _target = target.db;
    const effects = target.observeEffects();
    const reply = await readback(target);
    expect(effects()).toEqual(noWrites);
    expect(reply.status).toBe(200);
    const value = (reply.body as { value: Json }).value;
    expect(value.envelopeDigest).toBe(pin);
    expect(value.envelopeDigest).toBe(manifest.envelopeDigest);
    expect(value.publicDigest).toBe(manifest.publicDigest);
    expect(value.coveredHead).toBe(manifest.head);
    expect(value.eventWatermark).toBe(manifest.eventWatermark);
    expect(value.pages).toEqual(manifest.pages);
    expect(typeof value.activationDigest).toBe("string");
  },
  timeout,
);

test(
  "restore verify hashes the stored page bodies rather than echoing the manifest",
  async () => {
    const { target, manifest } = await restored();
    using _target = target.db;
    const changed = manifest.pages.at(-1)!;
    target.db.run("UPDATE cloud_v3_pages SET body=body||' ' WHERE id=?", [
      changed.id,
    ]);
    const reply = await readback(target);
    expect(reply.status).toBe(200);
    const pages = (reply.body as { value: { pages: typeof manifest.pages } })
      .value.pages;
    const read = pages.find(({ id }) => id === changed.id)!;
    expect(read.bytes).toBe(changed.bytes + 1);
    expect(read.hash).not.toBe(changed.hash);
  },
  timeout,
);

test(
  "restore verify answers an empty cloud project without writes",
  async () => {
    const f = guardFixture(env);
    using _f = f.db;
    const effects = f.observeEffects();
    const reply = await readback(f);
    expect(effects()).toEqual(noWrites);
    expect(reply).toMatchObject({
      status: 200,
      body: { ok: true, value: { activated: false, pin: null } },
    });
  },
  timeout,
);

test(
  "restore verify refuses an ordinary project that is not an activated restore",
  async () => {
    const f = await populated();
    using _f = f.db;
    const effects = f.observeEffects();
    const reply = await readback(f);
    expect(effects()).toEqual(noWrites);
    expect(reply).toMatchObject({
      status: 409,
      body: {
        ok: false,
        error: {
          code: "INPUT_CONFLICT",
          message:
            "Restore verification reads only an activated restore before promotion",
        },
      },
    });
  },
  timeout,
);

test(
  "restore verify is an admin route on the Worker and on forge serve",
  () => {
    expect(routeOf("/p/a/restore/verify")).toBe("restore/verify");
    expect(isAdminRoute("restore/verify")).toBe(true);
    expect(ADMIN_ROUTES.has("restore/verify")).toBe(true);
  },
  timeout,
);

async function restoredWithStreams() {
  const source = await populated();
  const db = writableStore(source.storage);
  appendStreams(db, { FORGE_HOME_STREAMS: "1" }, [
    {
      scope: "project",
      block: "io.example/test",
      name: "keys",
      device: "dev-1",
      sequence: 1,
      author: "owner",
      body: JSON.stringify({ v: 1 }),
      kind: "record",
      key: "k1",
      base: 0,
    },
    {
      scope: "user",
      block: "io.example/test",
      name: "events",
      device: "dev-2",
      sequence: 1,
      author: "owner",
      body: JSON.stringify({ ok: true }),
      kind: "log",
    },
  ]);
  const { manifest, pin, pages } = exportV3(
    db,
    source.seal(),
    String(source.context.id),
    Project.admitLeaseRequest,
    undefined,
    undefined,
    undefined,
    identity,
  );
  source.db.close();
  const target = guardFixture(env);
  for (const [page, member] of pages.entries()) {
    const reply = await target.send(
      "restore",
      { page, ...member, ...(page === 0 ? { manifest } : {}) },
      page === 0 ? { "X-Forge-Manifest-Digest": pin } : {},
    );
    expect(reply.status).toBe(200);
  }
  return { target, manifest: manifest as Portable6, pin };
}

test(
  "restore verify includes hashed stream pages from staged restore without writes",
  async () => {
    const { target, manifest, pin } = await restoredWithStreams();
    using _target = target.db;
    expect(manifest.pages.some(({ id }) => id.startsWith("stream:"))).toBe(
      true,
    );
    const effects = target.observeEffects();
    const reply = await readback(target);
    expect(effects()).toEqual(noWrites);
    expect(reply.status).toBe(200);
    const value = (reply.body as { value: Json }).value;
    expect(value.envelopeDigest).toBe(pin);
    expect(value.pages).toEqual(manifest.pages);

    const streamMember = manifest.pages.find(({ id }) => id === "stream:0")!;
    target.db.run("UPDATE cloud_v3_restore SET body=body||' ' WHERE id=?", [
      streamMember.id,
    ]);
    const tampered = await readback(target);
    expect(tampered.status).toBe(200);
    const pages = (tampered.body as { value: { pages: typeof manifest.pages } })
      .value.pages;
    const read = pages.find(({ id }) => id === streamMember.id)!;
    expect(read.bytes).toBe(streamMember.bytes + 1);
    expect(read.hash).not.toBe(streamMember.hash);
  },
  timeout,
);

test(
  "restore verify refuses a missing stream page in staged restore",
  async () => {
    const { target } = await restoredWithStreams();
    using _target = target.db;
    target.db.run("DELETE FROM cloud_v3_restore WHERE id='stream:0'");
    const reply = await readback(target);
    expect(reply.status).toBe(503);
  },
  timeout,
);
