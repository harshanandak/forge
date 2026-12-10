import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import {
  decodeFieldReportBatch,
  FIELD_REPORT_SCHEMA,
  MAX_BATCH_BYTES,
  MAX_USAGE_COUNT,
  MAX_USAGE_KEYS,
} from "../src/contract.ts";
import { createWorker } from "../src/worker.ts";
import { ingestMigration, LocalD1, usageMigration } from "./d1.ts";
import { DAY, id, IP, KEYRING, NOW, payload, request } from "./fixtures.ts";

setDefaultTimeout(5_000);

let db: LocalD1;
let rateKeys: string[];
let limited: string;
let clock: number;
const worker = createWorker(() => clock);

function send(
  input: Request = request(JSON.stringify(payload())),
  keyring = KEYRING,
) {
  return worker.fetch(input, {
    DB: db,
    HMAC_KEYS: keyring,
    RATE_LIMIT: {
      limit({ key }: { key: string }) {
        rateKeys.push(key);
        return Promise.resolve({ success: !key.startsWith(limited) });
      },
    },
  });
}

function tableCounts() {
  return db.sqlite
    .query(
      `SELECT
    (SELECT COUNT(*) FROM ingest_batches) AS batches,
    (SELECT COUNT(*) FROM report_days) AS rows,
    (SELECT COALESCE(SUM(batches), 0) FROM admission_days) AS charges`,
    )
    .get();
}

beforeEach(() => {
  db = new LocalD1([ingestMigration, usageMigration]);
  rateKeys = [];
  limited = "never:";
  clock = NOW;
});
afterEach(() => db.sqlite.close());

test("accepts 50 rows and returns only the canonical receipt", async () => {
  const body = JSON.stringify(
    payload(
      1,
      Array.from({ length: 50 }, (_, i) => i + 1).reverse(),
      DAY,
      65_535,
    ),
  );
  const receipt = await send(request(body));
  expect(receipt.status).toBe(200);
  expect(receipt.headers.get("x-forge-field-reports")).toBe(
    FIELD_REPORT_SCHEMA,
  );
  const { digest } = await decodeFieldReportBatch(
    new TextEncoder().encode(body),
    NOW,
  );
  expect(await receipt.json()).toEqual({ day: DAY, digest });
  expect(tableCounts()).toEqual({ batches: 1, rows: 50, charges: 2 });
});

test("replays a reordered body at full quota without another charge and rejects a changed digest", async () => {
  const first = await send(request(JSON.stringify(payload(1, [1, 2]))));
  expect(first.status).toBe(200);
  db.sqlite.run(
    "UPDATE admission_days SET batches = 1000, rows = 10000 WHERE kind = 'global'",
  );
  const second = await send(request(JSON.stringify(payload(1, [2, 1]))));
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual(await first.json());
  const conflict = await send(
    request(JSON.stringify(payload(1, [1, 2], DAY, 2))),
  );
  expect(conflict.status).toBe(409);
  expect(tableCounts()).toEqual({ batches: 1, rows: 2, charges: 1001 });
});

test("stores one content-free usage row per op under the install tag and replays without double counting", async () => {
  const first = await send(
    request(
      JSON.stringify(payload(1, [1], DAY, 1, { "issue.show": 3, other: 2 })),
    ),
  );
  expect(first.status).toBe(200);
  const usage = () =>
    db.sqlite.query("SELECT op, count FROM usage_daily ORDER BY op").all();
  expect(usage()).toEqual([
    { op: "issue.show", count: 3 },
    { op: "other", count: 2 },
  ]);
  const stored = db.sqlite
    .query("SELECT DISTINCT install_tag AS tag FROM usage_daily")
    .get() as { tag: string };
  expect(stored.tag).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(db.bindings)).not.toContain(id(1));
  const replay = await send(
    request(
      JSON.stringify(payload(1, [1], DAY, 1, { other: 2, "issue.show": 3 })),
    ),
  );
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(await first.json());
  expect(usage()).toEqual([
    { op: "issue.show", count: 3 },
    { op: "other", count: 2 },
  ]);
});

test("usage_single_segment_op_is_rejected_not_503", async () => {
  const invalid = await send(
    request(JSON.stringify(payload(1, [1], DAY, 1, { aa: 1 }))),
  );
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({ error: "invalid_batch" });
  expect(db.bindings).toEqual([]);
  const valid = await send(
    request(JSON.stringify(payload(2, [1], DAY, 1, { "aa.bb": 1 }))),
  );
  expect(valid.status).toBe(200);
  expect(db.sqlite.query("SELECT op, count FROM usage_daily").all()).toEqual([
    { op: "aa.bb", count: 1 },
  ]);
});

test("usage_replay_writes_no_rows", async () => {
  const body = JSON.stringify(
    payload(1, [1], DAY, 1, { "aa.bb": 3, other: 2 }),
  );
  expect((await send(request(body))).status).toBe(200);
  const writes = () =>
    (
      db.sqlite.query("SELECT total_changes() AS writes").get() as {
        writes: number;
      }
    ).writes;
  const before = writes();
  const rows = db.sqlite.query("SELECT op, count FROM usage_daily").all();
  const replay = await send(request(body));
  expect(replay.status).toBe(200);
  expect(db.sqlite.query("SELECT op, count FROM usage_daily").all()).toEqual(
    rows,
  );
  expect(writes()).toBe(before);
});

test("usage_free_text_key_is_rejected", async () => {
  const result = await send(
    request(JSON.stringify(payload(1, [1], DAY, 1, { free_text_key: 1 }))),
  );
  expect(result.status).toBe(400);
  expect(await result.json()).toEqual({ error: "invalid_batch" });
  expect(db.bindings).toEqual([]);
});

test("a changed usage payload conflicts and leaves accepted usage counts unchanged", async () => {
  expect(
    (
      await send(
        request(JSON.stringify(payload(1, [1], DAY, 1, { "issue.show": 3 }))),
      )
    ).status,
  ).toBe(200);
  const conflict = await send(
    request(JSON.stringify(payload(1, [1], DAY, 1, { "issue.show": 4 }))),
  );
  expect(conflict.status).toBe(409);
  expect(db.sqlite.query("SELECT op, count FROM usage_daily").all()).toEqual([
    { op: "issue.show", count: 3 },
  ]);
});

test("accepts usage at the key-count and count bounds", async () => {
  const opCounts = Object.fromEntries(
    Array.from({ length: MAX_USAGE_KEYS }, (_, i) => [
      "aa.op" + i,
      i === 0 ? MAX_USAGE_COUNT : 0,
    ]),
  );
  const result = await send(
    request(JSON.stringify(payload(1, [1], DAY, 1, opCounts))),
  );
  expect(result.status).toBe(200);
  expect(
    db.sqlite
      .query("SELECT COUNT(*) AS rows, MAX(count) AS max FROM usage_daily")
      .get(),
  ).toEqual({ rows: MAX_USAGE_KEYS, max: MAX_USAGE_COUNT });
});

test("concurrent duplicate and conflicting requests keep one immutable receipt and quota charge", async () => {
  const body = JSON.stringify(payload());
  const results = await Promise.all([
    send(request(body)),
    send(request(body)),
    send(request(JSON.stringify(payload(1, [1], DAY, 17)))),
  ]);
  const statuses = results.map((response) => response.status);
  expect(statuses).toContain(200);
  expect(statuses).toContain(409);
  expect(statuses[0]).toBe(statuses[1]);
  const accepted = results.filter((response) => response.ok);
  expect(
    new Set(await Promise.all(accepted.map((response) => response.text())))
      .size,
  ).toBe(1);
  expect(tableCounts()).toEqual({ batches: 1, rows: 1, charges: 2 });
});

test("rolls back earlier quota and report writes when the second report fails", async () => {
  db.sqlite.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON report_days
    WHEN (SELECT COUNT(*) FROM report_days) = 1
    BEGIN SELECT RAISE(ABORT, 'synthetic private error'); END`);
  const log = spyOn(console, "error");
  try {
    const failed = await send(request(JSON.stringify(payload(1, [1, 2]))));
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("synthetic private error");
    expect(tableCounts()).toEqual({ batches: 0, rows: 0, charges: 0 });
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
  db.sqlite.exec("DROP TRIGGER fail_second");
  expect((await send(request(JSON.stringify(payload(1, [1, 2]))))).status).toBe(
    200,
  );
});

test.each([
  [
    "per IP batches",
    "UPDATE admission_days SET batches = 60 WHERE kind = 'ip'",
  ],
  [
    "global batches",
    "UPDATE admission_days SET batches = 1000 WHERE kind = 'global'",
  ],
  [
    "global rows",
    "UPDATE admission_days SET rows = 9999 WHERE kind = 'global'",
  ],
])(
  "fails closed at the %s limit despite a permissive edge limiter",
  async (_label, seed) => {
    expect((await send()).status).toBe(200);
    db.sqlite.run(seed);
    const before = tableCounts();
    expect(
      (await send(request(JSON.stringify(payload(2, [1, 2], "2026-11-29")))))
        .status,
    ).toBe(429);
    expect(tableCounts()).toEqual(before);
    expect(rateKeys).toHaveLength(4);
  },
);

test("competing batches at the quota boundary admit only one", async () => {
  expect((await send()).status).toBe(200);
  db.sqlite.run("UPDATE admission_days SET rows = 9999 WHERE kind = 'global'");
  const results = await Promise.all(
    [2, 3].map((install) => send(request(JSON.stringify(payload(install))))),
  );
  expect(results.map((result) => result.status).sort()).toEqual([200, 429]);
  expect(tableCounts()).toEqual({ batches: 2, rows: 2, charges: 4 });
});

test.each(["ip:", "install:"])(
  "honors edge denial by %s before any database statement",
  async (prefix) => {
    limited = prefix;
    expect((await send()).status).toBe(429);
    expect(db.bindings).toEqual([]);
  },
);

test("keys quota on the acceptance day and preserves replay identity across midnight and key rotation", async () => {
  const first = await send();
  expect(first.status).toBe(200);
  clock += 86_400_000;
  const rotated = JSON.stringify({
    ...JSON.parse(KEYRING),
    "2026-12-02": "next synthetic key for unit tests",
  });
  const replay = await send(request(JSON.stringify(payload())), rotated);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(await first.json());
  expect(rateKeys.slice(2)).not.toEqual(rateKeys.slice(0, 2));
  expect(
    (await send(request(JSON.stringify(payload(2))), rotated)).status,
  ).toBe(200);
  expect(
    db.sqlite
      .query("SELECT DISTINCT day FROM admission_days ORDER BY day")
      .all(),
  ).toEqual([{ day: "2026-12-01" }, { day: "2026-12-02" }]);
});

test("stores only daily HMAC tags and never binds or logs raw identifiers", async () => {
  const logs = [
    spyOn(console, "log"),
    spyOn(console, "error"),
    spyOn(console, "warn"),
    spyOn(console, "info"),
    spyOn(console, "debug"),
  ];
  try {
    expect((await send()).status).toBe(200);
    expect(
      (await send(request(JSON.stringify(payload(1, [1], "2026-11-29")))))
        .status,
    ).toBe(200);
    const batches = db.sqlite.query("SELECT * FROM ingest_batches").all();
    const reports = db.sqlite.query("SELECT * FROM report_days").all();
    const admission = db.sqlite.query("SELECT * FROM admission_days").all();
    const outbound = JSON.stringify({
      batches,
      reports,
      admission,
      rateKeys,
      bound: db.bindings,
      logs: logs.flatMap((log) => log.mock.calls),
    });
    expect(outbound).not.toContain(id(1));
    expect(outbound).not.toContain(IP);
    expect(batches).toHaveLength(2);
    const tags = db.sqlite
      .query("SELECT DISTINCT install_tag FROM report_days")
      .all() as { install_tag: string }[];
    expect(tags).toHaveLength(2);
    const ip = db.sqlite
      .query("SELECT tag FROM admission_days WHERE kind = 'ip'")
      .get() as { tag: string };
    expect(
      tags.every(
        ({ install_tag }) =>
          /^[0-9a-f]{64}$/.test(install_tag) && install_tag !== ip.tag,
      ),
    ).toBe(true);
    expect(rateKeys.slice(2)).toEqual(rateKeys.slice(0, 2));
  } finally {
    logs.forEach((log) => log.mockRestore());
  }
});

const wire = payload();
const row = wire.reports[0]!;
test.each([
  ["unknown envelope property", { ...wire, secret: "synthetic input" }],
  [
    "unknown row property",
    { ...wire, reports: [{ ...row, secret: "synthetic input" }] },
  ],
  [
    "custom operation",
    { ...wire, reports: [{ ...row, op: "thirdparty.custom" }] },
  ],
  ["invalid install id", { ...wire, installId: "invalid" }],
  [
    "invalid fingerprint",
    { ...wire, reports: [{ ...row, fingerprint: "fp1:short" }] },
  ],
  ["impossible date", payload(1, [1], "2026-11-31")],
  ["expired day", payload(1, [1], "2026-11-23")],
  ["current day", payload(1, [1], "2026-12-01")],
  ["future day", payload(1, [1], "2026-12-02")],
  ["duplicate fingerprint", payload(1, [1, 1])],
  [
    "51 rows",
    payload(
      1,
      Array.from({ length: 51 }, (_, i) => i + 1),
    ),
  ],
  ["oversized number", payload(1, [1], DAY, 1e200)],
  ["out-of-range count", payload(1, [1], DAY, 65_536)],
  ["non-integer count", payload(1, [1], DAY, 1.5)],
  [
    "forged public line",
    { ...wire, reports: [{ ...row, line: "界".repeat(300) }] },
  ],
  [
    "usage day differs from batch day",
    { ...wire, usage: { day: "2026-11-29", opCounts: { other: 1 } } },
  ],
  [
    "usage with an unknown property",
    {
      ...wire,
      usage: { day: DAY, opCounts: { other: 1 }, secret: "synthetic input" },
    },
  ],
  ["usage without opCounts", { ...wire, usage: { day: DAY } }],
  ["usage without day", { ...wire, usage: { opCounts: { other: 1 } } }],
  ["usage that is not an object", { ...wire, usage: [1, 2] }],
  ["empty usage opCounts", { ...wire, usage: { day: DAY, opCounts: {} } }],
  [
    "usage op with uppercase and spaces",
    { ...wire, usage: { day: DAY, opCounts: { "Issue Show": 1 } } },
  ],
  [
    "usage op with a slash",
    { ...wire, usage: { day: DAY, opCounts: { "a/b": 1 } } },
  ],
  [
    "usage op starting with punctuation",
    { ...wire, usage: { day: DAY, opCounts: { ".issue": 1 } } },
  ],
  [
    "usage op over 43 characters",
    {
      ...wire,
      usage: {
        day: DAY,
        opCounts: { [`${"a".repeat(21)}.${"b".repeat(22)}`]: 1 },
      },
    },
  ],
  [
    "usage keys over the bound",
    {
      ...wire,
      usage: {
        day: DAY,
        opCounts: Object.fromEntries(
          Array.from({ length: MAX_USAGE_KEYS + 1 }, (_, i) => [
            "aa.op" + i,
            1,
          ]),
        ),
      },
    },
  ],
  [
    "negative usage count",
    { ...wire, usage: { day: DAY, opCounts: { other: -1 } } },
  ],
  [
    "non-integer usage count",
    { ...wire, usage: { day: DAY, opCounts: { other: 1.5 } } },
  ],
  [
    "usage count over the bound",
    { ...wire, usage: { day: DAY, opCounts: { other: MAX_USAGE_COUNT + 1 } } },
  ],
  [
    "string usage count",
    { ...wire, usage: { day: DAY, opCounts: { other: "3" } } },
  ],
])("rejects %s before D1", async (_name, input) => {
  const result = await send(request(JSON.stringify(input)));
  expect(result.status).toBe(400);
  expect(await result.json()).toEqual({ error: "invalid_batch" });
  expect(db.bindings).toEqual([]);
});

test("accepts exactly seven closed UTC dates and rejects earlier dates", async () => {
  expect(
    (await send(request(JSON.stringify(payload(1, [1], "2026-11-24"))))).status,
  ).toBe(200);
  expect(
    (await send(request(JSON.stringify(payload(2, [1], "2026-11-23"))))).status,
  ).toBe(400);
});

test("rejects invalid UTF-8 and body bytes past the limit with a keep-reading stream", async () => {
  expect((await send(request(new Uint8Array([0xc3, 0x28])))).status).toBe(400);
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode("界".repeat(8193)));
    },
    cancel() {
      cancelled = true;
    },
  });
  expect((await send(request(body, { "Content-Length": "1" }))).status).toBe(
    413,
  );
  expect(cancelled).toBe(true);
  expect(db.bindings).toEqual([]);
});

test("enforces byte cap at the exact boundary, irrespective of valid JSON whitespace", async () => {
  const json = JSON.stringify(payload());
  const maximum = json.padEnd(MAX_BATCH_BYTES);
  expect((await send(request(maximum))).status).toBe(200);
  expect((await send(request(maximum + " "))).status).toBe(413);
});

test("rejects media type, encoding, method and other paths before SQL", async () => {
  expect(
    (await send(request("{}", { "Content-Type": "text/plain" }))).status,
  ).toBe(415);
  expect(
    (await send(request("{}", { "Content-Encoding": "gzip" }))).status,
  ).toBe(415);
  expect((await send(request("{}", { "Content-Encoding": "" }))).status).toBe(
    415,
  );
  expect(
    (await send(new Request("https://example.invalid/v1/batches"))).status,
  ).toBe(405);
  expect(
    (await send(new Request("https://example.invalid/v1/raw"))).status,
  ).toBe(404);
  expect(db.bindings).toEqual([]);
});

test("fails closed when a trusted IP or a key for a replayable day is unavailable", async () => {
  const noIp = new Request("https://example.invalid/v1/batches", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload()),
  });
  expect((await send(noIp)).status).toBe(503);
  expect(
    (
      await send(
        request(JSON.stringify(payload()), {
          "Content-Length": String(MAX_BATCH_BYTES + 1),
        }),
      )
    ).status,
  ).toBe(413);
  expect(
    (
      await send(
        request(JSON.stringify(payload())),
        JSON.stringify({ "2026-12-01": "new key only" }),
      )
    ).status,
  ).toBe(503);
  expect(db.bindings).toEqual([]);
});
