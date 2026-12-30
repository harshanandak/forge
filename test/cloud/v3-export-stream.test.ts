import { createHash } from "node:crypto";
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
import {
  EXPORT_JSON_CONTENT_TYPE,
  EXPORT_STREAM_CONTENT_TYPE,
  EXPORT_STREAM_FORMAT,
  type ExportFrame,
  createExportJsonStream,
  createExportNdjsonStream,
} from "../../cloud/src/v3-export-stream.ts";
import { exportV3 } from "./v3-export-helper.ts";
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
  recoverPortableTranscript,
  recoverV3,
  TRANSCRIPT_PAGES,
  transcriptDigestOf,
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
import { EventEmitter } from "node:events";
import {
  createServeServer,
  sendStream,
  STREAM_DRAIN_TIMEOUT_MS,
  type ServeTimerHandle,
  type ServeTimers,
} from "../../src/serve/server.ts";
import { request as migrateRequest } from "../../src/assembly/remote-migrate-protocol.ts";
import { makeDatabase, type TestDatabase } from "../serve/support.ts";

const MiB = 1024 * 1024;

const BASE_TIME = 1_700_000_000_000;
const PROJECT = "proj";

const refuseAdmit: typeof Project.admitLeaseRequest = () => {
  throw new Error("unexpected lease frame in stream seed");
};

const paddedValue = (index: number, bytes: number) =>
  `${String(index).padStart(6, "0")}-${"x".repeat(Math.max(0, bytes - 7))}`;

const sealFor = (
  secret: string,
  scope = createHash("sha256").update(secret).digest("hex"),
) => sealOf({ V3_SEAL_KEY: secret }, { toString: () => scope });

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

async function seed(
  host: ReturnType<typeof createV3Host>,
  db: SqlDatabase,
  sealSecret: string,
  buckets = 8,
  recordCount = 8,
  valueBytes = 8000,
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

function write(db: SqlDatabase, seal: ReturnType<typeof sealFor>) {
  const image = recoverV3(
    db,
    seal,
    archivedCheck(db, {
      admit: Project.admitLeaseRequest,
      failure: () => new Error("invalid archive"),
    }),
  );
  appendV3Frames(
    db,
    seal,
    [
      {
        operation: "fixture.put",
        time: BASE_TIME + 999,
        events: [{ key: "r999", revision: 1, value: "dirty" }],
        changes: [{ key: "r999", value: { revision: 1, value: "dirty" } }],
      },
    ],
    () => image,
  );
}

async function startServeFixture(db: TestDatabase) {
  const dir = mkdtempSync(join(tmpdir(), "forge-stream-export-"));
  const registryDb = makeDatabase();
  const registry = new Registry(registryDb);
  const adminToken = registry.init();
  const dbPath = join(dir, `${PROJECT}.sqlite`);
  registry.register(PROJECT, dbPath, BASE_TIME);
  const projectSeal = registry.sealFor(PROJECT);
  let closed = false;
  const projects = new ProjectStore(
    registry,
    dir,
    () => Promise.resolve(db),
    () => {
      closed = true;
    },
  );
  const host = createV3Host();
  let handle = host.handler;
  const server = createServeServer({
    registry,
    projects,
    handler: (call) => handle(call),
    tokens: host.tokens,
    sync: host.sync,
    testV3: true,
    now: () => BASE_TIME,
    closeRegistry: () => registryDb.close(),
  });
  const address = await server.listen(0);
  const baseUrl = `http://127.0.0.1:${address.port}/p/${PROJECT}`;
  return {
    server,
    closed: () => closed,
    intercept: (fn: typeof handle) => {
      handle = fn;
    },
    post: (
      accept?: string,
      headers: Record<string, string> = {
        authorization: "Bearer " + adminToken,
      },
    ) =>
      fetch(baseUrl + "/export", {
        method: "POST",
        headers: accept ? { ...headers, accept } : headers,
        body: "",
      }),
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

test("each pull reads one page and cancellation, writes and tampering stop the stream", async () => {
  const db = makeDatabase(),
    host = createV3Host();
  try {
    const { seal } = await seed(host, db, "A".repeat(43));
    const expected = exportV3(db, seal, PROJECT, Project.admitLeaseRequest);
    const get = db.get.bind(db);
    let reads = 0;
    db.get = (sql, params) => {
      if (
        sql.includes(PAGES) &&
        !/AS bytes/i.test(sql) &&
        /\bbody\b/.test(sql) &&
        /WHERE id=\?/i.test(sql)
      )
        reads++;
      return get(sql, params);
    };
    const open = () =>
      createExportNdjsonStream(
        db,
        seal,
        PROJECT,
        Project.admitLeaseRequest,
      ).getReader();
    const reader = open();
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    const next = async () =>
      JSON.parse(
        new TextDecoder().decode((await reader.read()).value),
      ) as unknown;
    const { pin, pages } = expected;
    expect(await next()).toMatchObject({
      type: "manifest",
      format: EXPORT_STREAM_FORMAT,
      pin,
      pageCount: pages.length,
    });
    expect(reads).toBe(0);
    for (const [index, page] of pages.entries()) {
      expect(await next()).toEqual({ type: "page", index, ...page });
      expect(reads).toBe(index + 1);
    }
    expect(await next()).toEqual({
      type: "done",
      pin,
      pageCount: pages.length,
    });
    expect((await reader.read()).done).toBe(true);
    const cancel = open();
    reads = 0;
    await cancel.read();
    await cancel.read();
    await cancel.cancel();
    expect((await cancel.read()).done).toBe(true);
    expect(reads).toBe(1);
    const corrupt = open();
    await corrupt.read();
    await corrupt.read();
    const last = pages.at(-1)!;
    db.run(`UPDATE ${PAGES} SET body=? WHERE id=?`, [
      "!" + last.body.slice(1),
      last.id,
    ]);
    await expect(
      (async () => {
        for (const _page of pages.slice(1))
          expect((await corrupt.read()).done).toBe(false);
      })(),
    ).rejects.toMatchObject({ error: { code: "UNAVAILABLE" } });
    db.run(`UPDATE ${PAGES} SET body=? WHERE id=?`, [last.body, last.id]);
    const changed = open();
    await changed.read();
    await changed.read();
    write(db, seal);
    await expect(changed.read()).rejects.toMatchObject({
      error: { code: "INPUT_CONFLICT" },
    });
  } finally {
    await host.close();
    db.close();
  }
}, 60000);

test("serve POST /export with Accept application/x-ndjson streams a >4 MiB project and round-trips through restoreV3Page and verifyRestoreV3", async () => {
  const sourceDb = makeDatabase();
  const targetDb = makeDatabase();
  const serve = await startServeFixture(sourceDb);
  try {
    const seeded = await seed(
      serve.host,
      sourceDb,
      serve.projectSeal,
      64,
      64,
      70_000,
    );
    expect(seeded.snapshotBytes).toBeGreaterThan(4 * MiB);

    const response = await serve.post(EXPORT_STREAM_CONTENT_TYPE);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      EXPORT_STREAM_CONTENT_TYPE,
    );
    expect(response.body).not.toBeNull();

    const frames = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as ExportFrame);
    const manifestFrame = frames[0]!;
    if (manifestFrame.type !== "manifest") throw new Error("missing manifest");
    const doneFrame = frames.at(-1);
    const pageFrames = frames.slice(1, -1).map((frame) => {
      if (frame.type !== "page") throw new Error("missing page");
      return frame;
    });
    expect(manifestFrame.type).toBe("manifest");
    expect(manifestFrame.format).toBe(EXPORT_STREAM_FORMAT);
    expect(doneFrame).toEqual({
      type: "done",
      pin: manifestFrame.pin,
      pageCount: manifestFrame.pageCount,
    });
    expect(pageFrames).toHaveLength(manifestFrame.pageCount);

    const targetSeal = sealFor(serve.projectSeal, "b".repeat(64));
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
  } finally {
    await serve.close();
    sourceDb.close();
    targetDb.close();
  }
}, 120_000);

test("JSON export streams identical bytes with one page read ahead and stops on midway write", async () => {
  const db = makeDatabase();
  const host = createV3Host();
  try {
    const { seal } = await seed(host, db, "B".repeat(43));
    const { rootHash: _rootHash, ...expectedValue } = exportV3(
      db,
      seal,
      PROJECT,
      Project.admitLeaseRequest,
    );
    const expectedJson = JSON.stringify({ ok: true, value: expectedValue });
    const get = db.get.bind(db);
    let reads = 0;
    db.get = (sql, params) => {
      if (
        sql.includes(PAGES) &&
        !/AS bytes/i.test(sql) &&
        /\bbody\b/.test(sql) &&
        /WHERE id=\?/i.test(sql)
      )
        reads++;
      return get(sql, params);
    };
    const open = () =>
      createExportJsonStream(
        db,
        seal,
        PROJECT,
        Project.admitLeaseRequest,
      ).getReader();
    const reader = open();
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    chunks.push(decoder.decode((await reader.read()).value));
    expect(reads).toBe(0);
    for (let i = 0; i < expectedValue.pages.length; i += 1) {
      chunks.push(decoder.decode((await reader.read()).value));
      expect(reads).toBe(i + 1);
    }
    chunks.push(decoder.decode((await reader.read()).value));
    expect((await reader.read()).done).toBe(true);
    expect(chunks.join("")).toBe(expectedJson);

    const cancel = open();
    reads = 0;
    await cancel.read();
    await cancel.read();
    await cancel.cancel();
    expect((await cancel.read()).done).toBe(true);
    expect(reads).toBe(1);

    const changed = open();
    const partial: string[] = [];
    partial.push(decoder.decode((await changed.read()).value));
    partial.push(decoder.decode((await changed.read()).value));
    write(db, seal);
    await expect(changed.read()).rejects.toMatchObject({
      error: { code: "INPUT_CONFLICT" },
    });
    expect(() => {
      JSON.parse(partial.join(""));
    }).toThrow();
    expect(partial.join("").endsWith("]}}")).toBe(false);
    expect(EXPORT_JSON_CONTENT_TYPE).toBe("application/json; charset=utf-8");
  } finally {
    await host.close();
    db.close();
  }
}, 60_000);

test("serve POST /export without stream header preserves existing JSON export contract", async () => {
  const db = makeDatabase();
  const serve = await startServeFixture(db);
  try {
    const { seal } = await seed(serve.host, db, serve.projectSeal);
    const { rootHash: _rootHash, ...expectedValue } = exportV3(
      db,
      seal,
      PROJECT,
      Project.admitLeaseRequest,
    );
    const response = await serve.post();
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
    const { seal } = await seed(serve.host, db, serve.projectSeal);
    write(db, seal);
    const response = await serve.post(EXPORT_STREAM_CONTENT_TYPE);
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

test("serve refuses callers denied by POST /export on streaming POST /export", async () => {
  const db = makeDatabase();
  const serve = await startServeFixture(db);
  try {
    await seed(serve.host, db, serve.projectSeal);
    const device = await serve.host.tokens.issue(
      db,
      serve.projectSeal,
      { device: "laptop", session: "s1", ttlMs: 3_600_000 },
      BASE_TIME,
    );
    for (const token of [undefined, "not-a-valid-token", device.token]) {
      const headers: Record<string, string> = token
        ? { authorization: "Bearer " + token }
        : {};
      const legacy = await serve.post(undefined, headers);
      const streamed = await serve.post(EXPORT_STREAM_CONTENT_TYPE, headers);
      expect(legacy.status).toBeGreaterThanOrEqual(401);
      expect(streamed.status).toBe(legacy.status);
      const legacyText = await legacy.text();
      expect(await streamed.text()).toBe(legacyText);
    }

    const deviceAuth = {
      kind: "device" as const,
      tokenId: device.tokenId,
      device: device.device,
      session: device.session,
      expiresAt: device.expiresAt,
    };
    for (const accept of [undefined, EXPORT_STREAM_CONTENT_TYPE]) {
      const call = adminCall(
        db,
        serve.projectSeal,
        "export",
        "POST",
        "",
        "",
        accept,
      );
      const refused = await serve.host
        .handler({ ...call, auth: deviceAuth, presented: device.token })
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

function fakeTimers() {
  const pending: {
    id: number;
    delayMs: number;
    callback: () => void;
    cancelled: boolean;
  }[] = [];
  let nextId = 1;
  const timers: ServeTimers = {
    setInterval: () => ({ cancel() {} }),
    clearInterval() {},
    setTimeout(callback, delayMs): ServeTimerHandle {
      const entry = { id: nextId++, delayMs, callback, cancelled: false };
      pending.push(entry);
      return {
        cancel() {
          entry.cancelled = true;
        },
      };
    },
    clearTimeout(handle) {
      handle.cancel();
    },
  };
  return {
    timers,
    active: () => pending.filter((entry) => !entry.cancelled),
    all: () => pending,
    fireNext() {
      const entry = pending.find((item) => !item.cancelled);
      if (entry === undefined) throw new Error("no pending timer");
      entry.cancelled = true;
      entry.callback();
    },
  };
}

function mockResponse(onWrite: () => boolean) {
  let destroyCount = 0;
  let endCount = 0;
  const response = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    destroyCount: () => destroyCount,
    endCount: () => endCount,
    writeHead() {},
    write() {
      return onWrite();
    },
    end() {
      endCount += 1;
      this.writableEnded = true;
    },
    destroy() {
      destroyCount += 1;
      this.destroyed = true;
    },
  });
  return response;
}

test("a blocked HTTP client holds only one page until drain or disconnect", async () => {
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(new Uint8Array([++pulls]));
      },
    },
    { highWaterMark: 0 },
  );
  const request = new EventEmitter();
  const response = mockResponse(() => false);
  const clock = fakeTimers();
  const sent = sendStream(
    request as Parameters<typeof sendStream>[0],
    response as unknown as Parameters<typeof sendStream>[1],
    { status: 200, body: undefined, stream },
    { timers: clock.timers },
  );
  await new Promise((resolve) => setImmediate(resolve));
  expect(pulls).toBe(1);
  response.emit("drain");
  await new Promise((resolve) => setImmediate(resolve));
  expect(pulls).toBe(2);
  response.emit("close");
  await sent;
  expect(pulls).toBe(2);
  expect(clock.active()).toHaveLength(0);
  expect(stream.locked).toBe(false);
}, 30000);

test("a stalled HTTP client times out without draining and releases the stream and socket", async () => {
  let cancelled = 0;
  let returned = 0;
  const pages = {
    *[Symbol.iterator]() {
      try {
        yield 1;
        yield 2;
      } finally {
        returned += 1;
      }
    },
  };
  const iterator = pages[Symbol.iterator]();
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const next = iterator.next();
        if (next.done) return controller.close();
        controller.enqueue(new Uint8Array([next.value]));
      },
      cancel() {
        cancelled += 1;
        iterator.return?.();
      },
    },
    { highWaterMark: 0 },
  );
  const request = new EventEmitter();
  const response = mockResponse(() => false);
  const clock = fakeTimers();
  const active = new Set<() => void>();
  const sent = sendStream(
    request as Parameters<typeof sendStream>[0],
    response as unknown as Parameters<typeof sendStream>[1],
    { status: 200, body: undefined, stream },
    { timers: clock.timers, active },
  );
  await new Promise((resolve) => setImmediate(resolve));
  expect(clock.active()).toHaveLength(1);
  expect(clock.active()[0]!.delayMs).toBe(STREAM_DRAIN_TIMEOUT_MS);
  expect(active.size).toBe(1);
  clock.fireNext();
  await sent;
  expect(cancelled).toBe(1);
  expect(returned).toBe(1);
  expect(response.destroyCount()).toBe(1);
  expect(response.endCount()).toBe(0);
  expect(clock.active()).toHaveLength(0);
  expect(active.size).toBe(0);
  expect(stream.locked).toBe(false);
}, 30_000);

test("a slow HTTP client that keeps draining completes an export past the idle limit", async () => {
  let pulls = 0;
  let cancelled = 0;
  const totalChunks = 5;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulls >= totalChunks) return controller.close();
        controller.enqueue(new Uint8Array([++pulls]));
      },
      cancel() {
        cancelled += 1;
      },
    },
    { highWaterMark: 0 },
  );
  const request = new EventEmitter();
  const response = mockResponse(() => false);
  const clock = fakeTimers();
  const active = new Set<() => void>();
  const sent = sendStream(
    request as Parameters<typeof sendStream>[0],
    response as unknown as Parameters<typeof sendStream>[1],
    { status: 200, body: undefined, stream },
    { timers: clock.timers, active },
  );
  for (let i = 1; i <= totalChunks; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    expect(pulls).toBe(i);
    expect(clock.active()).toHaveLength(1);
    expect(clock.active()[0]!.delayMs).toBe(STREAM_DRAIN_TIMEOUT_MS);
    response.emit("drain");
  }
  await sent;
  expect(clock.all()).toHaveLength(totalChunks);
  expect(clock.active()).toHaveLength(0);
  expect(cancelled).toBe(0);
  expect(response.destroyCount()).toBe(0);
  expect(response.endCount()).toBe(1);
  expect(active.size).toBe(0);
  expect(stream.locked).toBe(false);
}, 30_000);

test("shutdown cuts an active drain wait and releases the stream, timer and socket", async () => {
  let cancelled = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
      cancel() {
        cancelled += 1;
      },
    },
    { highWaterMark: 0 },
  );
  const request = new EventEmitter();
  const response = mockResponse(() => false);
  const clock = fakeTimers();
  const active = new Set<() => void>();
  const sent = sendStream(
    request as Parameters<typeof sendStream>[0],
    response as unknown as Parameters<typeof sendStream>[1],
    { status: 200, body: undefined, stream },
    { timers: clock.timers, active },
  );
  await new Promise((resolve) => setImmediate(resolve));
  expect(active.size).toBe(1);
  expect(clock.active()).toHaveLength(1);
  for (const abort of [...active]) abort();
  await sent;
  expect(cancelled).toBe(1);
  expect(response.destroyCount()).toBe(1);
  expect(response.endCount()).toBe(0);
  expect(clock.active()).toHaveLength(0);
  expect(active.size).toBe(0);
  expect(stream.locked).toBe(false);
}, 30_000);

test("a queued write interrupts export without done and shutdown cuts the running export immediately", async () => {
  const db = makeDatabase();
  const serve = await startServeFixture(db);
  const gate = Promise.withResolvers<void>();
  const paused = Promise.withResolvers<void>();
  const lines: string[] = [];
  let cancelled = 0;
  try {
    const { seal } = await seed(serve.host, db, serve.projectSeal);
    serve.intercept(async (call) => {
      if (call.accept !== EXPORT_STREAM_CONTENT_TYPE) {
        write(db, seal);
        return { status: 200, body: { ok: true } };
      }
      const reply = await serve.host.handler(call);
      const reader = reply.stream!.getReader();
      const stream = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            if (lines.length === 2) {
              paused.resolve();
              await gate.promise;
            }
            const chunk = await reader.read();
            if (chunk.done) return controller.close();
            lines.push(new TextDecoder().decode(chunk.value));
            controller.enqueue(chunk.value);
          },
          cancel() {
            cancelled += 1;
            return reader.cancel();
          },
        },
        { highWaterMark: 0 },
      );
      return { ...reply, stream };
    });
    const result = serve
      .post(EXPORT_STREAM_CONTENT_TYPE)
      .then((r) => r.text())
      .then(
        (text) => ({ ok: true as const, text }),
        () => ({ ok: false as const }),
      );
    await paused.promise;
    expect((await serve.post()).status).toBe(200);
    await serve.server.close();
    expect(serve.closed()).toBe(true);
    expect(cancelled).toBe(1);
    const client = await result;
    expect(client.ok && client.text.includes('"type":"done"')).toBe(false);
    gate.resolve();
    expect(lines.map((line) => (JSON.parse(line) as ExportFrame).type)).toEqual(
      ["manifest", "page"],
    );
  } finally {
    gate.resolve();
    await serve.close();
    db.close();
  }
}, 60_000);

test("remote migrate refuses an export cut by server shutdown", async () => {
  const db = makeDatabase();
  const serve = await startServeFixture(db);
  const gate = Promise.withResolvers<void>();
  const paused = Promise.withResolvers<void>();
  let chunks = 0;
  try {
    await seed(serve.host, db, serve.projectSeal);
    serve.intercept(async (call) => {
      const reply = await serve.host.handler(call);
      const reader = reply.stream!.getReader();
      const stream = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            if (chunks === 1) {
              paused.resolve();
              await gate.promise;
            }
            const chunk = await reader.read();
            if (chunk.done) return controller.close();
            chunks += 1;
            controller.enqueue(chunk.value);
          },
          cancel() {
            return reader.cancel();
          },
        },
        { highWaterMark: 0 },
      );
      return { ...reply, stream };
    });
    const origin = new URL(serve.baseUrl).origin;
    const transfer = migrateRequest(
      { origin, project: PROJECT, adminToken: serve.adminToken },
      fetch,
      undefined,
      "export",
      "POST",
      "",
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    await paused.promise;
    await serve.server.close();
    expect(serve.closed()).toBe(true);
    const failure = await transfer;
    expect(failure).toMatchObject({
      error: {
        code: "UNAVAILABLE",
        message: "The migration host returned no JSON response",
      },
    });
    gate.resolve();
  } finally {
    gate.resolve();
    await serve.close();
    db.close();
  }
}, 60_000);
