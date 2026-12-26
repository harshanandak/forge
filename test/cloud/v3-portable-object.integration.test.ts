import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { guardFixture, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-12-15T03:00:00.000Z");
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const identity = "9b8a7c6d-5e4f-4a3b-9c2d-1e0f2a3b4c5d";
const actor = { kind: "agent", id: "fixture" };
const owner = {
  "X-Forge-Owner": "laptop",
  "X-Forge-Owner-Expires": String(time + 7_200_000),
};

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Exported = {
  manifest: { format: string; envelopeDigest?: string };
  pin: string;
  pages: { id: string; body: string }[];
  r2Key?: string;
};

async function exportOver(f: Fixture, body?: string) {
  const response = await f.fetch(
    new Request("https://fixture.example/p/a/export", {
      method: "POST",
      ...(body === undefined ? {} : { body }),
    }),
  );
  return {
    status: response.status,
    body: (await response.json()) as {
      value?: Exported;
      error?: { code: string };
    },
  };
}

const fakeR2 = () => {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    put(key: string, bytes: Uint8Array) {
      objects.set(key, bytes.slice());
      return Promise.resolve({});
    },
    get(key: string) {
      const stored = objects.get(key);
      if (stored === undefined) return Promise.resolve(null);
      const copy = stored.slice();
      return Promise.resolve({
        size: stored.length,
        arrayBuffer: () => Promise.resolve(copy.buffer),
      });
    },
  };
};

type R2 = ReturnType<typeof fakeR2>;

const r2Env = (r2: R2, kek?: string) => ({
  ...env,
  FORGE_V3_PORTABLE_R2: r2,
  ...(kek === undefined ? {} : { CLOUD_KEK_CURRENT: kek }),
});

async function exportedObject(f: Fixture) {
  const reply = await exportOver(
    f,
    JSON.stringify({ projectIdentity: identity }),
  );
  expect(reply.status).toBe(200);
  const value = reply.body.value!;
  expect(value.r2Key).toBeTypeOf("string");
  return value as Exported & { r2Key: string };
}

test(
  "R2 restores dependency history with a single format stamp",
  async () => {
    const bindings = r2Env(fakeR2());
    const source = guardFixture(bindings);
    using _source = source.db;
    await source.send(probe, {});
    const command = (
      op: string,
      input: unknown,
      requestId: string,
      context: unknown = { actor },
    ) =>
      source.send(probe + "/command", { op, input, requestId, context }, owner);
    for (const title of ["one", "two"])
      expect((await command("issue.create", { title }, title)).status).toBe(
        200,
      );
    const holder = { actor, session: { id: "fixture" } };
    expect(
      (
        await source.send(
          probe + "/claim",
          {
            requestId: "claim",
            subject: "issue:work-1",
            holder,
            ttlMs: 3600000,
          },
          owner,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await command(
          "issue.dep",
          {
            id: "forge-1",
            target: "forge-2",
            action: "add",
            expectRevision: 1,
          },
          "dep",
          { ...holder, leaseGeneration: 1 },
        )
      ).status,
    ).toBe(200);
    expect((await source.send(probe + "/checkpoint", {})).status).toBe(200);
    const { pin, r2Key } = await exportedObject(source);
    const target = guardFixture(bindings, {
      key: String(source.env.V3_SEAL_KEY),
      id: source.seal().scope,
    });
    using _target = target.db;
    const exec = target.storage.sql.exec.bind(target.storage.sql);
    const stamps: unknown[] = [];
    target.storage.sql.exec = (statement, ...bindings) => {
      if (statement.startsWith("INSERT INTO domain_cloud_pragma"))
        stamps.push(bindings[1]);
      return exec(statement, ...bindings);
    };
    expect(
      await target.send("restore", {
        format: "forge-cloud-portable-r2/1",
        pin,
        r2Key,
      }),
    ).toMatchObject({ status: 200 });
    expect(stamps).toEqual([3]);
  },
  timeout,
);
