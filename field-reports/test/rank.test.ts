import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { usageRollup } from "../src/rank.ts";
import { createWorker } from "../src/worker.ts";
import { ingestMigration, LocalD1, usageMigration } from "./d1.ts";
import {
  DAY,
  fingerprint,
  id,
  KEYRING,
  NOW,
  payload,
  request,
} from "./fixtures.ts";

setDefaultTimeout(5_000);

const migration = await Bun.file(
  new URL("../migrations/0002.sql", import.meta.url),
).text();
const token = "synthetic feed credential for tests only";
let db: LocalD1;
let now: number;
const worker = createWorker(() => now);

function env() {
  return {
    DB: db,
    HMAC_KEYS: KEYRING,
    ADMIN_TOKEN: token,
    RATE_LIMIT: {
      limit() {
        return Promise.resolve({ success: true });
      },
    },
  };
}

function job(scheduledTime = now) {
  return worker.scheduled({ scheduledTime, cron: "0 1 * * *" }, env());
}

function admin(
  path: string,
  headers: Record<string, string> = { Authorization: "Bearer " + token },
  body?: string,
) {
  const init: RequestInit = { headers };
  if (body !== undefined) {
    init.method = "POST";
    init.body = body;
    init.headers = { "Content-Type": "application/json", ...headers };
  }
  return worker.fetch(
    new Request("https://example.invalid/v1/admin/" + path, init),
    env(),
  );
}

async function send(
  install: number,
  fps: number[],
  day = DAY,
  count = 1,
  opCounts?: Record<string, number>,
) {
  const receipt = await worker.fetch(
    request(JSON.stringify(payload(install, fps, day, count, opCounts))),
    env(),
  );
  expect(receipt.status).toBe(200);
}

type CandidatePage = {
  candidates: { fingerprint: string }[];
  next: string | null;
};

async function candidates(path = "candidates"): Promise<CandidatePage> {
  return (await (await admin(path)).json()) as CandidatePage;
}

type Score = {
  fingerprint: string;
  installs: number;
  occurrences: number;
  status: string;
  rank: number;
};
function scores(day = DAY) {
  return db.sqlite
    .query<Score, [string]>(
      "SELECT fingerprint, installs, occurrences, status, rank FROM daily_rank WHERE day = ? ORDER BY rank",
    )
    .all(day);
}
function ready() {
  return db.sqlite
    .query<{ fingerprint: string; qualifying_day: string; state: string }, []>(
      "SELECT fingerprint, qualifying_day, state FROM promotion_keys ORDER BY fingerprint",
    )
    .all();
}

beforeEach(() => {
  db = new LocalD1([ingestMigration, migration, usageMigration]);
  now = NOW;
});
afterEach(() => db.sqlite.close());

test("ranks a looping install below three installs and clamps occurrence totals before breaking ties", async () => {
  await send(1, [1, 4, 5], DAY, 65_535);
  await send(2, [4, 5], DAY, 65_535);
  await send(3, [4, 5]);
  for (const install of [4, 5, 6]) await send(install, [2, 3], DAY, 2);
  await send(7, [3]);
  await job();
  expect(scores()).toEqual([
    {
      fingerprint: fingerprint(3),
      installs: 4,
      occurrences: 7,
      status: "ready",
      rank: 1,
    },
    {
      fingerprint: fingerprint(4),
      installs: 3,
      occurrences: 65_535,
      status: "ready",
      rank: 2,
    },
    {
      fingerprint: fingerprint(5),
      installs: 3,
      occurrences: 65_535,
      status: "ready",
      rank: 3,
    },
    {
      fingerprint: fingerprint(2),
      installs: 3,
      occurrences: 6,
      status: "ready",
      rank: 4,
    },
    {
      fingerprint: fingerprint(1),
      installs: 1,
      occurrences: 65_535,
      status: "observed",
      rank: 5,
    },
  ]);
});

test("scores closed days independently and admits late batches on a repeated job", async () => {
  await send(1, [1], "2026-11-24");
  await send(1, [1], "2026-11-25");
  await send(1, [1], DAY);
  await job();
  expect(ready()).toEqual([]);
  expect(scores("2026-11-24")[0]?.installs).toBe(1);
  expect(scores("2026-11-25")[0]?.installs).toBe(1);
  expect(scores()[0]?.installs).toBe(1);
  expect(scores("2026-11-23")).toEqual([]);
  expect(scores("2026-12-01")).toEqual([]);
  await send(2, [1], "2026-11-24");
  await send(3, [1], "2026-11-24");
  await job();
  expect(scores("2026-11-24")[0]?.installs).toBe(3);
  expect(ready()).toEqual([
    {
      fingerprint: fingerprint(1),
      qualifying_day: "2026-11-24",
      state: "ready",
    },
  ]);
});

test("two concurrent jobs spend five slots once, preserving the unused candidates for the next server day", async () => {
  for (const install of [1, 2, 3]) {
    await send(install, [1, 2, 3, 4, 5, 6, 7]);
    await send(install, [1, 7], "2026-11-29", 5);
  }
  await Promise.all([job(), job()]);
  const first = ready();
  expect(first.map((row) => row.fingerprint)).toEqual(
    [1, 2, 3, 4, 7].map(fingerprint),
  );
  expect(first.at(0)?.qualifying_day).toBe("2026-11-29");
  expect(
    scores()
      .filter((row) => row.status === "pending")
      .map((row) => row.fingerprint),
  ).toEqual([5, 6].map(fingerprint));
  await job();
  expect(ready()).toEqual(first);
  db.sqlite.run("DELETE FROM promotion_keys WHERE fingerprint = ?", [
    fingerprint(7),
  ]);
  await job();
  expect(ready()).toHaveLength(4);
  now += 86_400_000;
  await job(NOW);
  expect(ready().map((row) => row.fingerprint)).toEqual(
    [1, 2, 3, 4, 5, 6, 7].map(fingerprint),
  );
});

test("retains each day at its cutoff and purges older or shorter-lived ledger rows", async () => {
  now = Date.parse("2026-09-02T01:00:00Z");
  for (const install of [1, 2, 3]) await send(install, [1], "2026-09-01");
  await job();
  now = Date.parse("2026-09-03T01:00:00Z");
  await send(1, [2], "2026-09-02");
  await job();
  now = Date.parse("2026-10-31T01:00:00Z");
  await send(1, [8], "2026-10-30");
  now = Date.parse("2026-11-01T01:00:00Z");
  await send(2, [9], "2026-10-31");
  now = Date.parse("2026-11-02T01:00:00Z");
  await send(1, [3], "2026-10-31");
  await send(1, [4], "2026-11-01");
  now = Date.parse("2026-11-03T01:00:00Z");
  await send(1, [5], "2026-11-02");
  now = Date.parse("2026-11-28T01:00:00Z");
  await send(1, [6], "2026-11-27");
  now = Date.parse("2026-11-29T01:00:00Z");
  await send(1, [7], "2026-11-28");
  now = NOW;
  await job();
  for (const table of [
    db.sqlite.query("SELECT DISTINCT day FROM ingest_batches ORDER BY day"),
    db.sqlite.query("SELECT DISTINCT day FROM report_days ORDER BY day"),
  ]) {
    expect(table.all()).toEqual(
      ["2026-11-01", "2026-11-02", "2026-11-27", "2026-11-28"].map((day) => ({
        day,
      })),
    );
  }
  expect(
    db.sqlite
      .query(
        "SELECT DISTINCT day FROM admission_days WHERE kind = 'global' ORDER BY day",
      )
      .all(),
  ).toEqual(
    ["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-28", "2026-11-29"].map(
      (day) => ({ day }),
    ),
  );
  expect(
    db.sqlite.query("SELECT day FROM admission_days WHERE kind = 'ip'").all(),
  ).toEqual([{ day: "2026-11-29" }]);
  expect(scores("2026-09-01")).toEqual([]);
  expect(scores("2026-09-02")).toHaveLength(1);
  expect(ready()).toEqual([
    {
      fingerprint: fingerprint(1),
      qualifying_day: "2026-09-01",
      state: "ready",
    },
  ]);
  expect((await candidates()).candidates[0]?.fingerprint).toBe(fingerprint(1));
});

test("ranks a third install arriving after the last admissible day's scheduled pass", async () => {
  const oldest = "2026-11-24";
  await send(1, [1], oldest);
  await send(2, [1], oldest);
  await job();
  expect(scores(oldest)[0]?.installs).toBe(2);
  expect(ready()).toEqual([]);
  now += 3_600_000;
  await send(3, [1], oldest);
  now = NOW + 86_400_000;
  await job();
  expect(scores(oldest)[0]).toMatchObject({ installs: 3, status: "ready" });
  expect(ready()).toEqual([
    { fingerprint: fingerprint(1), qualifying_day: oldest, state: "ready" },
  ]);
});

test.each([1, 2])(
  "promotes the pending oldest-day candidate at the next job %i days later",
  async (days) => {
    const oldest = "2026-11-24";
    for (const install of [1, 2, 3])
      await send(install, [1, 2, 3, 4, 5, 6], oldest);
    await job();
    expect(ready()).toHaveLength(5);
    expect(
      scores(oldest).find((row) => row.fingerprint === fingerprint(6))?.status,
    ).toBe("pending");
    now += days * 86_400_000;
    await job();
    expect(ready()).toHaveLength(6);
    expect(
      scores(oldest).find((row) => row.fingerprint === fingerprint(6))?.status,
    ).toBe("ready");
  },
);

function seedExpiredBatches(count: number) {
  db.sqlite.run(
    `WITH RECURSIVE ids(n) AS (
    VALUES (1) UNION ALL SELECT n + 1 FROM ids WHERE n < ?
  )
  INSERT INTO ingest_batches (day, install_tag, digest, row_count)
  SELECT '2026-10-31', printf('%064x', n), printf('%064x', n), 1 FROM ids`,
    [count],
  );
  db.sqlite.run(`INSERT INTO report_days
    (day, install_tag, fingerprint, kind, count, first_seen, last_seen, forge_version, os, harness, op, code, line)
  SELECT day, install_tag, 'fp1:' || digest, 'bug', 1, day || 'T00:00:00.000Z', day || 'T00:00:00.000Z',
    'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'Forge bug report; operation unknown; code unknown.'
  FROM ingest_batches`);
}

function expiredRowCounts() {
  return db.sqlite
    .query(
      `SELECT
    (SELECT COUNT(*) FROM ingest_batches) AS batches,
    (SELECT COUNT(*) FROM report_days) AS reports,
    (SELECT COUNT(*) FROM daily_rank) AS ranks`,
    )
    .get();
}

test("drains more than one chunk of both expired batches and ranks in one scheduled cycle", async () => {
  seedExpiredBatches(2001);
  db.sqlite.run(`WITH RECURSIVE ids(n) AS (
    VALUES (1) UNION ALL SELECT n + 1 FROM ids WHERE n < 20001
  )
  INSERT INTO daily_rank (day, fingerprint, installs, occurrences, kind, line, rank, status)
  SELECT '2026-09-01', 'fp1:' || printf('%064x', n), 3, 3,
    'bug', 'Forge bug report; operation unknown; code unknown.', n, 'pending' FROM ids`);
  await job();
  expect(expiredRowCounts()).toEqual({ batches: 0, reports: 0, ranks: 0 });
  expect(ready()).toEqual([]);
});

test("retention continuation drains expired reports after the scheduled work budget", async () => {
  seedExpiredBatches(8001);
  await job();
  expect(expiredRowCounts()).toEqual({ batches: 1, reports: 1, ranks: 0 });
  now += 900_000;
  await worker.scheduled({ scheduledTime: now, cron: "15 * * * *" }, env());
  expect(expiredRowCounts()).toEqual({ batches: 0, reports: 0, ranks: 0 });
});

test("authenticates before D1, serves public candidate fields with a bounded cursor, and acknowledges only a fingerprint", async () => {
  for (const install of [1, 2, 3]) await send(install, [1, 2]);
  await job();
  const before = db.bindings.length;
  expect((await admin("candidates", {})).status).toBe(401);
  expect(
    (
      await admin(
        "ack",
        { Authorization: "Bearer incorrect" },
        JSON.stringify({ fingerprint: fingerprint(1) }),
      )
    ).status,
  ).toBe(401);
  expect((await admin("candidates?after=malformed")).status).toBe(400);
  const ack = JSON.stringify({ fingerprint: fingerprint(1) });
  expect(
    (
      await admin(
        "ack",
        undefined,
        JSON.stringify({ fingerprint: fingerprint(1), issue: "local-1" }),
      )
    ).status,
  ).toBe(400);
  expect((await admin("ack", undefined, " ".repeat(1024) + ack)).status).toBe(
    413,
  );
  expect(db.bindings).toHaveLength(before);
  const response = await admin(
    "candidates?after=" + encodeURIComponent(fingerprint(1)),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({
    candidates: [
      {
        fingerprint: fingerprint(2),
        day: DAY,
        installs: 3,
        occurrences: 3,
        kind: "bug",
        op: "unknown",
        code: "unknown",
        line: "Forge bug report; operation unknown; code unknown.",
      },
    ],
    next: null,
  });
  expect((await admin("ack", undefined, ack)).status).toBe(204);
  const time = db.sqlite
    .query("SELECT acknowledged_at FROM promotion_keys WHERE fingerprint = ?")
    .get(fingerprint(1));
  now += 1;
  expect((await admin("ack", undefined, ack)).status).toBe(204);
  expect(
    db.sqlite
      .query("SELECT acknowledged_at FROM promotion_keys WHERE fingerprint = ?")
      .get(fingerprint(1)),
  ).toEqual(time);
  expect(
    (
      await admin(
        "ack",
        undefined,
        JSON.stringify({ fingerprint: fingerprint(99) }),
      )
    ).status,
  ).toBe(404);
  await job();
  expect(scores()[0]?.status).toBe("acknowledged");
  expect(await (await admin("candidates")).json()).toMatchObject({
    candidates: [{ fingerprint: fingerprint(2) }],
  });
});

test("limits each candidate page to 100 and resumes after the last returned fingerprint", async () => {
  const insert = db.sqlite.prepare(`INSERT INTO promotion_keys
    (fingerprint, qualifying_day, ready_day, installs, occurrences, kind, line)
    VALUES (?, ?, ?, 3, 3, 'bug', 'Forge bug report; operation unknown; code unknown.')`);
  db.sqlite.transaction(() => {
    for (let i = 1; i <= 101; i++) {
      const readyDay = new Date(NOW - Math.ceil(i / 5) * 86_400_000)
        .toISOString()
        .slice(0, 10);
      insert.run(fingerprint(i), DAY, readyDay);
    }
  })();
  const first = await candidates();
  expect(first.candidates).toHaveLength(100);
  expect(first.next).toBe(fingerprint(100));
  const second = await candidates(
    "candidates?after=" + encodeURIComponent(first.next ?? ""),
  );
  expect(second.candidates).toHaveLength(1);
  expect(second.candidates[0]?.fingerprint).toBe(fingerprint(101));
  expect(second.next).toBeNull();
});

test("rolls usage up per day and op ranked by distinct installs then summed count without install ids", async () => {
  await send(1, [1], DAY, 1, {
    "issue.show": 5,
    "memory.search": 1,
    other: 1000,
  });
  await send(2, [1], DAY, 1, {
    "issue.show": 7,
    "memory.search": 2,
    other: 1,
  });
  await send(3, [1], DAY, 1, {
    "issue.show": 1,
    "memory.search": 3,
    other: 1,
  });
  await send(4, [1], DAY, 1, { "issue.show": 2, "memory.search": 4 });
  await send(1, [1], "2026-11-29", 1, { other: 9 });
  await send(2, [1], "2026-11-29", 1, { other: 8 });
  await send(3, [1], "2026-11-29", 1, { other: 7 });
  const rollup = await usageRollup(db, NOW);
  expect(rollup).toEqual([
    { day: "2026-11-29", op: "other", installs: 3, total: 24 },
    { day: DAY, op: "issue.show", installs: 4, total: 15 },
    { day: DAY, op: "memory.search", installs: 4, total: 10 },
    { day: DAY, op: "other", installs: 3, total: 1002 },
  ]);
  expect(JSON.stringify(rollup)).not.toContain(id(1));
  expect(JSON.stringify(rollup)).not.toContain("install_tag");
});

test("usage_rollup_hides_installs_below_floor_and_zero_counts", async () => {
  await send(1, [1], DAY, 1, {
    "catalog.describe": 2,
    "issue.show": 5,
    "memory.search": 0,
    other: 3,
  });
  await send(2, [1], DAY, 1, {
    "catalog.describe": 3,
    "issue.show": 7,
    "memory.search": 0,
  });
  await send(3, [1], DAY, 1, {
    "catalog.describe": 4,
    "issue.show": 0,
    other: 4,
  });
  expect(await usageRollup(db, NOW)).toEqual([
    { day: DAY, op: "catalog.describe", installs: 3, total: 9 },
  ]);
});

test("expires usage rows older than the 30-day report cutoff and keeps the boundary day", async () => {
  db.sqlite.run(`INSERT INTO usage_daily (day, install_tag, op, count) VALUES
    ('2026-10-31', printf('%064x', 1), 'other', 1),
    ('2026-11-01', printf('%064x', 1), 'other', 1)`);
  await job();
  expect(db.sqlite.query("SELECT day FROM usage_daily").all()).toEqual([
    { day: "2026-11-01" },
  ]);
});

test("drains expired usage rows in retention chunks across scheduled cycles", async () => {
  db.sqlite.run(`WITH RECURSIVE ids(n) AS (
    VALUES (1) UNION ALL SELECT n + 1 FROM ids WHERE n < 8001
  )
  INSERT INTO usage_daily (day, install_tag, op, count)
  SELECT '2026-10-31', printf('%064x', n), 'other', 1 FROM ids`);
  await job();
  expect(
    db.sqlite.query("SELECT COUNT(*) AS rows FROM usage_daily").get(),
  ).toEqual({ rows: 1 });
  await worker.scheduled({ scheduledTime: now, cron: "15 * * * *" }, env());
  expect(
    db.sqlite.query("SELECT COUNT(*) AS rows FROM usage_daily").get(),
  ).toEqual({ rows: 0 });
});
