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
} from "../src/contract.ts";
import { createWorker } from "../src/worker.ts";
import { ingestMigration, LocalD1 } from "./d1.ts";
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
  db = new LocalD1([ingestMigration]);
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
