import { expect, test } from "bun:test";
import * as approvals from "../../cloud/src/serve-approvals.ts";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDatabase } from "./support.ts";
import {
  addPending,
  pending,
  approve,
  deny,
  linkApproval,
  hasApproval,
} from "../../cloud/src/serve-approvals.ts";

const seal = "test seal",
  token = "test token",
  id = "one";
const request = {
  id,
  device: "phone",
  fingerprint: "fake key",
  name: "test",
  requester: "owner",
  session: "session",
  agent: "agent",
  harness: "cli",
  ttlMs: 100,
  project: "project",
  expiresAt: 20,
};
function linked() {
  const db = makeDatabase();
  addPending(db, seal, request, 1);
  approve(db, seal, id, request.fingerprint, 2);
  linkApproval(db, seal, token, id, 3, request);
  expect(hasApproval(db, seal, token, request)).toBe(true);
  return db;
}
test("v2 history signs the request id and complete stored data", () => {
  const db = linked();
  const row = db.get("SELECT data,signature FROM serve_approvals");
  expect(row?.signature).toBe(
    createHmac("sha256", seal)
      .update(JSON.stringify(["forge/serve/approvals/v2", row?.data]))
      .digest("hex"),
  );
}, 5000);
for (const field of [
  ...Object.keys(request),
  "approverKind",
  "approvedAt",
  "tokenHash",
  "status",
]) {
  test(
    "approval binds " + field,
    () => {
      const db = linked();
      db.run("UPDATE serve_approvals SET data=json_set(data,?,'altered')", [
        "$[0][1]." + field,
      ]);
      expect(() => pending(db, seal, 4)).toThrow("Invalid approval store");
      expect(hasApproval(db, seal, token, request)).toBe(false);
    },
    5000,
  );
}
const duplicate =
  "CREATE TABLE copies AS SELECT * FROM serve_approvals; INSERT INTO copies SELECT * FROM serve_approvals; DROP TABLE serve_approvals; ALTER TABLE copies RENAME TO serve_approvals";
test("duplicate pending history fails before token assignment", () => {
  const db = makeDatabase();
  addPending(db, seal, request, 1);
  db.exec(duplicate);
  expect(() => pending(db, seal, 2)).toThrow("Invalid approval store");
}, 5000);
for (const [name, sql] of Object.entries({
  "history copied to another request id":
    "UPDATE serve_approvals SET data=json_set(data,'$[0][0]','other')",
  "missing table": "DROP TABLE serve_approvals",
  "unreadable history": "UPDATE serve_approvals SET data='{'",
  "duplicate history": duplicate,
  "missing history": "DELETE FROM serve_approvals",
})) {
  test(
    name + " fails closed",
    () => {
      const db = linked();
      db.exec(sql);

      if (name === "missing table") expect(pending(db, seal, 2)).toEqual([]);
      expect(hasApproval(db, seal, token, request)).toBe(false);
    },
    5000,
  );
}
test("reads and failed decisions create nothing and recording leaves reader metadata alone", () => {
  const db = makeDatabase();
  expect(pending(db, seal, 1)).toEqual([]);
  expect(hasApproval(db, seal, token, request)).toBe(false);
  expect(() => approve(db, seal, id, request.fingerprint, 1)).toThrow(
    "List the device requests again",
  );
  expect(db.all("SELECT name FROM sqlite_schema")).toEqual([]);
  addPending(db, seal, request, 1);
  expect(db.all("SELECT name FROM sqlite_schema WHERE type='table'")).toEqual([
    { name: "serve_approvals" },
  ]);
}, 5000);
test("expiry and denial remove pending authority", () => {
  const db = makeDatabase();
  addPending(db, seal, request, 1);
  expect(pending(db, seal, 20)).toEqual([]);
  expect(() => approve(db, seal, id, request.fingerprint, 20)).toThrow();
  deny(db, seal, id, 2);
  expect(pending(db, seal, 3)).toEqual([]);
  refused(() => addPending(db, seal, request, 3));
  expect(history(db)[0]?.[1]).toEqual({ id, expiresAt: 20, status: "denied" });
  expect(() => approve(db, seal, id, request.fingerprint, 3)).toThrow();
}, 5000);
test("owner text escapes controls and invisible characters", () => {
  const db = makeDatabase();
  addPending(
    db,
    seal,
    { ...request, name: "a\n\u200b\ufe0f\u0600\u2028\u2029" },
    1,
  );
  expect(pending(db, seal, 1)[0]?.name).toBe(
    "a\\u000a\\u200b\\ufe0f\\u0600\\u2028\\u2029",
  );
}, 5000);
test("one approval per token and one token per final approval", () => {
  const db = linked();
  expect(hasApproval(db, "wrong", token, request)).toBe(false);
  expect(hasApproval(db, seal, "other", request)).toBe(false);
  expect(() => deny(db, seal, id, 4)).toThrow();
  expect(() => addPending(db, seal, request, 4)).toThrow();
  expect(() => linkApproval(db, seal, "other", id, 4, request)).toThrow();
  addPending(db, seal, { ...request, id: "two" }, 4);
  approve(db, seal, "two", request.fingerprint, 5);
  expect(() => linkApproval(db, seal, token, "two", 6, request)).toThrow();
}, 5000);
test("failure after writing rolls back and leaves no cached decision", () => {
  const db = makeDatabase();
  addPending(db, seal, request, 1);
  expect(() =>
    db.transaction(() => {
      approve(db, seal, id, request.fingerprint, 2);
      linkApproval(db, seal, token, id, 3, request);
      throw Error("abort");
    }),
  ).toThrow("abort");
  expect(hasApproval(db, seal, token, request)).toBe(false);
  expect(pending(db, seal, 3)).toEqual([request]);
}, 5000);
test("16 live requests refuse without changing file and concurrent approvals have one winner", () => {
  const dir = mkdtempSync(join(tmpdir(), "approval-"));
  const path = join(dir, "db");
  const db = makeDatabase(path),
    other = makeDatabase(path);
  try {
    for (let i = 0; i < 15; i++)
      addPending(db, seal, { ...request, id: String(i) }, 1);
    other.exec("PRAGMA busy_timeout=0");
    db.transaction(() => {
      addPending(db, seal, { ...request, id: "15" }, 1);
      expect(() => addPending(other, seal, request, 1)).toThrow();
    });
    expect(() => addPending(other, seal, request, 1)).toThrow();
    expect(pending(other, seal, 1)).toHaveLength(16);
    const before = readFileSync(path);
    expect(() => addPending(db, seal, request, 1)).toThrow();
    expect(readFileSync(path)).toEqual(before);
    db.transaction(() => {
      approve(db, seal, "0", request.fingerprint, 2);
      expect(() => approve(other, seal, "0", request.fingerprint, 2)).toThrow();
    });
    expect(() => approve(other, seal, "0", request.fingerprint, 3)).toThrow();
    addPending(db, seal, { ...request, expiresAt: 40 }, 21);
  } finally {
    db.close();
    other.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 5000);
function signed(
  db: ReturnType<typeof makeDatabase>,
  key: string | number,
  row: unknown,
) {
  const entries = history(db).filter(([id]) => id !== key);
  const data = JSON.stringify([...entries, [key, row]]);
  signData(db, data);
}
function signData(db: ReturnType<typeof makeDatabase>, data: string) {
  const signature = createHmac("sha256", seal)
    .update(JSON.stringify(["forge/serve/approvals/v2", data]))
    .digest("hex");
  db.run("UPDATE serve_approvals SET data=?,signature=?", [data, signature]);
}
function history(db: ReturnType<typeof makeDatabase>) {
  return JSON.parse(
    String(db.get("SELECT data FROM serve_approvals")?.data),
  ) as [string, Record<string, unknown>][];
}
test("empty seal fails before reading history", () => {
  expect(() => pending(makeDatabase(), "", 1)).toThrow(
    "Invalid approval store",
  );
}, 5000);
for (const [name, key, inner] of [
  ["mismatched signed id", "two", id],
  ["duplicate signed token", "two", "two"],
  ["numeric signed id", 2, 2],
] as const) {
  test(
    name,
    () => {
      const db = linked();
      const row = history(db)[0]?.[1];
      signed(db, key, { ...row, id: inner });
      expect(() => pending(db, seal, 4)).toThrow("Invalid approval store");
    },
    5000,
  );
}
for (const [name, change] of Object.entries({
  "short signature": { signature: "x" },
  "bigint data": { data: 1n },
  "binary signature": { signature: Buffer.from("a".repeat(64)) },
})) {
  test(
    name,
    () => {
      const db = linked();
      const row = db.get("SELECT * FROM serve_approvals");
      const malformed = {
        ...db,
        all: (sql: string) =>
          sql.includes("sqlite_schema")
            ? [{ name: "serve_approvals", type: "table" }]
            : [{ ...row, ...change }],
      };
      if ("signature" in change && typeof change.signature !== "string")
        change.signature.set(Buffer.from(String(row?.signature)));
      expect(() => pending(malformed, seal, 4)).toThrow(
        "Invalid approval store",
      );
    },
    5000,
  );
}
for (const [name, patch] of Object.entries({
  "empty device": { device: "" },
  "array name": { name: ["x"] },
  "numeric agent": { agent: 1 },
  "boolean harness": { harness: false },
  "fractional ttl": { ttlMs: 0.5 },
  "zero ttl": { ttlMs: 0 },
  "fractional expiry": { expiresAt: 1.5 },
  "expiry at admission": { expiresAt: 1 },
})) {
  test(
    "admission refuses " + name,
    () => {
      expect(() =>
        addPending(
          makeDatabase(),
          seal,
          { ...request, ...patch } as typeof request,
          1,
        ),
      ).toThrow("Device request unavailable");
    },
    5000,
  );
}
test("decision refuses fractional time", () => {
  const db = makeDatabase();
  addPending(db, seal, request, 1);
  expect(() => approve(db, seal, id, request.fingerprint, 1.5)).toThrow(
    "Device request unavailable",
  );
}, 5000);
for (const [name, value, now] of [
  ["empty token", "", 3],
  ["before approval", token, 1],
  ["at expiry", token, 20],
  ["after expiry", token, 21],
] as const) {
  test(
    "link refuses " + name,
    () => {
      const db = makeDatabase();
      addPending(db, seal, request, 1);
      approve(db, seal, id, request.fingerprint, 2);
      expect(() => linkApproval(db, seal, value, id, now, request)).toThrow(
        "Device request unavailable",
      );
    },
    5000,
  );
}
test("signed denial cannot authorize or receive a token", () => {
  const db = linked();
  const row = history(db)[0]?.[1];
  signed(db, id, { ...row, status: "denied" });
  expect(hasApproval(db, seal, token, request)).toBe(false);
  expect(() => pending(db, seal, 3)).toThrow("Invalid approval store");
  signed(db, id, { id, expiresAt: 20, status: "denied" });
  addPending(db, seal, { ...request, id: "two" }, 3);
  approve(db, seal, "two", request.fingerprint, 3);
  linkApproval(db, seal, token, "two", 3, request);
  expect(hasApproval(db, seal, token, request)).toBe(true);
  signed(db, id, { id, expiresAt: 20, status: "denied" });
  expect(() => linkApproval(db, seal, "other", id, 4, request)).toThrow(
    "Device request unavailable",
  );
}, 5000);
test("ignored writes invalidate admission", () => {
  const db = linked();
  db.exec(
    "CREATE TRIGGER ignore_insert BEFORE INSERT ON serve_approvals BEGIN SELECT RAISE(IGNORE); END",
  );
  expect(() => addPending(db, seal, { ...request, id: "two" }, 4)).toThrow(
    "Invalid approval store",
  );
}, 5000);
test("two unlinked approvals do not share a token", () => {
  const db = makeDatabase();
  for (const key of [id, "two"]) {
    addPending(db, seal, { ...request, id: key }, 1);
    approve(db, seal, key, request.fingerprint, 2);
  }
  expect(pending(db, seal, 3)).toEqual([]);
}, 5000);
function refused(action: () => unknown, code = "INPUT_INVALID") {
  try {
    action();
  } catch (error) {
    expect(error).toMatchObject({ error: { code, retry: "never" } });
    return;
  }
  throw Error("Expected refusal");
}
for (const field of ["device", "fingerprint", "project"]) {
  const wrong = { ...request, [field]: "other" };
  test(
    "link checks " + field,
    () => {
      const db = makeDatabase();
      addPending(db, seal, request, 1);
      approve(db, seal, id, request.fingerprint, 2);
      refused(() => linkApproval(db, seal, token, id, 3, wrong));
      linkApproval(db, seal, token, id, 3, request);
    },
    5000,
  );
  test(
    "lookup checks " + field,
    () => {
      expect(hasApproval(linked(), seal, token, wrong)).toBe(false);
    },
    5000,
  );
}
test("restoring one old entry invalidates history", () => {
  const db = makeDatabase();
  addPending(db, seal, request, 1);
  db.exec("CREATE TABLE old AS SELECT * FROM serve_approvals");
  addPending(db, seal, { ...request, id: "two" }, 1);
  deny(db, seal, id, 2);
  if (
    db.get("SELECT 1 FROM pragma_table_info('serve_approvals') WHERE name='id'")
  )
    db.exec("INSERT OR REPLACE INTO serve_approvals SELECT * FROM old");
  else
    db.exec(
      "UPDATE serve_approvals SET data=json_set(data,'$[0]',json((SELECT data -> 0 FROM old)))",
    );
  refused(() => pending(db, seal, 3), "UNAVAILABLE");
}, 5000);
for (const [name, sql] of Object.entries({
  "deleted row": "DELETE FROM serve_approvals",
  "renamed table":
    "ALTER TABLE serve_approvals RENAME TO tmp; ALTER TABLE tmp RENAME TO Serve_Approvals",
}))
  test(
    name + " blocks reads and writes",
    () => {
      const db = linked();
      db.exec(sql);
      refused(() => pending(db, seal, 4), "UNAVAILABLE");
      refused(
        () => addPending(db, seal, { ...request, id: "two" }, 4),
        "UNAVAILABLE",
      );
      expect(hasApproval(db, seal, token, request)).toBe(false);
    },
    5000,
  );
test("all timed operations refuse unsafe clocks", () => {
  const db = makeDatabase();
  addPending(db, seal, request, 1);
  for (const now of [
    2.5,
    Infinity,
    -Infinity,
    NaN,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    refused(() => pending(db, seal, now));
    refused(() => addPending(db, seal, { ...request, id: "two" }, now));
    refused(() => approve(db, seal, id, request.fingerprint, now));
    refused(() => deny(db, seal, id, now));
  }
  approve(db, seal, id, request.fingerprint, 2);
  for (const now of [
    2.5,
    Infinity,
    -Infinity,
    NaN,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    refused(() => linkApproval(db, seal, token, id, now, request));
}, 5000);
test("admission bounds ids and text", () => {
  const db = makeDatabase();
  for (const key of ["", "a b", "a\n", "a\u200b", "é", "a".repeat(129)])
    refused(() => addPending(db, seal, { ...request, id: key }, 1));
  for (const field of [
    "device",
    "fingerprint",
    "name",
    "requester",
    "session",
    "project",
    "agent",
    "harness",
  ])
    refused(() =>
      addPending(db, seal, { ...request, [field]: "x".repeat(513) }, 1),
    );
  addPending(db, seal, { ...request, id: "_-".repeat(64) }, 1);
}, 5000);
test("owner text escapes lone surrogates and combining marks", () => {
  const db = makeDatabase();
  addPending(db, seal, { ...request, name: "\ud800a\u0301\u20dd" }, 1);
  expect(pending(db, seal, 1)[0]?.name).toBe("\\ud800a\\u0301\\u20dd");
}, 5000);
test("different owner text never displays alike", () => {
  const texts = [
    "a\u200b",
    "a\\u200b",
    "a\\\\u200b",
    "a\\u005cu200b",
    "a b",
    "a\u00a0b",
    "a\u2003b",
    "a\u3000b",
    "a\u2800b",
    "a\ue000b",
    "a\u{e0001}",
    "a\udb40\\udc01",
  ];
  const db = makeDatabase();
  for (const field of [
    "device",
    "fingerprint",
    "name",
    "requester",
    "session",
    "agent",
    "harness",
    "project",
  ] as const) {
    const shown = texts.map((value, i) => {
      const key = field + i;
      addPending(db, seal, { ...request, id: key, [field]: value }, 1);
      const label = pending(db, seal, 1)[0]?.[field];
      expect(deny(db, seal, key, 1)[field]).toBe(label!);
      return label;
    });
    expect(new Set(shown).size).toBe(texts.length);
    expect(shown.slice(0, 2)).toEqual(["a\\u200b", "a\\u005cu200b"]);
    for (const label of shown) expect(label).toMatch(/^[ -~]+$/);
  }
}, 5000);
test("two encodings of the same character never display alike", () => {
  const db = makeDatabase();
  const show = (name: string, i: number) => {
    addPending(db, seal, { ...request, id: "encoding" + i, name }, 1);
    return pending(db, seal, 1).at(-1)?.name;
  };
  const pairs = [
    ["\uac00", "\u1100\u1161"],
    ["\u09cb", "\u09c7\u09be"],
    ["\u0bcb", "\u0bc7\u0bbe"],
    ["\u00c5", "\u212b"],
  ];
  pairs.forEach(([composed, other], i) => {
    expect(composed!.normalize("NFC")).toBe(other!.normalize("NFC"));
    expect(show(composed!, i * 2)).toBe(composed);
    expect(show(other!, i * 2 + 1)).toMatch(/^(?:\\u[0-9a-f]{4})+$/);
  });
}, 5000);
test("full store retains links and reserves denied ids until expiry", () => {
  const db = linked();
  for (let i = 0; i < 127; i++) {
    const key = String(i);
    addPending(db, seal, { ...request, id: key }, 4);
    if (i === 0) approve(db, seal, key, request.fingerprint, 5);
    else deny(db, seal, key, 5);
  }
  refused(() => addPending(db, seal, { ...request, id: "new" }, 6));
  refused(() => addPending(db, seal, { ...request, id: "1" }, 6));
  addPending(db, seal, { ...request, id: "1", expiresAt: 30 }, 20);
  expect(hasApproval(db, seal, token, request)).toBe(true);
  expect(
    db.get("SELECT json_array_length(data) AS n FROM serve_approvals")?.n,
  ).toBe(2);
}, 5000);
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
test("128 linked approvals block admission until one expired request loses its link", () => {
  const db = linked();
  for (let i = 1; i < 128; i++) {
    const key = String(i);
    addPending(db, seal, { ...request, id: key }, 4);
    approve(db, seal, key, request.fingerprint, 5);
    linkApproval(db, seal, key, key, 6, request);
  }
  const admit = () =>
    addPending(db, seal, { ...request, id: "new", expiresAt: 30 }, 20);
  refused(admit);
  approvals.forgetApprovals(db, seal, [hash("unknown")], 20);
  refused(admit);
  approvals.forgetApprovals(db, seal, [hash(token)], 20);
  admit();
  expect(hasApproval(db, seal, token, request)).toBe(false);
  expect(hasApproval(db, seal, "1", request)).toBe(true);
  expect(history(db)).toHaveLength(128);
}, 5000);
test("retirement reserves the original id through request expiry", () => {
  const db = linked();
  db.transaction(() => approvals.forgetApprovals(db, seal, [hash(token)], 4));
  expect(history(db)).toEqual([[id, { id, expiresAt: 20, status: "denied" }]]);
  refused(() => addPending(db, seal, request, 5));
  refused(() => approve(db, seal, id, request.fingerprint, 6));
  refused(() => addPending(db, seal, request, 20));
  addPending(db, seal, { ...request, expiresAt: 30 }, 20);
}, 5000);
const waiting = { ...request, status: "pending" };
for (const [name, data] of Object.entries({
  "unknown status": JSON.stringify([[id, { ...waiting, status: "other" }]]),
  "missing field": JSON.stringify([[id, { ...waiting, agent: undefined }]]),
  "wrong type": JSON.stringify([[id, { ...waiting, ttlMs: "1" }]]),
  "extra field": JSON.stringify([[id, { ...waiting, tokenHash: null }]]),
  "malformed tuple": "[null]",
  "invalid JSON": "{",
}))
  test(
    "signed " + name + " invalidates history",
    () => {
      const db = linked();
      signData(db, data);
      expect(() => pending(db, seal, 4)).toThrow("Invalid approval store");
    },
    5000,
  );
test("failed insert after delete preserves signed history across reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "approval-"));
  const path = join(dir, "db");
  try {
    const db = makeDatabase(path);
    try {
      addPending(db, seal, request, 1);
      db.exec(
        "CREATE TRIGGER stop_insert BEFORE INSERT ON serve_approvals WHEN (SELECT count(*) FROM serve_approvals)=0 BEGIN SELECT RAISE(ABORT,'after delete'); END",
      );
      expect(() => approve(db, seal, id, request.fingerprint, 2)).toThrow(
        "after delete",
      );
    } finally {
      db.close();
    }
    const reopened = makeDatabase(path);
    try {
      expect(pending(reopened, seal, 3)).toEqual([request]);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 5000);
test("approval works when the server database returns integers as bigint", () => {
  const plain = makeDatabase();
  const db: typeof plain = {
    ...plain,
    get(sql, params) {
      const row = plain.get(sql, params);
      return (
        row &&
        Object.fromEntries(
          Object.entries(row).map(([name, value]) => [
            name,
            typeof value === "number" ? BigInt(value) : value,
          ]),
        )
      );
    },
  };
  addPending(db, seal, request, 1);
  approve(db, seal, id, request.fingerprint, 2);
  linkApproval(db, seal, token, id, 3, request);
  expect(hasApproval(db, seal, token, request)).toBe(true);
}, 5000);

test("request admission frees expired tokens but preserves a live link", () => {
  const db = linked();
  db.exec("CREATE TABLE cloud_v3_tokens(hash TEXT,expires_at INTEGER)");
  const add = (value: string, expiry: number) =>
    db.run("INSERT INTO cloud_v3_tokens VALUES (?,?)", [
      createHash("sha256").update(value).digest("hex"),
      expiry,
    ]);
  add(token, 21);
  addPending(db, seal, { ...request, id: "two" }, 2);
  approve(db, seal, "two", request.fingerprint, 3);
  linkApproval(db, seal, "second", "two", 4, request);
  add("second", 22);
  addPending(db, seal, { ...request, id: "three", expiresAt: 40 }, 21);
  expect(hasApproval(db, seal, token, request)).toBeFalse();
  expect(hasApproval(db, seal, "second", request)).toBeTrue();
  db.close();
}, 5000);
