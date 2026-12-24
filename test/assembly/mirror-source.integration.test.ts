import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readMirrorSource,
  mirrorDelta,
} from "../../src/assembly/mirror-source.ts";

const approved = { id: "local", projectId: "forge" };
const at = "2026-01-01T00:00:00.000Z";
const actor = { kind: "human", id: "owner" };
const work = "forge/work";
const memory = "forge/memory";
const note = { text: "remember", tags: [], links: [], previous: [] };
const issue = {
  id: "work-1",
  title: "first",
  labels: [],
  dependsOn: [],
  createdAt: at,
  status: "open",
};
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mirror-"));
  const path = join(root, "store.sqlite");
  const db = new Database(path);
  db.exec(`CREATE TABLE state_records(namespace TEXT,key TEXT, revision INTEGER,body TEXT,PRIMARY KEY(namespace,key));
CREATE TABLE state_leases(namespace TEXT,subject TEXT,generation INTEGER,body TEXT,PRIMARY KEY(namespace,subject));
CREATE TABLE state_store_generation(id INTEGER,identity TEXT,generation INTEGER);
INSERT INTO state_store_generation VALUES(1,'0123456789abcdef0123456789abcdef',1);
CREATE TABLE state_retention(id INTEGER,sequence INTEGER);
INSERT INTO state_retention VALUES(1,42);`);
  const insert = db.prepare(
    "INSERT OR REPLACE INTO state_records VALUES(?,?,?,?)",
  );
  function put(
    namespace: string,
    key: string,
    value: unknown,
    revision = 1,
    updatedAt = at,
  ) {
    insert.run(
      namespace,
      key,
      revision,
      JSON.stringify({
        namespace,
        key,
        value,
        revision,
        updatedAt,
        updatedBy: actor,
      }),
    );
  }
  put("forge/core-project", "identity", approved);
  return {
    db,
    path,
    put,
    read: (project = approved) =>
      readMirrorSource(path, project, Date.parse(at)),
    files: () =>
      readdirSync(root)
        .sort()
        .map((name) => [name, readFileSync(join(root, name))]),
    [Symbol.dispose]() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("only project content and public lease fields survive a mixed snapshot", async () => {
  using f = fixture();
  f.put(work, "issue:work-1", issue);
  f.put(work, "slots:work-1", { count: 2, next: 0 });
  f.put(work, "comment:work-1:1", {
    id: issue.id,
    body: "update",
    checkpoint: {
      step: "red",
      branch: "topic",
      worktree: "private",
      next: "fix",
    },
  });
  f.put(work, "link:work-1:1", {
    id: issue.id,
    relation: "source",
    url: "https://example.org",
  });
  f.put(memory, "note/000000001", note);
  f.put(memory, "note/000000002", { ...note, scope: "general" });
  f.put(memory, "note/000000003", { ...note, scope: "other" });
  f.put(memory, "decision/000000001", {
    id: "D1",
    number: 1,
    title: "choice",
    text: "yes",
    status: "adopted",
  });
  f.put(memory, "transfer/1", {});
  f.put(memory, "meta/note-counter", 3);
  f.put("forge/check", "runs/1", {});
  for (const [subject, expiresAt] of [
    ["issue:work-1", "2027-01-01T00:00:00.000Z"],
    ["issue:work-2", at],
  ] as const)
    f.db.run("INSERT INTO state_leases VALUES(?,?,?,?)", [
      work,
      subject,
      8,
      JSON.stringify({
        subject,
        expiresAt,
        generation: 8,
        holder: { actor, session: { id: "private" } },
      }),
    ]);
  const result = await f.read();
  expect(result.records.size).toBe(6);
  expect(result.records.get(work + "/lease/issue:work-1")).toEqual({
    subject: "issue:work-1",
    expiresAt: "2027-01-01T00:00:00.000Z",
  });
  expect(result.records.get(work + "/comment:work-1:1")).toEqual({
    updatedAt: at,
    value: { id: issue.id, body: "update", updatedBy: actor },
  });
  expect(result.excluded.get(memory + "/note")).toBe(2);
  expect(result.excluded.get(work + "/slots")).toBe(1);
  expect(result.excluded.get("expired-lease")).toBe(1);
  expect(result.excluded.get(work + "/comment-payload")).toBe(1);
  expect(result.eventHighWaterMark).toBe(42);
  expect((await f.read()).digest).toBe(result.digest);
}, 10000);

test("mismatched approval and unknown families or shapes fail without disclosing bodies", async () => {
  using f = fixture();
  await expect(f.read({ ...approved, id: "other" })).rejects.toThrow(
    "Project identity mismatch",
  );
  f.put(work, "future:private", { text: "secret" });
  await expect(f.read()).rejects.toThrow(
    /^Invalid mirror family unknown-[a-f0-9]{12}$/,
  );
  f.db.run("DELETE FROM state_records WHERE namespace=?", [work]);
  f.put("private-namespace", "private", {});
  await expect(f.read()).rejects.toThrow(
    /^Invalid mirror family unknown-[a-f0-9]{12}$/,
  );
  f.db.run("DELETE FROM state_records WHERE namespace=?", [
    "private-namespace",
  ]);
  f.put(memory, "note/000000001", { ...note, private: "secret" });
  await expect(f.read()).rejects.toThrow(
    /^Invalid mirror family forge\/memory\/note$/,
  );
}, 10000);

test("a reader leaves files byte-identical and sees only committed data during a write", async () => {
  using f = fixture();
  const before = f.files();
  await f.read();
  expect(f.files()).toEqual(before);
  f.db.exec("BEGIN IMMEDIATE");
  f.put(work, "issue:work-1", issue);
  const during = f.files();
  expect((await f.read()).records.size).toBe(0);
  expect(f.files()).toEqual(during);
  f.db.exec("COMMIT");
  expect((await f.read()).records.size).toBe(1);
}, 10000);

test("inventory detects edits, close, delete, older restore and same revision rebuild without events", async () => {
  using f = fixture();
  const key = "issue:work-1";
  const id = work + "/" + key;
  f.put(work, key, issue);
  const initial = await f.read();
  f.put(work, key, issue, 1, "2026-01-02T00:00:00.000Z");
  expect(
    mirrorDelta(initial.inventory, (await f.read()).inventory).upserts,
  ).toEqual([id]);
  f.put(work, key, { ...issue, title: "edited" }, 2);
  const edited = await f.read();
  f.put(
    work,
    key,
    { ...issue, status: "closed", withoutReceipt: "obsolete" },
    3,
  );
  const closed = await f.read();
  f.db.run("DELETE FROM state_records WHERE namespace=?", [work]);
  const deleted = await f.read();
  expect(mirrorDelta(closed.inventory, deleted.inventory)).toEqual({
    deletions: [id],
    upserts: [],
  });
  f.put(work, key, { ...issue, title: "rebuilt" });
  const rebuilt = await f.read();
  for (const [a, b] of [
    [initial, edited],
    [edited, closed],
    [closed, initial],
    [deleted, initial],
    [initial, rebuilt],
  ] as const)
    expect(mirrorDelta(a.inventory, b.inventory)).toEqual({
      deletions: [],
      upserts: [id],
    });
  expect(mirrorDelta(initial.inventory, initial.inventory)).toEqual({
    deletions: [],
    upserts: [],
  });
}, 10000);

test("16000 project notes stay below 192 MiB additional resident memory at return", async () => {
  using f = fixture();
  f.db.transaction(() => {
    for (let i = 1; i <= 16000; i++)
      f.put(memory, "note/" + String(i).padStart(9, "0"), {
        ...note,
        text: "x".repeat(256) + i,
      });
  })();
  const before = process.memoryUsage.rss();
  const result = await f.read();
  expect(result.inventory.size).toBe(16000);
  expect(process.memoryUsage.rss() - before).toBeLessThan(192 * 1024 * 1024);
}, 30000);

test("WAL reads preserve all bytes with an open writer and after last close", async () => {
  using f = fixture();
  f.db.exec("PRAGMA journal_mode=WAL");
  f.put(work, "issue:work-1", issue);
  const openFiles = f.files();
  const child = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import {readMirrorSource} from ${JSON.stringify(new URL("../../src/assembly/mirror-source.ts", import.meta.url).href)}
 const result=await readMirrorSource(${JSON.stringify(f.path)},${JSON.stringify(approved)},${Date.parse(at)})
 console.log(result.records.size)`,
    ],
    { timeout: 5000 },
  );
  expect(child.exitCode).toBe(0);
  expect(child.stdout.toString().trim()).toBe("1");
  expect(f.files()).toEqual(openFiles);
  for (const closed of [false, true]) {
    if (closed) f.db.close();
    const before = f.files();
    expect((await f.read()).records.get(work + "/issue:work-1")).toEqual({
      updatedAt: at,
      value: issue,
    });
    expect(f.files()).toEqual(before);
  }
}, 10000);
test("memory projects only hosted fields and omits forgotten and deleted text", async () => {
  using f = fixture();
  const visible = {
    text: "current",
    tags: [],
    links: [],
    kind: "brainstorm",
    date: "2026-01-01",
    scope: "forge",
    createdAt: at,
    changedAt: at,
    proposedForget: true,
  };
  const approval = { by: "owner", at, quote: "private" };
  f.put(memory, "note/000000001", {
    ...visible,
    previous: [{ text: "private" }],
    approval,
    rawTrail: ["private"],
  });
  f.put(memory, "note/000000002", { ...note, deleted: true });
  f.put(memory, "note/000000003", { ...note, forgotten: note });
  const decision = {
    number: 1,
    id: "D1",
    text: "choice",
    title: "title",
    status: "adopted",
    proposedAt: at,
    rawTrail: ["reference"],
  };
  f.put(memory, "decision/000000001", {
    ...decision,
    approval,
    pendingDocTargets: ["private"],
  });
  const { records } = await f.read();
  expect(records.size).toBe(2);
  expect(records.get(memory + "/note/000000001")).toEqual({
    updatedAt: at,
    value: visible,
  });
  expect(records.get(memory + "/decision/000000001")).toEqual({
    updatedAt: at,
    value: decision,
  });
}, 10000);
