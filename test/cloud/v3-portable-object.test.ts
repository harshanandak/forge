import { randomBytes, timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { digestBytes, digestValue } from "../../src/core/config/pointer.ts";
import {
  encodePortable,
  objectKeyOf,
  readPortableObject,
} from "../../cloud/src/v3-restore.ts";
import { checkStoredFormat } from "../../cloud/src/format-guard.ts";
import { sealOf } from "../../cloud/src/v3-seal.ts";
import { portableObjectStore } from "../../cloud/src/portable-object-store.ts";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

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

async function populated() {
  const f = guardFixture(env);
  expect((await f.send(probe, {})).status).toBe(200);
  const create = {
    op: "issue.create",
    requestId: "create",
    input: { title: "Portable object" },
    context: { actor },
  };
  expect((await f.send(`${probe}/command`, create, owner)).status).toBe(200);
  for (let i = 0; i < 8; i++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    if (!(reply.body as { value: { more: boolean } }).value.more) break;
  }
  return f;
}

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

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error.code;
    throw error;
  }
  return undefined;
}

test(
  "the Cloud export route emits forge-portable/6 for a project identity and keeps /5 for an empty body",
  async () => {
    const f = await populated();
    using _db = f.db;
    const portable = await exportOver(
      f,
      JSON.stringify({ projectIdentity: identity }),
    );
    expect(portable.status).toBe(200);
    expect(portable.body.value?.manifest.format).toBe("forge-portable/6");
    expect(portable.body.value?.pin).toBe(
      portable.body.value?.manifest.envelopeDigest,
    );
    const legacy = await exportOver(f);
    expect(legacy.status).toBe(200);
    expect(legacy.body.value?.manifest.format).toBe("forge-cloud-portable/5");
  },
  timeout,
);

test.each([
  ["an empty object", "{}"],
  [
    "an unknown field",
    JSON.stringify({ projectIdentity: identity, source: "b" }),
  ],
  ["a non-string identity", JSON.stringify({ projectIdentity: 7 })],
  ["a non-uuid identity", JSON.stringify({ projectIdentity: "not-a-uuid" })],
  ["non-JSON text", "projectIdentity"],
  [
    "a body over the export cap",
    JSON.stringify({ projectIdentity: "x".repeat(300) }),
  ],
] as const)(
  "the Cloud export route refuses %s as INPUT_INVALID",
  async (_label, body) => {
    const f = await populated();
    using _db = f.db;
    const reply = await exportOver(f, body);
    expect(reply.status).toBe(400);
    expect(reply.body.error?.code).toBe("INPUT_INVALID");
  },
  timeout,
);

test(
  "a forge-portable/6 object reads only at the portable/6 key scoped to its exporting project",
  async () => {
    const f = await populated();
    using _db = f.db;
    const portable = (
      await exportOver(f, JSON.stringify({ projectIdentity: identity }))
    ).body.value!;
    const bytes = encodePortable(
      portable.manifest,
      portable.pages,
      portable.pin,
    );
    const hash = digestBytes(bytes).slice("sha256:".length);
    const scope = digestValue(["forge/portable/6/r2", f.seal().scope]).slice(
      "sha256:".length,
    );
    const key = objectKeyOf(f.seal(), portable.manifest.format, bytes);
    expect(key).toBe(`portable/6/${scope}/${hash}`);
    const rotatedHostKey = sealOf({ V3_SEAL_KEY: newKey() }, f.context.id);
    const read = readPortableObject(rotatedHostKey, key, bytes);
    expect(read.pin).toBe(portable.pin);
    expect(read.manifest.members.map(({ id }) => id)).toEqual(
      portable.pages.map(({ id }) => id),
    );
    const otherProject = sealOf(
      { V3_SEAL_KEY: newKey() },
      { toString: () => "another-project" },
    );
    for (const [seal, r2Key] of [
      [otherProject, key],
      [otherProject, `portable/6/${"0".repeat(64)}/${hash}`],
      [f.seal(), `portable/5/${hash}`],
    ] as const)
      expect(codeOf(() => readPortableObject(seal, r2Key, bytes))).toBe(
        "RESTORE_INVALID_ROW",
      );
    const legacy = (await exportOver(f)).body.value!;
    const legacyBytes = encodePortable(
      legacy.manifest,
      legacy.pages,
      legacy.pin,
    );
    const legacyHash = digestBytes(legacyBytes).slice("sha256:".length);
    expect(objectKeyOf(f.seal(), legacy.manifest.format, legacyBytes)).toBe(
      `portable/5/${legacyHash}`,
    );
    expect(
      codeOf(() =>
        readPortableObject(
          f.seal(),
          `portable/6/${scope}/${legacyHash}`,
          legacyBytes,
        ),
      ),
    ).toBe("RESTORE_INVALID_ROW");
    expect(
      readPortableObject(f.seal(), `portable/5/${legacyHash}`, legacyBytes).pin,
    ).toBe(legacy.pin);
  },
  timeout,
);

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

async function populatedR2(
  r2: R2,
  title: string,
  kek?: string,
  extra?: { comment: string; memory: string },
) {
  const f = guardFixture(r2Env(r2, kek));
  expect((await f.send(probe, {})).status).toBe(200);
  const command = (op: string, input: unknown, requestId: string) =>
    f.send(
      `${probe}/command`,
      { op, requestId, input, context: { actor } },
      owner,
    );
  expect((await command("issue.create", { title }, "create")).status).toBe(200);
  if (extra !== undefined) {
    expect(
      (
        await command(
          "issue.comment",
          { id: "forge-1", body: extra.comment },
          "comment",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await command(
          "memory.add",
          { text: extra.memory, scope: "forge" },
          "memory",
        )
      ).status,
    ).toBe(200);
  }
  for (let i = 0; i < 8; i++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    if (!(reply.body as { value: { more: boolean } }).value.more) break;
  }
  return f;
}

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

const sealedName = (f: Fixture, name: string) =>
  `sealed/${String(f.context.id)}/${name}`;

const readerStore = (r2: R2, f: Fixture, kek: Record<string, unknown>) =>
  portableObjectStore({ FORGE_V3_PORTABLE_R2: r2, ...kek }, undefined, () => ({
    project: "a",
    scope: String(f.context.id),
  }))!;

async function asyncCodeOf(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error.code;
    throw error;
  }
  return undefined;
}

test(
  "canary text from an issue, comment and memory is absent from the raw stored R2 bytes with a key and present without one",
  async () => {
    const suffix = randomBytes(6).toString("hex");
    const canaries = {
      comment: `comment-r2-${suffix}`,
      memory: `memory-r2-${suffix}`,
    };
    const issue = `issue-r2-${suffix}`;
    const encryptedR2 = fakeR2();
    const controlR2 = fakeR2();
    const encrypted = await populatedR2(encryptedR2, issue, newKey(), canaries);
    const control = await populatedR2(controlR2, issue, undefined, canaries);
    try {
      const sealedExport = await exportedObject(encrypted);
      const plainExport = await exportedObject(control);
      const sealedRaw = encryptedR2.objects.get(
        sealedName(encrypted, sealedExport.r2Key),
      )!;
      const plainRaw = controlR2.objects.get(plainExport.r2Key)!;
      expect(Buffer.from(sealedRaw.subarray(0, 8)).toString()).toBe("FORGER2E");
      expect(Buffer.from(plainRaw.subarray(0, 8)).toString()).not.toBe(
        "FORGER2E",
      );
      for (const canary of [issue, canaries.comment, canaries.memory]) {
        expect(Buffer.from(sealedRaw).includes(canary)).toBe(false);
        expect(Buffer.from(plainRaw).includes(canary)).toBe(true);
      }
    } finally {
      encrypted.db.close();
      control.db.close();
    }
  },
  timeout,
);

test(
  "an export read back through the object store wrapper gives the identical pin",
  async () => {
    const kek = newKey();
    const r2 = fakeR2();
    const f = await populatedR2(
      r2,
      `pin-canary-${randomBytes(6).toString("hex")}`,
      kek,
    );
    try {
      const exported = await exportedObject(f);
      const reader = readerStore(r2, f, { CLOUD_KEK_CURRENT: kek });
      const bytes = await reader.get(exported.r2Key);
      expect(bytes).not.toBeNull();
      const read = readPortableObject(f.seal(), exported.r2Key, bytes!);
      expect(read.pin).toBe(exported.pin);
      expect(read.manifest.members.map(({ id }) => id)).toEqual(
        exported.pages.map(({ id }) => id),
      );
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a sealed object opens with the platform key alone after the DEK row is gone",
  async () => {
    const kek = newKey();
    const r2 = fakeR2();
    const f = await populatedR2(
      r2,
      `dek-canary-${randomBytes(6).toString("hex")}`,
      kek,
    );
    try {
      const exported = await exportedObject(f);
      const reader = readerStore(r2, f, { CLOUD_KEK_CURRENT: kek });
      const bytes = await reader.get(exported.r2Key);
      expect(bytes).not.toBeNull();
      expect(readPortableObject(f.seal(), exported.r2Key, bytes!).pin).toBe(
        exported.pin,
      );
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a sealed object opens after rotation to a new KEK while the previous key stays",
  async () => {
    const kek = newKey();
    const rotated = newKey();
    const r2 = fakeR2();
    const f = await populatedR2(
      r2,
      `rotate-canary-${randomBytes(6).toString("hex")}`,
      kek,
    );
    try {
      const exported = await exportedObject(f);
      const reader = readerStore(r2, f, {
        CLOUD_KEK_CURRENT: rotated,
        CLOUD_KEK_PREVIOUS: kek,
      });
      const bytes = await reader.get(exported.r2Key);
      expect(bytes).not.toBeNull();
      expect(readPortableObject(f.seal(), exported.r2Key, bytes!).pin).toBe(
        exported.pin,
      );
      const withoutPrevious = readerStore(r2, f, {
        CLOUD_KEK_CURRENT: rotated,
      });
      expect(await asyncCodeOf(() => withoutPrevious.get(exported.r2Key))).toBe(
        "KMS_UNAVAILABLE",
      );
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a wrong key, tampered bytes, a renamed object and a missing key each fail closed",
  async () => {
    const kek = newKey();
    const r2 = fakeR2();
    const f = await populatedR2(
      r2,
      `sealed-canary-${randomBytes(6).toString("hex")}`,
      kek,
    );
    try {
      const exported = await exportedObject(f);
      const wrongKey = readerStore(r2, f, { CLOUD_KEK_CURRENT: newKey() });
      expect(await asyncCodeOf(() => wrongKey.get(exported.r2Key))).toBe(
        "KMS_UNAVAILABLE",
      );
      const noKey = readerStore(r2, f, {});
      expect(await asyncCodeOf(() => noKey.get(exported.r2Key))).toBe(
        "KMS_UNAVAILABLE",
      );
      const tamperedR2 = fakeR2();
      const stored = sealedName(f, exported.r2Key);
      const raw = r2.objects.get(stored)!.slice();
      raw[raw.length - 1] = raw[raw.length - 1]! ^ 1;
      tamperedR2.objects.set(stored, raw);
      const tampered = readerStore(tamperedR2, f, { CLOUD_KEK_CURRENT: kek });
      expect(await asyncCodeOf(() => tampered.get(exported.r2Key))).toBe(
        "UNAVAILABLE",
      );
      const renamedR2 = fakeR2();
      const renamed = `renamed/${exported.r2Key}`;
      renamedR2.objects.set(sealedName(f, renamed), r2.objects.get(stored)!);
      const renamedReader = readerStore(renamedR2, f, {
        CLOUD_KEK_CURRENT: kek,
      });
      expect(await asyncCodeOf(() => renamedReader.get(renamed))).toBe(
        "UNAVAILABLE",
      );
      const unboundR2 = fakeR2();
      const unbound = portableObjectStore(
        { FORGE_V3_PORTABLE_R2: unboundR2, CLOUD_KEK_CURRENT: kek },
        {},
      )!;
      expect(
        await asyncCodeOf(() => unbound.put("name", new Uint8Array([1]))),
      ).toBe("KMS_UNAVAILABLE");
      expect(unboundR2.objects.size).toBe(0);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "an earlier plaintext object still reads and a keyed export adds a sealed one without changing it",
  async () => {
    const canary = `legacy-canary-${randomBytes(6).toString("hex")}`;
    const r2 = fakeR2();
    const f = await populatedR2(r2, canary);
    try {
      const plaintext = await exportedObject(f);
      const raw = r2.objects.get(plaintext.r2Key)!;
      expect(Buffer.from(raw.subarray(0, 8)).toString()).not.toBe("FORGER2E");
      expect(Buffer.from(raw).includes(canary)).toBe(true);
      const kek = newKey();
      const keyedReader = readerStore(r2, f, { CLOUD_KEK_CURRENT: kek });
      const legacyBytes = await keyedReader.get(plaintext.r2Key);
      expect(legacyBytes).not.toBeNull();
      expect(
        readPortableObject(f.seal(), plaintext.r2Key, legacyBytes!).pin,
      ).toBe(plaintext.pin);

      f.env.CLOUD_KEK_CURRENT = kek;
      f.restart();
      const keyed = await exportedObject(f);
      expect(keyed.r2Key).toBe(plaintext.r2Key);
      expect(keyed.pin).toBe(plaintext.pin);
      expect(r2.objects.get(plaintext.r2Key)).toEqual(raw);
      const stored = sealedName(f, plaintext.r2Key);
      const sealedRaw = r2.objects.get(stored)!;
      expect(Buffer.from(sealedRaw.subarray(0, 8)).toString()).toBe("FORGER2E");
      expect(Buffer.from(sealedRaw).includes(canary)).toBe(false);
      r2.objects.set(stored, sealedRaw.slice(0, -1));
      expect((await exportedObject(f)).r2Key).toBe(plaintext.r2Key);
      const readBack = await keyedReader.get(plaintext.r2Key);
      expect(readPortableObject(f.seal(), plaintext.r2Key, readBack!).pin).toBe(
        plaintext.pin,
      );
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "R2 restore without dependency edits keeps reader version 2",
  async () => {
    const r2 = fakeR2();
    const source = await populatedR2(r2, "Ordinary issue");
    using _source = source.db;
    const { pin, r2Key } = await exportedObject(source);
    const target = guardFixture(r2Env(r2), {
      key: String(source.env.V3_SEAL_KEY),
      id: source.seal().scope,
    });
    using _target = target.db;
    expect(
      await target.send("restore", {
        format: "forge-cloud-portable-r2/1",
        pin,
        r2Key,
      }),
    ).toMatchObject({ status: 200 });
    expect(checkStoredFormat(target.storage)).toEqual({
      ok: true,
      requiredVersion: 2,
    });
  },
  timeout,
);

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
    const originalExec = target.storage.sql.exec.bind(target.storage.sql);
    const stamps: unknown[] = [];
    target.storage.sql.exec = (statement, ...bindings) => {
      if (statement.startsWith("INSERT INTO domain_cloud_pragma"))
        stamps.push(bindings[1]);
      return originalExec(statement, ...bindings);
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

test(
  "R2 rejects damaged, reordered, missing, extra, truncated and wrongly sealed pages before writes",
  async () => {
    const source = await populated();
    using _source = source.db;
    const { manifest, pages, pin } = (await exportOver(source)).body.value!;
    const encode = (items: typeof pages) =>
      encodePortable(manifest, items, pin);
    const first = pages[0]!;
    const valid = encode(pages);
    const r2 = fakeR2();
    const r2Key = objectKeyOf(source.seal(), manifest.format, valid);
    r2.objects.set(r2Key, valid);
    const control = guardFixture(r2Env(r2), {
      key: String(source.env.V3_SEAL_KEY),
      id: source.seal().scope,
    });
    using _control = control.db;
    expect(
      await control.send("restore", {
        format: "forge-cloud-portable-r2/1",
        pin,
        r2Key,
      }),
    ).toMatchObject({ status: 200 });
    for (const bytes of [
      encode([{ ...first, body: first.body + "!" }, ...pages.slice(1)]),
      encode([pages[1]!, first, ...pages.slice(2)]),
      encode(pages.slice(1)),
      encode([...pages, first]),
      valid.subarray(0, -1),
      valid,
    ]) {
      const r2 = fakeR2();
      const target = guardFixture(r2Env(r2), {
        key: bytes === valid ? newKey() : String(source.env.V3_SEAL_KEY),
        id: source.seal().scope,
      });
      using _target = target.db;
      const r2Key = objectKeyOf(source.seal(), manifest.format, bytes);
      r2.objects.set(r2Key, bytes);
      const effects = target.observeEffects();
      expect(
        await target.send("restore", {
          format: "forge-cloud-portable-r2/1",
          pin,
          r2Key,
        }),
      ).toMatchObject({
        status: 400,
        body: { error: { code: "RESTORE_INVALID_ROW" } },
      });
      expect(effects()).toEqual({
        sqlWriteAttempts: 0,
        alarmWrites: 0,
        sqlAndKvIntact: true,
      });
    }
  },
  timeout,
);
