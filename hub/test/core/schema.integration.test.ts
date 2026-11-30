/// <reference types="bun" />

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { HubDb } from "../../src/contract/runtime.ts";
import { createOpenHubDb } from "../../src/core/db.ts";
import {
  createPrivateDirectory,
  createPrivateFile,
  openHubDb,
  protectPath,
} from "../../src/core/index.ts";
import { probeHubSchema } from "../../src/core/schema-probe.ts";
import { readSchemaVersion } from "../../src/core/schema.ts";
import { createSessionStore } from "../../src/core/sessions.ts";
import { deliveryContext } from "../../src/core/context.ts";
import { byConversation } from "../../src/core/thread.ts";
import { baseFixture } from "./base-fixture.ts";
import { configFixture } from "./config-fixture.ts";
import { configPeople } from "./fixture.ts";
import { createTestSchema } from "./ddl.ts";
import { schemaFixture } from "./schema-fixture.ts";

const timeout = 30_000;
const { temp, track, close, cleanup } = schemaFixture();

async function dbPath(): Promise<string> {
  const data = join(realpathSync(temp()), "data");
  expect(await createPrivateDirectory(data)).toBe(true);
  return join(data, "hub.sqlite");
}

afterEach(cleanup);

test(
  "keeps SQLite locking when both schema probe timestamps are whole seconds",
  () => {
    const path = join(temp(), "hub.sqlite");
    writeFileSync(path, "fixture", { mode: 0o600 });
    const before = statSync(path, { bigint: true });
    before.mtimeNs = 1_000_000_000n;
    before.ctimeNs = 2_000_000_000n;
    const version = probeHubSchema(
      path,
      before,
      (filename) => {
        expect(filename).toBe(path);
        return 1;
      },
      true,
    );
    expect(version).toBe(1);
  },
  timeout,
);

function inspectImmutableSchema(inspect: (path: string) => 0 | 1): 0 | 1 {
  const path = join(temp(), "hub.sqlite");
  writeFileSync(path, "fixture", { mode: 0o600 });
  const fractionalTime = new Date("2026-01-01T00:00:00.500Z");
  utimesSync(path, fractionalTime, fractionalTime);
  const before = statSync(path, { bigint: true });
  return probeHubSchema(
    path,
    before,
    (filename) => {
      const uri = new URL(filename);
      expect(uri.protocol).toBe("file:");
      expect(uri.searchParams.get("immutable")).toBe("1");
      expect(fileURLToPath(uri)).toBe(path);
      return inspect(path);
    },
    true,
  );
}

test(
  "immutable schema probe returns the inspector's version for an unchanged database",
  () => {
    expect(inspectImmutableSchema(() => 0)).toBe(0);
  },
  timeout,
);

test(
  "immutable schema probe refuses a database replaced during inspection",
  () => {
    expect(() =>
      inspectImmutableSchema((path) => {
        const replacement = join(dirname(path), "replacement.sqlite");
        writeFileSync(replacement, "fixture", { mode: 0o600 });
        renameSync(replacement, path);
        return 1;
      }),
    ).toThrow("Hub database changed during schema inspection");
  },
  timeout,
);

test(
  "immutable schema probe refuses a database resized during inspection",
  () => {
    expect(() =>
      inspectImmutableSchema((path) => {
        writeFileSync(path, "updated fixture");
        return 1;
      }),
    ).toThrow("Hub database changed during schema inspection");
  },
  timeout,
);

test(
  "immutable schema probe refuses a WAL sidecar created during inspection",
  () => {
    expect(() =>
      inspectImmutableSchema((path) => {
        writeFileSync(path + "-wal", "wal fixture", { mode: 0o600 });
        return 1;
      }),
    ).toThrow("Hub database changed during schema inspection");
  },
  timeout,
);

const t3Tables = ["t3_candidates", "t3_cursor", "t3_incidents", "t3_outbox"];
const v6Objects = [
  "reply_intents_active_thread",
  "t3_origin_reads_pending",
  "reply_intents",
  ...t3Tables.slice(0, 3),
  "t3_origin_reads",
  "t3_outbox",
  "t3_run_items",
];

test(
  "v2 migration preserves queued and outstanding messages from another person",
  async () => {
    const path = await dbPath();
    const file = await createPrivateFile(path);
    if (!file) throw new Error("Expected a private database fixture");
    await file.close();
    const original = track(new DatabaseSync(path));
    createTestSchema(original, 2);
    seedPeopleAndProject(original);
    original.exec(`
      INSERT INTO project_members VALUES ('prj_a','per_a');
      INSERT INTO sessions (session_id,person_id,host,mode,mode_reason,mode_changed_at,created_at,last_seen_at)
      VALUES ('ses_a','per_a','claude','normal','start',1,1,1);
      INSERT INTO inbox_items
        (item_id,dedupe_key,owner_person_id,project_id,kind,sender_kind,sender_person_id,
         sender_name,not_your_owner,text,received_at,delivered_at,delivered_to_session_id,acked_at)
      VALUES ('itm_queued','queued','per_a','prj_a','chat_message','person','per_b','B',1,'queued',1,NULL,NULL,NULL),
        ('itm_owner','owner','per_a','prj_a','agent_message','agent','per_a','A',1,'own',1,NULL,NULL,NULL),
        ('itm_seen','seen','per_a','prj_a','chat_message','person','per_b','B',1,'seen',1,2,'ses_a',NULL),
        ('itm_acked','acked','per_a','prj_a','chat_message','person','per_b','B',1,'acked',1,2,'ses_a',3);
      UPDATE inbox_items SET sender_session_id='ses_a' WHERE item_id='itm_owner';
      INSERT INTO conversations VALUES ('cnv_saved','prj_a','per_a','ses_a','slack','thread','channel',0,'slack',3,1);
      UPDATE inbox_items SET conversation_id='cnv_saved',chat_message_id='prior' WHERE item_id='itm_queued';
      UPDATE inbox_items SET conversation_id='cnv_saved',chat_message_id='seen',context_from_seq=0,context_to_seq=3 WHERE item_id='itm_seen';
      INSERT INTO thread_messages (seq,adapter,chat_thread_id,channel_id,project_id,chat_message_id,kind,person_id,text,created_at)
      VALUES (1,'slack','thread','channel','prj_a','prior','person','per_b','live copy',1),
        (2,'slack','thread','channel','prj_a','context-only','person','per_b','omit me',2)
    `);
    close(original);
    const db = track(openHubDb(path));
    const schema = db
      .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
      .get();
    expect(schema).toEqual({ value: "6" });
    for (const table of t3Tables)
      expect(db.prepare("SELECT * FROM " + table).all()).toEqual([]);
    expect(
      db
        .prepare(
          "SELECT item_id,state,snapshot_text,prompt_state FROM message_holds ORDER BY item_id",
        )
        .all(),
    ).toEqual([
      {
        item_id: "itm_queued",
        state: "legacy",
        snapshot_text: "queued",
        prompt_state: "posted",
      },
      {
        item_id: "itm_seen",
        state: "legacy",
        snapshot_text: "seen",
        prompt_state: "posted",
      },
    ]);
    const config = configFixture();
    const sessions = createSessionStore({
      db,
      config,
      people: configPeople(config.people),
      now: () => 4,
    });
    const session = sessions.session("ses_a");
    if (!session) throw new Error("Expected the existing receiving session");
    expect(
      sessions.deliverable(session, 10).map(({ itemId }) => itemId),
    ).toEqual(["itm_owner", "itm_queued"]);
    const outstanding = sessions.outstanding(session, 10);
    expect(outstanding).toMatchObject([
      {
        itemId: "itm_seen",
        text: "seen",
        deliveredAt: 2,
        deliveredToSessionId: "ses_a",
      },
    ]);
    const f = await baseFixture();
    const ctx = { ...f.context, deps: { ...f.deps, db } };
    const chat = byConversation(db, "cnv_saved")!;
    const saved = deliveryContext(ctx, chat, outstanding[0]!, session, true);
    expect(saved?.entries.map(({ text }) => text)).toEqual(["queued"]);
  },
  timeout,
);

const schemaObjects =
  "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE type IN ('table', 'index') AND name NOT GLOB 'sqlite_*' ORDER BY type, name";

function normalizedSchema(rows: readonly Record<string, unknown>[]) {
  return rows.map((row) => ({ ...row }));
}

function seedPeopleAndProject(db: Pick<HubDb, "exec">): void {
  db.exec(`
    INSERT INTO people (person_id, display_name) VALUES ('per_a', 'A'), ('per_b', 'B');
    INSERT INTO projects (project_id, name, front_person_id) VALUES ('prj_a', 'A', 'per_a');
  `);
}

function insertInbox(db: HubDb) {
  return db.prepare(`
    INSERT INTO inbox_items (item_id, dedupe_key, owner_person_id, kind, sender_kind,
      sender_name, not_your_owner, text, received_at, context_from_seq, context_to_seq)
    VALUES (?, ?, 'per_a', ?, ?, 'sender', ?, 'message', 1, ?, ?)
  `);
}

test(
  "H1: creates the frozen schema and reopens with live, leftover and clean WAL state",
  async () => {
    const path = await dbPath();
    const db = track(openHubDb(path));
    const oracle = track(new Database(await dbPath()));
    createTestSchema(oracle, 6);
    const literal = "CHECK (kind = 'Case Sensitive')";
    expect(normalizedSchema([{ sql: literal }])[0]?.sql).toBe(literal);
    const rows = normalizedSchema(db.prepare(schemaObjects).all());
    expect(rows).toEqual(
      normalizedSchema(
        oracle.query<Record<string, unknown>, []>(schemaObjects).all(),
      ),
    );
    expect(rows.filter(({ type }) => type === "table")).toHaveLength(34);
    const names = new Set(rows.map(({ name }) => name));
    expect(names.has("conversations_thread_person")).toBe(true);
    expect(names.has("conversations_thread")).toBe(false);
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({
      journal_mode: "wal",
    });
    expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({
      foreign_keys: 1,
    });
    expect(
      db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get(),
    ).toEqual({ value: "6" });
    db.exec("PRAGMA wal_autocheckpoint=0");
    seedPeopleAndProject(db);
    const leftover = await dbPath();
    for (const suffix of ["", "-wal", "-shm"])
      writeFileSync(leftover + suffix, readFileSync(path + suffix), {
        mode: 0o600,
      });
    for (const candidate of [path, leftover]) {
      const reopened = track(openHubDb(candidate));
      expect(reopened.prepare("SELECT person_id FROM people").get()).toEqual({
        person_id: "per_a",
      });
      close(reopened);
    }
    close(db);
    expect(protectPath(path, "file")).toBe(true);
    const bytes = readFileSync(path);
    const reopened = track(openHubDb(path));
    expect(normalizedSchema(reopened.prepare(schemaObjects).all())).toEqual(
      rows,
    );
    close(reopened);
    expect(readFileSync(path)).toEqual(bytes);
  },
  timeout,
);

test.each(["read-only", "read-write"] as const)(
  "Database refuses a replacement at the %s open before writing",
  async (phase) => {
    const path = await dbPath();
    const saved = await dbPath();
    const replacement = await dbPath();
    const seed = await createPrivateFile(path);
    if (seed === null) throw new Error("Expected a private database fixture");
    await seed.close();
    const original = track(new Database(path));
    createTestSchema(original);
    close(original);
    const bytes = readFileSync(path);
    writeFileSync(replacement, "", { mode: 0o600 });
    const opens: string[] = [];
    const guardedOpen = createOpenHubDb((target, options) => {
      const mode = options.readOnly ? "read-only" : "read-write";
      opens.push(mode);
      if (mode === phase) {
        renameSync(target, saved);
        renameSync(replacement, target);
      }
      return new DatabaseSync(target, options);
    });
    expect(() => track(guardedOpen(path))).toThrow(
      "Hub database file identity changed",
    );
    expect(opens).toEqual(
      phase === "read-only" ? ["read-only"] : ["read-only", "read-write"],
    );
    expect(readFileSync(saved)).toEqual(bytes);
    expect(readFileSync(path)).toHaveLength(0);
  },
  timeout,
);

test.skipIf(process.platform === "win32")(
  "Database refuses a readable database or sidecar before opening SQLite",
  async () => {
    const path = await dbPath();
    close(track(openHubDb(path)));
    const guardedOpen = createOpenHubDb(() => {
      throw new Error("SQLite was opened before privacy verification");
    });
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const file = path + suffix;
      if (suffix) writeFileSync(file, "sidecar");
      chmodSync(file, 0o644);
      const bytes = readFileSync(file);
      expect(() => guardedOpen(path)).toThrow(
        "Hub database file is not private",
      );
      expect(readFileSync(file)).toEqual(bytes);
      chmodSync(file, 0o600);
    }
    chmodSync(dirname(path), 0o755);
    expect(() => guardedOpen(path)).toThrow(
      "Hub database directory is not private",
    );
  },
  timeout,
);

test(
  "H2: enforces CLI and agent trust checks and refuses a newer schema without writing",
  async () => {
    const path = await dbPath();
    const db = track(openHubDb(path));
    seedPeopleAndProject(db);
    const insert = insertInbox(db);
    expect(() =>
      insert.run("inb_a", "a", "cli_message", "agent", 1, null, null),
    ).toThrow();
    expect(() =>
      insert.run("inb_b", "b", "cli_message", "cli", 0, null, null),
    ).toThrow();
    expect(() =>
      insert.run("inb_c", "c", "agent_message", "agent", 0, null, null),
    ).toThrow();
    expect(
      Number(
        insert.run("inb_d", "d", "cli_message", "cli", 1, null, null).changes,
      ),
    ).toBe(1);
    db.exec("UPDATE meta SET value = '7' WHERE key = 'schema_version'");
    close(db);
    const directory = dirname(path);
    const files = () =>
      readdirSync(directory).map((name) => join(directory, name));
    const before = new Map(files().map((file) => [file, readFileSync(file)]));
    expect(() => close(track(openHubDb(path)))).toThrow(/schema|version/i);
    for (const [file, bytes] of before)
      expect(readFileSync(file)).toEqual(bytes);
    for (const file of files()) {
      if (before.has(file)) continue;
      if (file === path + "-wal") expect(statSync(file).size).toBe(0);
      else expect(file).toBe(path + "-shm");
    }
  },
  timeout,
);

test(
  "refuses an unsupported schema in a crash-leftover WAL without changing data files",
  async () => {
    const path = await dbPath();
    close(track(openHubDb(path)));
    const database = readFileSync(path);
    const writer = fileURLToPath(
      new URL("./schema-crash.fixture.ts", import.meta.url),
    );
    const child = spawnSync(
      process.execPath,
      ["run", "--no-env-file", "--no-install", writer, path],
      { encoding: "utf8", env: {}, timeout: 10_000, windowsHide: true },
    );
    if (child.error) throw child.error;
    expect(child.status).not.toBe(0);

    const files = ["hub.sqlite", "hub.sqlite-shm", "hub.sqlite-wal"];
    const directory = dirname(path);
    expect(readdirSync(directory).sort()).toEqual(files);
    expect(readFileSync(path)).toEqual(database);
    const wal = readFileSync(path + "-wal");
    expect(wal.byteLength).toBeGreaterThan(32);

    throws(() => close(track(openHubDb(path))), {
      name: "Error",
      message: "Unsupported hub database schema version",
    });
    expect(readFileSync(path)).toEqual(database);
    expect(readFileSync(path + "-wal")).toEqual(wal);
    expect(readdirSync(directory).sort()).toEqual(files);
  },
  timeout,
);

test(
  "refuses a marker-only database",
  async () => {
    const path = await dbPath();
    const marker = track(new Database(path));
    marker.exec(
      "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '1')",
    );
    close(marker);
    chmodSync(path, 0o600);
    expect(() => close(track(openHubDb(path)))).toThrow(
      "Hub database schema is incomplete",
    );
  },
  timeout,
);

test(
  "H3: enforces thread identity, context pairs and per-person conversation uniqueness",
  async () => {
    const db = track(openHubDb(await dbPath()));
    seedPeopleAndProject(db);
    const thread = db.prepare(`
    INSERT INTO thread_messages (adapter, chat_thread_id, channel_id, project_id,
      chat_message_id, kind, person_id, text, created_at)
    VALUES ('slack', 'thread', 'channel', 'prj_a', ?, ?, ?, ?, 1)
  `);
    expect(() => thread.run("ref-a", "outsider", null, "visible")).toThrow();
    expect(() => thread.run("ref-b", "person", null, "message")).toThrow();
    expect(() => thread.run("ref-c", "agent", null, "message")).toThrow();
    expect(
      Number(thread.run("ref-d", "person", "per_a", "message").changes),
    ).toBe(1);
    expect(() => thread.run("ref-d", "person", "per_b", "duplicate")).toThrow();
    expect(Number(thread.run(null, "system", null, "first").changes)).toBe(1);
    expect(Number(thread.run(null, "system", null, "second").changes)).toBe(1);
    expect(
      db.prepare("SELECT kind, text FROM thread_messages ORDER BY seq").all(),
    ).toEqual([
      { kind: "person", text: "message" },
      { kind: "system", text: "first" },
      { kind: "system", text: "second" },
    ]);
    expect(() =>
      insertInbox(db).run("inb_a", "a", "cli_message", "cli", 1, 1, null),
    ).toThrow();
    const conversation = db.prepare(`
    INSERT INTO conversations (conversation_id, person_id, adapter, chat_thread_id,
      channel_id, is_direct, created_by, created_at)
    VALUES (?, ?, 'slack', 'thread', 'channel', 0, 'slack', 1)
  `);
    expect(Number(conversation.run("cnv_a", "per_a").changes)).toBe(1);
    expect(() => conversation.run("cnv_b", "per_a")).toThrow();
    expect(Number(conversation.run("cnv_c", "per_b").changes)).toBe(1);
    expect(
      db
        .prepare(
          "SELECT conversation_id FROM conversations ORDER BY conversation_id",
        )
        .all(),
    ).toEqual([{ conversation_id: "cnv_a" }, { conversation_id: "cnv_c" }]);
  },
  timeout,
);

function seedSlackConversation(db: Pick<HubDb, "exec">) {
  db.exec(`
    INSERT INTO people (person_id, display_name, slack_user_id) VALUES ('per_a', 'A', 'U00000001');
    INSERT INTO projects (project_id, name, front_person_id) VALUES ('prj_a', 'A', 'per_a');
    INSERT INTO sessions (session_id, person_id, host, mode, mode_reason, mode_changed_at, created_at, last_seen_at)
    VALUES ('ses_a', 'per_a', 'claude', 'normal', 'start', 1, 1, 1);
    INSERT INTO conversations VALUES ('conv_a', 'prj_a', 'per_a', 'ses_a', 'slack', 'thread', 'channel', 0, 'slack', 4, 1);
    INSERT INTO inbox_items (item_id, dedupe_key, owner_person_id, conversation_id, project_id, kind, sender_kind,
      sender_name, not_your_owner, text, received_at)
    VALUES ('item_a','dedupe','per_a','conv_a','prj_a','chat_message','person','A',0,'Hello',2);
    INSERT INTO reply_owed VALUES ('item_a', 'ses_a', 'conv_a', 0, 2);
    INSERT INTO thread_messages (seq, adapter, chat_thread_id, channel_id, project_id, kind, text, created_at)
    VALUES (4,'slack','thread','channel','prj_a','system','Hello',2),
      (9,'slack','thread','channel','prj_a','system','Removed fixture',2);
    DELETE FROM thread_messages WHERE seq = 9;
    INSERT INTO asks VALUES ('ask_a','prj_a','choice','choice','ses_a','per_a',0,'Question','[]','["per_a"]',
      NULL,'item_a','answered',1,10);
    INSERT INTO ask_deliveries (ask_id,person_id,delivery_state,chat_thread_id,chat_message_id,channel_id,delivered_at)
    VALUES ('ask_a','per_a','delivered','thread','message','channel',2);
    INSERT INTO ask_answers VALUES ('ask_a','first','per_a',3,'button','event',NULL,NULL);
    INSERT INTO answer_attempts (event_key,ask_id,slack_user_id,choice_id,outcome,at)
    VALUES ('event','ask_a','U00000001','first','locked',3);
  `);
}

function insertConversation(
  db: Pick<HubDb, "prepare">,
  adapter: string,
  source: string,
) {
  return db
    .prepare(
      `
    INSERT INTO conversations VALUES ('conv_' || ?, 'prj_a', 'per_a', 'ses_a', ?, 'thread', 'channel', 0, ?, 4, 1)
  `,
    )
    .run(adapter, adapter, source);
}

test(
  "T1A-MIG1 fresh chat tables allow Slack and Telegram and reject foreign adapters",
  async () => {
    const db = track(openHubDb(await dbPath()));
    seedSlackConversation(db);
    expect(insertConversation(db, "telegram", "telegram").changes).toBe(1);
    expect(() => insertConversation(db, "other", "agent")).toThrow("CHECK");
    const post = db.prepare(`
      INSERT INTO thread_messages (adapter, chat_thread_id, channel_id, project_id, kind, text, created_at)
      VALUES (?, 'thread', 'channel', 'prj_a', 'system', 'Hello', 2)
    `);
    expect(post.run("telegram").changes).toBe(1);
    expect(() => post.run("other")).toThrow("CHECK");
  },
  timeout,
);

test(
  "v3 migration adds T3 and reply-intent objects and preserves holds",
  async () => {
    const path = await dbPath();
    const file = await createPrivateFile(path);
    if (!file) throw new Error("Expected a private database fixture");
    await file.close();
    const previous = track(new DatabaseSync(path));
    createTestSchema(previous, 3);
    seedPeopleAndProject(previous);
    previous.exec(`
      INSERT INTO inbox_items
        (item_id,dedupe_key,owner_person_id,kind,sender_kind,sender_person_id,sender_name,not_your_owner,text,received_at)
      VALUES ('itm_saved','saved','per_a','chat_message','person','per_b','B',1,'saved',1);
      INSERT INTO message_holds
        (hold_id,item_id,version,state,owner_person_id,adapter,snapshot_text,snapshot_files_json,prompt_state,created_at,expires_at)
      VALUES ('hold_saved','itm_saved',1,'legacy','per_a','slack','saved','[]','posted',1,2);
    `);
    const before = previous.prepare("SELECT * FROM people").all();
    const holds = previous.prepare("SELECT * FROM message_holds").all();
    const prior = normalizedSchema(previous.prepare(schemaObjects).all());
    const names = new Set(prior.map(({ name }) => name));
    close(previous);
    const db = track(openHubDb(path));
    expect(db.prepare("SELECT * FROM people").all()).toEqual(before);
    expect(db.prepare("SELECT * FROM message_holds").all()).toEqual(holds);
    const after = normalizedSchema(db.prepare(schemaObjects).all());
    expect(after.filter(({ name }) => names.has(name))).toEqual(prior);
    expect(
      after.filter(({ name }) => !names.has(name)).map(({ name }) => name),
    ).toEqual(v6Objects);
    expect(
      db.prepare("SELECT value FROM meta WHERE key='schema_version'").get(),
    ).toEqual({ value: "6" });
  },
  timeout,
);

test.each([false, true])(
  "T1A-MIG2 upgrades a seeded Slack database atomically (injected failure: %s)",
  async (fail) => {
    const path = await dbPath();
    const file = await createPrivateFile(path);
    if (!file) throw new Error("Expected a private database fixture");
    await file.close();
    const original = track(new DatabaseSync(path));
    createTestSchema(original);
    seedSlackConversation(original);
    const tables = original
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name <> 'meta' ORDER BY name",
      )
      .all();
    const queries = tables.map(({ name }) => {
      if (typeof name !== "string" || !/^\w+$/.test(name))
        throw new Error("Unexpected fixture table name");
      const columns = original
        .prepare(`PRAGMA table_info(${name})`)
        .all()
        .map((row) => row.name)
        .join(", ");
      return `SELECT rowid, ${columns} FROM ${name} ORDER BY rowid`;
    });
    const snapshot = (db: Pick<HubDb, "prepare">) =>
      queries.map((sql) => db.prepare(sql).all());
    const before = snapshot(original);
    if (fail)
      original.exec(`
        CREATE TRIGGER stop_upgrade BEFORE UPDATE ON meta WHEN old.key = 'schema_version'
        BEGIN SELECT RAISE(ABORT, 'version update fault'); END
      `);
    close(original);

    if (fail)
      expect(() => track(openHubDb(path))).toThrow("version update fault");
    const db = fail
      ? track(new DatabaseSync(path, { readOnly: true }))
      : track(openHubDb(path));
    expect(snapshot(db)).toEqual(before);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get(),
    ).toEqual({ value: fail ? "1" : "6" });
    if (fail) {
      expect(
        db
          .prepare("SELECT sql FROM sqlite_schema WHERE name = 'conversations'")
          .get()?.sql,
      ).toContain("adapter = 'slack'");
      expect(
        db
          .prepare("PRAGMA table_info(ask_deliveries)")
          .all()
          .map(({ name }) => name),
      ).not.toContain("adapter");
    } else {
      expect(insertConversation(db, "telegram", "telegram").changes).toBe(1);
      expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({
        foreign_keys: 1,
      });
      expect(
        db
          .prepare(
            `
        INSERT INTO thread_messages (adapter, chat_thread_id, channel_id, project_id, kind, text, created_at)
        VALUES ('telegram','thread','channel','prj_a','system','Hello',2)
      `,
          )
          .run().lastInsertRowid,
      ).toBe(10);
    }
  },
  timeout,
);

test(
  "a fresh schema rolls back all objects when the initial stamp fails",
  async () => {
    const path = await dbPath();
    const open = createOpenHubDb(
      (_path, options, filename) =>
        new (class extends DatabaseSync {
          override prepare(sql: string) {
            if (sql.startsWith("INSERT INTO meta"))
              this.exec(`CREATE TEMP TRIGGER stop_stamp BEFORE INSERT ON meta
                WHEN NEW.key='schema_version'
                BEGIN SELECT RAISE(ABORT, 'initial stamp fault'); END`);
            return super.prepare(sql);
          }
        })(filename ?? _path, options),
    );
    expect(() => track(open(path))).toThrow("initial stamp fault");
    const rolledBack = track(new DatabaseSync(path));
    expect(rolledBack.prepare("SELECT name FROM sqlite_schema").all()).toEqual(
      [],
    );
    close(rolledBack);
    const upgraded = track(openHubDb(path));
    expect(Number(readSchemaVersion(upgraded))).toBe(6);
  },
  timeout,
);

const replaceActiveIndex = (definition: string) =>
  `DROP INDEX reply_intents_active_thread;
    CREATE ${definition};`;
const activeIndexKeys = "reply_intents_active_thread ON reply_intents";
const activeIndexPhases = "WHERE phase IN ('prepared','sending','unknown')";

test.each([
  [5, "ALTER TABLE t3_candidates RENAME COLUMN live_seen_at TO missing"],
  [6, "ALTER TABLE reply_intents RENAME COLUMN chat_ref TO missing"],
  [6, "DROP INDEX reply_intents_active_thread"],
  [
    6,
    replaceActiveIndex(
      `INDEX ${activeIndexKeys}(adapter, chat_thread_id) ${activeIndexPhases}`,
    ),
  ],
  [
    6,
    replaceActiveIndex(
      `UNIQUE INDEX ${activeIndexKeys}(chat_thread_id, adapter) ${activeIndexPhases}`,
    ),
  ],
  [
    6,
    replaceActiveIndex(
      `UNIQUE INDEX ${activeIndexKeys}(adapter, chat_thread_id) WHERE phase='prepared'`,
    ),
  ],
] as const)(
  "refuses incomplete version %s (%s)",
  async (version, fault) => {
    const path = await dbPath();
    const file = await createPrivateFile(path);
    if (!file) throw new Error("Expected a private database fixture");
    await file.close();
    const db = track(new DatabaseSync(path));
    createTestSchema(db, version);
    expect(Number(readSchemaVersion(db))).toBe(version);
    db.exec(fault);
    expect(() => readSchemaVersion(db)).toThrow(
      "Hub database schema is incomplete",
    );
  },
  timeout,
);

function migrationSnapshot(db: Pick<HubDb, "prepare">) {
  const schema = db.prepare("SELECT * FROM sqlite_schema ORDER BY rowid").all();
  const rows = schema
    .filter(({ type }) => type === "table")
    .map(({ name }) => {
      if (typeof name !== "string" || !/^\w+$/.test(name))
        throw new Error("Unexpected fixture table name");
      return db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all();
    });
  return { schema, rows };
}

function seedOldReplies(db: DatabaseSync, version: 3 | 4 | 5) {
  seedSlackConversation(db);
  db.exec(`
    INSERT INTO message_holds
      (hold_id,item_id,version,state,owner_person_id,adapter,snapshot_text,
      snapshot_files_json,prompt_state,created_at,expires_at)
    VALUES ('held','item_a',1,'held','per_a','slack','held','[]','posted',1,9),
      ('approved','item_a',2,'approved','per_a','slack','approved','[]','posted',1,9);
  `);
  if (version < 4) return;
  db.exec(`
    INSERT INTO t3_cursor VALUES ('source','front',9);
    INSERT INTO t3_candidates (source_instance,thread_id,run_id,item_id,final,ordinal,text)
    VALUES ('source','front','active','candidate',1,2,'saved candidate');
    INSERT INTO t3_outbox (source_instance,thread_id,run_id,destination,session_id,chat_thread,text,state,items)
    VALUES ('source','front','posted','','ses_a','thread','saved post','posted','["item_a"]'),
      ('source','front','legacy','','ses_a','thread','saved pending','pending','["item_a"]'),
      ('source','front','attempt','','ses_a','thread','saved attempt','posting','["item_a"]'),
      ('source','front','unknown','','ses_a','thread','saved unknown','ambiguous','["item_a"]');
  `);
  if (version === 5)
    db.exec(`
      UPDATE t3_candidates SET live_seen_at=42;
      UPDATE t3_outbox SET notice_state='unknown', notice_retry_at=88 WHERE run_id='unknown';
      INSERT INTO t3_incidents (source_instance,thread_id,kind,opened_at,notice_state,
        notice_retry_at,requested_cursor,snapshot_sequence)
      VALUES ('source','front','replay_unavailable',3,'sent',89,9,12);
    `);
}

test.each([
  [3, "stamp"],
  [3, "DDL"],
  [4, "stamp"],
  [4, "DDL"],
  [5, "stamp"],
  [5, "DDL"],
] as const)(
  "v%s reply migration rolls back on a %s fault and can then upgrade",
  async (version, fault) => {
    const path = await dbPath();
    const file = await createPrivateFile(path);
    if (!file) throw new Error("Expected a private database fixture");
    await file.close();
    const previous = track(new DatabaseSync(path));
    createTestSchema(previous, version);
    seedOldReplies(previous, version);
    if (fault === "stamp")
      previous.exec(`
        CREATE TRIGGER stop_reply_upgrade BEFORE UPDATE ON meta
        WHEN OLD.key='schema_version' BEGIN
          SELECT CASE WHEN EXISTS (SELECT 1 FROM t3_outbox
            WHERE state IN ('pending','posting'))
          THEN RAISE(ABORT, 'stamp preceded quarantine')
          ELSE RAISE(ABORT, 'reply stamp fault') END;
        END
      `);
    const before = migrationSnapshot(previous);
    close(previous);

    const open =
      fault === "stamp"
        ? openHubDb
        : createOpenHubDb(
            (_path, options, filename) =>
              new (class extends DatabaseSync {
                override exec(sql: string) {
                  super.exec(
                    sql.replace(
                      /create table t3_run_items/i,
                      "SELECT * FROM injected_v6_fault; create table t3_run_items",
                    ),
                  );
                }
              })(filename ?? _path, options),
          );
    expect(() => track(open(path))).toThrow(
      fault === "stamp" ? "reply stamp fault" : "injected_v6_fault",
    );
    const rolledBack = track(new DatabaseSync(path));
    expect(migrationSnapshot(rolledBack)).toEqual(before);
    expect(readSchemaVersion(rolledBack)).toBe(version);
    if (fault === "stamp") rolledBack.exec("DROP TRIGGER stop_reply_upgrade");
    close(rolledBack);

    const upgraded = track(openHubDb(path));
    expect(Number(readSchemaVersion(upgraded))).toBe(6);
    expect(upgraded.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      upgraded.prepare("SELECT item_id, answered FROM reply_owed").all(),
    ).toEqual([{ item_id: "item_a", answered: 0 }]);
    expect(
      upgraded
        .prepare("SELECT state FROM message_holds ORDER BY version")
        .all(),
    ).toEqual([{ state: "held" }, { state: "approved" }]);
    expect(upgraded.prepare("SELECT * FROM t3_run_items").all()).toEqual([]);
    expect(upgraded.prepare("SELECT * FROM t3_origin_reads").all()).toEqual([]);
    expect(upgraded.prepare("SELECT * FROM reply_intents").all()).toEqual([]);
    expect(upgraded.prepare("SELECT sequence FROM t3_cursor").all()).toEqual(
      version >= 4 ? [{ sequence: 9 }] : [],
    );
    expect(
      upgraded.prepare("SELECT text, live_seen_at FROM t3_candidates").all(),
    ).toEqual(
      version >= 4
        ? [{ text: "saved candidate", live_seen_at: version === 5 ? 42 : null }]
        : [],
    );
    expect(
      upgraded
        .prepare(
          `SELECT state,text,items,notice_state,notice_retry_at
      FROM t3_outbox ORDER BY run_id`,
        )
        .all(),
    ).toEqual(
      version >= 4
        ? [
            {
              state: "ambiguous",
              text: "saved attempt",
              items: '["item_a"]',
              notice_state: "pending",
              notice_retry_at: 0,
            },
            {
              state: "ambiguous_origin",
              text: "saved pending",
              items: '["item_a"]',
              notice_state: "pending",
              notice_retry_at: 0,
            },
            {
              state: "posted",
              text: "saved post",
              items: '["item_a"]',
              notice_state: "pending",
              notice_retry_at: 0,
            },
            {
              state: "ambiguous",
              text: "saved unknown",
              items: '["item_a"]',
              notice_state: version === 5 ? "unknown" : "pending",
              notice_retry_at: version === 5 ? 88 : 0,
            },
          ]
        : [],
    );
    expect(
      upgraded
        .prepare(
          `SELECT kind, opened_at, notice_state, notice_retry_at,
      requested_cursor, snapshot_sequence FROM t3_incidents`,
        )
        .all(),
    ).toEqual(
      version === 5
        ? [
            {
              kind: "replay_unavailable",
              opened_at: 3,
              notice_state: "sent",
              notice_retry_at: 89,
              requested_cursor: 9,
              snapshot_sequence: 12,
            },
          ]
        : [],
    );
  },
  timeout,
);

test.each([
  [
    "pending",
    "BEFORE UPDATE ON t3_outbox WHEN OLD.state='pending'",
    "quarantine",
  ],
  [
    "posting",
    "BEFORE UPDATE ON t3_outbox WHEN OLD.state='posting'",
    "quarantine",
  ],
  [
    "version stamp",
    "BEFORE UPDATE ON meta WHEN OLD.key='schema_version'",
    "stamp",
  ],
] as const)(
  "an ignored %s migration write aborts and leaves v5 intact",
  async (_case, trigger, message) => {
    const path = await dbPath();
    const file = await createPrivateFile(path);
    if (!file) throw new Error("Expected a private database fixture");
    await file.close();
    const previous = track(new DatabaseSync(path));
    createTestSchema(previous, 5);
    seedOldReplies(previous, 5);
    previous.exec(`CREATE TRIGGER skip_write ${trigger}
      BEGIN SELECT RAISE(IGNORE); END`);
    const before = migrationSnapshot(previous);
    close(previous);
    expect(() => track(openHubDb(path))).toThrow(message);
    const rolledBack = track(new DatabaseSync(path));
    expect(migrationSnapshot(rolledBack)).toEqual(before);
    expect(readSchemaVersion(rolledBack)).toBe(5);
    rolledBack.exec("DROP TRIGGER skip_write");
    close(rolledBack);
    expect(readSchemaVersion(track(openHubDb(path)))).toBe(6);
  },
  timeout,
);

test.each(["foreign keys", "integrity check"] as const)(
  "a failing %s check rolls back v6 before stamping",
  async (fault) => {
    const path = await dbPath();
    const file = await createPrivateFile(path);
    if (!file) throw new Error("Expected a private database fixture");
    await file.close();
    const previous = track(new DatabaseSync(path));
    createTestSchema(previous, 5);
    seedOldReplies(previous, 5);
    if (fault === "foreign keys")
      previous.exec(`PRAGMA foreign_keys=OFF;
        INSERT INTO reply_owed VALUES ('absent_item','ses_a','conv_a',0,2)`);
    previous.exec(`CREATE TRIGGER forbid_stamp BEFORE UPDATE ON meta
      WHEN OLD.key='schema_version'
      BEGIN SELECT RAISE(ABORT,'stamp preceded validation'); END`);
    const before = migrationSnapshot(previous);
    close(previous);
    const open =
      fault === "foreign keys"
        ? openHubDb
        : createOpenHubDb(
            (path, options, filename) =>
              new (class extends DatabaseSync {
                override prepare(sql: string) {
                  return super.prepare(
                    /^PRAGMA integrity_check/i.test(sql)
                      ? "SELECT 'injected fault' AS integrity_check"
                      : sql,
                  );
                }
              })(filename ?? path, options),
          );
    expect(() => track(open(path))).toThrow(fault);
    const rolledBack = track(new DatabaseSync(path));
    expect(migrationSnapshot(rolledBack)).toEqual(before);
    expect(readSchemaVersion(rolledBack)).toBe(5);
  },
  timeout,
);
