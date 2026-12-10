import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import schema from "../../../field-reports/schemas/batch.json" with { type: "json" };
import { decodeFieldReportBatch } from "../../../field-reports/src/contract.ts";
import { buildFieldReportBatch } from "../../../src/blocks/report/export.ts";

setDefaultTimeout(5_000);

const now = Date.parse("2026-12-02T00:00:00.000Z");
const day = "2026-12-01";
const midnight = day + "T00:00:00.000Z";
const installId = "f81d4fae-7dec-4a0d-a765-00a0c91e6bf6";
const fingerprint = (n: number) => "fp1:" + n.toString(16).padStart(64, "0");
const invalid = "FIELD_REPORT_INVALID";
const local = {
  fingerprint: fingerprint(1),
  kind: "bug" as const,
  count: 7,
  firstSeen: day + "T01:02:03.004Z",
  lastSeen: day + "T22:59:58.123Z",
  forgeVersion: "0.0.12",
  os: "win32",
  harness: "mcp",
  op: "unknown" as const,
  code: "unknown" as const,
};
const wire = {
  ...local,
  firstSeen: midnight,
  lastSeen: midnight,
  line: "Forge bug report; operation unknown; code unknown.",
};
const envelope = {
  schemaVersion: "forge.field-reports/1" as const,
  installId,
  day,
};
const batch = { ...envelope, reports: [wire] };
const SERVER_ONLY_OPTIONAL_KEYS = ["usage"];
const input = { installId, day, reports: [local] };
const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));
const decode = (value: unknown, clock = now) =>
  decodeFieldReportBatch(bytes(value), clock);

test("projects every wire field, rounds times, and pins the canonical UTF-8 SHA-256", async () => {
  const built = await buildFieldReportBatch(input, now);
  const body = JSON.stringify(batch);
  expect(built.body).toBe(body);
  expect(built.batch).toEqual(batch);
  expect(built.digest).toBe(
    createHash("sha256").update(body, "utf8").digest("hex"),
  );
  expect(built.rejectedRows).toEqual([]);
  expect(await decode(batch)).toEqual({ batch, body, digest: built.digest });
  expect(Object.keys(schema.properties)).toEqual([
    ...Object.keys(batch),
    ...SERVER_ONLY_OPTIONAL_KEYS,
  ]);
  expect(schema.required).toEqual(Object.keys(batch));
  expect(schema.additionalProperties).toBe(false);
  const rowSchema = schema.properties.reports.items;
  expect(Object.keys(rowSchema.properties)).toEqual(Object.keys(wire));
  expect(rowSchema.required).toEqual(Object.keys(wire));
  expect(rowSchema.additionalProperties).toBe(false);
});

test("canonical bytes and digest ignore object key order and sort rows by fingerprint", async () => {
  const second = { ...wire, fingerprint: fingerprint(2) };
  const reversed = Object.fromEntries(Object.entries(wire).reverse());
  const reordered = {
    reports: [second, reversed],
    day,
    installId,
    schemaVersion: envelope.schemaVersion,
  };
  const expected = { ...batch, reports: [wire, second] };
  expect(await decode(reordered)).toEqual(await decode(expected));
  const built = await buildFieldReportBatch(
    { ...input, reports: [{ ...local, fingerprint: fingerprint(2) }, local] },
    now,
  );
  expect(built.body).toBe(JSON.stringify(expected));
  expect(built.digest).toBe((await decode(expected)).digest);
  expect(
    (await decode({ ...batch, reports: [{ ...wire, count: 8 }] })).digest,
  ).not.toBe((await decode(batch)).digest);
});

test.each(["bug", "wrong", "suggest", "missing"])(
  "builds a public template for kind %s",
  async (kind) => {
    const built = await buildFieldReportBatch(
      { ...input, reports: [{ ...local, kind }] },
      now,
    );
    expect(built.batch.reports[0]?.line).toBe(
      `Forge ${kind} report; operation unknown; code unknown.`,
    );
    expect((await decode(built.batch)).body).toBe(built.body);
  },
);

test("drops hostile rows, executes no accessor or toJSON, and retains a real report", async () => {
  const markers = {
    path: "C:\\Users\\planted-win\\private.txt",
    summary: "/home/planted-posix/private.txt",
    cwd: "\\\\host\\planted-unc\\private.txt",
    message: "../planted-relative/private.txt",
    username: "planted-username",
    repo: "planted-repo",
    project: "planted-project",
    issue: "planted-issue-private-prose",
    debug: "planted-debug-frames",
    argv: "planted-argv",
    env: "planted-environment",
  };
  let called = false;
  const hostile = {
    ...local,
    ...markers,
    toJSON() {
      called = true;
      return markers;
    },
  };
  const getter = {
    ...local,
    get forgeVersion() {
      called = true;
      return markers.repo;
    },
  };
  const inherited: unknown = Object.create({ ...local, ...markers });
  const hidden = Object.defineProperty({ ...local }, "debug", {
    value: markers.debug,
  });
  const symbol = { ...local, [Symbol("debug")]: markers.debug };
  const context = {
    ...local,
    forgeVersion: markers.path,
    os: markers.username,
    harness: markers.repo,
    op: "project.private",
    code: markers.issue,
  };
  const built = await buildFieldReportBatch(
    {
      ...input,
      reports: [hostile, getter, inherited, hidden, symbol, context],
    },
    now,
    [markers.username, markers.repo],
  );
  expect(called).toBe(false);
  expect(built.rejectedRows).toEqual(
    Array.from({ length: 5 }, () => "FIELD_REPORT_INVALID_ROW"),
  );
  expect(built.batch.reports).toEqual([
    { ...wire, forgeVersion: "unknown", os: "unknown", harness: "unknown" },
  ]);
  for (const marker of Object.values(markers))
    expect(built.body).not.toContain(marker);
  await expect(
    buildFieldReportBatch({ ...input, ...markers }, now),
  ).rejects.toThrow(invalid);
  await expect(decode({ ...batch, ...markers })).rejects.toThrow(invalid);
  for (const [key, value] of Object.entries(markers)) {
    await expect(
      decode({ ...batch, reports: [{ ...wire, [key]: value }] }),
    ).rejects.toThrow(invalid);
  }
});

test("host labels can veto a variable field while the fixed public template is exempt", async () => {
  const built = await buildFieldReportBatch(
    {
      ...input,
      reports: [
        local,
        { ...local, fingerprint: fingerprint(2), kind: "wrong" },
      ],
    },
    now,
    ["forge", "wrong"],
  );
  expect(built.rejectedRows).toEqual(["FIELD_REPORT_INVALID_ROW"]);
  expect(built.batch.reports.map(({ line }) => line)).toEqual([
    "Forge bug report; operation unknown; code unknown.",
  ]);
});

test.each([
  ["schemaVersion", "forge.field-reports/2"],
  ["installId", "f81d4fae-7dec-1a0d-a765-00a0c91e6bf6"],
  ["installId", "f81d4fae-7dec-4a0d-0765-00a0c91e6bf6"],
  ["installId", installId.toUpperCase()],
  ["installId", installId + "\n"],
  ["day", "2026-11-31"],
  ["day", day + "T00:00:00Z"],
  ["day", "2026-11-24"],
  ["day", "2026-12-02"],
  ["day", "2026-12-03"],
  ["reports", []],
  ["reports", [wire, wire]],
  ["reports", { 0: wire, length: 1 }],
] as const)("rejects invalid wire envelope %s=%j", async (key, value) => {
  await expect(decode({ ...batch, [key]: value })).rejects.toThrow(invalid);
});

test.each([
  ["fingerprint", "fp2:" + "0".repeat(64)],
  ["fingerprint", "fp1:" + "A".repeat(64)],
  ["fingerprint", "fp1:" + "a".repeat(63)],
  ["fingerprint", "fp1:" + "a".repeat(65)],
  ["fingerprint", fingerprint(1) + "\n"],
  ["kind", "custom"],
  ["count", 0],
  ["count", -1],
  ["count", 1.5],
  ["count", 65_536],
  ["count", Number.MAX_SAFE_INTEGER],
  ["count", "7"],
  ["firstSeen", local.firstSeen],
  ["lastSeen", local.lastSeen],
  ["lastSeen", "2026-11-30T00:00:00.000Z"],
  ["firstSeen", "2026-12-02T00:00:00.000Z"],
  ["forgeVersion", "0.0.12-repo-name"],
  ["forgeVersion", "1.2.30000000000000000000000000000"],
  ["forgeVersion", "１.2.3"],
  ["forgeVersion", "01.2.3"],
  ["forgeVersion", "1.2.3\n"],
  ["os", "linux-6.11.0"],
  ["harness", "codex-custom"],
  ["op", "custom.report"],
  ["op", "a".repeat(65)],
  ["code", "PRIVATE_CONTEXT"],
  ["code", "B".repeat(65)],
  ["line", "Forge wrong report; operation unknown; code unknown."],
  ["line", wire.line + " arbitrary prose"],
  ["line", "a".repeat(301)],
  ["line", "😀".repeat(300)],
  ["line", "😀".repeat(301)],
] as const)("rejects invalid wire row %s=%j", async (key, value) => {
  await expect(
    decode({ ...batch, reports: [{ ...wire, [key]: value }] }),
  ).rejects.toThrow(invalid);
});

test("each envelope and wire row field is required", async () => {
  for (const key of Object.keys(batch)) {
    const incomplete = Object.fromEntries(
      Object.entries(batch).filter(([field]) => field !== key),
    );
    await expect(decode(incomplete)).rejects.toThrow(invalid);
  }
  for (const key of Object.keys(wire)) {
    const incomplete = Object.fromEntries(
      Object.entries(wire).filter(([field]) => field !== key),
    );
    await expect(decode({ ...batch, reports: [incomplete] })).rejects.toThrow(
      invalid,
    );
  }
});

test("accepts seven closed UTC days and refuses the current day across midnight", async () => {
  for (let offset = 1; offset <= 7; offset += 1) {
    const closedDay = new Date(now - offset * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const start = closedDay + "T00:00:00.000Z";
    const report = { ...wire, firstSeen: start, lastSeen: start };
    expect(
      (await decode({ ...batch, day: closedDay, reports: [report] })).batch.day,
    ).toBe(closedDay);
  }
  await expect(decode(batch, now - 1)).rejects.toThrow(invalid);
  await expect(decode(batch, Number.NaN)).rejects.toThrow(invalid);
});

test("saturates positive daily counts and normalizes unsupported host fields", async () => {
  const version32 = "1234567890.1234567890.1234567890";
  expect(version32.length).toBe(32);
  const built = await buildFieldReportBatch(
    {
      ...input,
      reports: [
        {
          ...local,
          count: Number.MAX_SAFE_INTEGER,
          forgeVersion: version32,
          os: "android",
          harness: "cli",
        },
        {
          ...local,
          fingerprint: fingerprint(2),
          count: 1,
          forgeVersion: version32 + "0",
          os: "custom",
          harness: null,
        },
        { ...local, fingerprint: fingerprint(3), count: 0 },
      ],
    },
    now,
  );
  expect(built.batch.reports).toEqual([
    {
      ...wire,
      count: 65_535,
      forgeVersion: version32,
      os: "android",
      harness: "cli",
    },
    {
      ...wire,
      fingerprint: fingerprint(2),
      count: 1,
      forgeVersion: "unknown",
      os: "unknown",
      harness: "unknown",
    },
  ]);
  expect(built.rejectedRows).toEqual(["FIELD_REPORT_INVALID_ROW"]);
});

test("drops invalid, foreign-day and reversed local timestamps", async () => {
  const built = await buildFieldReportBatch(
    {
      ...input,
      reports: [
        { ...local, firstSeen: day + "T24:00:00.000Z" },
        { ...local, firstSeen: day + "T03:00:00.000+02:00" },
        { ...local, firstSeen: "2026-11-30T23:59:59.999Z" },
        { ...local, firstSeen: local.lastSeen, lastSeen: local.firstSeen },
        local,
      ],
    },
    now,
  );
  expect(built.batch.reports).toEqual([wire]);
  expect(built.rejectedRows).toHaveLength(4);
});

test("accepts 50 bounded distinct rows and rejects excess or duplicate local rows", async () => {
  const reports = Array.from({ length: 50 }, (_, index) => ({
    ...local,
    fingerprint: fingerprint(index),
    count: 65_535,
    kind: "suggest",
    forgeVersion: "1234567890.1234567890.1234567890",
    os: "freebsd",
    harness: "unknown",
  }));
  const built = await buildFieldReportBatch({ ...input, reports }, now);
  expect(built.batch.reports).toHaveLength(50);
  for (const report of built.batch.reports)
    expect(bytes(report).byteLength).toBeLessThanOrEqual(768);
  expect((await decode(built.batch)).body).toBe(built.body);
  const extra = { ...reports[0], fingerprint: fingerprint(50) };
  await expect(
    buildFieldReportBatch({ ...input, reports: [...reports, extra] }, now),
  ).rejects.toThrow(invalid);
  await expect(
    buildFieldReportBatch({ ...input, reports: [local, local] }, now),
  ).rejects.toThrow(invalid);
  await expect(
    decode({
      ...batch,
      reports: [
        ...built.batch.reports,
        { ...wire, fingerprint: fingerprint(50) },
      ],
    }),
  ).rejects.toThrow(invalid);
});

test("rejects repeated decoded member names in the raw batch", async () => {
  const json = JSON.stringify(batch).replace(
    '"count":7',
    String.raw`"count":0,"\u0063ount":7`,
  );
  await expect(
    decodeFieldReportBatch(new TextEncoder().encode(json), now),
  ).rejects.toThrow(invalid);
});

test("rejects a sparse local reports array with an undeclared own key", async () => {
  const reports = [local];
  reports.length = 2;
  Object.defineProperty(reports, "extra", { value: "private marker" });
  await expect(
    buildFieldReportBatch({ ...input, reports }, now),
  ).rejects.toThrow(invalid);
});

test("rejects oversized raw requests, invalid UTF-8, malformed JSON and empty local batches", async () => {
  const json = JSON.stringify(batch);
  const padding = " ".repeat(48 * 1024 - bytes(batch).length);
  const encoder = new TextEncoder();
  const limit = encoder.encode(padding + json);
  expect(limit.byteLength).toBe(48 * 1024);
  expect((await decodeFieldReportBatch(limit, now)).body).toBe(json);
  await expect(
    decodeFieldReportBatch(encoder.encode(padding + " " + json), now),
  ).rejects.toThrow(invalid);
  for (const invalidBody of [
    new Uint8Array([0xff, ...bytes(batch)]),
    encoder.encode("{"),
    new Uint8Array(),
  ]) {
    await expect(decodeFieldReportBatch(invalidBody, now)).rejects.toThrow(
      invalid,
    );
  }
  await expect(
    buildFieldReportBatch({ ...input, reports: [] }, now),
  ).rejects.toThrow(invalid);
});
