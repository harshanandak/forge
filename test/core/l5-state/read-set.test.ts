import { fixture, ns, prefix } from "./record-checkpoint.fixture.ts";
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import type { SqlRow } from "../../../src/ports/store.ts";

const namespace = "io.example/rules";
const actor = { kind: "agent" as const, id: "reader" };

test("read-set barrier refuses a changed dependency without accepting a write or event", async () => {
  const opened = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  let locked = false;
  const reads: boolean[] = [];
  const db = opened.handle.value;
  const owner = new StateOwner(
    {
      ...db,
      all(sql, params) {
        if (
          sql.includes("JOIN state_records") &&
          params?.[0] === '["missing","dependency","dependency"]'
        )
          reads.push(locked);
        return db.all(sql, params);
      },
      get(sql, params) {
        if (
          sql.includes("FROM state_records") &&
          (params?.[1] === "dependency" || params?.[1] === "missing")
        )
          reads.push(locked);
        return db.get(sql, params);
      },
      transaction<T>(work: () => T): T {
        return db.transaction(() => {
          locked = true;
          try {
            return work();
          } finally {
            locked = false;
          }
        });
      },
    },
    { now: () => 1000 },
  );
  const other = new StateOwner(db, { now: () => 1000 });
  try {
    owner.initialize();
    owner.put(namespace, "dependency", { enabled: true }, actor, {
      expectRevision: 0,
    });
    let announce!: () => void;
    let resume!: () => void;
    const observed = new Promise<void>((resolve) => {
      announce = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const pending = (async () => {
      const dependency = owner.get(namespace, "dependency")!;
      announce();
      await barrier;
      const options = {
        expectRevision: 0,
        requestId: "guarded-write",
        readSet: [
          { key: "missing", expectRevision: 0 },
          { key: dependency.key, expectRevision: dependency.revision },
          { key: dependency.key, expectRevision: 2 },
        ],
      };
      try {
        owner.put(namespace, "accepted", { enabled: true }, actor, options);
        return undefined;
      } catch (failure) {
        return failure;
      }
    })();
    await observed;
    other.put(
      namespace,
      "dependency",
      { enabled: false },
      { kind: "agent", id: "writer" },
      { expectRevision: 1 },
    );
    const before = owner.export();
    reads.length = 0;
    resume();
    const failure = await pending;
    expect(failure).toBeInstanceOf(ForgeFailure);
    expect((failure as ForgeFailure).error).toMatchObject({
      code: "REVISION_CONFLICT",
      currentRevision: 2,
    });
    expect(reads).toEqual([true]);
    expect(owner.get(namespace, "accepted")).toBeUndefined();
    expect(owner.export()).toEqual(before);
  } finally {
    await opened.handle.close();
  }
}, 30000);

test("request identity includes the read set and exact replays survive later changes", async () => {
  const opened = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  try {
    const owner = new StateOwner(opened.handle.value, { now: () => 1000 });
    owner.initialize();
    owner.put(namespace, "dependency", true, actor, { expectRevision: 0 });
    const options = {
      expectRevision: 0,
      requestId: "read-set-identity",
      readSet: [{ key: "dependency", expectRevision: 1 }],
    };
    const accepted = owner.put(namespace, "accepted", true, actor, options);
    owner.put(namespace, "dependency", false, actor, { expectRevision: 1 });
    const before = owner.export();
    expect(owner.put(namespace, "accepted", true, actor, options)).toEqual(
      accepted,
    );
    let failure: unknown;
    try {
      owner.put(namespace, "accepted", true, actor, {
        ...options,
        readSet: [{ key: "dependency", expectRevision: 2 }],
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ForgeFailure);
    expect((failure as ForgeFailure).error.code).toBe("INPUT_CONFLICT");
    expect(owner.export()).toEqual(before);
  } finally {
    await opened.handle.close();
  }
}, 30000);

test("matching and absent read-set revisions permit a generic write", async () => {
  const opened = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  try {
    const owner = new StateOwner(opened.handle.value, { now: () => 1000 });
    owner.initialize();
    const dependency = owner.put(namespace, "dependency", true, actor, {
      expectRevision: 0,
    });
    const options = {
      expectRevision: 0,
      readSet: [
        { key: "dependency", expectRevision: dependency.revision },
        { key: "absent", expectRevision: 0 },
      ],
    };
    expect(
      owner.put(namespace, "accepted", true, actor, options).revision,
    ).toBe(1);
    expect(owner.get(namespace, "accepted")?.value).toBe(true);
  } finally {
    await opened.handle.close();
  }
}, 30000);

test("restore checks read-set receipts against history before their write", async () => {
  const source = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  const target = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  const rejected = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!source.ok || !target.ok || !rejected.ok)
    throw new Error("SQLite unavailable");
  try {
    const owner = new StateOwner(source.handle.value, { now: () => 1000 });
    const restored = new StateOwner(target.handle.value, { now: () => 1000 });
    owner.initialize();
    restored.initialize();
    owner.put(namespace, "dependency", true, actor, {
      expectRevision: 0,
      requestId: "unguarded",
    });
    const options = {
      expectRevision: 0,
      requestId: "guarded",
      readSet: [{ key: "dependency", expectRevision: 1 }],
    };
    const accepted = owner.put(namespace, "accepted", true, actor, options);
    owner.put(namespace, "dependency", false, actor, { expectRevision: 1 });
    restored.restore(owner.export());
    expect(restored.put(namespace, "accepted", true, actor, options)).toEqual(
      accepted,
    );
    const empty = new StateOwner(rejected.handle.value, { now: () => 1000 });
    empty.initialize();
    const before = empty.export();
    const row = source.handle.value.get(
      "SELECT fingerprint FROM state_requests WHERE namespace=? AND request_id=?",
      [namespace, "guarded"],
    )!;
    const input = JSON.parse(String(row.fingerprint)) as {
      readSet: { key: string; expectRevision: number }[];
    };
    input.readSet[0]!.expectRevision = 2;
    const canonical = JSON.stringify(input, (_key, value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
          )
        : value,
    );
    source.handle.value.run(
      "UPDATE state_requests SET fingerprint=? WHERE namespace=? AND request_id=?",
      [canonical, namespace, "guarded"],
    );
    expect(() => empty.restore(owner.export())).toThrow(
      "Inconsistent imported state_requests",
    );
    expect(empty.export()).toEqual(before);
  } finally {
    await source.handle.close();
    await target.handle.close();
    await rejected.handle.close();
  }
}, 30000);

test("target and ordered duplicate conflicts precede later malformed bodies", async () => {
  const { owner, db, close } = await fixture();
  try {
    owner.initialize();
    for (const key of ["target", "z", "a"])
      owner.put(namespace, key, {}, actor, { expectRevision: 0 });
    db.run("UPDATE state_records SET body=? WHERE key=?", ["{", "a"]);
    const write = (expectRevision: number, revisions: number[]) =>
      owner.put(namespace, "target", {}, actor, {
        expectRevision,
        readSet: [
          ...revisions.map((expectRevision) => ({ key: "z", expectRevision })),
          { key: "a", expectRevision: 1 },
        ],
      });
    expect(() => write(0, [2])).toThrow(
      "Expected revision 0; current revision is 1",
    );
    expect(() => write(1, [1, 3, 2])).toThrow(
      "Read-set key z: expected revision 3; current revision is 1",
    );
    expect(() => write(1, [1])).toThrow(SyntaxError);
    expect(owner.get(namespace, "target")?.revision).toBe(1);
  } finally {
    await close();
  }
}, 30000);

test("absent and checkpointed keys both have live revision zero", async () => {
  const s = await fixture();
  try {
    prefix(s);
    s.owner.checkpoint(2);
    expect(
      s.db.get(
        "SELECT revision FROM state_checkpoint_deleted WHERE namespace=? AND key=?",
        [ns, "gone"],
      ),
    ).toBeDefined();
    s.owner.put(ns, "target", {}, actor, {
      expectRevision: 0,
      readSet: ["gone", "missing", "kept"].map((key) => ({
        key,
        expectRevision: key === "kept" ? 1 : 0,
      })),
    });
    expect(s.owner.get(ns, "target")?.revision).toBe(1);
  } finally {
    await s.close();
  }
}, 30000);

test("read-set keys with unpaired surrogates match the record a direct read finds", async () => {
  const { owner, close } = await fixture();
  try {
    owner.initialize();
    owner.put(namespace, "\ufffd", {}, actor, { expectRevision: 0 });
    const key = "\ud800";
    expect(owner.get(namespace, key)?.revision).toBe(1);
    const write = (expectRevision: number) =>
      owner.put(namespace, "target", {}, actor, {
        expectRevision: 0,
        readSet: [{ key, expectRevision }],
      });
    expect(() => write(0)).toThrow(
      "expected revision 0; current revision is 1",
    );
    expect(write(1).revision).toBe(1);
  } finally {
    await close();
  }
}, 30000);

test("absent and present read-set keys decode no record body", async () => {
  const opened = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const db = opened.handle.value;
  let decoded = 0;
  const counted = (row: SqlRow): SqlRow =>
    "body" in row
      ? {
          ...row,
          get body() {
            decoded++;
            return row.body!;
          },
        }
      : row;
  try {
    const owner = new StateOwner(
      {
        ...db,
        all: (sql, params) => db.all(sql, params).map(counted),
        get(sql, params) {
          const row = db.get(sql, params);
          return row === undefined ? undefined : counted(row);
        },
      },
      { now: () => 1000 },
    );
    owner.initialize();
    owner.put(namespace, "present", true, actor, { expectRevision: 0 });
    const decodes = (
      target: string,
      readSet: { key: string; expectRevision: number }[],
    ) => {
      decoded = 0;
      owner.put(namespace, target, true, actor, { expectRevision: 0, readSet });
      return decoded;
    };
    const baseline = decodes("first", []);
    const absent = { key: "absent", expectRevision: 0 };
    const present = { key: "present", expectRevision: 1 };
    expect(decodes("second", [absent])).toBe(baseline);
    expect(decodes("third", [absent, present, absent])).toBe(baseline);
  } finally {
    await opened.handle.close();
  }
}, 30000);

test("a large read set is checked in batches and stops at its first conflict", async () => {
  const opened = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const db = opened.handle.value;
  const batches: number[] = [];
  try {
    const owner = new StateOwner(
      {
        ...db,
        all(sql, params) {
          const rows = db.all(sql, params);
          if (sql.includes("json_each(?) w")) batches.push(rows.length);
          return rows;
        },
      },
      { now: () => 1000 },
    );
    owner.initialize();
    const readSet = Array.from({ length: 600 }, (_, n) => ({
      key: `row/${n}`,
      expectRevision: 1,
    }));
    for (const { key } of readSet)
      owner.put(namespace, key, true, actor, { expectRevision: 0 });
    batches.length = 0;
    owner.put(namespace, "target", true, actor, { expectRevision: 0, readSet });
    expect(batches).toEqual([256, 256, 88]);
    batches.length = 0;
    expect(() =>
      owner.put(namespace, "refused", true, actor, {
        expectRevision: 0,
        readSet: readSet.map((read, n) =>
          n === 300 || n === 599 ? { ...read, expectRevision: 2 } : read,
        ),
      }),
    ).toThrow("Read-set key row/300: expected revision 2");
    expect(batches).toEqual([256, 256]);
  } finally {
    await opened.handle.close();
  }
}, 30000);
