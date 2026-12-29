import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
import {
  appendV3Frames,
  PAGE_BYTES,
  publishV3,
  type V3Image,
} from "../../cloud/src/v3-store.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  guardFixture,
  portableOf,
  portableUpload,
  probe,
  trustedManifest,
  recovered,
} from "./v3-project.fixture.ts";

const timeout = 30_000;
const time = Date.parse("2026-11-20T12:00:00.000Z");
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Json = Record<string, unknown>;
type Page = { id: string; body: string };
type Member = { id: string; bytes: number; hash: string };
type MemberList = Member[];
type Exported = {
  manifest: {
    format: string;
    head: number;
    eventWatermark: number;
    recordFloor: number;
    publicDigest: string;
    pages: readonly Member[];
    source: string;
    mac: string;
  };
  pin: string;
  pages: Page[];
};

const note = (pad = "") => ({
  operation: "fixture.note",
  time: Date.now(),
  events: pad ? [{ pad }] : [],
});
const portablePut = (revision: number, pad: string) => ({
  operation: "fixture.put",
  time: Date.now(),
  events: [{ key: "r1", revision, value: { pad } }],
  changes: [{ key: "r1", value: { revision, value: { pad } } }],
});
const append = (f: Fixture, frames: readonly unknown[]) =>
  f.send(`${probe}/commits`, { frames: [...frames] });
const appendPortable = (f: Fixture, image: V3Image, frame: unknown) => {
  const result = appendV3Frames(
    writableStore(f.storage),
    f.seal(),
    [frame],
    () => image,
  );
  publishV3(image);
  return result;
};
const rows = (f: Fixture) =>
  f.db
    .query<{ sequence: number; body: string }, []>(
      "SELECT sequence, body FROM cloud_v3_commits ORDER BY sequence",
    )
    .all();
const pages = (f: Fixture) =>
  f.db.query<Page, []>("SELECT id, body FROM cloud_v3_pages ORDER BY id").all();
const transcriptPages = (f: Fixture) =>
  pages(f)
    .filter(({ id }) => id.startsWith("transcript:"))
    .sort((a, b) => Number(a.id.split(":")[1]) - Number(b.id.split(":")[1]));
const active = (f: Fixture) => ({
  root: f.db
    .query<{ body: string; seal: string }, []>(
      "SELECT body, seal FROM cloud_v3_root WHERE id=1",
    )
    .get()!,
  pages: pages(f),
  commits: rows(f),
});

async function provision(f: Fixture) {
  expect((await f.send(probe, {})).status).toBe(200);
}

async function drain(f: Fixture) {
  for (let i = 0; i < 24; i++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    if (!(reply.body as { value: { more: boolean } }).value.more) break;
  }
  expect(rows(f)).toEqual([]);
}

async function exportBackup(f: Fixture): Promise<Exported> {
  const response = await f.fetch(
    new Request("https://fixture.example/p/a/export", { method: "POST" }),
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as { ok: boolean; value: Exported };
  expect(body.ok).toBe(true);
  expect(body.value.manifest.format).toBe("forge-cloud-portable/5");
  expect(body.value.pin).toBe(digestBytes(canonicalJson(body.value.manifest)));
  return body.value;
}

async function uploadOne(
  target: Fixture,
  exported: Pick<Exported, "manifest" | "pin">,
  page: number,
  member: Page,
) {
  return await target.send(
    "restore",
    {
      page,
      id: member.id,
      body: member.body,
      ...(page === 0 ? { manifest: exported.manifest } : {}),
    },
    page === 0 ? { "X-Forge-Manifest-Digest": exported.pin } : {},
  );
}

async function upload(
  target: Fixture,
  exported: Pick<Exported, "manifest" | "pin">,
  uploaded: readonly Page[],
) {
  const replies = [];
  for (const [page, member] of uploaded.entries())
    replies.push(await uploadOne(target, exported, page, member));
  return replies;
}

const restoreRows = (f: Fixture) =>
  f.db
    .query<
      {
        id: string;
        body: string;
        request: string;
        manifest: string | null;
        pin: string | null;
        verified: number;
      },
      []
    >(
      "SELECT id, body, request, manifest, pin, verified FROM cloud_v3_restore ORDER BY id",
    )
    .all();

async function largeSource(size: number, padding: number) {
  const f = guardFixture(env);
  await provision(f);
  let image = recovered(writableStore(f.storage), f.seal());
  for (let i = 0; i < size; i++) {
    expect(
      appendPortable(f, image, portablePut(i + 1, "x".repeat(padding))),
    ).toEqual({
      head: i + 1,
    });
    if ((i + 1) % 5 === 0 && i + 1 < size) {
      await drain(f);
      image = recovered(writableStore(f.storage), f.seal());
    }
  }
  await drain(f);
  return f;
}

test(
  "v3 paged transcript checkpoints cold-restarts exports and restores beyond three pages",
  async () => {
    const source = await largeSource(5, 90_000);
    using _source = source.db;
    const stored = transcriptPages(source);
    expect(stored.length).toBeGreaterThanOrEqual(4);
    expect(
      stored.reduce((total, { body }) => total + Buffer.byteLength(body), 0),
    ).toBeGreaterThan(3 * PAGE_BYTES);
    for (const { body } of stored)
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(PAGE_BYTES);
    source.restart();
    expect((await source.send(probe)).status).toBe(200);
    const exported = await exportBackup(source);
    expect(exported.pages.map(({ id }) => id)).toEqual(
      pages(source).map(({ id }) => id),
    );
    expect(exported.manifest.pages.map(({ id }) => id)).toEqual(
      exported.pages.map(({ id }) => id),
    );
    const target = guardFixture(env, {
      key: source.env.V3_SEAL_KEY as string,
    });
    using _target = target.db;
    const replies = await upload(target, exported, exported.pages);
    for (const [page, reply] of replies.entries())
      expect(reply).toMatchObject({
        status: 200,
        body: {
          ok: true,
          value: { page, verified: page === exported.pages.length - 1 },
        },
      });
    target.restart();
    expect(await target.send("status")).toMatchObject({
      status: 200,
      body: { value: { initialized: true, stopped: true } },
    });
  },
  timeout,
);

test(
  "v3 checkpoint page writes stay constant after transcript pages seal",
  async () => {
    const f = await largeSource(8, 100_000);
    using _f = f.db;
    expect(transcriptPages(f).length).toBeGreaterThanOrEqual(4);
    const measure = async () => {
      expect((await append(f, [note()])).status).toBe(200);
      const effects = f.observeEffects();
      expect((await f.send(`${probe}/checkpoint`, {})).status).toBe(200);
      return effects().sqlWriteAttempts;
    };
    const first = await measure();
    for (let i = 0; i < 3; i++) await drain(f);
    const later = await measure();
    expect(first).toBeLessThanOrEqual(20);
    expect(later).toBe(first);
    expect(later).toBeLessThanOrEqual(20);
  },
  timeout,
);

test(
  "v3 checkpoint never rewrites a sealed transcript page",
  async () => {
    const f = await largeSource(5, 90_000);
    using _f = f.db;
    const sealed = transcriptPages(f)[0]!;
    expect(sealed.id).toBe("transcript:0");
    expect((await append(f, [note()])).status).toBe(200);
    await drain(f);
    expect(transcriptPages(f)[0]).toEqual(sealed);
    expect((await append(f, [note()])).status).toBe(200);
    await drain(f);
    expect(transcriptPages(f)[0]).toEqual(sealed);
  },
  timeout,
);

test(
  "v3 status reports an incomplete multi-page restore stage",
  async () => {
    const source = await largeSource(5, 90_000);
    using _source = source.db;
    const exported = await exportBackup(source);
    expect(exported.pages.length).toBeGreaterThan(4);
    const target = guardFixture(env, {
      key: source.env.V3_SEAL_KEY as string,
    });
    using _target = target.db;
    const replies = await upload(target, exported, exported.pages.slice(0, 4));
    for (const [page, reply] of replies.entries())
      expect(reply).toMatchObject({
        status: 200,
        body: { ok: true, value: { page, verified: false } },
      });
    expect(await target.send("status")).toEqual({
      status: 200,
      body: {
        ok: true,
        value: {
          initialized: false,
          selected: true,
          restore: { staged: 4, next: 4, pin: exported.pin },
          organization: { state: "unavailable" },
        },
      },
    });
  },
  timeout,
);

test(
  "v3 portable/5 restore refuses a skipped transcript page without changing the stage",
  async () => {
    const source = await largeSource(5, 90_000);
    using _source = source.db;
    const exported = await exportBackup(source);
    expect(exported.pages.length).toBeGreaterThan(4);
    const target = guardFixture(env, {
      key: source.env.V3_SEAL_KEY as string,
    });
    using _target = target.db;
    for (const page of [0, 1, 2])
      expect(
        await uploadOne(target, exported, page, exported.pages[page]!),
      ).toMatchObject({ status: 200 });
    const before = restoreRows(target);
    expect(before.map(({ id }) => id)).toEqual([
      "directory:0",
      "snapshot:0",
      "transcript:0",
    ]);
    const skipped = await uploadOne(target, exported, 4, exported.pages[4]!);
    expect(skipped).toMatchObject({
      status: 400,
      body: { ok: false, error: { code: "RESTORE_INVALID_ROW" } },
    });
    expect(restoreRows(target)).toEqual(before);
    expect(
      await uploadOne(target, exported, 3, exported.pages[3]!),
    ).toMatchObject({
      status: 200,
      body: { ok: true, value: { page: 3, verified: false } },
    });
  },
  timeout,
);

test(
  "v3 portable/5 export restore and status order twelve transcript pages numerically",
  async () => {
    const source = await largeSource(13, 70_000);
    using _source = source.db;
    const exported = await exportBackup(source);
    const transcripts = exported.pages.filter(({ id }) =>
      id.startsWith("transcript:"),
    );
    expect(transcripts.length).toBeGreaterThanOrEqual(12);
    expect(transcripts.some(({ id }) => id === "transcript:10")).toBe(true);
    const ordered = [
      "directory:0",
      "snapshot:0",
      ...transcripts.map((_page, index) => `transcript:${index}`),
    ];
    expect(exported.pages.map(({ id }) => id)).toEqual(ordered);
    expect(exported.manifest.pages.map(({ id }) => id)).toEqual(ordered);
    expect(portableOf(source).pages.map(({ id }) => id)).toEqual(ordered);
    const target = guardFixture(env, {
      key: source.env.V3_SEAL_KEY as string,
    });
    using _target = target.db;
    const replies = await upload(target, exported, exported.pages);
    for (const [page, reply] of replies.entries())
      expect(reply).toMatchObject({
        status: 200,
        body: {
          ok: true,
          value: { page, verified: page === exported.pages.length - 1 },
        },
      });
    target.restart();
    expect(await target.send("status")).toMatchObject({
      status: 200,
      body: { value: { initialized: true, stopped: true } },
    });
  },
  timeout,
);

test(
  "v3 restore still accepts a portable/4 backup",
  async () => {
    const source = guardFixture(env);
    using _source = source.db;
    await provision(source);
    const image = recovered(writableStore(source.storage), source.seal());
    expect(
      appendPortable(source, image, portablePut(1, "portable four")),
    ).toEqual({
      head: 1,
    });
    await drain(source);
    const target = guardFixture(env, {
      key: source.env.V3_SEAL_KEY as string,
    });
    using _target = target.db;
    const upload4 = portableUpload(target, portableOf(source));
    const replies = [];
    for (const page of [0, 1, 2]) replies.push(await upload4(page));
    expect(replies.at(-1)).toMatchObject({
      status: 200,
      body: { ok: true, value: { page: 2, verified: true } },
    });
  },
  timeout,
);

function resigned(
  target: Fixture,
  exported: Exported,
  members: MemberList,
  pages = exported.pages,
) {
  const { mac: _mac, ...unsigned } = exported.manifest;
  const manifest = trustedManifest(target.seal(), {
    ...unsigned,
    pages: members,
  });
  return {
    exported: {
      manifest,
      pin: digestBytes(canonicalJson(manifest)),
      pages,
    },
    manifest,
  };
}

async function expectManifestRefusal(
  source: Fixture,
  exported: Exported,
  exercise: number,
  edit: (members: MemberList, pages: Page[]) => [MemberList, Page[]],
) {
  const target = guardFixture(env, {
    key: source.env.V3_SEAL_KEY as string,
  });
  using _target = target.db;
  const [members, mutated] = edit(
    structuredClone(exported.manifest.pages) as MemberList,
    structuredClone(exported.pages),
  );
  const bundle = resigned(target, exported, members, mutated).exported;
  const replies = await upload(target, bundle, mutated);
  for (const reply of replies.slice(0, exercise))
    expect(reply).toMatchObject({ status: 200 });
  const reply = replies[exercise]!;
  expect(reply.status).toBe(400);
  expect(reply.body).toMatchObject({
    ok: false,
    error: { code: "RESTORE_INVALID_ROW" },
  });
}

test(
  "v3 portable/5 restore drops the stage when the transcript exceeds the target budget",
  async () => {
    const oversizedSource = await largeSource(2, 90_000);
    using _oversizedSource = oversizedSource.db;
    const fittingSource = await largeSource(1, 1_000);
    using _fittingSource = fittingSource.db;
    const target = guardFixture(
      { ...env, FORGE_CLOUD_V3_TRANSCRIPT_PAGES: "1" },
      {},
    );
    using _target = target.db;
    const oversized = portableOf(oversizedSource);
    expect(
      oversized.pages.filter(({ id }) => id.startsWith("transcript:")),
    ).toHaveLength(2);
    const uploadOversized = portableUpload(
      target,
      oversized,
      "forge-cloud-portable/5",
    );
    for (const page of [0, 1, 2])
      expect(await uploadOversized(page)).toMatchObject({ status: 200 });
    expect(await uploadOversized(3)).toMatchObject({
      status: 503,
      body: {
        ok: false,
        error: {
          code: "STORAGE_LIMIT_EXCEEDED",
          message: "The restored history is too large to activate",
        },
      },
    });
    expect(
      target.db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_schema WHERE name='cloud_v3_restore'",
        )
        .all(),
    ).toEqual([]);
    const uploadFitting = portableUpload(
      target,
      portableOf(fittingSource),
      "forge-cloud-portable/5",
    );
    for (const page of [0, 1])
      expect(await uploadFitting(page)).toMatchObject({ status: 200 });
    expect(await uploadFitting(2)).toMatchObject({
      status: 200,
      body: { ok: true, value: { page: 2, verified: true } },
    });
  },
  timeout,
);

test(
  "v3 restore validates a manifest digest supplied after the first page",
  async () => {
    const source = await largeSource(1, 1_000);
    using _source = source.db;
    const exported = await exportBackup(source);
    const target = guardFixture(env, {
      key: source.env.V3_SEAL_KEY as string,
    });
    using _target = target.db;
    expect(
      await uploadOne(target, exported, 0, exported.pages[0]!),
    ).toMatchObject({ status: 200 });
    const before = restoreRows(target);
    const wrong = await target.send(
      "restore",
      { page: 1, ...exported.pages[1]! },
      { "X-Forge-Manifest-Digest": digestBytes("wrong manifest") },
    );
    expect(wrong).toMatchObject({
      status: 400,
      body: { ok: false, error: { code: "RESTORE_INVALID_ROW" } },
    });
    expect(restoreRows(target)).toEqual(before);
    const right = await target.send(
      "restore",
      { page: 1, ...exported.pages[1]! },
      { "X-Forge-Manifest-Digest": exported.pin },
    );
    expect(right).toMatchObject({ status: 200 });
    expect(
      await uploadOne(target, exported, 2, exported.pages[2]!),
    ).toMatchObject({
      status: 200,
      body: { ok: true, value: { page: 2, verified: true } },
    });
  },
  timeout,
);

test(
  "v3 portable/5 restore refuses a manifest without a transcript page",
  async () => {
    const source = await largeSource(2, 90_000);
    using _source = source.db;
    const exported = await exportBackup(source);
    await expectManifestRefusal(source, exported, 0, (members, mutated) => [
      members.filter(({ id }) => !id.startsWith("transcript:")),
      mutated.filter(({ id }) => !id.startsWith("transcript:")),
    ]);
  },
  timeout,
);

test(
  "v3 restore status refuses tampered verified flags on a multi-page stage",
  async () => {
    const source = await largeSource(5, 90_000);
    using _source = source.db;
    const exported = await exportBackup(source);
    const last = exported.pages.at(-1)!.id;
    for (const [id, verified] of [
      ["transcript:0", 1],
      [last, 0],
    ] as const) {
      const target = guardFixture(env, {
        key: source.env.V3_SEAL_KEY as string,
      });
      using _target = target.db;
      const replies = await upload(target, exported, exported.pages);
      expect(replies.at(-1)).toMatchObject({ status: 200 });
      expect(await target.send("status")).toMatchObject({ status: 200 });
      target.db.run("UPDATE cloud_v3_restore SET verified=? WHERE id=?", [
        verified,
        id,
      ]);
      target.restart();
      expect(await target.send("status")).toMatchObject({
        status: 503,
        body: { ok: false, error: { code: "UNAVAILABLE" } },
      });
    }
  },
  timeout,
);

test(
  "v3 portable/5 restore refuses a missing middle transcript page",
  async () => {
    const source = await largeSource(5, 90_000);
    using _source = source.db;
    const exported = await exportBackup(source);
    await expectManifestRefusal(source, exported, 0, (members, mutated) => {
      const missing = members.findIndex(({ id }) => id === "transcript:1");
      members.splice(missing, 1);
      return [members, mutated];
    });
  },
  timeout,
);

test(
  "v3 portable/5 restore refuses reordered transcript pages",
  async () => {
    const source = await largeSource(5, 90_000);
    using _source = source.db;
    const exported = await exportBackup(source);
    await expectManifestRefusal(source, exported, 0, (members, mutated) => {
      const first = members.findIndex(({ id }) => id === "transcript:0");
      const second = members.findIndex(({ id }) => id === "transcript:1");
      [members[first], members[second]] = [members[second]!, members[first]!];
      return [members, mutated];
    });
  },
  timeout,
);

test(
  "v3 portable/5 restore refuses a transcript page whose hash does not match",
  async () => {
    const source = await largeSource(5, 90_000);
    using _source = source.db;
    const exported = await exportBackup(source);
    await expectManifestRefusal(source, exported, 3, (members, mutated) => {
      const member = members.find(({ id }) => id === "transcript:1")!;
      member.hash = digestBytes("other");
      return [members, mutated];
    });
  },
  timeout,
);

test(
  "v3 portable/5 restore refuses a transcript span gap",
  async () => {
    const source = await largeSource(5, 90_000);
    using _source = source.db;
    const exported = await exportBackup(source);
    await expectManifestRefusal(
      source,
      exported,
      exported.pages.length - 1,
      (members, mutated) => {
        const page = mutated.find(({ id }) => id === "transcript:1")!;
        const frames = JSON.parse(page.body) as Json[];
        frames[0]!.sequence = Number(frames[0]!.sequence) + 1;
        page.body = canonicalJson(frames);
        const member = members.find(({ id }) => id === page.id)!;
        member.bytes = Buffer.byteLength(page.body);
        member.hash = digestBytes(page.body);
        return [members, mutated];
      },
    );
  },
  timeout,
);

test(
  "v3 checkpoint failure between staging and publication preserves the prior state",
  async () => {
    const f = guardFixture(env);
    using _f = f.db;
    await provision(f);
    expect((await append(f, [note("before")])).status).toBe(200);
    const before = active(f);
    let calls = 0;
    const sync = f.storage.sync?.bind(f.storage);
    Object.assign(f.storage, {
      sync: async () => {
        calls++;
        await sync?.();
        throw new Error("injected staging failure");
      },
    });
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(calls).toBe(1);
    expect(reply.status).toBe(500);
    expect(active(f)).toEqual(before);
  },
  timeout,
);
