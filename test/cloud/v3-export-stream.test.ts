import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Project } from "../../cloud/src/project.ts";
import { createV3Host, type V3Call } from "../../cloud/src/serve-bridge.ts";
import {
  archivedCheck,
  digestProjection,
  inventory,
  pack,
  roster,
} from "../../cloud/src/v3-checkpoint.ts";
import { exportV3 } from "../../cloud/src/v3-export.ts";
import {
  EXPORT_STREAM_CONTENT_TYPE,
  EXPORT_STREAM_FORMAT,
  createExportNdjsonStream,
  exportV3SinglePage,
} from "../../cloud/src/v3-export-stream.ts";
import { restoreV3Page } from "../../cloud/src/v3-restore.ts";
import { sealOf, signRoot } from "../../cloud/src/v3-seal.ts";
import {
  appendV3Frames,
  archive,
  bucketOf,
  COLLECTIONS,
  COMMIT_FORMAT,
  PAGE_BYTES,
  PAGES,
  publishV3,
  recoverPortableTranscript,
  recoverV3,
  TRANSCRIPT_PAGES,
  transcriptDigestOf,
  type Frame,
  type V3Image,
} from "../../cloud/src/v3-store.ts";
import { verifyRestoreV3 } from "../../cloud/src/v3-verify-restore.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
} from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { ProjectStore } from "../../src/serve/project-store.ts";
import { Registry } from "../../src/serve/registry.ts";
import { createServeServer } from "../../src/serve/server.ts";
import { makeDatabase, type TestDatabase } from "../serve/support.ts";

const MiB = 1024 * 1024;
const SOURCE_SEAL = "A".repeat(43);
const TARGET_SEAL = "B".repeat(43);
const BASE_TIME = 1_700_000_000_000;
const PROJECT = "proj";

const refuseAdmit: typeof Project.admitLeaseRequest = () => {
  throw new Error("unexpected lease frame in stream seed");
};

const paddedValue = (index: number, bytes: number) =>
  `${String(index).padStart(6, "0")}-${"x".repeat(Math.max(0, bytes - 7))}`;

const sealFor = (secret: string, scope = PROJECT) =>
  sealOf({ V3_SEAL_KEY: secret }, { toString: () => scope });

const adminCall = (
  db: SqlDatabase,
  seal: string,
  route: string,
  method: string,
  body = "",
  search = "",
  accept?: string,
): V3Call => ({
  project: PROJECT,
  route,
  state: false,
  body,
  db,
  seal,
  auth: { kind: "admin" },
  now: BASE_TIME,
  method,
  search,
  presented: undefined,
  ...(accept === undefined ? {} : { accept }),
});

async function drainCheckpoints(
  host: ReturnType<typeof createV3Host>,
  db: SqlDatabase,
  seal: string,
) {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const reply = await host.handler(
      adminCall(db, seal, "test-v3/checkpoint", "POST", "{}"),
    );
    expect(reply.status).toBe(200);
    if ((reply.body as { value: { more: unknown } }).value.more !== true)
      return;
  }
  throw new Error("checkpoint did not finish");
}

function spreadKeys(count: number, buckets: number) {
  const keys: string[] = [];
  const counts = new Array<number>(buckets).fill(0);
  const perBucket = Math.ceil(count / buckets);
  for (let index = 1; keys.length < count; index += 1) {
    const key = `r${index}`;
    const ordinal = bucketOf("record", key, buckets);
    if (counts[ordinal]! >= perBucket) continue;
    counts[ordinal]! += 1;
    keys.push(key);
  }
  return keys;
}

function packTranscriptFrames(frames: readonly object[]) {
  const bodies: string[] = [];
  let current: unknown[] = [];
  let currentBytes = 2;
  let count = 0;
  for (const raw of frames) {
    count += 1;
    const archived = archive(
      canonicalJson({
        ...raw,
        format: COMMIT_FORMAT,
        sequence: count,
      }),
    );
    const pieceBytes = Buffer.byteLength(canonicalJson(archived));
    const addedBytes = current.length === 0 ? pieceBytes : pieceBytes + 1;
    if (current.length > 0 && currentBytes + addedBytes > PAGE_BYTES) {
      bodies.push(canonicalJson(current));
      current = [];
      currentBytes = 2 + pieceBytes;
    } else {
      currentBytes += addedBytes;
    }
    current.push(archived);
  }
  if (current.length > 0) bodies.push(canonicalJson(current));
  return { bodies, count };
}

function cacheValuesInTranscriptOrder(image: V3Image) {
  image.valueCacheMaxBytes = Infinity;
  const stored = COLLECTIONS.flatMap((collection) =>
    [...image.entries[collection]].flatMap(([key, slot]) =>
      "sequence" in slot && slot.sequence !== undefined
        ? [{ collection, key, sequence: slot.sequence }]
        : [],
    ),
  ).sort((a, b) => a.sequence - b.sequence);
  for (const { collection, key } of stored) image.load(collection, key);
}

async function seedSmallProject(
  host: ReturnType<typeof createV3Host>,
  db: SqlDatabase,
  sealSecret: string,
) {
  const seal = sealFor(sealSecret);
  expect(
    (await host.handler(adminCall(db, sealSecret, "test-v3", "POST", "{}")))
      .status,
  ).toBe(200);
  let image = recoverV3(
    db,
    seal,
    archivedCheck(db, {
      admit: Project.admitLeaseRequest,
      failure: () => new Error("archived check failed"),
    }),
  );
  const frames: Frame[] = Array.from({ length: 12 }, (_value, index) => ({
    operation: "fixture.put",
    time: BASE_TIME + index,
    events: [
      {
        key: `r${index + 1}`,
        revision: 1,
        value: paddedValue(index + 1, 8000),
      },
    ],
    changes: [
      {
        key: `r${index + 1}`,
        value: { revision: 1, value: paddedValue(index + 1, 8000) },
      },
    ],
  }));
  appendV3Frames(db, seal, frames, () => image);
  publishV3(image);
  await drainCheckpoints(host, db, sealSecret);
  image = recoverV3(
    db,
    seal,
    archivedCheck(db, {
      admit: Project.admitLeaseRequest,
      failure: () => new Error("archived check failed"),
    }),
  );
  return { seal, image };
}

async function seedLargeCheckpoint(
  host: ReturnType<typeof createV3Host>,
  db: SqlDatabase,
  sealSecret: string,
  buckets: number,
  recordCount: number,
  valueBytes: number,
) {
  const seal = sealFor(sealSecret);
  expect(
    (await host.handler(adminCall(db, sealSecret, "test-v3", "POST", "{}")))
      .status,
  ).toBe(200);
  const genesisRow = db.get("SELECT body FROM cloud_v3_root WHERE id=1") as {
    body: string;
  };
  const genesis = JSON.parse(genesisRow.body) as Record<string, unknown>;
  const keys = spreadKeys(recordCount, buckets);
  const frames = keys.map((key, index) => {
    const value = paddedValue(index + 1, valueBytes);
    return {
      operation: "fixture.put",
      time: BASE_TIME + index,
      events: [{ key, revision: 1, value }],
      changes: [{ key, value: { revision: 1, value } }],
    };
  });
  const { bodies, count } = packTranscriptFrames(frames);
  const image = recoverPortableTranscript(db, bodies, refuseAdmit);
  expect(image.head).toBe(count);
  cacheValuesInTranscriptOrder(image);
  const items = inventory(image, new Map());
  const packed = pack(items, buckets);
  const allPages = new Map(packed);
  for (const [ordinal, body] of bodies.entries())
    allPages.set(`transcript:${ordinal}`, body);
  const projection = roster(
    allPages,
    items,
    image.head,
    undefined,
    TRANSCRIPT_PAGES,
  );
  const rootBody = canonicalJson({
    ...genesis,
    ...projection,
    generation: 1,
    parentDigest: digestBytes(genesisRow.body),
    coveredHead: image.head,
    eventWatermark: image.eventWatermark,
    transcriptDigest: transcriptDigestOf(bodies),
    publicDigest: digestProjection(items),
    privateDigest: digestValue([]),
  });
  db.transaction(() => {
    db.run("DELETE FROM cloud_v3_commits");
    db.run("DELETE FROM cloud_v3_pages");
    for (const page of projection.pages)
      db.run("INSERT INTO cloud_v3_pages(id,body) VALUES (?,?)", [
        page.id,
        allPages.get(page.id)!,
      ]);
    db.run("UPDATE cloud_v3_root SET body=?, seal=? WHERE id=1", [
      rootBody,
      signRoot(seal, rootBody),
    ]);
  });
  return { seal, snapshotBytes: projection.bytes.snapshot };
}

interface ManifestFrame {
  readonly type: "manifest";
  readonly format: string;
  readonly pin: string;
  readonly manifest: Record<string, unknown>;
  readonly pageCount: number;
}

interface PageFrame {
  readonly type: "page";
  readonly index: number;
  readonly id: string;
  readonly body: string;
}

interface DoneFrame {
  readonly type: "done";
  readonly pin: string;
  readonly pageCount: number;
}

type StreamFrame = ManifestFrame | PageFrame | DoneFrame;

async function readNdjsonStream(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const frames: StreamFrame[] = [];
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline === -1) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.length > 0) frames.push(JSON.parse(line) as StreamFrame);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim().length > 0) frames.push(JSON.parse(buffer) as StreamFrame);
  return frames;
}

async function startServeFixture(db: TestDatabase) {
  const dir = mkdtempSync(join(tmpdir(), "forge-stream-export-"));
  const registryDb = makeDatabase();
  const registry = new Registry(registryDb);
  const adminToken = registry.init();
  const dbPath = join(dir, `${PROJECT}.sqlite`);
  registry.register(PROJECT, dbPath, BASE_TIME);
  const projectSeal = registry.sealFor(PROJECT);
  const projects = new ProjectStore(
    registry,
    dir,
    () => Promise.resolve(db),
    () => undefined,
  );
  const host = createV3Host();
  const server = createServeServer({
    registry,
    projects,
    handler: host.handler,
    tokens: host.tokens,
    sync: host.sync,
    testV3: true,
    now: () => BASE_TIME,
    closeRegistry: () => registryDb.close(),
  });
  const address = await server.listen(0);
  const baseUrl = `http://127.0.0.1:${address.port}/p/${PROJECT}`;
  return {
    adminToken,
    baseUrl,
    host,
    projectSeal,
    async close() {
      await server.close();
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("createExportNdjsonStream yields manifest, one page per pull, and done line without materializing all pages", async () => {
  const host = createV3Host();
  const db = makeDatabase();
  try {
    const { seal } = await seedSmallProject(host, db, SOURCE_SEAL);
    const expected = exportV3(db, seal, PROJECT, Project.admitLeaseRequest);
    const originalGet = db.get.bind(db);
    let bodyReads = 0;
    db.get = (sql, params) => {
      if (
        sql.includes(PAGES) &&
        !/AS bytes/i.test(sql) &&
        /\bbody\b/.test(sql) &&
        /WHERE id=\?/i.test(sql)
      )
        bodyReads += 1;
      return originalGet(sql, params);
    };

    const stream = createExportNdjsonStream(
      db,
      seal,
      PROJECT,
      Project.admitLeaseRequest,
    );
    const setupReads = bodyReads;
    expect(setupReads).toBeGreaterThan(0);

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(bodyReads - setupReads).toBe(0);
    const manifestFrame = JSON.parse(
      decoder.decode(first.value),
    ) as ManifestFrame;
    expect(manifestFrame.type).toBe("manifest");
    expect(manifestFrame.format).toBe(EXPORT_STREAM_FORMAT);
    expect(manifestFrame.pin).toBe(expected.pin);
    expect(manifestFrame.pageCount).toBe(expected.pages.length);

    const second = await reader.read();
    expect(second.done).toBe(false);
    expect(bodyReads - setupReads).toBe(1);
    const page0 = JSON.parse(decoder.decode(second.value)) as PageFrame;
    expect(page0).toEqual({
      type: "page",
      index: 0,
      id: expected.pages[0]!.id,
      body: expected.pages[0]!.body,
    });

    const pages: PageFrame[] = [page0];
    let doneFrame: DoneFrame | undefined;
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const parsed = JSON.parse(decoder.decode(next.value)) as StreamFrame;
      if (parsed.type === "page") pages.push(parsed);
      if (parsed.type === "done") doneFrame = parsed;
    }
    expect(bodyReads - setupReads).toBe(expected.pages.length);
    expect(pages.map(({ id, body }) => ({ id, body }))).toEqual(expected.pages);
    expect(doneFrame).toEqual({
      type: "done",
      pin: expected.pin,
      pageCount: expected.pages.length,
    });
  } finally {
    await host.close();
    db.close();
  }
}, 60_000);

test("createExportNdjsonStream cancels cleanly and stops pulling remaining pages", async () => {
  const host = createV3Host();
  const db = makeDatabase();
  try {
    const { seal } = await seedSmallProject(host, db, SOURCE_SEAL);
    const originalGet = db.get.bind(db);
    let bodyReads = 0;
    db.get = (sql, params) => {
      if (
        sql.includes(PAGES) &&
        /\bbody\b/.test(sql) &&
        /WHERE id=\?/i.test(sql)
      )
        bodyReads += 1;
      return originalGet(sql, params);
    };
    const stream = createExportNdjsonStream(
      db,
      seal,
      PROJECT,
      Project.admitLeaseRequest,
    );
    const setupReads = bodyReads;
    const reader = stream.getReader();
    await reader.read();
    await reader.read();
    const readsBeforeCancel = bodyReads - setupReads;
    expect(readsBeforeCancel).toBe(1);
    await reader.cancel();
    const afterCancel = await reader.read();
    expect(afterCancel.done).toBe(true);
    expect(bodyReads - setupReads).toBe(1);
  } finally {
    await host.close();
    db.close();
  }
}, 60_000);

test("createExportNdjsonStream ends without a done line if the project changes mid-stream", async () => {
  const host = createV3Host();
  const db = makeDatabase();
  try {
    const { seal, image } = await seedSmallProject(host, db, SOURCE_SEAL);
    const stream = createExportNdjsonStream(
      db,
      seal,
      PROJECT,
      Project.admitLeaseRequest,
    );
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const frames: StreamFrame[] = [];
    frames.push(
      JSON.parse(decoder.decode((await reader.read()).value)) as StreamFrame,
    );
    frames.push(
      JSON.parse(decoder.decode((await reader.read()).value)) as StreamFrame,
    );
    appendV3Frames(
      db,
      seal,
      [
        {
          operation: "fixture.put",
          time: BASE_TIME + 999,
          events: [{ key: "r999", revision: 1, value: "mutated" }],
          changes: [{ key: "r999", value: { revision: 1, value: "mutated" } }],
        },
      ],
      () => image,
    );
    const failure = await reader.read().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ error: { code: "INPUT_CONFLICT" } });
    expect(frames.some((frame) => frame.type === "done")).toBe(false);
  } finally {
    await host.close();
    db.close();
  }
}, 60_000);

test("createExportNdjsonStream ends without a done line if a page is tampered mid-stream", async () => {
  const host = createV3Host();
  const db = makeDatabase();
  try {
    const { seal } = await seedSmallProject(host, db, SOURCE_SEAL);
    const expected = exportV3(db, seal, PROJECT, Project.admitLeaseRequest);
    const stream = createExportNdjsonStream(
      db,
      seal,
      PROJECT,
      Project.admitLeaseRequest,
    );
    const reader = stream.getReader();
    await reader.read();
    await reader.read();
    const lastPage = expected.pages.at(-1)!;
    const stored = db.get(`SELECT body FROM ${PAGES} WHERE id=?`, [
      lastPage.id,
    ]) as { body: string };
    db.run(`UPDATE ${PAGES} SET body=? WHERE id=?`, [
      `${stored.body.startsWith("0") ? "1" : "0"}${stored.body.slice(1)}`,
      lastPage.id,
    ]);
    const failure = await (async () => {
      while (true) {
        const next = await reader.read();
        if (next.done) return undefined;
      }
    })().catch((error: unknown) => error);
    expect(failure).toMatchObject({ error: { code: "UNAVAILABLE" } });
  } finally {
    await host.close();
    db.close();
  }
}, 60_000);

test("exportV3SinglePage serves a verified page by index and refuses with INPUT_CONFLICT if the root pin changed", async () => {
  const host = createV3Host();
  const db = makeDatabase();
  try {
    const { seal, image } = await seedSmallProject(host, db, SOURCE_SEAL);
    const expected = exportV3(db, seal, PROJECT, Project.admitLeaseRequest);
    const second = exportV3SinglePage(
      db,
      seal,
      PROJECT,
      Project.admitLeaseRequest,
      1,
      expected.pin,
    );
    expect(second).toEqual({
      pin: expected.pin,
      index: 1,
      id: expected.pages[1]!.id,
      body: expected.pages[1]!.body,
      bytes: expected.manifest.pages[1]!.bytes,
      hash: expected.manifest.pages[1]!.hash,
      pageCount: expected.pages.length,
    });

    const stalePin = await Promise.resolve()
      .then(() =>
        exportV3SinglePage(
          db,
          seal,
          PROJECT,
          Project.admitLeaseRequest,
          1,
          `sha256:${"0".repeat(64)}`,
        ),
      )
      .catch((error: unknown) => error);
    expect(stalePin).toMatchObject({ error: { code: "INPUT_CONFLICT" } });

    appendV3Frames(
      db,
      seal,
      [
        {
          operation: "fixture.put",
          time: BASE_TIME + 50,
          events: [{ key: "r500", revision: 1, value: "after" }],
          changes: [{ key: "r500", value: { revision: 1, value: "after" } }],
        },
      ],
      () => image,
    );
    const afterCommit = await Promise.resolve()
      .then(() =>
        exportV3SinglePage(
          db,
          seal,
          PROJECT,
          Project.admitLeaseRequest,
          0,
          expected.pin,
        ),
      )
      .catch((error: unknown) => error);
    expect(afterCommit).toMatchObject({ error: { code: "INPUT_CONFLICT" } });

    await drainCheckpoints(host, db, SOURCE_SEAL);
    const afterCheckpoint = await Promise.resolve()
      .then(() =>
        exportV3SinglePage(
          db,
          seal,
          PROJECT,
          Project.admitLeaseRequest,
          0,
          expected.pin,
        ),
      )
      .catch((error: unknown) => error);
    expect(afterCheckpoint).toMatchObject({
      error: { code: "INPUT_CONFLICT" },
    });
  } finally {
    await host.close();
    db.close();
  }
}, 60_000);

test("serve POST /export with Accept application/x-ndjson streams a >4 MiB project and round-trips through restoreV3Page and verifyRestoreV3", async () => {
  const sourceDb = makeDatabase();
  const targetDb = makeDatabase();
  const serve = await startServeFixture(sourceDb);
  try {
    const seeded = await seedLargeCheckpoint(
      serve.host,
      sourceDb,
      serve.projectSeal,
      64,
      64,
      70_000,
    );
    expect(seeded.snapshotBytes).toBeGreaterThan(4 * MiB);

    const response = await fetch(`${serve.baseUrl}/export`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${serve.adminToken}`,
        accept: EXPORT_STREAM_CONTENT_TYPE,
      },
      body: "",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      EXPORT_STREAM_CONTENT_TYPE,
    );
    expect(response.body).not.toBeNull();

    const frames = await readNdjsonStream(response.body!);
    const manifestFrame = frames[0] as ManifestFrame;
    const doneFrame = frames.at(-1) as DoneFrame;
    const pageFrames = frames.slice(1, -1) as PageFrame[];
    expect(manifestFrame.type).toBe("manifest");
    expect(manifestFrame.format).toBe(EXPORT_STREAM_FORMAT);
    expect(doneFrame).toEqual({
      type: "done",
      pin: manifestFrame.pin,
      pageCount: manifestFrame.pageCount,
    });
    expect(pageFrames).toHaveLength(manifestFrame.pageCount);

    const targetSeal = sealFor(TARGET_SEAL);
    let restoredLast: { page: number; verified: boolean } | undefined;
    for (const frame of pageFrames) {
      const payload = JSON.stringify(
        frame.index === 0
          ? {
              page: frame.index,
              id: frame.id,
              body: frame.body,
              manifest: manifestFrame.manifest,
            }
          : { page: frame.index, id: frame.id, body: frame.body },
      );
      restoredLast = restoreV3Page(
        targetDb,
        targetSeal,
        payload,
        frame.index === 0 ? manifestFrame.pin : null,
        false,
        Project.admitLeaseRequest,
        undefined,
        undefined,
        PROJECT,
      );
    }
    expect(restoredLast?.verified).toBe(true);
    const verified = verifyRestoreV3(targetDb, targetSeal);
    expect(verified).toMatchObject({
      envelopeDigest: manifestFrame.pin,
      publicDigest: manifestFrame.manifest.publicDigest,
      coveredHead: manifestFrame.manifest.head,
    });

    const pageResponse = await fetch(
      `${serve.baseUrl}/export/page?index=1&pin=${encodeURIComponent(manifestFrame.pin)}`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${serve.adminToken}` },
      },
    );
    expect(pageResponse.status).toBe(200);
    const pageReply = (await pageResponse.json()) as {
      ok: boolean;
      value: { index: number; id: string; body: string; pin: string };
    };
    expect(pageReply.ok).toBe(true);
    expect(pageReply.value.pin).toBe(manifestFrame.pin);
    expect(pageReply.value.id).toBe(pageFrames[1]!.id);
    expect(pageReply.value.body).toBe(pageFrames[1]!.body);
  } finally {
    await serve.close();
    sourceDb.close();
    targetDb.close();
  }
}, 120_000);

test("serve POST /export without stream header preserves existing JSON export contract", async () => {
  const db = makeDatabase();
  const serve = await startServeFixture(db);
  try {
    const { seal } = await seedSmallProject(serve.host, db, serve.projectSeal);
    const { rootHash: _rootHash, ...expectedValue } = exportV3(
      db,
      seal,
      PROJECT,
      Project.admitLeaseRequest,
    );
    const response = await fetch(`${serve.baseUrl}/export`, {
      method: "POST",
      headers: { authorization: `Bearer ${serve.adminToken}` },
      body: "",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(await response.text()).toBe(
      JSON.stringify({ ok: true, value: expectedValue }),
    );
  } finally {
    await serve.close();
    db.close();
  }
}, 60_000);

test("serve POST /export with Accept application/x-ndjson returns 409 JSON before streaming when commits follow the checkpoint", async () => {
  const db = makeDatabase();
  const serve = await startServeFixture(db);
  try {
    const { seal, image } = await seedSmallProject(
      serve.host,
      db,
      serve.projectSeal,
    );
    appendV3Frames(
      db,
      seal,
      [
        {
          operation: "fixture.put",
          time: BASE_TIME + 123,
          events: [{ key: "r123", revision: 1, value: "dirty" }],
          changes: [{ key: "r123", value: { revision: 1, value: "dirty" } }],
        },
      ],
      () => image,
    );
    const response = await fetch(`${serve.baseUrl}/export`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${serve.adminToken}`,
        accept: EXPORT_STREAM_CONTENT_TYPE,
      },
      body: "",
    });
    expect(response.status).toBe(409);
    expect(response.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    const payload = (await response.json()) as {
      ok: boolean;
      error: { code: string };
    };
    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe("INPUT_CONFLICT");
  } finally {
    await serve.close();
    db.close();
  }
}, 60_000);

test("serve refuses callers denied by POST /export on both streaming POST /export and GET /export/page", async () => {
  const db = makeDatabase();
  const serve = await startServeFixture(db);
  try {
    await seedSmallProject(serve.host, db, serve.projectSeal);
    const device = await serve.host.tokens.issue(
      db,
      serve.projectSeal,
      { device: "laptop", session: "s1", ttlMs: 3_600_000 },
      BASE_TIME,
    );
    const callers = [
      { name: "missing bearer", headers: {} as Record<string, string> },
      {
        name: "invalid bearer",
        headers: { authorization: "Bearer not-a-valid-token" },
      },
      {
        name: "device token",
        headers: { authorization: `Bearer ${device.token}` },
      },
    ];
    for (const caller of callers) {
      const legacy = await fetch(`${serve.baseUrl}/export`, {
        method: "POST",
        headers: caller.headers,
        body: "",
      });
      const streamed = await fetch(`${serve.baseUrl}/export`, {
        method: "POST",
        headers: {
          ...caller.headers,
          accept: EXPORT_STREAM_CONTENT_TYPE,
        },
        body: "",
      });
      const page = await fetch(
        `${serve.baseUrl}/export/page?index=0&pin=${encodeURIComponent(`sha256:${"0".repeat(64)}`)}`,
        {
          method: "GET",
          headers: caller.headers,
        },
      );
      expect(legacy.status).toBeGreaterThanOrEqual(401);
      expect(streamed.status).toBe(legacy.status);
      expect(page.status).toBe(legacy.status);
      const legacyText = await legacy.text();
      expect(await streamed.text()).toBe(legacyText);
      expect(await page.text()).toBe(legacyText);
    }

    const deviceAuth = {
      kind: "device" as const,
      tokenId: device.tokenId,
      device: device.device,
      session: device.session,
      expiresAt: device.expiresAt,
    };
    for (const [route, method, search, accept] of [
      ["export", "POST", "", undefined],
      ["export", "POST", "", EXPORT_STREAM_CONTENT_TYPE],
      [
        "export/page",
        "GET",
        `?index=0&pin=sha256:${"0".repeat(64)}`,
        undefined,
      ],
    ] as const) {
      const refused = await serve.host
        .handler({
          ...adminCall(
            db,
            serve.projectSeal,
            route,
            method,
            "",
            search,
            accept,
          ),
          auth: deviceAuth,
          presented: device.token,
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(refused).toMatchObject({ error: { code: "AUTH_INVALID" } });
    }
  } finally {
    await serve.close();
    db.close();
  }
}, 60_000);
