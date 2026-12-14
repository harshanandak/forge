import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { digestBytes, digestValue } from "../../src/core/config/pointer.ts";
import {
  encodePortable,
  objectKeyOf,
  readPortableObject,
} from "../../cloud/src/v3-restore.ts";
import { sealOf } from "../../cloud/src/v3-seal.ts";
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
