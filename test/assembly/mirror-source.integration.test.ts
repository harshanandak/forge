import { filterMirrorSource } from "../../src/assembly/mirror-filter.ts";
import { stateMigrations } from "../../src/core/state/migrations.ts";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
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
function fixture(through = stateMigrations.length) {
  const root = mkdtempSync(join(tmpdir(), "mirror-"));
  const path = join(root, "store.sqlite");
  const db = new Database(path);
  db.exec("CREATE TABLE state_migrations(id TEXT PRIMARY KEY NOT NULL)");
  for (const migration of stateMigrations.slice(0, through)) {
    for (const sql of migration.statements) db.exec(sql);
    db.run("INSERT INTO state_migrations VALUES(?)", [migration.id]);
  }
  if (through >= 6) db.exec("UPDATE state_retention SET sequence=42");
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
    root,
    put,
    read: (project = approved) =>
      readMirrorSource(path, project, Date.parse(at)),
    rows: () =>
      db.query("SELECT * FROM state_records ORDER BY namespace,key").all(),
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
  expect((await f.read()).sourceDigest).toBe(result.sourceDigest);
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

test("a reader leaves records unchanged and sees only committed data during a write", async () => {
  using f = fixture();
  const before = f.rows();
  await f.read();
  expect(f.rows()).toEqual(before);
  f.db.exec("BEGIN IMMEDIATE");
  f.put(work, "issue:work-1", issue);
  const during = f.rows();
  expect((await f.read()).records.size).toBe(0);
  expect(f.rows()).toEqual(during);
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
    mirrorDelta(initial.sourceInventory, (await f.read()).sourceInventory)
      .upserts,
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
  expect(mirrorDelta(closed.sourceInventory, deleted.sourceInventory)).toEqual({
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
    expect(mirrorDelta(a.sourceInventory, b.sourceInventory)).toEqual({
      deletions: [],
      upserts: [id],
    });
  expect(mirrorDelta(initial.sourceInventory, initial.sourceInventory)).toEqual(
    {
      deletions: [],
      upserts: [],
    },
  );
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
  expect(result.sourceInventory.size).toBe(16000);
  expect(process.memoryUsage.rss() - before).toBeLessThan(192 * 1024 * 1024);
}, 30000);

test("a WAL commit between identity and record reads appears only in the next snapshot", async () => {
  using f = fixture();
  f.db.exec("PRAGMA journal_mode=WAL");
  const commit = f.db.transaction(() => {
    f.put(work, "issue:work-1", issue);
    f.db.exec("UPDATE state_retention SET sequence=43");
  });
  const first = await f.read({
    id: approved.id,
    get projectId() {
      commit();
      return approved.projectId;
    },
  });
  expect(first.records.size).toBe(0);
  expect(first.eventHighWaterMark).toBe(42);
  const before = f.rows();
  const next = await f.read();
  expect(next.records.size).toBe(1);
  expect(next.eventHighWaterMark).toBe(43);
  expect(f.rows()).toEqual(before);
}, 10000);

test("a WAL store opens after its last connection closes", async () => {
  using f = fixture();
  f.db.exec("PRAGMA journal_mode=WAL");
  f.put(work, "issue:work-1", issue);
  f.db.close();
  const before = readdirSync(f.root);
  expect((await f.read()).records.get(work + "/issue:work-1")).toEqual({
    updatedAt: at,
    value: issue,
  });
  expect(readdirSync(f.root)).toEqual(before);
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

test("a pre-generation store retains its files and legacy content", async () => {
  using f = fixture(12);
  const closed = { ...issue, body: "password=pretend7", status: "closed" };
  f.put(work, "issue:work-1", closed);
  f.put(work, "attempt:obsolete", null);
  f.put(work, "selection:old:key", false);
  f.put(work, "link:work-1:1", {
    id: issue.id,
    relation: "source",
    url: "old/path",
  });
  f.db.close();
  const files = () =>
    readdirSync(f.root).map((name) => [name, readFileSync(join(f.root, name))]);
  const before = files();
  const result = await f.read();
  expect(files()).toEqual(before);
  expect(result.records.get(work + "/issue:work-1")).toEqual({
    updatedAt: at,
    value: closed,
  });
  expect(filterMirrorSource(result).report.byReason.suspicious).toBe(1);
  expect(result.excluded.get(work + "/attempt")).toBe(1);
  expect(result.excluded.get(work + "/selection")).toBe(1);
  expect(Object.fromEntries(result.legacy)).toEqual({
    WORK_VALUE_CLOSE_EVIDENCE: 1,
    WORK_VALUE_URL: 1,
  });
}, 10000);

test("a missing retention migration is identified", async () => {
  using f = fixture(5);
  await expect(f.read()).rejects.toThrow("006_state_retention");
}, 10000);

test("legacy close evidence cannot mask a malformed issue", async () => {
  using f = fixture();
  f.put(work, "issue:work-1", { ...issue, status: "closed", title: 42 });
  await expect(f.read()).rejects.toThrow(
    "Invalid mirror family forge/work/issue",
  );
}, 10000);

test("filtered snapshot emits only closed issue fields and omits all forbidden records and markers", async () => {
  using f = fixture();
  f.put(work, "issue:work-1", {
    ...issue,
    status: "closed",
    kind: "task",
    body: "SRC_BODY_MARK",
    receipt: "SRC_RECEIPT_MARK",
    withoutReceipt: "SRC_WITHOUT_RECEIPT_MARK",
    expectedFiles: ["SRC_EXP_FILE_MARK"],
    actualFiles: ["SRC_ACT_FILE_MARK"],
    filesAt: "c".repeat(40),
    closeReason: "SRC_CLOSE_REASON_MARK",
    prefix: "SRC_PREFIX_MARK",
    parent: "work-2",
    dependsOn: ["work-2"],
  });
  f.put(work, "comment:work-1:1", {
    id: issue.id,
    body: "SRC_COMMENT_MARK",
  });
  f.put(work, "link:work-1:1", {
    id: issue.id,
    relation: "source",
    url: "https://SRC_LINK_MARK.org",
  });
  f.put(memory, "note/000000001", { ...note, text: "SRC_NOTE_MARK" });
  f.put(memory, "decision/000000001", {
    id: "D1",
    number: 1,
    title: "SRC_DECISION_MARK",
    text: "SRC_DECISION_MARK",
    status: "adopted",
  });
  f.db.run("INSERT INTO state_leases VALUES(?,?,?,?)", [
    work,
    "issue:work-1",
    1,
    JSON.stringify({
      subject: "issue:work-1",
      expiresAt: "2027-01-01T00:00:00.000Z",
      generation: 1,
      holder: { actor, session: { id: "SRC_SESSION_MARK" } },
    }),
  ]);
  const snapshot = await f.read();
  const filtered = filterMirrorSource(snapshot);
  expect([...filtered.records.keys()]).toEqual([work + "/issue:work-1"]);
  expect(filtered.records.get(work + "/issue:work-1")).toEqual({
    updatedAt: at,
    value: {
      id: "work-1",
      title: "first",
      status: "closed",
      labels: [],
      parent: "work-2",
      dependsOn: ["work-2"],
      createdAt: at,
    },
  });
  const exported = JSON.stringify([...filtered.records.entries()]);
  for (const forbidden of [
    "SRC_BODY_MARK",
    "SRC_RECEIPT_MARK",
    "SRC_WITHOUT_RECEIPT_MARK",
    "SRC_EXP_FILE_MARK",
    "SRC_ACT_FILE_MARK",
    "SRC_CLOSE_REASON_MARK",
    "SRC_PREFIX_MARK",
    "SRC_COMMENT_MARK",
    "SRC_LINK_MARK",
    "SRC_NOTE_MARK",
    "SRC_DECISION_MARK",
    "SRC_SESSION_MARK",
  ])
    expect(exported).not.toContain(forbidden);
}, 10000);
