import { Database } from "bun:sqlite";
import { expect, setSystemTime, spyOn, test } from "bun:test";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  bindStorageRowCipher,
  openBody,
  openBodyRows,
  PLAINTEXT_BODY_BYTES,
  ROW_ENCRYPTION_OVERHEAD,
  type RowCipher,
  sealBody,
  storageRowCipher,
} from "../../cloud/src/v3-rows.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { checkpointV3 } from "../../cloud/src/v3-checkpoint.ts";
import { platformKeyWrap, V3_DEK } from "../../cloud/src/v3-dek.ts";
import { maintainV3 } from "../../cloud/src/v3-maintenance.ts";
import { Project } from "../../cloud/src/project.ts";
import { PAGE_BYTES, readV3Value } from "../../cloud/src/v3-store.ts";
import { browserStorage } from "./browser-storage.fixture.ts";
import {
  fakeSyncSocket,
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

const newCipher = (version = 1): RowCipher => ({
  project: "a",
  scope: "do-a",
  version,
  key: randomBytes(32),
  kekId: "kek-test",
  cacheDeadline: undefined,
});

function setup() {
  const sqlite = new Database(":memory:");
  const { storage } = browserStorage(sqlite);
  return { sqlite, storage, db: writableStore(storage) };
}

function codeOf(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return (error as { error?: { code?: string } }).error?.code;
  }
  return undefined;
}

type Json = Record<string, unknown>;
type Fixture = ReturnType<typeof guardFixture>;
type Runner = (body: object) => Promise<{ status: number; body: Json }>;

const actor = { kind: "agent", id: "fixture" } as const;
const bodyTables = [
  "cloud_v3_pages",
  "cloud_v3_commits",
  "cloud_v3_checkpoint_pages",
  "cloud_v3_restore",
] as const;

const cloudEnv = (kek?: string) => ({
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  ADMIN_TOKEN: newKey(),
  ...(kek === undefined ? {} : { CLOUD_KEK_CURRENT: kek }),
});

async function openCloud(kek?: string) {
  const f = guardFixture(cloudEnv(kek));
  expect((await f.send(probe, {})).status).toBe(200);
  const issued = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: 3_600_000,
  });
  expect(issued.status).toBe(200);
  const token = (issued.body as { value: { token: string } }).value.token;
  const run: Runner = async (body) => {
    const reply = await f.sendText("command", body, {
      authorization: `Bearer ${token}`,
    });
    return { status: reply.status, body: JSON.parse(reply.text) as Json };
  };
  return { f, run, token };
}

const canaries = () => {
  const suffix = randomBytes(8).toString("hex");
  return {
    issue: `issue-canary-${suffix}`,
    comment: `comment-canary-${suffix}`,
    memory: `memory-canary-${suffix}`,
  };
};

async function writeCanaries(
  run: Runner,
  c: ReturnType<typeof canaries>,
  issueId = "forge-1",
  _noteId = "note-1",
): Promise<void> {
  const created = await run({
    op: "issue.create",
    requestId: `create-${c.issue}`,
    input: { title: c.issue },
    context: { actor },
  });
  expect(created.status).toBe(200);
  const commented = await run({
    op: "issue.comment",
    requestId: `comment-${c.comment}`,
    input: { id: issueId, body: c.comment },
    context: { actor },
  });
  expect(commented.status).toBe(200);
  const noted = await run({
    op: "memory.add",
    requestId: `memory-${c.memory}`,
    input: { text: c.memory, scope: "forge" },
    context: { actor },
  });
  expect(noted.status).toBe(200);
}

async function readCanaries(
  run: Runner,
  c: ReturnType<typeof canaries>,
  issueId = "forge-1",
  noteId = "note-1",
): Promise<void> {
  const shown = await run({
    op: "issue.show",
    requestId: `show-${c.issue}`,
    input: { id: issueId },
    context: { actor },
  });
  const comments = await run({
    op: "issue.comments",
    requestId: `comments-${c.comment}`,
    input: { id: issueId },
    context: { actor },
  });
  const memory = await run({
    op: "memory.show",
    requestId: `show-${c.memory}`,
    input: { id: noteId },
    context: { actor },
  });
  expect(shown.status).toBe(200);
  expect(comments.status).toBe(200);
  expect(memory.status).toBe(200);
  expect(JSON.stringify(shown.body)).toContain(c.issue);
  expect(JSON.stringify(comments.body)).toContain(c.comment);
  expect(JSON.stringify(memory.body)).toContain(c.memory);
}

async function checkpointAll(f: Fixture): Promise<void> {
  for (let i = 0; i < 8; i++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    if (!(reply.body as { value: { more: boolean } }).value.more) return;
  }
  throw new Error("checkpoint did not finish");
}

const tableBodies = (f: Fixture, table: (typeof bodyTables)[number]) =>
  f.db
    .query<{ body: string | Uint8Array | null }, []>(
      `SELECT body FROM ${table}`,
    )
    .all()
    .map((row) => row.body);

const hasTable = (f: Fixture, table: (typeof bodyTables)[number]) =>
  f.db
    .query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
    .get(table) !== null;

const hasKeyTable = (f: Fixture) =>
  f.db
    .query(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cloud_v3_dek'",
    )
    .get() !== null;

function bodiesContain(body: string | Uint8Array | null, text: string) {
  if (typeof body === "string") return body.includes(text);
  if (body instanceof Uint8Array) return Buffer.from(body).includes(text);
  return false;
}

function rawHits(f: Fixture, text: string): string[] {
  const hits: string[] = [];
  for (const table of bodyTables) {
    if (!hasTable(f, table)) continue;
    for (const [index, body] of tableBodies(f, table).entries())
      if (bodiesContain(body, text)) hits.push(`${table}:${index}`);
  }
  return hits;
}

function cloneFixtureState(from: Fixture, to: Fixture): void {
  const objects = from.db
    .query<{ type: string; name: string; sql: string | null }, []>(
      "SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'",
    )
    .all();
  for (const object of objects.filter(({ type }) => type === "table"))
    to.db.run(object.sql!);
  for (const object of objects.filter(({ type }) => type === "table")) {
    const escaped = object.name.replaceAll('"', '""');
    for (const row of from.db
      .query<Record<string, unknown>, []>(`SELECT * FROM "${escaped}"`)
      .all()) {
      const names = Object.keys(row);
      to.db.run(
        `INSERT INTO "${escaped}" (${names.map((name) => `"${name.replaceAll('"', '""')}"`).join()}) VALUES (${names.map(() => "?").join()})`,
        names.map((name) => row[name] as never),
      );
    }
  }
  for (const object of objects.filter(({ type }) => type !== "table"))
    to.db.run(object.sql!);
  to.values.clear();
  for (const [key, value] of from.values) to.values.set(key, value);
}

type CoveredCommit = {
  readonly sequence: number;
  readonly body: string;
  readonly mac: string;
};

const plaintextCount = (
  f: Fixture,
  table: "cloud_v3_pages" | "cloud_v3_commits",
) =>
  Number(
    f.db
      .query<{ n: number }, []>(
        `SELECT count(*) AS n FROM ${table} WHERE typeof(body)='text'`,
      )
      .get()!.n,
  );

const plaintextTotal = (f: Fixture) =>
  plaintextCount(f, "cloud_v3_pages") + plaintextCount(f, "cloud_v3_commits");

async function appendFixtureFrames(f: Fixture, count: number): Promise<void> {
  const frames = Array.from({ length: count }, (_, offset) => {
    const time = Date.now() + offset + 1;
    const key = `r${1000 + offset}`;
    return {
      operation: "fixture.put",
      time,
      events: [{ key, revision: 1, value: offset }],
      changes: [{ key, value: { revision: 1, value: offset } }],
    };
  });
  const reply = await f.send(`${probe}/commits`, { frames });
  if (reply.status !== 200) throw new Error(JSON.stringify(reply.body));
}

const coveredCommits = (f: Fixture): readonly CoveredCommit[] =>
  f.db
    .query<CoveredCommit, []>(
      "SELECT sequence, body, mac FROM cloud_v3_commits ORDER BY sequence",
    )
    .all();

function restoreCoveredCommits(
  f: Fixture,
  rows: readonly CoveredCommit[],
): void {
  for (const row of rows)
    f.db.run("INSERT OR REPLACE INTO cloud_v3_commits VALUES (?, ?, ?)", [
      row.sequence,
      row.body,
      row.mac,
    ]);
}

async function exportProof(f: Fixture) {
  const exported = await f.send("export", {
    projectIdentity: "00000000-0000-4000-8000-000000000000",
  });
  if (exported.status !== 200) throw new Error(JSON.stringify(exported.body));
  return (
    exported.body as {
      value: { manifest: { envelopeDigest: string }; pin: string };
    }
  ).value;
}

function recoveryProof(f: Fixture) {
  const image = recovered(writableStore(f.storage), f.seal());
  return {
    eventWatermark: image.eventWatermark,
    head: image.head,
    publicDigest: image.root.publicDigest,
    recordFloor: image.recordFloor,
  };
}

async function plaintextProjectWithCoveredRows() {
  const opened = await openCloud();
  const c = canaries();
  await writeCanaries(opened.run, c);
  await appendFixtureFrames(opened.f, 24);
  const rows = coveredCommits(opened.f);
  expect(rows.length).toBeGreaterThan(16);
  await checkpointAll(opened.f);
  restoreCoveredCommits(opened.f, rows);
  expect(plaintextCount(opened.f, "cloud_v3_pages")).toBeGreaterThan(0);
  expect(plaintextCount(opened.f, "cloud_v3_commits")).toBe(rows.length);
  return { opened, c, rows };
}

test(
  "an unbound store keeps plaintext and a bound store seals and reopens a row",
  () => {
    const { db, storage } = setup();
    const text = `canary-${randomBytes(8).toString("hex")}`;
    expect(sealBody(db, "page", "page:0", text)).toBe(text);
    bindStorageRowCipher(storage, newCipher());
    const sealed = sealBody(db, "page", "page:0", text);
    expect(sealed).toBeInstanceOf(Uint8Array);
    if (!(sealed instanceof Uint8Array)) throw new Error("not sealed");
    expect(sealed.byteLength).toBe(
      ROW_ENCRYPTION_OVERHEAD + Buffer.byteLength(text),
    );
    expect(sealed[0]).toBe(1);
    expect(Buffer.from(sealed).includes(text)).toBe(false);
    expect(openBody(db, "page", "page:0", sealed)).toBe(text);
    expect(openBody(writableStore(storage), "page", "page:0", sealed)).toBe(
      text,
    );
  },
  timeout,
);

test(
  "a flipped byte, a swapped row, another binding or a missing cipher fails closed",
  () => {
    const { db, storage } = setup();
    const cipher = newCipher();
    bindStorageRowCipher(storage, cipher);
    const first = sealBody(db, "page", "page:0", "first");
    const second = sealBody(db, "page", "page:1", "second");
    expect(first).toBeInstanceOf(Uint8Array);
    if (!(first instanceof Uint8Array)) throw new Error("not sealed");
    const flipped = first.slice();
    flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 1;
    expect(codeOf(() => openBody(db, "page", "page:0", flipped))).toBe(
      "UNAVAILABLE",
    );
    expect(codeOf(() => openBody(db, "page", "page:0", second))).toBe(
      "UNAVAILABLE",
    );
    expect(codeOf(() => openBody(db, "commit", "1", first))).toBe(
      "UNAVAILABLE",
    );
    bindStorageRowCipher(storage, { ...cipher, project: "b" });
    expect(codeOf(() => openBody(db, "page", "page:0", first))).toBe(
      "UNAVAILABLE",
    );
    bindStorageRowCipher(storage, { ...cipher, scope: "do-b" });
    expect(codeOf(() => openBody(db, "page", "page:0", first))).toBe(
      "UNAVAILABLE",
    );
    bindStorageRowCipher(storage, { ...cipher, version: 2 });
    expect(codeOf(() => openBody(db, "page", "page:0", first))).toBe(
      "KMS_UNAVAILABLE",
    );
    bindStorageRowCipher(storage, undefined);
    expect(codeOf(() => openBody(db, "page", "page:0", first))).toBe(
      "KMS_UNAVAILABLE",
    );
  },
  timeout,
);

test(
  "openBodyRows opens sealed rows, passes plaintext through and preserves null",
  () => {
    const { db, storage } = setup();
    bindStorageRowCipher(storage, newCipher());
    const sealed = sealBody(db, "commit", "1", "sealed");
    const rows = openBodyRows(
      db,
      "commit",
      [
        { sequence: 1, body: sealed },
        { sequence: 2, body: "plain" },
        { sequence: 3, body: null },
      ],
      (row) => String(row.sequence),
    );
    expect(rows.map((row) => row.body)).toEqual(["sealed", "plain", null]);
    expect(rows.map((row) => row.sequence)).toEqual([1, 2, 3]);
  },
  timeout,
);

async function pausedCheckpoint(f: Fixture) {
  let entered!: () => void;
  let release!: () => void;
  const atGate = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  f.storage.sync = () => {
    calls++;
    if (calls === 1) {
      entered();
      return gate;
    }
    return Promise.resolve();
  };
  const pending = f.send(`${probe}/checkpoint`, {});
  await atGate;
  return {
    pending,
    resume: () => {
      release();
      return pending;
    },
  };
}

test(
  "canaries are absent from sealed live and checkpoint rows and present in plaintext control rows",
  async () => {
    const kek = newKey();
    const encrypted = await openCloud(kek);
    const control = await openCloud();
    try {
      const c = canaries();
      await writeCanaries(encrypted.run, c);
      const paused = await pausedCheckpoint(encrypted.f);
      expect(hasTable(encrypted.f, "cloud_v3_checkpoint_pages")).toBe(true);
      expect(
        tableBodies(encrypted.f, "cloud_v3_checkpoint_pages").length,
      ).toBeGreaterThan(0);
      for (const text of Object.values(c))
        expect(rawHits(encrypted.f, text)).toEqual([]);
      const finished = await paused.resume();
      expect(finished.status).toBe(200);
      await checkpointAll(encrypted.f);
      for (const text of Object.values(c))
        expect(rawHits(encrypted.f, text)).toEqual([]);
      await readCanaries(encrypted.run, c);
      encrypted.f.restart();
      await readCanaries(encrypted.run, c);

      await writeCanaries(control.run, c);
      const controlPaused = await pausedCheckpoint(control.f);
      expect(
        rawHits(control.f, c.issue).some((hit) =>
          hit.startsWith("cloud_v3_checkpoint_pages:"),
        ),
      ).toBe(true);
      expect(
        rawHits(control.f, c.comment).some((hit) =>
          hit.startsWith("cloud_v3_checkpoint_pages:"),
        ),
      ).toBe(true);
      expect(
        rawHits(control.f, c.memory).some((hit) =>
          hit.startsWith("cloud_v3_checkpoint_pages:"),
        ),
      ).toBe(true);
      const controlFinished = await controlPaused.resume();
      expect(controlFinished.status).toBe(200);
      await checkpointAll(control.f);
      for (const text of Object.values(c))
        expect(rawHits(control.f, text).length).toBeGreaterThan(0);
    } finally {
      encrypted.f.db.close();
      control.f.db.close();
    }
  },
  timeout,
);

test(
  "restore stage rows are sealed with a KEK and plaintext without one",
  async () => {
    const source = await openCloud();
    const encryptedTarget = guardFixture(cloudEnv(newKey()));
    const controlTarget = guardFixture(cloudEnv());
    try {
      const c = canaries();
      await writeCanaries(source.run, c);
      await checkpointAll(source.f);
      const portable = portableOf(source.f);
      const encryptedUpload = portableUpload(encryptedTarget, portable);
      expect((await encryptedUpload(0)).status).toBe(200);
      expect((await encryptedUpload(1)).status).toBe(200);
      expect(hasTable(encryptedTarget, "cloud_v3_restore")).toBe(true);
      expect(tableBodies(encryptedTarget, "cloud_v3_restore").length).toBe(2);
      for (const text of Object.values(c))
        expect(rawHits(encryptedTarget, text)).toEqual([]);
      expect((await encryptedUpload(2)).status).toBe(200);

      const controlUpload = portableUpload(controlTarget, portable);
      expect((await controlUpload(0)).status).toBe(200);
      expect((await controlUpload(1)).status).toBe(200);
      for (const text of Object.values(c))
        expect(
          rawHits(controlTarget, text).some((hit) =>
            hit.startsWith("cloud_v3_restore:"),
          ),
        ).toBe(true);
    } finally {
      source.f.db.close();
      encryptedTarget.db.close();
      controlTarget.db.close();
    }
  },
  timeout,
);

test(
  "a wrong or missing KEK refuses fetch alarm websocket and row writes without writing",
  async () => {
    const kek = newKey();
    const opened = await openCloud(kek);
    try {
      const c = canaries();
      await writeCanaries(opened.run, c);
      const attempt = async (label: string) => {
        const observed = opened.f.observeEffects();
        const write = await opened.run({
          op: "issue.create",
          requestId: `${label}-write`,
          input: { title: `${label}-write` },
          context: { actor },
        });
        expect(write.status).toBe(503);
        expect(write.body).toMatchObject({
          ok: false,
          error: { code: "KMS_UNAVAILABLE" },
        });
        const alarmError = await opened.f.alarm().then(
          () => undefined,
          (error: unknown) =>
            (error as { error?: { code?: string } }).error?.code,
        );
        expect(alarmError).toBe("KMS_UNAVAILABLE");
        const socket = fakeSyncSocket();
        socket.attachment = {
          tokenId: "token",
          expiresAt: Date.now() + 60_000,
          epoch: "",
          helloed: false,
        };
        opened.f.project().webSocketMessage(socket, "ping");
        expect(socket.closes).toEqual([
          { code: 4410, reason: "project restored" },
        ]);
        expect(
          codeOf(() =>
            sealBody(
              writableStore(opened.f.storage),
              "page",
              "page:0",
              "plaintext",
            ),
          ),
        ).toBe("KMS_UNAVAILABLE");
        expect(observed()).toEqual(noWrites);
      };
      opened.f.env.CLOUD_KEK_CURRENT = newKey();
      opened.f.restart();
      await attempt("wrong-key");
      delete opened.f.env.CLOUD_KEK_CURRENT;
      opened.f.restart();
      await attempt("missing-key");
    } finally {
      opened.f.db.close();
    }
  },
  timeout,
);

test(
  "swapped sealed commit rows and a flipped sealed byte close reads",
  async () => {
    const swapped = await openCloud(newKey());
    const flipped = await openCloud(newKey());
    try {
      const c = canaries();
      await writeCanaries(swapped.run, c);
      await writeCanaries(flipped.run, c);
      const rows = swapped.f.db
        .query<{ sequence: number; body: Uint8Array }, []>(
          "SELECT sequence, body FROM cloud_v3_commits ORDER BY sequence",
        )
        .all();
      expect(rows.length).toBeGreaterThan(1);
      expect(rows.every((row) => row.body instanceof Uint8Array)).toBe(true);
      swapped.f.db.run("UPDATE cloud_v3_commits SET body=? WHERE sequence=?", [
        rows[0]!.body,
        rows[1]!.sequence,
      ]);
      swapped.f.db.run("UPDATE cloud_v3_commits SET body=? WHERE sequence=?", [
        rows[1]!.body,
        rows[0]!.sequence,
      ]);
      swapped.f.restart();
      const swappedReply = await swapped.f.send(probe);
      expect(swappedReply.status).toBe(503);
      expect(swappedReply.body).toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE" },
      });

      const row = flipped.f.db
        .query<{ sequence: number; body: Uint8Array }, []>(
          "SELECT sequence, body FROM cloud_v3_commits ORDER BY sequence LIMIT 1",
        )
        .get();
      expect(row?.body).toBeInstanceOf(Uint8Array);
      const changed = row!.body.slice();
      changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
      flipped.f.db.run("UPDATE cloud_v3_commits SET body=? WHERE sequence=?", [
        changed,
        row!.sequence,
      ]);
      flipped.f.restart();
      const flippedReply = await flipped.f.send(probe);
      expect(flippedReply.status).toBe(503);
      expect(flippedReply.body).toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE" },
      });
    } finally {
      swapped.f.db.close();
      flipped.f.db.close();
    }
  },
  timeout,
);

test(
  "maintenance reseals plaintext rows in bounded steps without changing reads recovery or export",
  async () => {
    const { opened, c, rows } = await plaintextProjectWithCoveredRows();
    try {
      const beforeExport = await exportProof(opened.f);
      const beforeRecovery = recoveryProof(opened.f);
      await readCanaries(opened.run, c);
      opened.f.env.CLOUD_KEK_CURRENT = newKey();
      opened.f.restart();
      const runSql = opened.f.storage.sql.exec.bind(opened.f.storage.sql);
      let updates = 0;
      let plaintextScans = 0;
      opened.f.storage.sql.exec = (statement, ...bindings) => {
        if (
          statement ===
            "UPDATE cloud_v3_pages SET body=? WHERE id=? AND typeof(body)='text'" ||
          statement ===
            "UPDATE cloud_v3_commits SET body=? WHERE sequence=? AND typeof(body)='text'"
        )
          updates += 1;
        if (
          statement ===
            "SELECT 1 FROM cloud_v3_pages WHERE typeof(body)='text' LIMIT 1" ||
          statement ===
            "SELECT 1 FROM cloud_v3_commits WHERE typeof(body)='text' LIMIT 1"
        )
          plaintextScans += 1;
        return runSql(statement, ...bindings);
      };
      const steps: number[] = [];
      for (let turn = 0; turn < 8 && plaintextTotal(opened.f) > 0; turn++) {
        updates = 0;
        await opened.f.alarm();
        steps.push(updates);
      }
      expect(plaintextTotal(opened.f)).toBe(0);
      expect(steps.length).toBeGreaterThanOrEqual(2);
      expect(steps.some((count) => count === 16)).toBe(true);
      for (const count of steps) {
        expect(count).toBeGreaterThan(0);
        expect(count).toBeLessThanOrEqual(16);
      }
      expect((await exportProof(opened.f)).pin).toBe(beforeExport.pin);
      expect((await exportProof(opened.f)).manifest.envelopeDigest).toBe(
        beforeExport.manifest.envelopeDigest,
      );
      expect(recoveryProof(opened.f)).toEqual(beforeRecovery);
      await readCanaries(opened.run, c);
      const scansBefore = plaintextScans;
      await opened.f.alarm();
      expect(plaintextScans).toBe(scansBefore);

      const cipher = storageRowCipher(opened.f.storage);
      if (cipher === undefined || cipher === null)
        throw new Error("expected a bound cipher");
      bindStorageRowCipher(opened.f.storage, null);
      bindStorageRowCipher(opened.f.storage, cipher);
      opened.f.db.run("UPDATE cloud_v3_commits SET body=? WHERE sequence=?", [
        rows[0]!.body,
        rows[0]!.sequence,
      ]);
      expect(plaintextTotal(opened.f)).toBe(1);
      await opened.f.alarm();
      expect(plaintextTotal(opened.f)).toBe(0);
    } finally {
      opened.f.db.close();
    }
  },
  timeout,
);

test(
  "a half-resealed project reads mixed rows checkpoints and exports before the next step",
  async () => {
    const { opened, c } = await plaintextProjectWithCoveredRows();
    try {
      opened.f.env.CLOUD_KEK_CURRENT = newKey();
      opened.f.restart();
      await opened.f.alarm();
      expect(plaintextTotal(opened.f)).toBeGreaterThan(0);
      expect(
        opened.f.db
          .query<{ n: number }, []>(
            "SELECT count(*) AS n FROM cloud_v3_commits WHERE typeof(body)='blob'",
          )
          .get()!.n,
      ).toBeGreaterThan(0);
      await readCanaries(opened.run, c);
      expect(plaintextTotal(opened.f)).toBeGreaterThan(0);
      expect((await exportProof(opened.f)).pin).toMatch(/^sha256:/);
      const checkpoint = await opened.f.send(`${probe}/checkpoint`, {});
      expect(checkpoint.status).toBe(200);
    } finally {
      opened.f.db.close();
    }
  },
  timeout,
);

test(
  "a read with a platform key never mints the project key before maintenance",
  async () => {
    const opened = await openCloud();
    try {
      const c = canaries();
      await writeCanaries(opened.run, c);
      opened.f.env.CLOUD_KEK_CURRENT = newKey();
      opened.f.restart();
      const observed = opened.f.observeEffects();
      await readCanaries(opened.run, c);
      expect(observed()).toEqual(noWrites);
      expect(hasKeyTable(opened.f)).toBe(false);
      await opened.f.alarm();
      expect(hasKeyTable(opened.f)).toBe(true);
    } finally {
      opened.f.db.close();
    }
  },
  timeout,
);

test(
  "without a platform key or a bound cipher the reseal duty never scans or changes rows",
  async () => {
    const opened = await openCloud();
    try {
      const plaintextPages = plaintextCount(opened.f, "cloud_v3_pages");
      expect(plaintextPages).toBeGreaterThan(0);
      const runSql = opened.f.storage.sql.exec.bind(opened.f.storage.sql);
      let plaintextScans = 0;
      opened.f.storage.sql.exec = (statement, ...bindings) => {
        if (
          statement ===
            "SELECT 1 FROM cloud_v3_pages WHERE typeof(body)='text' LIMIT 1" ||
          statement ===
            "SELECT 1 FROM cloud_v3_commits WHERE typeof(body)='text' LIMIT 1"
        )
          plaintextScans += 1;
        return runSql(statement, ...bindings);
      };
      await opened.f.alarm();
      expect(plaintextScans).toBe(0);
      expect(plaintextCount(opened.f, "cloud_v3_pages")).toBe(plaintextPages);

      bindStorageRowCipher(opened.f.storage, undefined);
      const result = await maintainV3({
        db: writableStore(opened.f.storage),
        seal: opened.f.seal(),
        storage: opened.f.storage,
        checkpoint: () => Promise.resolve({ more: false }),
        now: Date.now(),
      });
      expect(result.report.duties.reseal).toEqual({ ran: false });
      expect(plaintextScans).toBe(0);
      expect(plaintextCount(opened.f, "cloud_v3_pages")).toBe(plaintextPages);
    } finally {
      opened.f.db.close();
    }
  },
  timeout,
);

test(
  "only an alarm rewraps a rotated project key and the previous key becomes unnecessary",
  async () => {
    const oldKek = newKey();
    const opened = await openCloud(oldKek);
    try {
      const c = canaries();
      await writeCanaries(opened.run, c);
      const oldWrap = platformKeyWrap({ CLOUD_KEK_CURRENT: oldKek })!;
      const nextKek = newKey();
      const rotating = platformKeyWrap({
        CLOUD_KEK_CURRENT: nextKek,
        CLOUD_KEK_PREVIOUS: oldKek,
      })!;
      const keyId = () =>
        opened.f.db
          .query<{ kek_id: string }, []>(`SELECT kek_id FROM ${V3_DEK}`)
          .get()!.kek_id;
      expect(keyId()).toBe(oldWrap.kekId);
      opened.f.env.CLOUD_KEK_CURRENT = nextKek;
      opened.f.env.CLOUD_KEK_PREVIOUS = oldKek;
      opened.f.restart();
      await readCanaries(opened.run, c);
      expect(keyId()).toBe(oldWrap.kekId);
      await opened.f.alarm();
      expect(keyId()).toBe(rotating.kekId);
      delete opened.f.env.CLOUD_KEK_PREVIOUS;
      opened.f.restart();
      await readCanaries(opened.run, c);
    } finally {
      opened.f.db.close();
    }
  },
  timeout,
);

test(
  "a failed rewrap is logged without key material and the project still opens",
  async () => {
    const oldKek = newKey();
    const opened = await openCloud(oldKek);
    const errors: string[] = [];
    try {
      const c = canaries();
      await writeCanaries(opened.run, c);
      const nextKek = newKey();
      opened.f.env.CLOUD_KEK_CURRENT = nextKek;
      opened.f.env.CLOUD_KEK_PREVIOUS = oldKek;
      opened.f.restart();
      const wrapFailure = new TypeError(`wrap failed ${nextKek}`);
      const encrypt = spyOn(crypto.subtle, "encrypt").mockImplementationOnce(
        () => Promise.reject(wrapFailure),
      );
      const errorLog = spyOn(console, "error").mockImplementation(
        (...args: unknown[]) => {
          errors.push(args.map(String).join(" "));
        },
      );
      try {
        await opened.f.alarm();
      } finally {
        encrypt.mockRestore();
        errorLog.mockRestore();
      }
      const line = errors.find((entry) =>
        entry.includes("project.dek_rewrap_failed"),
      );
      expect(line).toBeDefined();
      expect(line).not.toContain(oldKek);
      expect(line).not.toContain(nextKek);
      const row = opened.f.db
        .query<{ kek_id: string }, []>(`SELECT kek_id FROM ${V3_DEK}`)
        .get()!;
      expect(row.kek_id).toBe(
        platformKeyWrap({ CLOUD_KEK_CURRENT: oldKek })!.kekId,
      );
      await readCanaries(opened.run, c);
    } finally {
      opened.f.db.close();
    }
  },
  timeout,
);

test(
  "sealed and unsealed copies of one project export the same envelopeDigest",
  async () => {
    setSystemTime(Date.parse("2026-11-20T12:00:00.000Z"));
    const source = await openCloud();
    let sealed: Fixture | undefined;
    let unsealed: Fixture | undefined;
    try {
      const c = canaries();
      await writeCanaries(source.run, c);
      const setup = {
        key: source.f.env.V3_SEAL_KEY as string,
        id: String(source.f.context.id),
      };
      unsealed = guardFixture(cloudEnv(), setup);
      sealed = guardFixture(cloudEnv(newKey()), setup);
      cloneFixtureState(source.f, unsealed);
      cloneFixtureState(source.f, sealed);
      await unsealed.alarm();
      await sealed.alarm();
      await checkpointAll(unsealed);
      await checkpointAll(sealed);
      expect(
        tableBodies(unsealed, "cloud_v3_pages").some(
          (body) => typeof body === "string",
        ),
      ).toBe(true);
      expect(
        tableBodies(sealed, "cloud_v3_pages").some(
          (body) => body instanceof Uint8Array,
        ),
      ).toBe(true);
      for (const text of Object.values(c))
        expect(rawHits(sealed, text)).toEqual([]);
      const projectIdentity = "00000000-0000-4000-8000-000000000000";
      const sealedExport = await sealed.send("export", { projectIdentity });
      const unsealedExport = await unsealed.send("export", {
        projectIdentity,
      });
      expect(sealedExport.status).toBe(200);
      expect(unsealedExport.status).toBe(200);
      const sealedManifest = (
        sealedExport.body as {
          value: { manifest: { envelopeDigest?: string } };
        }
      ).value.manifest;
      const unsealedManifest = (
        unsealedExport.body as {
          value: { manifest: { envelopeDigest?: string } };
        }
      ).value.manifest;
      expect(sealedManifest.envelopeDigest).toBe(
        unsealedManifest.envelopeDigest,
      );
      expect((sealedExport.body as { value: { pin: string } }).value.pin).toBe(
        (unsealedExport.body as { value: { pin: string } }).value.pin,
      );
    } finally {
      source.f.db.close();
      sealed?.db.close();
      unsealed?.db.close();
      setSystemTime();
    }
  },
  timeout,
);

test(
  "an exact-limit sealed page and an exact-limit sealed tail window still read",
  () => {
    const { db, storage } = setup();
    bindStorageRowCipher(storage, newCipher());
    db.exec("CREATE TABLE cloud_v3_pages (id TEXT PRIMARY KEY, body BLOB)");
    const exact = "x".repeat(PAGE_BYTES);
    db.run(`INSERT INTO cloud_v3_pages VALUES (?, ?)`, [
      "snapshot:exact",
      sealBody(db, "page", "snapshot:exact", exact),
    ]);
    const exactRow = db.get(
      `SELECT CASE WHEN ${PLAINTEXT_BODY_BYTES}<=${PAGE_BYTES} THEN body END AS body FROM cloud_v3_pages WHERE id=?`,
      ["snapshot:exact"],
    );
    expect(
      openBody(
        db,
        "page",
        "snapshot:exact",
        exactRow!.body as string | Uint8Array,
      ),
    ).toBe(exact);
    const over = `${exact}x`;
    db.run(`INSERT INTO cloud_v3_pages VALUES (?, ?)`, [
      "snapshot:over",
      sealBody(db, "page", "snapshot:over", over),
    ]);
    const overRow = db.get(
      `SELECT CASE WHEN ${PLAINTEXT_BODY_BYTES}<=${PAGE_BYTES} THEN body END AS body FROM cloud_v3_pages WHERE id=?`,
      ["snapshot:over"],
    );
    expect(overRow?.body).toBeNull();
    db.exec(
      "CREATE TABLE cloud_v3_commits (sequence INTEGER PRIMARY KEY, body BLOB)",
    );
    db.run(`INSERT INTO cloud_v3_commits VALUES (?, ?)`, [
      1,
      sealBody(db, "commit", "1", "a".repeat(100)),
    ]);
    db.run(`INSERT INTO cloud_v3_commits VALUES (?, ?)`, [
      2,
      sealBody(db, "commit", "2", "b".repeat(200)),
    ]);
    const tailRows = (sequenceLessThanOrEqual: number) =>
      db.all(
        `SELECT sequence, CASE WHEN sum(${PLAINTEXT_BODY_BYTES}) OVER (ORDER BY sequence)<=${sequenceLessThanOrEqual} THEN body END AS body FROM cloud_v3_commits ORDER BY sequence`,
      );
    const exactTail = tailRows(300);
    expect(exactTail.every((row) => row.body instanceof Uint8Array)).toBe(true);
    expect(
      exactTail.map((row) =>
        openBody(
          db,
          "commit",
          String(row.sequence),
          row.body as string | Uint8Array,
        ),
      ),
    ).toEqual(["a".repeat(100), "b".repeat(200)]);
    const shortTail = tailRows(299);
    expect(shortTail[0]?.body).toBeInstanceOf(Uint8Array);
    expect(shortTail[1]?.body).toBeNull();
  },
  timeout,
);

const noBufferedPages = { get: () => undefined };

async function sealedCheckpointed() {
  const opened = await openCloud(newKey());
  const c = canaries();
  await writeCanaries(opened.run, c);
  for (const id of ["forge-2", "forge-3"]) {
    const created = await opened.run({
      op: "issue.create",
      requestId: `create-${id}`,
      input: { title: `title-${id}` },
      context: { actor },
    });
    expect(created.status).toBe(200);
  }
  await checkpointAll(opened.f);
  opened.f.restart();
  expect((await opened.f.send(probe)).status).toBe(200);
  return opened;
}

function snapshotRecordPage(
  image: ReturnType<typeof recovered>,
): readonly [string, readonly string[]] {
  const byPage = new Map<string, string[]>();
  for (const [key, slot] of image.entries.record) {
    if (!("page" in slot) || !slot.page.startsWith("snapshot:")) continue;
    byPage.set(slot.page, [...(byPage.get(slot.page) ?? []), key]);
  }
  const found = [...byPage.entries()].find(([, keys]) => keys.length > 1);
  if (found === undefined) throw new Error("no shared snapshot record page");
  return found;
}

function countWholePageReads(f: Fixture): string[] {
  const reads: string[] = [];
  const runStatement = f.storage.sql.exec.bind(f.storage.sql);
  f.storage.sql.exec = (statement, ...bindings) => {
    if (statement === "SELECT body FROM cloud_v3_pages WHERE id=?") {
      const pageId = bindings[0];
      if (typeof pageId === "string") reads.push(pageId);
    }
    return runStatement(statement, ...bindings);
  };
  return reads;
}

test(
  "many slots on one sealed page decrypt that page once",
  async () => {
    const opened = await sealedCheckpointed();
    try {
      const db = writableStore(opened.f.storage);
      const image = recovered(db, opened.f.seal());
      image.values.clear();
      const [page, keys] = snapshotRecordPage(image);
      const reads = countWholePageReads(opened.f);
      for (const key of keys)
        expect(
          readV3Value(db, image, "record", key, noBufferedPages),
        ).toBeDefined();
      expect(reads.filter((id) => id === page)).toEqual([page]);
    } finally {
      opened.f.db.close();
    }
  },
  timeout,
);

test(
  "a checkpoint that rewrites a sealed page drops the warm opened-page memo",
  async () => {
    const opened = await sealedCheckpointed();
    try {
      const db = writableStore(opened.f.storage);
      const image = recovered(db, opened.f.seal());
      image.values.clear();
      const [page, keys] = snapshotRecordPage(image);
      const reads = countWholePageReads(opened.f);
      expect(
        readV3Value(db, image, "record", keys[0]!, noBufferedPages),
      ).toBeDefined();
      expect(reads).toEqual([page]);
      const created = await opened.run({
        op: "issue.create",
        requestId: "create-after-warm-read",
        input: { title: "after-warm-read" },
        context: { actor },
      });
      expect(created.status).toBe(200);
      await checkpointV3(
        db,
        opened.f.seal(),
        opened.f.storage,
        image,
        () => {},
        Project.admitLeaseRequest,
      );
      reads.length = 0;
      codeOf(() => readV3Value(db, image, "record", keys[1]!, noBufferedPages));
      expect(reads).toEqual([page]);
    } finally {
      opened.f.db.close();
    }
  },
  timeout,
);
