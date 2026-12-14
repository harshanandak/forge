import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Project } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { COLLECTIONS } from "../../cloud/src/v3-store.ts";
import { exportV3 } from "../../cloud/src/v3-export.ts";
import {
  buildPortable6,
  envelopeDigestOf,
  type Portable6,
  tombstoneDigestOf,
  verifyPortable6,
} from "../../cloud/src/v3-portable.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
import { guardFixture, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-12-15T02:00:00.000Z");
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const identity = "3f1c2b9e-8d4a-4c6b-9e1f-0a2b3c4d5e6f";
const actor = { kind: "agent", id: "fixture" };
const holder = { actor, session: { id: "fixture" } };
const owner = {
  "X-Forge-Owner": "laptop",
  "X-Forge-Owner-Expires": String(time + 7_200_000),
};
const calls = [
  {
    op: "issue.create",
    requestId: "create",
    input: { title: "Before", body: "Details" },
    context: { actor },
  },
  {
    op: "issue.claim",
    requestId: "claim",
    input: { id: "forge-1", ttlSeconds: 60 },
    context: holder,
  },
];
const show = {
  op: "issue.show",
  requestId: "show",
  input: { id: "forge-1" },
  context: { actor },
};

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error.code;
    throw error;
  }
  return undefined;
}
type Page = { id: string; body: string };

async function populated() {
  const f = guardFixture(env);
  expect((await f.send(probe, {})).status).toBe(200);
  for (const call of calls)
    expect((await f.send(`${probe}/command`, call, owner)).status).toBe(200);
  for (let i = 0; i < 8; i++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    if (!(reply.body as { value: { more: boolean } }).value.more) break;
  }
  return f;
}

function exported6(f: Fixture) {
  const { manifest, pin, pages } = exportV3(
    writableStore(f.storage),
    f.seal(),
    String(f.context.id),
    Project.admitLeaseRequest,
    undefined,
    undefined,
    undefined,
    identity,
  );
  return { manifest: manifest as Portable6, pin, pages: pages as Page[] };
}

async function restore(
  target: Fixture,
  manifest: unknown,
  pin: string,
  pages: readonly Page[],
) {
  const replies = [];
  for (const [page, member] of pages.entries()) {
    const reply = await target.send(
      "restore",
      { page, ...member, ...(page === 0 ? { manifest } : {}) },
      page === 0 ? { "X-Forge-Manifest-Digest": pin } : {},
    );
    replies.push(reply);
    if (reply.status !== 200) break;
  }
  return replies;
}

function reDigested(manifest: Portable6, change: Partial<Portable6>) {
  const { envelopeDigest: _drop, ...rest } = { ...manifest, ...change };
  const envelopeDigest = envelopeDigestOf(rest);
  return { manifest: { ...rest, envelopeDigest }, pin: envelopeDigest };
}

test(
  "forge-portable/6 export restores on a host with a different seal key and matches show",
  async () => {
    const source = await populated();
    using _source = source.db;
    const { manifest, pin, pages } = exported6(source);
    expect(manifest.format).toBe("forge-portable/6");
    expect(manifest.projectIdentity).toBe(identity);
    expect(manifest.securityTier).toBe("hosted-mcp");
    expect(manifest.cryptoHeader).toBeNull();
    expect("source" in manifest || "mac" in manifest).toBe(false);
    expect(pin).toBe(manifest.envelopeDigest);
    const target = guardFixture(env);
    using _target = target.db;
    expect(target.env.V3_SEAL_KEY).not.toBe(source.env.V3_SEAL_KEY);
    const replies = await restore(target, manifest, pin, pages);
    expect(replies.at(-1)).toMatchObject({
      status: 200,
      body: { ok: true, value: { page: pages.length - 1, verified: true } },
    });
    setSystemTime(time + 120_000);
    const typed = (f: Fixture) => f.send(`${probe}/command`, show, owner);
    expect(await typed(target)).toEqual(await typed(source));
  },
  timeout,
);

test(
  "forge-portable/6 restore strips an optional hostSeal from the digest",
  async () => {
    const source = await populated();
    using _source = source.db;
    const { manifest, pin, pages } = exported6(source);
    const sealed = {
      ...manifest,
      hostSeal: `${"a".repeat(16)}.${"b".repeat(64)}`,
    };
    expect(envelopeDigestOf(sealed)).toBe(pin);
    const target = guardFixture(env);
    using _target = target.db;
    const replies = await restore(target, sealed, pin, pages);
    expect(replies.at(-1)?.status).toBe(200);
  },
  timeout,
);

test.each([
  ["head", (m: Portable6) => ({ head: m.head + 1 })],
  [
    "eventWatermark",
    (m: Portable6) => ({ eventWatermark: m.eventWatermark + 1 }),
  ],
  ["publicDigest", () => ({ publicDigest: digestBytes("other") })],
  ["tombstoneDigest", () => ({ tombstoneDigest: digestBytes("dropped") })],
] as const)(
  "forge-portable/6 restore refuses a re-digested manifest whose %s lies about the pages",
  async (_field, change) => {
    const source = await populated();
    using _source = source.db;
    const { manifest, pages } = exported6(source);
    const forged = reDigested(manifest, change(manifest));
    const target = guardFixture(env);
    using _target = target.db;
    const replies = await restore(target, forged.manifest, forged.pin, pages);
    expect(replies.at(-1)).toMatchObject({
      status: 400,
      body: { ok: false, error: { code: "RESTORE_INVALID_ROW" } },
    });
  },
  timeout,
);

test(
  "forge-portable/6 refuses a manifest that omits a page or whose pin is not the envelope digest",
  async () => {
    const source = await populated();
    using _source = source.db;
    const { manifest, pin } = exported6(source);
    expect(() => verifyPortable6(manifest, pin)).not.toThrow();
    const omitted = reDigested(manifest, {
      pages: manifest.pages.slice(0, -1),
    });
    expect(() => verifyPortable6(omitted.manifest, omitted.pin)).toThrow(
      "could not be verified",
    );
    expect(() => verifyPortable6(manifest, digestBytes("other"))).toThrow(
      "could not be verified",
    );
    const edited = { ...manifest, recordFloor: manifest.recordFloor + 1 };
    expect(() => verifyPortable6(edited, pin)).toThrow("could not be verified");
    const extra = reDigested(manifest, { source: "a" } as Partial<Portable6>);
    expect(() => verifyPortable6(extra.manifest, extra.pin)).toThrow(
      "could not be verified",
    );
  },
  timeout,
);

test(
  "forge-portable/6 refuses e2ee archives and clientAuth until signing keys exist",
  () => {
    const fields = {
      projectIdentity: identity,
      securityTier: "hosted-mcp" as const,
      head: 1,
      eventWatermark: 1,
      recordFloor: 0,
      tombstoneDigest: digestBytes("t"),
      publicDigest: digestBytes("p"),
      pages: [],
    };
    expect(
      codeOf(() => buildPortable6({ ...fields, securityTier: "e2ee" })),
    ).toBe("PORTABLE_TIER_UNSUPPORTED");
    const built = buildPortable6(fields);
    for (const forged of [
      { ...built, securityTier: "e2ee" },
      { ...built, clientAuth: { kind: "ed25519" } },
    ])
      expect(codeOf(() => verifyPortable6(forged, built.envelopeDigest))).toBe(
        "PORTABLE_TIER_UNSUPPORTED",
      );
    expect(
      codeOf(() =>
        buildPortable6({ ...fields, projectIdentity: "local-store-id" }),
      ),
    ).toBe("INPUT_INVALID");
  },
  timeout,
);

test(
  "forge-portable/6 tombstone digest is independent of map order and covers revisions",
  () => {
    const image = (order: [string, object][]) =>
      ({
        entries: Object.fromEntries(
          COLLECTIONS.map((collection) => [
            collection,
            new Map(collection === "link" ? order : []),
          ]),
        ),
      }) as unknown as Parameters<typeof tombstoneDigestOf>[0];
    const a: [string, object] = ["a", { deleted: true, revision: 2 }];
    const b: [string, object] = ["b", { deleted: true }];
    const live: [string, object] = ["c", { value: 1 }];
    expect(tombstoneDigestOf(image([a, b, live]))).toBe(
      tombstoneDigestOf(image([live, b, a])),
    );
    expect(tombstoneDigestOf(image([a, b]))).not.toBe(
      tombstoneDigestOf(image([a, ["b", { deleted: true, revision: 3 }]])),
    );
    expect(tombstoneDigestOf(image([a]))).not.toBe(
      tombstoneDigestOf(image([a, b])),
    );
  },
  timeout,
);

test(
  "forge-cloud-portable/5 export without an identity is unchanged and still MAC-signed",
  async () => {
    const source = await populated();
    using _source = source.db;
    const { manifest, pin } = exportV3(
      writableStore(source.storage),
      source.seal(),
      String(source.context.id),
      Project.admitLeaseRequest,
    );
    expect(manifest).toMatchObject({ format: "forge-cloud-portable/5" });
    expect(Object.keys(manifest).sort()).toEqual([
      "eventWatermark",
      "format",
      "head",
      "mac",
      "pages",
      "publicDigest",
      "recordFloor",
      "source",
    ]);
    expect(pin).toBe(digestBytes(canonicalJson(manifest)));
    expect(() => verifyPortable6(manifest, pin)).toThrow(
      "could not be verified",
    );
  },
  timeout,
);
