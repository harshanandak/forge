// Dump boundaries and checkpoint-target refusals on SQLite, without a Worker.
import { expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  COMMAND_RECEIPTS,
  dumpOf,
  dumpPage,
  DUMP_MIGRATION,
  EXPORT_STATE,
  IMPORT_MIGRATION,
  limitsFrom,
  PAGE_FORMAT,
  parseDump,
  restoreDump,
  restorePage,
} from "../../cloud/src/dump.ts";
import type { SqlDatabase, SqlRow } from "../../src/ports/store.ts";
import { baseline, migrate } from "../../src/core/state/migrations.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import { ISSUE_INDEX } from "../../cloud/src/issue-index.ts";

const MIB = 1024 * 1024;
const SCALAR = 262_144;
const CAP = 8 * MIB;
const limits = { ...limitsFrom({}), maxRows: 100 };
type Row = Record<string, string | number>;
// A valid row of each table, and the key its table is ordered by.
const ROW: Record<string, [Row, string]> = {
  state_records: [
    { namespace: "n", key: "k", revision: 1, body: "{}" },
    ", PRIMARY KEY (namespace, key)",
  ],
  state_events: [{ sequence: 1, namespace: "n", key: "k", body: "{}" }, ""],
  state_leases: [
    { namespace: "n", subject: "s", generation: 1, body: "{}" },
    ", PRIMARY KEY (namespace, subject)",
  ],
  state_requests: [
    { namespace: "n", request_id: "r", fingerprint: "{}", result: "{}" },
    ", PRIMARY KEY (namespace, request_id)",
  ],
  domain_cloud_requests: [
    {
      request_id: "r",
      fingerprint: "{}",
      outcome: "ok",
      result: "{}",
      created_at: 1,
    },
    "",
  ],
  domain_cloud_command_receipts: [
    {
      request_id: "r",
      fingerprint: "{}",
      outcome: "ok",
      result: "{}",
      created_at: 1,
      expires_at: 2,
    },
    "",
  ],
};
const empty = (): Record<string, Row[]> =>
  Object.fromEntries(Object.keys(ROW).map((table) => [table, []]));

const builtin = "~builtin/test";
const copy = `~copy/test/${"a".repeat(64)}`;
for (const paged of [false, true])
  for (const [key, value, reason, namespace = "example/alpha", mode] of [
    ["future:one", "old", "STATE_FAMILY_UNDECLARED"],
    ["note:one", false, "NOTE_VALUE"],
    ["note:one", "private", "", builtin],
    ["note:one", "private", "", copy],
    ...(paged
      ? ([
          ["note:one", "private", "", copy, "events"],
          ["note:one", "private", "", builtin, "staged"],
        ] as const)
      : []),
  ] as const)
    test(`bulk restore page=${paged} refuses ${namespace}/${key} in ${mode ?? "dump"}`, () => {
      const source = database([], true);
      migrate(source);
      new StateOwner(source, { now: () => 1000 }).put(
        namespace,
        key,
        value,
        { kind: "agent", id: "families" },
        { expectRevision: 0 },
      );
      const dump = dumpOf(source);
      const staged = mode === "staged";
      const rows: [string, Row][] = [];
      if (staged)
        for (const table of ["state_records", "state_events"])
          rows.push([table, dump.tables[table]!.pop()!]);
      if (mode === "events") dump.tables.state_records = [];
      const target = database(rows, true);
      migrate(target);
      for (const sql of IMPORT_MIGRATION.statements) target.exec(sql);
      const owner = new StateOwner(target, { now: () => 1000 }, [
        {
          namespace: "example/alpha",
          families: {
            note: {
              key: /^note:[a-z]+$/,
              admit: (_key, value) =>
                typeof value === "string" ? undefined : "NOTE_VALUE",
            },
          },
        },
      ]);
      const snapshot = () =>
        target
          .all(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .map(({ name }) => [
            name,
            target.all(`SELECT * FROM ${String(name)}`),
          ]);
      const before = snapshot();
      const finalize = mock(() => {});
      const table = mode === "events" ? "state_events" : "state_records";
      const expected = reason
        ? `INPUT_INVALID: ${reason}`
        : `RESTORE_INVALID_ROW: ${table} row ${JSON.stringify([namespace, key])}`;
      expect(() =>
        paged
          ? restorePage(
              target,
              owner,
              {
                ...dump,
                format: PAGE_FORMAT,
                page: Number(staged),
                last: staged,
                next: staged ? null : "next",
              },
              limits,
              finalize,
            )
          : restoreDump(target, owner, dump, limits, finalize),
      ).toThrow(expected);
      expect(snapshot()).toEqual(before);
      expect(finalize).not.toHaveBeenCalled();
    }, 30_000);

const row = (table: string, over: Row = {}): [string, Row] => [
  table,
  { ...ROW[table]![0], ...over },
];

function database(
  rows: [string, Row][] = [],
  ownerSchema = false,
): SqlDatabase {
  const db = new Database(":memory:");
  // Restores need the owner's sequence primary key, not plain boundary-test columns.
  if (ownerSchema) for (const sql of baseline.statements) db.run(sql);
  for (const [table, [sample, key]] of Object.entries(ROW))
    if (table !== "domain_cloud_command_receipts")
      db.run(
        `CREATE TABLE IF NOT EXISTS ${table} (${Object.entries(sample)
          .map(([c, v]) => `${c} ${typeof v === "number" ? "INTEGER" : "TEXT"}`)
          .join(", ")}${key})`,
      );
  for (const sql of DUMP_MIGRATION.statements) db.run(sql);
  db.run("UPDATE domain_cloud_export SET epoch=?", ["0".repeat(32)]);
  for (const [table, values] of rows)
    db.run(
      `INSERT INTO ${table} (${Object.keys(values).join(", ")}) VALUES (${Object.keys(
        values,
      )
        .map(() => "?")
        .join(", ")})`,
      Object.values(values),
    );
  const params = (p: readonly unknown[] = []) => p as never[];
  return {
    exec: (sql) => {
      db.run(sql);
    },
    run: (sql, p) => db.query(sql).run(...params(p)),
    all: (sql, p) => db.query(sql).all(...params(p)) as SqlRow[],
    get: (sql, p) =>
      (db.query(sql).get(...params(p)) ?? undefined) as SqlRow | undefined,
    transaction: (body) => db.transaction(body)(),
  };
}
const codeOf = (body: () => unknown): string | undefined => {
  try {
    body();
  } catch (error) {
    // Only a ForgeFailure is an answer; any other exception is a broken test, never "no code".
    const code = (error as { error?: { code: string } }).error?.code;
    if (code === undefined) throw error;
    return code;
  }
  return undefined;
};
const bytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).length;
const dumpText = (table: string, over: Row) =>
  JSON.stringify({
    format: "forge-cloud-dump/2",
    tables: { ...empty(), [table]: [row(table, over)[1]] },
  });
for (const version of [1, 2])
  for (const paged of [false, true])
    test(`v${version} ${paged ? "page" : "dump"} without request age uses the unknown-age epoch sentinel`, () => {
      const tables: Record<string, Row[]> = {
        ...empty(),
        domain_cloud_requests: [row("domain_cloud_requests")[1]],
      };
      delete tables.domain_cloud_requests![0]!.created_at;
      if (version === 1) delete tables.domain_cloud_command_receipts;
      const restored = parseDump(
        JSON.stringify({
          format: `forge-cloud-dump${paged ? "-page" : ""}/${version}`,
          ...(paged ? { page: 0, last: true, next: null } : {}),
          tables,
        }),
      );
      expect(restored.tables.domain_cloud_requests).toEqual([
        { ...ROW.domain_cloud_requests![0], created_at: 0 },
      ]);
    }, 30_000);

for (const created_at of [
  -1,
  1.5,
  "1",
  null,
  Number.MAX_SAFE_INTEGER,
  Number.MAX_SAFE_INTEGER + 1,
])
  test(`a supplied invalid request age ${JSON.stringify(created_at)} is refused`, () => {
    expect(
      codeOf(() =>
        parseDump(
          JSON.stringify({
            format: "forge-cloud-dump/2",
            tables: {
              ...empty(),
              domain_cloud_requests: [
                { ...ROW.domain_cloud_requests![0], created_at },
              ],
            },
          }),
        ),
      ),
    ).toBe("INPUT_INVALID");
  }, 30_000);

for (const age of [1234n, 9007199254740992n])
  test(`request ages from an integer-preserving driver are checked before encoding: ${age}`, () => {
    const db = database([row("domain_cloud_requests")]);
    const read: SqlDatabase = {
      ...db,
      all: (sql, params) =>
        db
          .all(sql, params)
          .map((row) =>
            "created_at" in row ? { ...row, created_at: age } : row,
          ),
    };
    if (age === 1234n)
      expect(dumpOf(read).tables.domain_cloud_requests![0]!.created_at).toBe(
        1234,
      );
    else expect(codeOf(() => dumpOf(read))).toBe("DUMP_UNSAFE_VALUE");
  }, 30_000);

const checkpointRows = {
  state_checkpoint_header: [1, 1, "lineage", 1, 20, 1, 20, ""],
  state_checkpoint_live: ["forge/test", "a", 1, 1, "digest", ""],
  state_checkpoint_deleted: ["forge/test", "a", 1, 1],
  state_checkpoint_leases: ["forge/test", "a", 1, 1, "{}"],
  state_checkpoint_reservations: ["forge/test", "a", 1, 1],
  state_checkpoint_floors: ["forge/test", "a", 1, 0],
  state_checkpoint_receipts: ["forge/test", "a", 1, "digest", "digest"],
  state_checkpoint_denied: ["forge/test", "a", 1],
};
for (const [table, values] of Object.entries(checkpointRows)) {
  for (const paged of [false, true])
    test(`v2 ${paged ? "paged" : "whole"} export refuses ${table} without mutation`, () => {
      const db = database();
      migrate(db);
      const before = dumpOf(db);
      expect(Object.keys(before.tables)).toEqual(Object.keys(ROW));
      expect(parseDump(JSON.stringify(before))).toEqual(before);
      db.run(
        `INSERT INTO ${table} VALUES (${values.map(() => "?").join(",")})`,
        values,
      );
      const read = () => db.all(`SELECT * FROM ${table}`);
      const saved = read();
      expect(() =>
        paged ? dumpPage(db, "start", limits) : dumpOf(db),
      ).toThrow(/newer Forge/i);
      expect(read()).toEqual(saved);
    }, 30000);
  test(`v2 final page refuses ${table} before clearing or staging the target`, () => {
    const db = database([row("state_records")], true);
    for (const sql of IMPORT_MIGRATION.statements) db.exec(sql);
    migrate(db);
    db.run(
      `INSERT INTO ${table} VALUES (${values.map(() => "?").join(",")})`,
      values,
    );
    const owner = new StateOwner(db, { now: () => 1000 });
    const page = {
      format: PAGE_FORMAT,
      page: 0,
      last: true,
      next: null,
      tables: empty(),
    };
    const snapshot = () =>
      db
        .all(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .map(({ name }) => [
          name,
          db.all(
            `SELECT * FROM ${String(name)} ORDER BY ${name === ISSUE_INDEX ? "key" : "rowid"}`,
          ),
        ]);
    const before = snapshot(),
      changes = db.get("SELECT total_changes() AS n");
    let failure: unknown;
    try {
      restorePage(db, owner, page, limits);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      error: {
        code: "INPUT_INVALID",
      },
    });
    expect(String(failure)).toMatch(/newer Forge/i);
    expect(snapshot()).toEqual(before);
    expect(db.get("SELECT total_changes() AS n")).toEqual(changes);
    db.run(`DELETE FROM ${table}`);
    expect(() => restorePage(db, owner, page, limits)).not.toThrow();
  }, 30000);
}
const pageText = (tables: Record<string, Row[]>, next: string | null = null) =>
  JSON.stringify({
    format: PAGE_FORMAT,
    page: 0,
    last: next === null,
    next,
    tables,
  });
// Every page from the start: its number, and its rows in order.
function walk(
  db: SqlDatabase,
  budget: Parameters<typeof dumpPage>[2],
  table: string,
) {
  const seen: string[] = [];
  let cursor = "start";
  for (let n = 0; ; n += 1) {
    expect(n).toBeLessThan(20);
    const page = dumpPage(db, cursor, budget);
    expect(page.page).toBe(n);
    expect(bytes(page)).toBeLessThanOrEqual(Math.min(budget.pageBytes, CAP));
    seen.push(...page.tables[table]!.map((r) => String(r.key ?? r.subject)));
    if (page.next === null) return { pages: n + 1, seen };
    cursor = page.next;
  }
}

// Four columns carry open JSON and have the transport ceiling; every other string keeps its old one. The
// wide parse case uses a value that fits the 8 MiB text bound, since a value at the ceiling cannot.
for (const [table, column, cap] of [
  ["state_records", "body", CAP],
  ["state_events", "body", CAP],
  ["state_requests", "fingerprint", CAP],
  ["state_requests", "result", CAP],
  ["domain_cloud_command_receipts", "result", CAP],
  ["state_leases", "body", SCALAR],
  ["domain_cloud_requests", "fingerprint", SCALAR],
  ["domain_cloud_requests", "result", SCALAR],
  ["domain_cloud_requests", "outcome", SCALAR],
  ["state_records", "key", SCALAR],
  ["state_requests", "request_id", SCALAR],
] as const)
  test(`${table}.${column} holds ${cap} characters and refuses one more, out and in`, () => {
    const at = database([row(table, { [column]: "x".repeat(cap) })]);
    expect(dumpOf(at).tables[table]![0]![column]).toHaveLength(cap);
    const over = database([row(table, { [column]: "x".repeat(cap + 1) })]);
    expect(codeOf(() => dumpOf(over))).toBe("DUMP_UNSAFE_VALUE");
    const fits = cap === CAP ? cap - 4096 : cap;
    const parsed = parseDump(dumpText(table, { [column]: "x".repeat(fits) }));
    expect(parsed.tables[table]![0]![column]).toHaveLength(fits);
    expect(
      codeOf(() =>
        parseDump(dumpText(table, { [column]: "x".repeat(cap + 1) })),
      ),
    ).toBe("INPUT_INVALID");
  }, 60_000);

// A direct parseDump caller is bounded by bytes before JSON.parse builds anything: ASCII, and text whose
// UTF-16 length is small but whose UTF-8 size is not.
for (const [name, char, rows] of [
  ["ASCII", "x", 33],
  ["multibyte", "€", 11],
] as const)
  test(`parseDump refuses ${name} text over 8 MiB even when every cell is within its ceiling`, () => {
    const leases = Array.from(
      { length: rows },
      (_, i) =>
        row("state_leases", { subject: `s${i}`, body: char.repeat(SCALAR) })[1],
    );
    const text = pageText({ ...empty(), state_leases: leases });
    expect(new TextEncoder().encode(text).length).toBeGreaterThan(CAP);
    expect(codeOf(() => parseDump(text))).toBe("INPUT_INVALID");
  }, 30_000);

// The page is counted as the document it is: arrays, commas, metadata, the cursor, quoted and in UTF-8.
test("every complete page is within its byte budget, counted in UTF-8 with its envelope", () => {
  const rows = Array.from({ length: 12 }, (_, i) =>
    row("state_records", {
      key: `k${String(i).padStart(2, "0")}`,
      body: "€".repeat(150),
    }),
  );
  const { pages, seen } = walk(
    database(rows),
    { ...limits, pageBytes: 1600 },
    "state_records",
  );
  expect(pages).toBeGreaterThan(2);
  expect(seen).toEqual(rows.map(([, r]) => String(r.key)));
}, 30_000);

test("a page never exceeds the 8 MiB restore body, whatever page size is configured", () => {
  const rows = Array.from({ length: 40 }, (_, i) =>
    row("state_leases", {
      subject: `s${String(i).padStart(2, "0")}`,
      body: "x".repeat(SCALAR),
    }),
  );
  const huge = { ...limits, pageBytes: 64 * MIB, maxBytes: 64 * MIB };
  const { pages, seen } = walk(database(rows), huge, "state_leases");
  expect([pages > 1, seen.length]).toEqual([true, 40]);
}, 60_000);

// A row is never split, so one that cannot fit with its envelope is refused, never returned as a page.
for (const [name, body] of [
  ["plain", "a".repeat(2000)],
  ["quote heavy: 600 characters, 1,200 once quoted", '"'.repeat(600)],
  ["multibyte: 400 characters, 1,200 bytes", "€".repeat(400)],
] as const)
  test(`a first row that does not fit its page is DUMP_TOO_LARGE: ${name}`, () => {
    const db = database([row("state_records", { body })]);
    expect(
      codeOf(() => dumpPage(db, "start", { ...limits, pageBytes: 1024 })),
    ).toBe("DUMP_TOO_LARGE");
  }, 30_000);

const cursor = (over: object = {}) =>
  JSON.stringify({
    p: 1,
    t: 0,
    k: ["n", "k"],
    w: `${"0".repeat(32)}.${"1".padStart(19, "0")}`,
    ...over,
  });
for (const [name, text] of [
  ["a key part over its ceiling", cursor({ k: ["n", "k".repeat(SCALAR + 1)] })],
  ["a watermark with letters", cursor({ w: "1.x" })],
  ["a watermark with three parts", cursor({ w: "1.2.3" })],
  ["a watermark number over 19 digits", cursor({ w: `${"1".repeat(20)}.1` })],
  [
    "text over the cursor ceiling",
    `${JSON.stringify({ p: 0, t: 0, k: null, w: "" })}${" ".repeat(3_145_828)}`,
  ],
] as const)
  test(`a cursor is INPUT_INVALID: ${name}`, () => {
    expect(codeOf(() => dumpPage(database(), text, limits))).toBe(
      "INPUT_INVALID",
    );
  }, 30_000);

test("the empty start watermark is accepted", () => {
  const db = database([row("state_records")]);
  const start = JSON.stringify({ p: 0, t: 0, k: null, w: "" });
  expect(dumpPage(db, start, limits).tables.state_records).toHaveLength(1);
}, 30_000);

for (const [length, code] of [
  [3_145_827, undefined],
  [3_145_828, "INPUT_INVALID"],
] as const)
  test(`a page's next of ${length} characters is ${code ?? "accepted"} by the parser`, () => {
    expect(codeOf(() => parseDump(pageText(empty(), "n".repeat(length))))).toBe(
      code,
    );
  }, 30_000);

const NOW = `${"0".repeat(32)}.${"0".repeat(19)}`;
for (const revision of [0, 9, 10, 999])
  test(`export counter ${revision} keeps continuation bytes fixed across restores`, () => {
    const db = database([
      row("state_records", { key: "a", body: "x".repeat(700) }),
      row("state_records", { key: "b", body: "x".repeat(700) }),
    ]);
    const budget = { ...limits, pageBytes: 1600 };
    const before = dumpPage(db, "start", budget);
    expect(before.next).not.toBeNull();
    db.run("UPDATE domain_cloud_export SET revision=?", [revision]);
    const after = dumpPage(db, "start", budget);
    const marker = (JSON.parse(after.next!) as { w: string }).w;
    expect(marker).toBe(
      `${"0".repeat(32)}.${String(revision).padStart(19, "0")}`,
    );
    expect(bytes(after)).toBe(bytes(before));
    expect(after.tables).toEqual(before.tables);
  }, 30_000);
const forged = (over: object = {}) =>
  JSON.stringify({ p: 1, t: 0, k: null, w: NOW, ...over });
// Every page request is checked against the project limits, so a forged continuation cursor cannot reach
// rows that cursor=start refuses.
for (const [name, small, rows] of [
  [
    "bytes",
    { maxBytes: 1000 },
    [row("state_records", { body: "x".repeat(2000) })],
  ],
  [
    "rows",
    { maxRows: 2 },
    ["a", "b", "c"].map((key) => row("state_records", { key })),
  ],
] as const)
  test(`an oversized project (${name}) refuses cursor=start and a forged continuation alike`, () => {
    const db = database([...rows]);
    for (const text of ["start", forged()])
      expect(codeOf(() => dumpPage(db, text, { ...limits, ...small }))).toBe(
        "DUMP_TOO_LARGE",
      );
  }, 30_000);

// A page that is empty or final is a page too: its whole document is within the budget, or it is refused.
test("an empty or final page over the budget is DUMP_TOO_LARGE, and a final page within it is accepted", () => {
  const tiny = { ...limits, pageBytes: 100 };
  const past = JSON.stringify({
    p: 1,
    t: 5,
    k: ["z"],
    w: `${"0".repeat(32)}.${"1".padStart(19, "0")}`,
  });
  const one = database([row("domain_cloud_requests")]);
  expect(codeOf(() => dumpPage(undefined, "start", tiny))).toBe(
    "DUMP_TOO_LARGE",
  );
  expect(codeOf(() => dumpPage(database(), "start", tiny))).toBe(
    "DUMP_TOO_LARGE",
  );
  expect(codeOf(() => dumpPage(one, past, tiny))).toBe("DUMP_TOO_LARGE");
  const empty = dumpPage(one, past, limits);
  expect(empty.next).toBeNull();
  expect(
    codeOf(() => dumpPage(one, past, { ...limits, pageBytes: bytes(empty) })),
  ).toBeUndefined();
  expect(
    codeOf(() =>
      dumpPage(one, past, { ...limits, pageBytes: bytes(empty) - 1 }),
    ),
  ).toBe("DUMP_TOO_LARGE");
}, 30_000);

// The budget is an inclusive bound: a page of exactly its budget is accepted, one byte less cuts it.
test("a page that lands exactly on its budget is accepted and one byte under cuts it, final and continuation", () => {
  const rows = Array.from({ length: 5 }, (_, i) =>
    row("state_records", { key: `k${i}`, body: "b".repeat(100) }),
  );
  const db = database(rows);
  const first = (pageBytes: number) =>
    dumpPage(db, "start", { ...limits, pageBytes });
  const count = (page: ReturnType<typeof first>) =>
    page.tables.state_records!.length;
  const whole = first(CAP);
  expect([count(whole), whole.next]).toEqual([5, null]);
  expect(first(bytes(whole))).toEqual(whole);
  const cut = first(bytes(whole) - 1);
  expect(cut.next).not.toBeNull();
  expect(count(cut)).toBeLessThan(5);
  expect(bytes(cut)).toBeLessThanOrEqual(bytes(whole) - 1);
  expect(first(bytes(cut))).toEqual(cut);
  expect(count(first(bytes(cut) - 1))).toBeLessThan(count(cut));
}, 30_000);

test("a cursor key part of exactly 262,144 characters is accepted", () => {
  const text = JSON.stringify({
    p: 1,
    t: 0,
    k: ["n", "k".repeat(SCALAR)],
    w: NOW,
  });
  expect(codeOf(() => dumpPage(database(), text, limits))).toBeUndefined();
}, 30_000);

// A whole dump is measured as it is sent: a control character is one stored byte and six serialized.
test("a whole dump whose escaped size is over the 8 MiB restore body is DUMP_TOO_LARGE, and one under it is served", () => {
  const big = database(
    ["a", "b"].map((key) =>
      row("state_records", { key, body: "\u0001".repeat(1_400_000) }),
    ),
  );
  expect(codeOf(() => dumpOf(big, limits))).toBe("DUMP_TOO_LARGE");
  const ok = database([
    row("state_records", { body: "\u0001".repeat(500_000) }),
  ]);
  expect(dumpOf(ok, limits).tables.state_records).toHaveLength(1);
}, 60_000);

test("a dump holds exactly its six tables: side tables, tokens and the database image never appear", () => {
  const db = database();
  db.exec(
    "CREATE TABLE device_tokens (id TEXT PRIMARY KEY, hash TEXT NOT NULL)",
  );
  db.run("INSERT INTO device_tokens VALUES (?, ?)", [
    "tok-secret-1",
    "hash-secret-1",
  ]);
  const dump = dumpOf(db);
  expect(Object.keys(dump.tables).sort()).toEqual(Object.keys(ROW).sort());
  expect(JSON.stringify(dump)).not.toContain("device_tokens");
  expect(JSON.stringify(dump)).not.toContain("tok-secret-1");
}, 30_000);

test("an export carries no epoch, so a restore can never import another project's", () => {
  const db = database([row("state_records")]);
  expect(JSON.stringify(dumpOf(db))).not.toContain("0".repeat(32));
}, 30_000);

test("every insert, update and delete on a dump table advances the export revision", () => {
  const db = database();
  const revision = () =>
    Number(db.get(`SELECT revision FROM ${EXPORT_STATE} WHERE id=1`)!.revision);
  expect(revision()).toBe(0);
  for (const [table, [sample]] of Object.entries(ROW)) {
    const columns = Object.keys(sample);
    const before = revision();
    db.run(
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      Object.values(sample),
    );
    expect(revision()).toBe(before + 1);
    db.run(`UPDATE ${table} SET ${columns[0]}=${columns[0]}`);
    expect(revision()).toBe(before + 2);
    db.run(`DELETE FROM ${table}`);
    expect(revision()).toBe(before + 3);
  }
}, 30_000);

test("the import migration marks pre-existing receipts as locally stored, never imported", () => {
  const raw = new Database(":memory:");
  raw.run(
    `CREATE TABLE ${COMMAND_RECEIPTS} (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, outcome TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
  );
  raw.run(
    `INSERT INTO ${COMMAND_RECEIPTS} VALUES ('r', '{}', 'ok', '{}', 1, 2)`,
  );
  for (const sql of IMPORT_MIGRATION.statements) raw.run(sql);
  expect(raw.query(`SELECT imported FROM ${COMMAND_RECEIPTS}`).get()).toEqual({
    imported: 1,
  });
}, 30_000);

test("parseDump refuses text nested deeper than the four levels the dump format has", () => {
  expect(() => parseDump("[[[[[]]]]]")).toThrow(
    "The dump nests deeper than 4 levels",
  );
  expect(() => parseDump("[[[[]]]]")).toThrow(
    "The dump must have exactly format and tables",
  );
}, 30_000);
