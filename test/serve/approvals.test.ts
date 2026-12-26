import { expect, test, setDefaultTimeout } from "bun:test";
import { createHmac } from "node:crypto";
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

setDefaultTimeout(5000);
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
  approve(db, seal, id, 2);
  linkApproval(db, seal, token, id, 3);
  expect(hasApproval(db, seal, token)).toBe(true);
  return db;
}
test("v1 history signs the request id and complete stored data", () => {
  const db = linked();
  const row = db.get("SELECT data,signature FROM serve_approvals");
  expect(row?.signature).toBe(
    createHmac("sha256", seal)
      .update(JSON.stringify(["forge/serve/approval/v1", id, row?.data]))
      .digest("hex"),
  );
});
for (const field of [
  ...Object.keys(request),
  "approverKind",
  "approvedAt",
  "tokenHash",
  "status",
]) {
  test("approval binds " + field, () => {
    const db = linked();
    db.run("UPDATE serve_approvals SET data=json_set(data,?,'altered')", [
      "$." + field,
    ]);
    expect(() => pending(db, seal, 4)).toThrow("Invalid approval store");
    expect(hasApproval(db, seal, token)).toBe(false);
  });
}
const duplicate =
  "CREATE TABLE copies AS SELECT * FROM serve_approvals; INSERT INTO copies SELECT * FROM serve_approvals; DROP TABLE serve_approvals; ALTER TABLE copies RENAME TO serve_approvals";
test("duplicate pending history fails before token assignment", () => {
  const db = makeDatabase();
  addPending(db, seal, request, 1);
  db.exec(duplicate);
  expect(() => pending(db, seal, 2)).toThrow("Invalid approval store");
});
for (const [name, sql] of Object.entries({
  "history copied to another request id":
    "UPDATE serve_approvals SET id='other'",
  "missing table": "DROP TABLE serve_approvals",
  "unreadable history": "UPDATE serve_approvals SET data='{'",
  "duplicate history": duplicate,
  "missing history": "DELETE FROM serve_approvals",
})) {
  test(name + " fails closed", () => {
    const db = linked();
    db.exec(sql);

    if (name === "missing table") expect(pending(db, seal, 2)).toEqual([]);
    expect(hasApproval(db, seal, token)).toBe(false);
  });
}
test("reads and failed decisions create nothing and recording leaves reader metadata alone", () => {
  const db = makeDatabase();
  expect(pending(db, seal, 1)).toEqual([]);
  expect(hasApproval(db, seal, token)).toBe(false);
  expect(() => approve(db, seal, id, 1)).toThrow("Device request unavailable");
  expect(db.all("SELECT name FROM sqlite_schema")).toEqual([]);
  addPending(db, seal, request, 1);
  expect(db.all("SELECT name FROM sqlite_schema WHERE type='table'")).toEqual([
    { name: "serve_approvals" },
  ]);
});
test("expiry and denial remove pending authority", () => {
  const db = makeDatabase();
  addPending(db, seal, request, 1);
  expect(pending(db, seal, 20)).toEqual([]);
  expect(() => approve(db, seal, id, 20)).toThrow();
  deny(db, seal, id, 2);
  expect(pending(db, seal, 3)).toEqual([]);
  expect(() => approve(db, seal, id, 3)).toThrow();
});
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
});
test("one approval per token and one token per final approval", () => {
  const db = linked();
  expect(hasApproval(db, "wrong", token)).toBe(false);
  expect(hasApproval(db, seal, "other")).toBe(false);
  expect(() => deny(db, seal, id, 4)).toThrow();
  expect(() => addPending(db, seal, request, 4)).toThrow();
  expect(() => linkApproval(db, seal, "other", id, 4)).toThrow();
  addPending(db, seal, { ...request, id: "two" }, 4);
  approve(db, seal, "two", 5);
  expect(() => linkApproval(db, seal, token, "two", 6)).toThrow();
});
test("failure after writing rolls back and leaves no cached decision", () => {
  const db = makeDatabase();
  addPending(db, seal, request, 1);
  expect(() =>
    db.transaction(() => {
      approve(db, seal, id, 2);
      linkApproval(db, seal, token, id, 3);
      throw Error("abort");
    }),
  ).toThrow("abort");
  expect(hasApproval(db, seal, token)).toBe(false);
  expect(pending(db, seal, 3)).toEqual([request]);
});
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
      approve(db, seal, "0", 2);
      expect(() => approve(other, seal, "0", 2)).toThrow();
    });
    expect(() => approve(other, seal, "0", 3)).toThrow();
    addPending(db, seal, { ...request, expiresAt: 40 }, 21);
  } finally {
    db.close();
    other.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
function signed(
  db: ReturnType<typeof makeDatabase>,
  key: string | number,
  row: unknown,
) {
  const data = JSON.stringify(row);
  const signature = createHmac("sha256", seal)
    .update(JSON.stringify(["forge/serve/approval/v1", key, data]))
    .digest("hex");
  db.run("INSERT OR REPLACE INTO serve_approvals VALUES(?,?,?)", [
    key,
    data,
    signature,
  ]);
}
test("empty seal fails before reading history", () => {
  expect(() => pending(makeDatabase(), "", 1)).toThrow(
    "Invalid approval store",
  );
});
for (const [name, key, inner] of [
  ["mismatched signed id", "two", id],
  ["duplicate signed token", "two", "two"],
  ["numeric signed id", 2, 2],
] as const) {
  test(name, () => {
    const db = linked();
    const row = JSON.parse(
      String(db.get("SELECT data FROM serve_approvals")?.data),
    ) as Record<string, unknown>;
    if (key !== inner) db.exec("DELETE FROM serve_approvals");
    if (typeof key === "number")
      db.exec(
        "DROP TABLE serve_approvals; CREATE TABLE serve_approvals(id,data,signature)",
      );
    signed(db, key, { ...row, id: inner });
    expect(() => pending(db, seal, 4)).toThrow("Invalid approval store");
  });
}
for (const [name, change] of Object.entries({
  "short signature": { signature: "x" },
  "bigint data": { data: 1n },
  "binary signature": { signature: Buffer.from("a".repeat(64)) },
})) {
  test(name, () => {
    const db = linked();
    const row = db.get("SELECT * FROM serve_approvals");
    const malformed = { ...db, all: () => [{ ...row, ...change }] };
    if ("signature" in change && typeof change.signature !== "string")
      change.signature.set(Buffer.from(String(row?.signature)));
    expect(() => pending(malformed, seal, 4)).toThrow("Invalid approval store");
  });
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
  test("admission refuses " + name, () => {
    expect(() =>
      addPending(
        makeDatabase(),
        seal,
        { ...request, ...patch } as typeof request,
        1,
      ),
    ).toThrow("Device request unavailable");
  });
}
test("decision refuses fractional time", () => {
  const db = makeDatabase();
  addPending(db, seal, request, 1);
  expect(() => approve(db, seal, id, 1.5)).toThrow(
    "Device request unavailable",
  );
});
for (const [name, value, now] of [
  ["empty token", "", 3],
  ["before approval", token, 1],
  ["at expiry", token, 20],
  ["after expiry", token, 21],
] as const) {
  test("link refuses " + name, () => {
    const db = makeDatabase();
    addPending(db, seal, request, 1);
    approve(db, seal, id, 2);
    expect(() => linkApproval(db, seal, value, id, now)).toThrow(
      "Device request unavailable",
    );
  });
}
test("signed denial cannot authorize or receive a token", () => {
  const db = linked();
  const row = JSON.parse(
    String(db.get("SELECT data FROM serve_approvals")?.data),
  ) as Record<string, unknown>;
  signed(db, id, { ...row, status: "denied" });
  expect(hasApproval(db, seal, token)).toBe(false);
  addPending(db, seal, { ...request, id: "two" }, 3);
  approve(db, seal, "two", 3);
  linkApproval(db, seal, token, "two", 3);
  expect(hasApproval(db, seal, token)).toBe(true);
  signed(db, id, { ...row, status: "denied", tokenHash: null });
  expect(() => linkApproval(db, seal, "other", id, 4)).toThrow(
    "Device request unavailable",
  );
});
test("ignored writes invalidate admission", () => {
  const db = linked();
  db.exec(
    "CREATE TRIGGER ignore_insert BEFORE INSERT ON serve_approvals BEGIN SELECT RAISE(IGNORE); END",
  );
  expect(() => addPending(db, seal, { ...request, id: "two" }, 4)).toThrow(
    "Invalid approval store",
  );
});
test("two unlinked approvals do not share a token", () => {
  const db = makeDatabase();
  for (const key of [id, "two"]) {
    addPending(db, seal, { ...request, id: key }, 1);
    approve(db, seal, key, 2);
  }
  expect(pending(db, seal, 3)).toEqual([]);
});
