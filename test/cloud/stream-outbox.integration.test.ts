import { streamReply } from "../../cloud/src/stream-route.ts";
import { createCloudHttp } from "../../src/adapters/http/index.ts";
import { streamSender } from "../../src/assembly/stream-sender.ts";
import { entry } from "../assembly/cloud-fixture.ts";
import { Database } from "bun:sqlite";
import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storageOf } from "../../cloud/conformance/storage.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  appendStreams,
  BODY_BYTES,
  readStreams,
  type StreamItem,
} from "../../cloud/src/stream-store.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  openStreamOutbox,
  OutboxRecordFailure,
  type StreamOutbox,
} from "../../src/assembly/stream-outbox.ts";

setDefaultTimeout(30000);
const { origin, project } = entry(Date.now());
const destination = { origin, project };
const log = {
  scope: "project",
  block: "io.example/test",
  name: "events",
  author: "owner",
  body: "null",
  kind: "log",
} as const;
const record = {
  ...log,
  name: "notes",
  kind: "record",
  key: "a",
  base: 0,
  body: '"mine"',
} as const;
const roots: string[] = [];
const handles: StreamOutbox[] = [];
const homes: Database[] = [];
afterEach(async () => {
  for (const box of handles.splice(0)) await box.close();
  for (const sql of homes.splice(0)) sql.close();
  for (const path of roots.splice(0))
    rmSync(path, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "forge-outbox-"));
  roots.push(root);
  const sql = new Database(":memory:");
  homes.push(sql);
  const db = writableStore(storageOf(sql).storage);
  const write = (items: readonly StreamItem[]) =>
    appendStreams(db, { FORGE_HOME_STREAMS: "1" }, items);
  const epoch = write([
    { ...record, device: "other", sequence: 1, body: '"winner"' },
  ])[0]!.epoch;
  const open = async (known = epoch) => {
    const box = await openStreamOutbox(root, "me", known, destination);
    handles.push(box);
    return box;
  };
  const batches: number[][] = [];
  const send = {
    ...destination,
    epoch: () => Promise.resolve(epoch),
    appendIfEpoch(expected: string, items: readonly StreamItem[]) {
      expect(expected).toBe(epoch);
      batches.push(items.map((i) => i.sequence));
      return Promise.resolve(
        write(items).map((r, i) => ({
          ...r,
          device: items[i]!.device,
          sequence: items[i]!.sequence,
        })),
      );
    },
  };
  const changes = () => {
    const page = readStreams(db);
    if (page.restart) throw new Error("restart");
    return page.changes.slice(1).map((c) => c.item);
  };
  return { db, root, open, epoch, send, batches, changes, write };
}

for (const [label, secret] of [
  ["AWS", "AKIA" + "A".repeat(16)],
  ["GitHub", "ghp_" + "b".repeat(24)],
  ["environment", "DB_PASSWORD=" + "c".repeat(16) + "1"],
  ["assignment", 'api_key = "' + "d".repeat(16) + '2"'],
] as const) {
  test(`refuses multiline ${label} keys and values before persistence`, async () => {
    const { root, open } = fixture();
    const box = await open();
    const text = "refused-note\n" + secret;
    for (const value of [
      text,
      { [text]: true },
      [{ note: text }],
      [{ [text]: null }],
    ]) {
      const body = JSON.stringify(value);
      expect(() => box.enqueue("queue", { ...log, body })).toThrow(
        /^Refusing secret in offline edit$/,
      );
    }
    expect(box.waiting()).toEqual([]);
    const body = JSON.stringify("ordinary\nsecond line\nthird line");
    expect(box.enqueue("queue", { ...log, body })).toBe(1);
    await box.close();
    const file = readFileSync(join(root, "stream-outbox.sqlite"));
    expect(file.includes("refused-note")).toBe(false);
    expect(file.includes(secret)).toBe(false);
  });
}

test("refusal, oversized UTF-8, malformed JSON and secrets consume no sequence", async () => {
  const box = await fixture().open();
  expect(() => box.enqueue("refuse", record)).toThrow("refuses");
  expect(() =>
    box.enqueue("queue", { ...log, body: JSON.stringify("猫".repeat(11000)) }),
  ).toThrow("byte");
  expect(() => box.enqueue("queue", { ...log, body: "invalid" })).toThrow(
    "JSON",
  );
  expect(() =>
    box.enqueue("queue", { ...record, deleted: true, body: '"payload"' }),
  ).toThrow("Deleted stream item cannot carry a body");
  for (const body of [
    '"ghp_' + "a".repeat(24) + '"',
    '"\\u0067hp_' + "b".repeat(24) + '"',
  ])
    expect(() => box.enqueue("queue", { ...log, body })).toThrow("secret");
  expect(box.waiting()).toEqual([]);
  expect(box.enqueue("queue", log)).toBe(1);
});

test("lost reply retries identical ordered batches once and resumes after empty restart", async () => {
  const { open, send, batches, changes } = fixture();
  const box = await open("");
  for (let n = 0; n < 65; n++)
    box.enqueue("queue", { ...log, body: String(n) });
  await expect(
    box.drain({
      ...send,
      async appendIfEpoch(...args) {
        await send.appendIfEpoch(...args);
        throw new Error("lost");
      },
    }),
  ).rejects.toThrow("lost");
  await box.close();
  const again = await open("");
  expect(await again.drain(send)).toBe(66);
  expect(batches.map((b) => b.length)).toEqual([64, 64, 1]);
  expect(batches[0]).toEqual(batches[1]);
  expect(changes().map((i) => i.body)).toEqual(
    Array.from({ length: 65 }, (_, n) => String(n)),
  );
  expect(again.waiting()).toEqual([]);
  await again.close();
  const empty = await open();
  expect(await empty.drain(send)).toBe(66);
  expect(empty.enqueue("queue", log)).toBe(66);
});

test("wrong count, order, identity, epoch or tx leaves the entire batch for replay", async () => {
  const { open, send } = fixture();
  const box = await open();
  box.enqueue("queue", log);
  box.enqueue("queue", log);
  for (const fault of [
    "short",
    "reverse",
    "device",
    "sequence",
    "epoch",
    "txSeq",
  ]) {
    await expect(
      box.drain({
        ...send,
        async appendIfEpoch(...args) {
          const replies = await send.appendIfEpoch(...args);
          if (fault === "short") return replies.slice(1);
          if (fault === "reverse") return replies.reverse();
          return replies.map((reply) => ({ ...reply, [fault]: 0 }));
        },
      }),
    ).rejects.toThrow();
    expect(box.waiting()).toHaveLength(2);
  }
  expect(await box.drain(send)).toBe(3);
});

test("conflict and successors stay parked across restart while unrelated keys advance past gaps", async () => {
  const { open, send, changes, write } = fixture();
  const box = await open();
  box.enqueue("queue", record);
  box.enqueue("queue", { ...record, base: 1, body: '"later"' });
  box.enqueue("queue", { ...record, key: "b" });
  box.enqueue("queue", log);
  expect(await box.drain(send)).toBe(3);
  await box.close();
  const next = await open();
  expect(next.waiting().map((w) => [w.item.body, w.conflict])).toEqual([
    ['"mine"', { revision: 1, body: '"winner"' }],
    ['"later"', null],
  ]);
  expect(() => write([next.waiting()[1]!.item])).toThrow("increase");
  expect(next.enqueue("queue", { ...record, base: 1 })).toBe(5);
  next.enqueue("queue", { ...record, name: "another" });
  expect(await next.drain(send)).toBe(4);
  expect(changes().map((i) => i.sequence)).toEqual([3, 4, 6]);
  expect(next.waiting()).toHaveLength(3);
});

test("restored epoch stops before append and cannot replace the persisted binding", async () => {
  const { open, send, batches, root } = fixture();
  const box = await open();
  box.enqueue("queue", log);
  await expect(
    box.drain({ ...send, epoch: () => Promise.resolve("restored") }),
  ).rejects.toThrow("epoch");
  expect(batches).toEqual([]);
  await box.close();
  await expect(
    openStreamOutbox(root, "me", "restored", destination),
  ).rejects.toThrow("epoch");
  expect((await open()).waiting()).toHaveLength(1);
});

for (const large of [false, true])
  test(
    large
      ? "8 MiB refuses a new edit without eviction"
      : "1000 waiting edits refuse a new edit without eviction",
    async () => {
      const f = fixture();
      const box = await f.open();
      const edit = {
        ...log,
        body: large ? JSON.stringify("x".repeat(32766)) : "null",
      };
      let count: number;
      if (large) {
        box.enqueue("queue", edit);
        const sql = new Database(join(f.root, "stream-outbox.sqlite"));
        try {
          const row = sql
            .query<{ item: string }, []>("SELECT item FROM pending WHERE seq=1")
            .get();
          const item = JSON.parse(String(row?.item)) as StreamItem;
          const itemBytes = Buffer.byteLength(
            JSON.stringify({ ...item, sequence: 1000 }),
          );
          const prefill = Math.floor(
            (8 * 1024 * 1024 - 4 * itemBytes) / itemBytes,
          );
          sql.transaction(() => {
            const insert = sql.prepare(
              "INSERT INTO pending VALUES(?,?,?,NULL)",
            );
            for (let sequence = 2; sequence <= prefill; sequence++)
              insert.run(sequence, JSON.stringify({ ...item, sequence }), null);
            insert.finalize();
            sql.run("UPDATE cursor SET sequence=?", [prefill]);
          })();
          count = prefill;
        } finally {
          sql.close();
        }
        while (count < 1001) {
          try {
            box.enqueue("queue", edit);
            count++;
          } catch (error) {
            expect(String(error)).toContain("full");
            break;
          }
        }
      } else {
        box.enqueue("queue", edit);
        const sql = new Database(join(f.root, "stream-outbox.sqlite"));
        try {
          const row = sql
            .query<{ item: string }, []>("SELECT item FROM pending WHERE seq=1")
            .get();
          const item = JSON.parse(String(row?.item)) as StreamItem;
          sql.transaction(() => {
            const insert = sql.prepare(
              "INSERT INTO pending VALUES(?,?,?,NULL)",
            );
            for (let sequence = 2; sequence <= 999; sequence++)
              insert.run(sequence, JSON.stringify({ ...item, sequence }), null);
            insert.finalize();
            sql.run("UPDATE cursor SET sequence=?", [999]);
          })();
        } finally {
          sql.close();
        }
        box.enqueue("queue", edit);
        expect(() => box.enqueue("queue", edit)).toThrow("full");
        count = 1000;
      }
      if (!large) expect(count).toBe(1000);
      const rows = box.waiting();
      expect(rows).toHaveLength(count);
      if (large) {
        const bytes = rows.reduce(
          (sum, row) => sum + Buffer.byteLength(JSON.stringify(row.item)),
          0,
        );
        expect(bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
        expect(
          bytes +
            Buffer.byteLength(
              JSON.stringify({ ...edit, device: "me", sequence: count + 1 }),
            ),
        ).toBeGreaterThan(8 * 1024 * 1024);
      }
      expect(rows[0]?.item.sequence).toBe(1);
      expect(rows.at(-1)?.item.sequence).toBe(count);
      if (!large) {
        expect(await box.drain(f.send)).toBe(1001);
        expect(box.waiting()).toEqual([]);
        expect(f.changes()).toHaveLength(1000);
      }
    },
  );

for (const draining of [false, true])
  test(
    draining
      ? "competing process cannot pass an active drain and killing the holder releases the lock"
      : "kill between save and send, then replace the replica and recover the private file",
    async () => {
      const { open, root, epoch, send, changes } = fixture();
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
    import {openStreamOutbox} from "./src/assembly/stream-outbox.ts";
    const box=await openStreamOutbox(${JSON.stringify(root)},"me","${epoch}",${JSON.stringify(destination)});
    box.enqueue("queue",${JSON.stringify(log)});
    const hold=()=>{console.log("ready"); setInterval(()=>{},1000); return new Promise(()=>{})};
    if(${draining})await box.drain({...${JSON.stringify(destination)},epoch:async()=>"${epoch}",appendIfEpoch:hold});
    else hold();
  `,
        ],
        { stdout: "pipe", stderr: "inherit" },
      );
      try {
        const ready = await child.stdout.getReader().read();
        expect(new TextDecoder().decode(ready.value).trim()).toBe("ready");
        if (draining) {
          const rival = await open();
          rival.enqueue("queue", log);
          await expect(rival.drain(send)).rejects.toThrow();
          expect(changes()).toEqual([]);
        }
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
      const copy = join(root, "replica.sqlite");
      writeFileSync(copy, "old");
      rmSync(copy);
      writeFileSync(copy, "rebuilt");
      if (process.platform !== "win32")
        expect(statSync(join(root, "stream-outbox.sqlite")).mode & 0o077).toBe(
          0,
        );
      const box = await open();
      expect(await box.drain(send)).toBe(draining ? 3 : 2);
      expect(changes().map((i) => i.sequence)).toEqual(draining ? [1, 2] : [1]);
    },
  );

function connected(f: ReturnType<typeof fixture>, fault = "", device = "me") {
  const key = entry(Date.now(), { device });
  const http = createCloudHttp({
    origin: key.origin,
    project: key.project,
    ...(fault === "timeout" ? { timeoutMs: 20 } : {}),
    async fetch(url, init) {
      expect(init.headers.authorization).toBe("Bearer " + key.token);
      const route = url.split("/").slice(-2).join("/");
      const append = route === "streams/append";
      if (append) {
        if (fault === "restore")
          f.db.run("UPDATE stream_home SET epoch='restored'");
        if (fault === "timeout") return new Promise<Response>(() => {});
        if (["401", "403", "503"].includes(fault))
          return Response.json({ ok: false }, { status: Number(fault) });
        if (fault === "held")
          return Response.json(
            {
              ok: false,
              error: {
                code: "INPUT_CONFLICT",
                message: "The project is held for migration",
                retry: "never",
              },
            },
            { status: 409 },
          );
        if (fault === "not-live")
          return Response.json(
            {
              ok: false,
              error: {
                code: "INPUT_CONFLICT",
                message: "The restored project is stopped",
                retry: "never",
              },
            },
            { status: 409 },
          );
        if (fault === "paused")
          return Response.json(
            {
              ok: false,
              error: {
                code: "INPUT_CONFLICT",
                message: "The project is stopped",
                retry: "never",
              },
            },
            { status: 409 },
          );
        if (fault === "full")
          return Response.json(
            {
              ok: false,
              error: {
                code: "STORAGE_LIMIT_EXCEEDED",
                message: "Home stream change byte limit",
                retry: "never",
              },
            },
            { status: 503 },
          );
        if (fault === "bad-edit")
          return Response.json(
            {
              ok: false,
              error: {
                code: "INPUT_INVALID",
                message: "Invalid stream item",
                retry: "never",
              },
            },
            { status: 400 },
          );
        if (fault === "unknown")
          return Response.json(
            {
              ok: false,
              error: {
                code: "OTHER_CODE",
                message: "Unexpected refusal",
                retry: "never",
              },
            },
            { status: 418 },
          );
      }
      const answer = streamReply(
        f.db,
        route,
        init.body!,
        { device, approver: "owner" },
        true,
      );
      if (append && fault === "lost") throw new Error("answer lost");
      return Response.json(answer.body, { status: answer.status });
    },
  });
  return streamSender({
    key,
    http,
    credentials: { lookup: () => key },
    now: Date.now,
  });
}

test("an unsafe home revision cannot invalidate a queued successor", async () => {
  const { open, epoch, send } = fixture();
  const box = await open();
  const base = Number.MAX_SAFE_INTEGER;
  box.enqueue("queue", { ...record, base });
  box.enqueue("queue", record);
  const before = box.waiting();
  await expect(
    box.drain({
      ...send,
      appendIfEpoch() {
        return Promise.resolve([
          { device: "me", sequence: 1, epoch, txSeq: 2, revision: base + 1 },
        ]);
      },
    }),
  ).rejects.toThrow("Unexpected home revision");
  expect(box.waiting()).toEqual(before);
});

test("same-key successor uses the committed revision even after a lost answer and restart", async () => {
  const f = fixture();
  const box = await f.open();
  for (const body of ['"first"', '"second"'])
    box.enqueue("queue", { ...record, key: "b", body });
  await expect(box.drain(connected(f, "lost"))).rejects.toThrow();
  expect(f.changes()).toHaveLength(1);
  expect(box.waiting()).toHaveLength(2);
  await box.close();
  const reopened = await f.open();
  expect(await reopened.drain(connected(f))).toBe(3);
  expect(f.changes()).toMatchObject([
    { base: 0, body: '"first"', device: "me", sequence: 1 },
    { base: 1, body: '"second"', device: "me", sequence: 2 },
  ]);
  expect(reopened.waiting()).toEqual([]);
});

test("route conflict preserves winner and parks both edits while another key arrives", async () => {
  const f = fixture();
  const box = await f.open();
  box.enqueue("queue", record);
  box.enqueue("queue", { ...record, body: '"second"' });
  box.enqueue("queue", { ...record, key: "b" });
  expect(await box.drain(connected(f))).toBe(2);
  expect(box.waiting().map((w) => w.conflict)).toEqual([
    { revision: 1, body: '"winner"' },
    null,
  ]);
  expect(f.changes()).toMatchObject([{ key: "b", sequence: 3 }]);
});

for (const [fault, message] of [
  ["restore", "epoch"],
  ["timeout", "timed out"],
  ["401", "revoked"],
  ["403", "writable"],
  ["503", "refused"],
  ["held", "held for migration"],
  ["not-live", "restored project is stopped"],
  ["paused", "project is stopped"],
  ["full", "change byte limit"],
  ["bad-edit", "Invalid stream item"],
  ["unknown", "refused"],
  ["device", "different device"],
] as const)
  test(`stream append ${fault} leaves the queue intact and writes nothing`, async () => {
    const f = fixture();
    const box = await f.open();
    box.enqueue("queue", log);
    await expect(
      box.drain(connected(f, fault, fault === "device" ? "other" : "me")),
    ).rejects.toThrow(message);
    expect(box.waiting()).toHaveLength(1);
    expect(f.changes()).toEqual([]);
    if (fault !== "restore") expect(await box.drain(connected(f))).toBe(2);
  });

test("an oversized re-encoded body leaves the next edit free to drain", async () => {
  const f = fixture();
  const box = await f.open();
  const body = `[${Array(6000).fill("1e-6").join(",")}]`;
  expect(() => box.enqueue("queue", { ...log, body })).toThrow(
    "Stream body byte limit",
  );
  expect(box.waiting()).toEqual([]);
  expect(box.enqueue("queue", log)).toBe(1);
  expect(await box.drain(connected(f))).toBe(2);
  expect(f.changes().map((item) => item.body)).toEqual(["null"]);
});

test("a re-encoded body just below the byte limit reaches the home unchanged", async () => {
  const f = fixture();
  const box = await f.open();
  const body = `[${"1e-6,".repeat(3640)}"abc"]`;
  const saved = JSON.stringify(JSON.parse(body));
  expect(Buffer.byteLength(saved)).toBe(BODY_BYTES - 1);
  box.enqueue("queue", { ...log, body });
  expect(box.waiting()[0]?.item.body).toBe(saved);
  expect(await box.drain(connected(f))).toBe(2);
  expect(f.changes()[0]?.body).toBe(saved);
  expect(box.waiting()).toEqual([]);
});

test("large logs fit the route byte limit across multiple batches", async () => {
  const f = fixture();
  const box = await f.open();
  for (let i = 0; i < 18; i++)
    box.enqueue("queue", { ...log, body: JSON.stringify("x".repeat(32766)) });
  expect(await box.drain(connected(f))).toBe(19);
  expect(f.changes().length).toBeGreaterThan(0);
  expect(box.waiting()).toEqual([]);
});

function freshFixture() {
  const root = mkdtempSync(join(tmpdir(), "forge-outbox-fresh-"));
  roots.push(root);
  const sql = new Database(":memory:");
  homes.push(sql);
  const db = writableStore(storageOf(sql).storage);
  const open = async (device = "me", epoch = "") => {
    const box = await openStreamOutbox(root, device, epoch, destination);
    handles.push(box);
    return box;
  };
  const connect = (
    device = "me",
    opts: {
      beforeWrite?: () => void;
      approver?: string;
      afterRead?: () => void;
      afterAppend?: () => void;
    } = {},
  ) => {
    const key = entry(Date.now(), { device });
    const http = createCloudHttp({
      origin: key.origin,
      project: key.project,
      fetch(url, init) {
        const route = url.split("/").slice(-2).join("/");
        const answer = streamReply(
          db,
          route,
          init.body!,
          { device, approver: opts.approver ?? "owner" },
          true,
          opts.beforeWrite,
        );
        if (route === "streams/read") opts.afterRead?.();
        if (route === "streams/append") opts.afterAppend?.();
        return Promise.resolve(
          Response.json(answer.body, { status: answer.status }),
        );
      },
    });
    return streamSender({
      key,
      http,
      credentials: { lookup: () => key },
      now: Date.now,
    });
  };
  const changes = () => {
    const page = readStreams(db);
    if (page.restart) throw new Error("restart");
    return page.changes.map((c) => c.item);
  };
  return { root, sql, db, open, connect, changes };
}

test("queue and route agree on every odd edit", async () => {
  const cases: readonly {
    label: string;
    accepted: boolean;
    edit: Record<string, unknown>;
    device?: string;
    author?: string;
  }[] = [
    {
      label: "depth-64-array",
      accepted: true,
      edit: { ...log, body: "[".repeat(64) + "]".repeat(64) },
    },
    {
      label: "depth-65-array",
      accepted: false,
      edit: { ...log, body: "[".repeat(65) + "]".repeat(65) },
    },
    {
      label: "depth-64-object",
      accepted: true,
      edit: { ...log, body: '{"a":'.repeat(63) + "[]" + "}".repeat(63) },
    },
    {
      label: "depth-65-object",
      accepted: false,
      edit: { ...log, body: '{"a":'.repeat(64) + "[]" + "}".repeat(64) },
    },
    {
      label: "depth-65-mixed",
      accepted: false,
      edit: {
        ...log,
        body: '{"a":['.repeat(32) + "{" + "}" + "]}".repeat(32),
      },
    },
    {
      label: "depth-65-in-string",
      accepted: true,
      edit: { ...log, body: JSON.stringify("[".repeat(65)) },
    },
    {
      label: "body-exact-bytes",
      accepted: true,
      edit: { ...log, body: JSON.stringify("x".repeat(BODY_BYTES - 2)) },
    },
    {
      label: "body-over-bytes",
      accepted: false,
      edit: { ...log, body: JSON.stringify("x".repeat(BODY_BYTES - 1)) },
    },
    {
      label: "body-utf8-exact",
      accepted: true,
      edit: { ...log, body: JSON.stringify("é".repeat(BODY_BYTES / 2 - 1)) },
    },
    {
      label: "body-utf8-over",
      accepted: false,
      edit: { ...log, body: JSON.stringify("é".repeat(BODY_BYTES / 2)) },
    },
    {
      label: "duplicate-keys",
      accepted: true,
      edit: { ...log, body: '{"a":1,"a":2}' },
    },
    {
      label: "body-empty",
      accepted: false,
      edit: { ...log, body: "" },
    },
    {
      label: "body-whitespace",
      accepted: false,
      edit: { ...log, body: "   " },
    },
    {
      label: "body-trailing-comma",
      accepted: false,
      edit: { ...log, body: "[1,]" },
    },
    {
      label: "body-unquoted-key",
      accepted: false,
      edit: { ...log, body: "{a:1}" },
    },
    {
      label: "body-escaped-surrogate",
      accepted: true,
      edit: { ...log, body: '"\\uD800"' },
    },
    {
      label: "body-literal-surrogate",
      accepted: true,
      edit: { ...log, body: '"\uD800"' },
    },
    {
      label: "deleted-null",
      accepted: true,
      edit: { ...record, deleted: true, body: "null" },
    },
    {
      label: "deleted-spaced-null",
      accepted: false,
      edit: { ...record, deleted: true, body: " null " },
    },
    {
      label: "deleted-non-null",
      accepted: false,
      edit: { ...record, deleted: true, body: '"x"' },
    },
    {
      label: "deleted-type-null",
      accepted: false,
      edit: { ...record, deleted: null, body: "null" },
    },
    {
      label: "name-empty",
      accepted: false,
      edit: { ...log, name: "" },
    },
    {
      label: "name-upper",
      accepted: false,
      edit: { ...log, name: "Events" },
    },
    {
      label: "name-digit-start",
      accepted: false,
      edit: { ...log, name: "1events" },
    },
    {
      label: "name-double-hyphen",
      accepted: false,
      edit: { ...log, name: "a--b" },
    },
    {
      label: "name-trailing-hyphen",
      accepted: false,
      edit: { ...log, name: "a-" },
    },
    {
      label: "name-underscore",
      accepted: false,
      edit: { ...log, name: "a_b" },
    },
    {
      label: "name-256",
      accepted: true,
      edit: { ...log, name: "a".repeat(256) },
    },
    {
      label: "name-257",
      accepted: false,
      edit: { ...log, name: "a".repeat(257) },
    },
    {
      label: "key-empty",
      accepted: false,
      edit: { ...record, key: "" },
    },
    {
      label: "key-256",
      accepted: true,
      edit: { ...record, key: "k".repeat(256) },
    },
    {
      label: "key-257",
      accepted: false,
      edit: { ...record, key: "k".repeat(257) },
    },
    {
      label: "key-surrogate",
      accepted: false,
      edit: { ...record, key: "\uD800" },
    },
    {
      label: "author-empty",
      accepted: false,
      author: "",
      edit: { ...log, author: "" },
    },
    {
      label: "author-256",
      accepted: true,
      author: "a".repeat(256),
      edit: { ...log, author: "a".repeat(256) },
    },
    {
      label: "author-257",
      accepted: false,
      author: "a".repeat(257),
      edit: { ...log, author: "a".repeat(257) },
    },
    {
      label: "author-surrogate",
      accepted: false,
      author: "\uD800",
      edit: { ...log, author: "\uD800" },
    },
    {
      label: "device-256",
      accepted: true,
      device: "d".repeat(256),
      edit: { ...log },
    },
    {
      label: "device-257",
      accepted: false,
      device: "d".repeat(257),
      edit: { ...log },
    },
    {
      label: "device-surrogate",
      accepted: false,
      device: "\uD800",
      edit: { ...log },
    },
    {
      label: "base-negative",
      accepted: false,
      edit: { ...record, base: -1 },
    },
    {
      label: "base-float",
      accepted: false,
      edit: { ...record, base: 1.5 },
    },
    {
      label: "base-unsafe",
      accepted: false,
      edit: { ...record, base: Number.MAX_SAFE_INTEGER + 1 },
    },
    {
      label: "base-zero",
      accepted: true,
      edit: { ...record, base: 0 },
    },
    {
      label: "block-bad",
      accepted: false,
      edit: { ...log, block: "bad" },
    },
    {
      label: "block-number",
      accepted: false,
      edit: { ...log, block: 123 },
    },
    {
      label: "scope-bad",
      accepted: false,
      edit: { ...log, scope: "other" },
    },
    {
      label: "kind-bad",
      accepted: false,
      edit: { ...log, kind: "other" },
    },
    {
      label: "log-with-key",
      accepted: false,
      edit: { ...log, key: "k" },
    },
    {
      label: "log-with-base",
      accepted: false,
      edit: { ...log, base: 0 },
    },
    {
      label: "log-with-deleted",
      accepted: false,
      edit: { ...log, deleted: false },
    },
    {
      label: "extra-field",
      accepted: false,
      edit: { ...log, extra: true },
    },
  ];
  for (const row of cases) {
    const f = freshFixture();
    const device = row.device ?? "me";
    const author = row.author ?? "owner";
    const box = await f.open(device, "");
    let queueAccepted = true;
    try {
      box.enqueue("queue", row.edit as Parameters<StreamOutbox["enqueue"]>[1]);
    } catch {
      queueAccepted = false;
    }
    const { author: _a, ...wireItem } = row.edit;
    let routeAccepted: boolean;
    try {
      const reply = streamReply(
        f.db,
        "streams/append",
        JSON.stringify({
          expectedEpoch: "",
          items: [{ ...wireItem, sequence: 1 }],
        }),
        { device, approver: author },
        true,
      );
      routeAccepted = reply.status === 200;
    } catch {
      routeAccepted = false;
    }
    expect({
      label: row.label,
      queueAccepted,
      routeAccepted,
    }).toEqual({
      label: row.label,
      queueAccepted: row.accepted,
      routeAccepted: row.accepted,
    });
    if (!row.accepted) expect(box.waiting()).toEqual([]);
  }
});

test("unbound queue reads without writing and binds atomically on first append to empty home", async () => {
  const f = freshFixture();
  const emptyImage = f.sql.serialize();
  const sender = f.connect();
  expect(await sender.epoch()).toBe("");
  expect(f.sql.serialize()).toEqual(emptyImage);
  const box = await f.open("me", "");
  box.enqueue("queue", { ...log, body: '"first"' });
  expect(await box.drain(sender)).toBe(1);
  const createdEpoch = String(f.db.get("SELECT epoch FROM stream_home")?.epoch);
  expect(createdEpoch.length).toBeGreaterThan(0);
  expect(f.changes()).toMatchObject([{ body: '"first"', sequence: 1 }]);
  expect(box.waiting()).toEqual([]);
  await box.close();
  await (await f.open("me", "")).close();
  await expect(f.open("me", "other")).rejects.toThrow("epoch");
  const rebound = await f.open("me", createdEpoch);
  rebound.enqueue("queue", { ...log, body: '"second"' });
  expect(await rebound.drain(sender)).toBe(2);
  expect(f.changes()).toMatchObject([
    { body: '"first"', sequence: 1 },
    { body: '"second"', sequence: 2 },
  ]);
});

test("unbound queue retries after lost first reply and stores once under the created epoch", async () => {
  const f = freshFixture();
  const box = await f.open("me", "");
  box.enqueue("queue", { ...record, body: '"once"' });
  await expect(
    box.drain(
      f.connect("me", {
        afterAppend() {
          throw new Error("answer lost");
        },
      }),
    ),
  ).rejects.toThrow("the request failed");
  expect(f.changes()).toHaveLength(1);
  const createdEpoch = String(f.db.get("SELECT epoch FROM stream_home")?.epoch);
  expect(box.waiting()).toHaveLength(1);
  await box.close();
  const reopened = await f.open("me", "");
  expect(await reopened.drain(f.connect("me"))).toBe(1);
  expect(f.changes()).toMatchObject([
    { body: '"once"', device: "me", sequence: 1 },
  ]);
  expect(String(f.db.get("SELECT epoch FROM stream_home")?.epoch)).toBe(
    createdEpoch,
  );
  await reopened.close();
  const bound = await f.open("me", createdEpoch);
  expect(bound.waiting()).toEqual([]);
});

test("two unbound devices starting together both succeed under one epoch", async () => {
  const f = freshFixture();
  const rootB = mkdtempSync(join(tmpdir(), "forge-outbox-fresh-b-"));
  roots.push(rootB);
  const boxA = await f.open("dev-a", "");
  const boxB = await openStreamOutbox(rootB, "dev-b", "", destination);
  handles.push(boxB);
  boxA.enqueue("queue", { ...log, body: '"from-a"' });
  boxB.enqueue("queue", { ...log, body: '"from-b"' });
  const senderA = f.connect("dev-a");
  const senderB = f.connect("dev-b");
  expect(await senderA.epoch()).toBe("");
  expect(await senderB.epoch()).toBe("");
  expect(await boxA.drain(senderA)).toBe(1);
  const createdEpoch = String(f.db.get("SELECT epoch FROM stream_home")?.epoch);
  await expect(
    boxB.drain({
      ...destination,
      epoch: () => Promise.resolve(""),
      appendIfEpoch: (expected, items) =>
        senderB.appendIfEpoch(expected, items),
    }),
  ).rejects.toThrow("epoch");
  expect(boxB.waiting()).toHaveLength(1);
  expect(await boxB.drain(senderB)).toBe(2);
  expect(String(f.db.get("SELECT epoch FROM stream_home")?.epoch)).toBe(
    createdEpoch,
  );
  expect(f.changes()).toMatchObject([
    { device: "dev-a", body: '"from-a"', sequence: 1 },
    { device: "dev-b", body: '"from-b"', sequence: 1 },
  ]);
});

test("restore between read and append refuses unbound first write and never rebinds a bound queue", async () => {
  const f = freshFixture();
  const box = await f.open("me", "");
  box.enqueue("queue", { ...log, body: '"from-me"' });
  await expect(
    box.drain(
      f.connect("me", {
        afterRead() {
          appendStreams(f.db, { FORGE_HOME_STREAMS: "1" }, [
            { ...log, device: "other", sequence: 1, body: '"restored"' },
          ]);
        },
      }),
    ),
  ).rejects.toThrow("epoch");
  expect(f.changes()).toMatchObject([{ device: "other", body: '"restored"' }]);
  expect(box.waiting()).toHaveLength(1);
  const restoredEpoch = String(
    f.db.get("SELECT epoch FROM stream_home")?.epoch,
  );
  expect(await box.drain(f.connect("me"))).toBe(2);
  await expect(
    box.drain({
      ...destination,
      epoch: () => Promise.resolve(""),
      appendIfEpoch: (expected, items) =>
        f.connect("me").appendIfEpoch(expected, items),
    }),
  ).rejects.toThrow("epoch");
  await box.close();
  await (await f.open("me", "")).close();
  const bound = await f.open("me", restoredEpoch);
  expect(bound.waiting()).toEqual([]);
});

test("killed program after server commit and before local save recovers idempotently under the created epoch", async () => {
  const f = freshFixture();
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import {openStreamOutbox} from "./src/assembly/stream-outbox.ts";
    const box=await openStreamOutbox(${JSON.stringify(f.root)},"me","",${JSON.stringify(destination)});
    box.enqueue("queue",${JSON.stringify({ ...log, body: '"saved"' })});
    await box.drain({
      ...${JSON.stringify(destination)},
      epoch: async () => "",
      appendIfEpoch: async () => {
        console.log("committed");
        setInterval(()=>{},1000);
        return new Promise(()=>{});
      },
    });
  `,
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  let createdEpoch: string;
  try {
    const ready = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value).trim()).toBe("committed");
    createdEpoch = appendStreams(
      f.db,
      { FORGE_HOME_STREAMS: "1" },
      [{ ...log, device: "me", sequence: 1, body: '"saved"' }],
      undefined,
      undefined,
      "",
    )[0]!.epoch;
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  const reopened = await f.open("me", "");
  expect(await reopened.drain(f.connect("me"))).toBe(1);
  expect(f.changes()).toHaveLength(1);
  expect(String(f.db.get("SELECT epoch FROM stream_home")?.epoch)).toBe(
    createdEpoch,
  );
  await reopened.close();
  await (await f.open("me", "")).close();
  expect((await f.open("me", createdEpoch)).waiting()).toEqual([]);
});

test("unbound queue against held claim or disabled streams answers as before without creating home", async () => {
  const f = freshFixture();
  const box = await f.open("me", "");
  box.enqueue("queue", log);
  await expect(
    box.drain(
      f.connect("me", {
        beforeWrite() {
          throw new Error("held");
        },
      }),
    ),
  ).rejects.toThrow();
  expect(f.db.all("SELECT name FROM sqlite_schema")).toEqual([]);
  expect(box.waiting()).toHaveLength(1);
});

test("unbound queue binds to an existing epoch before parking a conflict", async () => {
  const f = freshFixture();
  appendStreams(f.db, { FORGE_HOME_STREAMS: "1" }, [
    { ...record, device: "other", sequence: 1, body: '"winner"' },
  ]);
  const existingEpoch = String(
    f.db.get("SELECT epoch FROM stream_home")?.epoch,
  );
  const box = await f.open("me", "");
  box.enqueue("queue", record);
  box.enqueue("queue", { ...record, key: "b", body: '"ok"' });
  expect(await box.drain(f.connect("me"))).toBe(2);
  expect(box.waiting().map((w) => w.conflict)).toEqual([
    { revision: 1, body: '"winner"' },
  ]);
  await box.close();
  await (await f.open("me", "")).close();
  expect((await f.open("me", existingEpoch)).waiting()).toHaveLength(1);
});

function withOutboxDb<T>(root: string, run: (db: Database) => T): T {
  const local = new Database(join(root, "stream-outbox.sqlite"));
  try {
    return run(local);
  } finally {
    local.close();
  }
}

async function captureFailure(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected drain to fail");
}

test("local write failure after first confirmed batch reports OutboxRecordFailure with receipts and retries without doubling", async () => {
  const { root, open, send, epoch, changes } = fixture();
  const box = await open();
  box.enqueue("queue", { ...log, body: '"one"' });
  box.enqueue("queue", { ...log, body: '"two"' });
  const beforeCursor = withOutboxDb(root, (local) =>
    local.query("SELECT device, epoch, sequence, tx FROM cursor").get(),
  );
  let sent: readonly {
    device: string;
    sequence: number;
    epoch: string;
    txSeq: number;
    revision: number;
  }[] = [];
  const failure = await captureFailure(() =>
    box.drain({
      ...send,
      async appendIfEpoch(expected, items) {
        const replies = await send.appendIfEpoch(expected, items);
        sent = replies;
        withOutboxDb(root, (local) =>
          local.exec(
            "CREATE TRIGGER fail_cursor BEFORE UPDATE ON cursor BEGIN SELECT RAISE(FAIL, 'disk full'); END",
          ),
        );
        return replies;
      },
    }),
  );
  expect(failure).toBeInstanceOf(OutboxRecordFailure);
  expect(failure).toBeInstanceOf(ForgeFailure);
  if (failure instanceof OutboxRecordFailure) {
    expect(failure.name).toBe("OutboxRecordFailure");
    expect(failure.error.code).toBe("OUTBOX_ACK_NOT_RECORDED");
    expect(failure.error.retry).toBe("reconcile_first");
    expect(failure.error.message).toContain("saved");
    expect(failure.error.message).toContain("queued");
    expect(failure.error.message).toContain("without doubling");
    expect(failure.error.message).not.toContain(root);
    expect(failure.error.observed).toEqual({ receipts: sent });
    expect(failure.receipts).toEqual(sent);
    expect(String(failure.cause)).toContain("disk full");
  }
  expect(box.waiting().map((w) => w.item.sequence)).toEqual([1, 2]);
  expect(
    withOutboxDb(root, (local) =>
      local.query("SELECT device, epoch, sequence, tx FROM cursor").get(),
    ),
  ).toEqual(beforeCursor);
  withOutboxDb(root, (local) => local.exec("DROP TRIGGER fail_cursor"));
  expect(await box.drain(send)).toBe(3);
  expect(box.waiting()).toEqual([]);
  expect(changes().map((c) => c.body)).toEqual(['"one"', '"two"']);
  expect(
    withOutboxDb(root, (local) =>
      local.query("SELECT epoch, tx FROM cursor").get(),
    ),
  ).toEqual({ epoch, tx: 3 });
});

test("local write failure in second batch keeps the first batch recorded", async () => {
  const { root, open, send, batches, changes } = fixture();
  const box = await open();
  for (let n = 0; n < 65; n++)
    box.enqueue("queue", { ...log, body: String(n) });
  let secondReceipts: readonly {
    device: string;
    sequence: number;
    epoch: string;
    txSeq: number;
    revision: number;
  }[] = [];
  const failure = await captureFailure(() =>
    box.drain({
      ...send,
      async appendIfEpoch(expected, items) {
        const replies = await send.appendIfEpoch(expected, items);
        if (batches.length === 2) {
          secondReceipts = replies;
          withOutboxDb(root, (local) =>
            local.exec(
              "CREATE TRIGGER fail_cursor BEFORE UPDATE ON cursor BEGIN SELECT RAISE(FAIL, 'database is locked'); END",
            ),
          );
        }
        return replies;
      },
    }),
  );
  expect(failure).toBeInstanceOf(OutboxRecordFailure);
  if (failure instanceof OutboxRecordFailure) {
    expect(failure.error.code).toBe("OUTBOX_ACK_NOT_RECORDED");
    expect(failure.error.observed).toEqual({ receipts: secondReceipts });
    expect(failure.receipts).toEqual(secondReceipts);
    expect(String(failure.cause)).toContain("locked");
  }
  expect(box.waiting().map((w) => w.item.sequence)).toEqual([65]);
  expect(
    withOutboxDb(root, (local) => local.query("SELECT tx FROM cursor").get()),
  ).toEqual({ tx: 65 });
  withOutboxDb(root, (local) => local.exec("DROP TRIGGER fail_cursor"));
  expect(await box.drain(send)).toBe(66);
  expect(box.waiting()).toEqual([]);
  expect(changes().map((c) => c.body)).toEqual(
    Array.from({ length: 65 }, (_, n) => String(n)),
  );
});

test("wrong receipt and wrong revision stay plain errors instead of OutboxRecordFailure", async () => {
  const { open, send } = fixture();
  const box = await open();
  box.enqueue("queue", { ...record, key: "b" });
  const badRevision = await captureFailure(() =>
    box.drain({
      ...send,
      async appendIfEpoch(...args) {
        const replies = await send.appendIfEpoch(...args);
        return replies.map((r) => ({ ...r, revision: record.base + 2 }));
      },
    }),
  );
  expect(badRevision).not.toBeInstanceOf(ForgeFailure);
  expect((badRevision as Error).message).toBe("Unexpected home revision");
  const badReceipt = await captureFailure(() =>
    box.drain({
      ...send,
      async appendIfEpoch(...args) {
        const replies = await send.appendIfEpoch(...args);
        return replies.map((r) => ({ ...r, txSeq: 0 }));
      },
    }),
  );
  expect(badReceipt).not.toBeInstanceOf(ForgeFailure);
  expect((badReceipt as Error).message).toBe("Unexpected home receipt");
});

test("local write failure when recording a conflict reports OutboxRecordFailure and keeps the edit queued", async () => {
  const { root, db, open, connect } = freshFixture();
  appendStreams(db, { FORGE_HOME_STREAMS: "1" }, [
    { ...record, device: "other", sequence: 1, body: '"winner"' },
  ]);
  const box = await open("me", "");
  box.enqueue("queue", record);
  const sender = connect("me");
  const failure = await captureFailure(() =>
    box.drain({
      ...destination,
      epoch: () => sender.epoch(),
      async appendIfEpoch(expected, items) {
        withOutboxDb(root, (local) =>
          local.exec(
            "CREATE TRIGGER fail_conflict BEFORE UPDATE OF winner ON pending BEGIN SELECT RAISE(FAIL, 'disk full'); END",
          ),
        );
        return sender.appendIfEpoch(expected, items);
      },
    }),
  );
  expect(failure).toBeInstanceOf(OutboxRecordFailure);
  if (failure instanceof OutboxRecordFailure) {
    expect(failure.name).toBe("OutboxRecordFailure");
    expect(failure.error.code).toBe("OUTBOX_CONFLICT_NOT_RECORDED");
    expect(failure.error.retry).toBe("reconcile_first");
    expect(failure.error.message).toContain("conflict");
    expect(failure.error.message).toContain("queued");
    expect(failure.error.message).not.toContain(root);
    expect(failure.receipts).toEqual([]);
    expect(String(failure.cause)).toContain("disk full");
  }
  expect(box.waiting().map((w) => [w.item.sequence, w.conflict])).toEqual([
    [1, null],
  ]);
  withOutboxDb(root, (local) => local.exec("DROP TRIGGER fail_conflict"));
  expect(await box.drain(sender)).toBe(0);
  expect(box.waiting().map((w) => w.conflict)).toEqual([
    { revision: 1, body: '"winner"' },
  ]);
});

test("lost first reply leaves the offline queue bound across a home restore", async () => {
  const { open, send, batches, changes } = fixture();
  const box = await open("");
  box.enqueue("queue", log);
  await expect(
    box.drain({
      ...send,
      async appendIfEpoch(...args) {
        await send.appendIfEpoch(...args);
        throw new Error("lost");
      },
    }),
  ).rejects.toThrow("lost");
  expect(changes()).toHaveLength(1);
  await box.close();
  const offline = await open("");
  await expect(
    offline.drain({ ...send, epoch: () => Promise.resolve("restored") }),
  ).rejects.toThrow("Home epoch changed");
  expect(batches).toEqual([[1]]);
  expect(offline.waiting()).toHaveLength(1);
});

test("failed epoch persistence prevents the first append", async () => {
  const { root, open, send, batches } = fixture();
  const box = await open("");
  box.enqueue("queue", log);
  withOutboxDb(root, (local) =>
    local.exec(
      "CREATE TRIGGER fail_binding BEFORE UPDATE OF epoch ON cursor BEGIN SELECT RAISE(FAIL, 'disk full'); END",
    ),
  );
  await expect(box.drain(send)).rejects.toThrow("disk full");
  expect(batches).toEqual([]);
  expect(box.waiting()).toHaveLength(1);
});

for (const scope of ["user", "project"] as const)
  test(`same device cannot send another person's ${scope} queue`, async () => {
    const { open, connect, changes } = freshFixture();
    const box = await open();
    box.enqueue("queue", { ...log, scope });
    await expect(
      box.drain(connect("me", { approver: "other" })),
    ).rejects.toThrow("Stream author");
    expect(changes()).toEqual([]);
    expect(box.waiting()).toHaveLength(1);
    await box.drain(connect());
    await box.drain(connect());
    expect(changes()).toEqual([{ ...log, scope, device: "me", sequence: 1 }]);
  });

test("authorless items inherit token identity and a later mismatch blocks the batch", () => {
  const { db, changes } = freshFixture();
  const { author: _author, ...legacy } = log;
  const first = { ...legacy, sequence: 1 };
  const append = (items: unknown[]) =>
    streamReply(
      db,
      "streams/append",
      JSON.stringify({ items }),
      { device: "me", approver: "owner" },
      true,
    );
  const reply = append([first, { ...log, sequence: 2, author: "other" }]);
  expect(reply.status).toBe(400);
  expect(JSON.stringify(reply.body)).not.toMatch(/owner|other/);
  expect(changes()).toEqual([]);
  expect(append([first]).status).toBe(200);
  expect(changes()[0]?.author).toBe("owner");
});

for (const prefix of ["g", "\\u0067"])
  test(`only screened JSON survives duplicate keys with prefix ${prefix}`, async () => {
    const { open, send, changes } = fixture();
    const box = await open();
    const body = `{"x":"${prefix}hp_${"b".repeat(24)}","x":2.5,"a":1e3}`;
    box.enqueue("queue", { ...log, body });
    const clean = '{"x":2.5,"a":1000}';
    expect(box.waiting()[0]?.item.body).toBe(clean);
    await box.drain(send);
    expect(changes()[0]?.body).toBe(clean);
  });

test("unsafe integers cannot silently round", async () => {
  const box = await fixture().open();
  expect(() =>
    box.enqueue("queue", { ...log, body: "9007199254740993" }),
  ).toThrow();
});

test("a secret winner leaves only its revision alongside the pending edit", async () => {
  const { open, send, write } = fixture();
  write([
    {
      ...record,
      device: "other",
      sequence: 2,
      base: 1,
      body: JSON.stringify("ghp_" + "b".repeat(24)),
    },
  ]);
  const box = await open();
  box.enqueue("queue", record);
  await box.drain(send);
  expect(box.waiting()[0]?.conflict).toEqual({ revision: 2, body: null });
});

for (const literal of ["1234567890123456.1", "1e-400"])
  test(`offline amount ${literal} reaches the home exactly as online`, async () => {
    const f = fixture();
    const body = `{"amount":${literal}}`;
    const sender = connected(f);
    await connected(f, "", "online").appendIfEpoch(f.epoch, [
      { ...log, body, device: "online", sequence: 1 },
    ]);
    expect(f.changes().at(-1)?.body).toBe(body);
    const box = await f.open();
    box.enqueue("queue", { ...log, body });
    expect(box.waiting()[0]?.item.body).toBe(body);
    await box.drain(sender);
    expect(f.changes().at(-1)?.body).toBe(body);
  });

test("a busy queue gives retry guidance without consuming a sequence", async () => {
  const { root, open } = fixture();
  const box = await open();
  withOutboxDb(root, (db) => {
    db.exec(
      "CREATE TRIGGER busy BEFORE INSERT ON pending BEGIN SELECT RAISE(FAIL, 'database is locked'); END",
    );
    expect(() => box.enqueue("queue", log)).toThrow(/UNAVAILABLE.*try again/u);
    db.exec("DROP TRIGGER busy");
  });
  expect(box.enqueue("queue", log)).toBe(1);
});

test("offline destination survives restart and refuses a different project or origin before reading", async () => {
  const f = fixture();
  const box = await f.open("");
  box.enqueue("queue", log);
  await box.close();
  const reopened = await f.open("");
  for (const wrong of [
    { ...destination, project: "other" },
    { ...destination, origin: "https://other.example" },
  ]) {
    let reads = 0;
    await expect(
      reopened.drain({
        ...f.send,
        ...wrong,
        epoch: () => {
          reads++;
          return Promise.resolve(f.epoch);
        },
      }),
    ).rejects.toThrow("project");
    expect(reads).toBe(0);
    await expect(openStreamOutbox(f.root, "me", "", wrong)).rejects.toThrow(
      "project",
    );
  }
  expect(reopened.waiting()).toHaveLength(1);
  expect(await reopened.drain(connected(f))).toBe(2);
});

test("legacy pending edits without a destination cannot be claimed by a project", async () => {
  const f = fixture();
  const box = await f.open("");
  box.enqueue("queue", log);
  await box.close();
  withOutboxDb(f.root, (db) => db.exec("DROP TABLE destination"));
  await expect(f.open("")).rejects.toThrow("no recorded project");
  withOutboxDb(f.root, (db) => {
    expect(db.query("SELECT seq FROM pending").all()).toEqual([{ seq: 1 }]);
  });
});
