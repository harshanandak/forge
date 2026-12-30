import { Database } from "bun:sqlite";
import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storageOf } from "../../cloud/conformance/storage.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  appendStreams,
  readStreams,
  type StreamItem,
} from "../../cloud/src/stream-store.ts";
import {
  openStreamOutbox,
  type StreamOutbox,
} from "../../src/assembly/stream-outbox.ts";

setDefaultTimeout(90000);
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
  const open = async () => {
    const box = await openStreamOutbox(root, "me", epoch);
    handles.push(box);
    return box;
  };
  const batches: number[][] = [];
  const send = {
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
  return { root, open, epoch, send, batches, changes, write };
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
  const box = await open();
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
  const again = await open();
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
  await expect(openStreamOutbox(root, "me", "restored")).rejects.toThrow(
    "epoch",
  );
  expect((await open()).waiting()).toHaveLength(1);
});

for (const large of [false, true])
  test(
    large
      ? "8 MiB refuses a new edit without eviction"
      : "1000 waiting edits refuse a new edit without eviction",
    async () => {
      const box = await fixture().open();
      const edit = {
        ...log,
        body: large ? JSON.stringify("x".repeat(32766)) : "null",
      };
      let count = 0;
      while (count < 1001) {
        try {
          box.enqueue("queue", edit);
          count++;
        } catch (error) {
          expect(String(error)).toContain("full");
          break;
        }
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
    const box=await openStreamOutbox(${JSON.stringify(root)},"me","${epoch}");
    box.enqueue("queue",${JSON.stringify(log)});
    const hold=()=>{console.log("ready"); setInterval(()=>{},1000); return new Promise(()=>{})};
    if(${draining})await box.drain({epoch:async()=>"${epoch}",appendIfEpoch:hold});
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
