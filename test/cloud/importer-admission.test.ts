import { writeFileSync } from "node:fs";
import { expect, setDefaultTimeout, test } from "bun:test";
import { spyOn } from "bun:test";
import * as importSource from "../../tools/import-source.ts";
import { loadProjection } from "../../tools/import-v3.ts";
import {
  admitSource,
  currentState,
  projectSource,
  imageDigests,
  importDispositions,
  pagesOf,
} from "../../tools/import-source.ts";
import {
  validateDeclaredWorkRecord,
  workFamilyDeclarations,
  workFamilyPolicy,
} from "../../src/blocks/work/state-families.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import { limitsFrom, restorePage } from "../../cloud/src/dump.ts";
import { domain } from "../../cloud/src/project.ts";
import * as f from "./local-import.fixture.ts";

setDefaultTimeout(120_000);
const limits = limitsFrom({});
const repair = "Imported: closed before Forge required close evidence";
const patternedAsciiHead = (label: string, length: number) => {
  const alphabet =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let head = label;
  for (let index = 0; head.length < length; index++)
    head += alphabet.charAt((index * 17) % alphabet.length);
  return head.slice(0, length);
};
const selectionValue = (reason: string) => ({
  mode: "single",
  chosen: [{ attempt: "attempt-1", sha: "a".repeat(40) }],
  reason,
  holder: f.holder,
  selectedAt: new Date(f.at).toISOString(),
});
const attemptValue = (reason: string) => ({
  id: "attempt-1",
  holder: f.holder,
  baseRevision: 1,
  createdAt: new Date(f.at).toISOString(),
  superseded: { supersededBy: "selection", reason },
});
const eventReasons = (db: ReturnType<typeof f.database>, key: string) =>
  f
    .owner(db)
    .events(f.ns, key)
    .map((event) => {
      return (event.data as { reason: string }).reason;
    });
const admittedReasons = (key: string, db: ReturnType<typeof f.database>) =>
  f
    .owner(db)
    .events(f.ns, key)
    .map((event) => {
      const admitted = admitSource(key, event.data);
      return {
        reason: (admitted.value as { reason: string }).reason,
        repaired: admitted.repaired,
      };
    });
const cases = [
  ["issue:work-2", null],
  ["issue:work-2", { ...f.issueValue("work-2"), id: "bogus" }],
  ["issue:work-2", { ...f.issueValue("work-2"), parent: "bogus" }],
  [
    "issue:work-2",
    { ...f.issueValue("work-2"), dependsOn: ["work-1", "work-1"] },
  ],
  ["comment:work-1:1", null],
  ["comment:work-1:1", { id: "work-1", body: "x", call: {}, checkpoint: {} }],
  ["link:work-1:1", null],
  [
    "link:work-1:1",
    { id: "work-1", relation: "reference", url: "javascript:alert(1)" },
  ],
  ["comment:work-1:9007199254740992", { id: "work-1", body: "x" }],
  ["slots:work-1", { count: 17, next: 0 }],
  [
    "issue:work-2",
    { ...f.issueValue("work-2"), status: "closed", withoutReceipt: "" },
  ],
] as const;
test.each(cases)(
  "main admission refuses %s before the first import write",
  (key, value) => {
    const reason = validateDeclaredWorkRecord(key, value);
    expect(reason).toBeDefined();
    const source = f.source(4, false, false, (_db, state) =>
      state.put(f.ns, key, value, f.actor, { expectRevision: 0 }),
    );
    const scratch = f.database();
    f.owner(scratch).initialize();
    const before = f.snapshot(scratch),
      original = f.snapshot(source.db);
    const write = spyOn(scratch, "run");
    try {
      let refused: unknown;
      try {
        currentState(source.db, scratch, source.manifest, limits);
      } catch (error) {
        refused = error;
      }
      expect(refused).toMatchObject({
        error: { code: "INPUT_INVALID", observed: { id: key, reason } },
      });
      expect(write).not.toHaveBeenCalled();
      expect(f.snapshot(scratch)).toEqual(before);
      expect(f.snapshot(source.db)).toEqual(original);
      expect(source.bytes()).toBe(source.manifest.sha256);
    } finally {
      write.mockRestore();
    }
  },
);

test("over-cap legacy selection and attempt superseded reasons are repaired and counted", () => {
  const head = patternedAsciiHead("selection-head-", 297);
  const overCap = `${head}TAIL`;
  const source = f.source(4, false, false, (_db, state) => {
    state.put(f.ns, "selection:work-1", selectionValue(overCap), f.actor, {
      expectRevision: 0,
    });
    state.put(
      f.ns,
      "attempt:work-1:attempt-1",
      attemptValue(overCap),
      f.actor,
      { expectRevision: 0 },
    );
  });
  const scratch = f.database();
  f.owner(scratch).initialize();
  const projected = currentState(source.db, scratch, source.manifest, limits);
  const truncated = `${head}...`;
  expect(projected.repaired).toEqual({ records: 2, historicalUpdates: 2 });
  const owner = f.owner(scratch);
  const selection = owner.get(f.ns, "selection:work-1")!.value as {
    reason: unknown;
  };
  const attempt = owner.get(f.ns, "attempt:work-1:attempt-1")!.value as {
    superseded: { reason: unknown };
  };
  expect([...truncated]).toHaveLength(300);
  expect(selection.reason).toBe(truncated);
  expect(attempt.superseded.reason).toBe(truncated);
  expect(
    validateDeclaredWorkRecord(
      "selection:work-1",
      owner.get(f.ns, "selection:work-1")!.value,
    ),
  ).toBeUndefined();
  expect(
    validateDeclaredWorkRecord(
      "attempt:work-1:attempt-1",
      owner.get(f.ns, "attempt:work-1:attempt-1")!.value,
    ),
  ).toBeUndefined();
  expect(source.bytes()).toBe(source.manifest.sha256);
});

test("over-cap reopen reason text is repaired at its schema cap", () => {
  const head = patternedAsciiHead("reopen-head-", 65533);
  const overCap = `${head}TAIL`;
  const source = f.source(4, false, false, (_db, state) => {
    state.put(
      f.ns,
      "reopen:work-1:1",
      { reason: overCap, holder: f.holder },
      f.actor,
      { expectRevision: 0 },
    );
  });
  const scratch = f.database();
  f.owner(scratch).initialize();
  const projected = currentState(source.db, scratch, source.manifest, limits);
  const truncated = `${head}...`;
  expect(projected.repaired).toEqual({ records: 1, historicalUpdates: 1 });
  const owner = f.owner(scratch);
  const reopen = owner.get(f.ns, "reopen:work-1:1")!.value as {
    reason: unknown;
  };
  expect([...truncated]).toHaveLength(65536);
  expect(reopen.reason).toBe(truncated);
  expect(
    validateDeclaredWorkRecord(
      "reopen:work-1:1",
      owner.get(f.ns, "reopen:work-1:1")!.value,
    ),
  ).toBeUndefined();
  expect(source.bytes()).toBe(source.manifest.sha256);
});

test("astral reopen reason text repairs within both length limits", () => {
  const overCap = `start-${"😀".repeat(32766)}end`;
  const truncated = `start-${"😀".repeat(32763)}...`;
  const source = f.source(4, false, false, (_db, state) => {
    state.put(
      f.ns,
      "reopen:work-1:1",
      { reason: overCap, holder: f.holder },
      f.actor,
      { expectRevision: 0 },
    );
  });
  const scratch = f.database();
  f.owner(scratch).initialize();
  const projected = currentState(source.db, scratch, source.manifest, limits);
  const reopen = f.owner(scratch).get(f.ns, "reopen:work-1:1")!.value as {
    reason: string;
  };
  const loneSurrogate = [...reopen.reason].some((point) => {
    const unit = point.charCodeAt(0);
    return point.length === 1 && unit >= 0xd800 && unit <= 0xdfff;
  });
  expect(projected.repaired).toEqual({ records: 1, historicalUpdates: 1 });
  expect(reopen.reason).toBe(truncated);
  expect(reopen.reason.length).toBe(65535);
  expect([...reopen.reason]).toHaveLength(32772);
  expect(loneSurrogate).toBe(false);
  expect(
    validateDeclaredWorkRecord(
      "reopen:work-1:1",
      f.owner(scratch).get(f.ns, "reopen:work-1:1")!.value,
    ),
  ).toBeUndefined();
  expect(source.bytes()).toBe(source.manifest.sha256);
});

test("at-cap selection and attempt superseded reasons are unchanged", () => {
  const atCap = "x".repeat(300);
  const source = f.source(4, false, false, (_db, state) => {
    state.put(f.ns, "selection:work-1", selectionValue(atCap), f.actor, {
      expectRevision: 0,
    });
    state.put(f.ns, "attempt:work-1:attempt-1", attemptValue(atCap), f.actor, {
      expectRevision: 0,
    });
  });
  const scratch = f.database();
  f.owner(scratch).initialize();
  const projected = currentState(source.db, scratch, source.manifest, limits);
  const owner = f.owner(scratch);
  const selection = owner.get(f.ns, "selection:work-1")!.value as {
    reason: unknown;
  };
  const attempt = owner.get(f.ns, "attempt:work-1:attempt-1")!.value as {
    superseded: { reason: unknown };
  };
  expect(projected.repaired).toEqual({ records: 0, historicalUpdates: 0 });
  expect(selection.reason).toBe(atCap);
  expect(attempt.superseded.reason).toBe(atCap);
  expect(source.bytes()).toBe(source.manifest.sha256);
});

test("over-cap selection reason at rev1 and at-cap reason at rev2 repairs only the historical payload", () => {
  const head = patternedAsciiHead("selection-divergent-", 297);
  const overCap = `${head}TAIL`;
  const atCap = "x".repeat(300);
  const source = f.source(4, false, false, (_db, state) => {
    state.put(f.ns, "selection:work-1", selectionValue(overCap), f.actor, {
      expectRevision: 0,
    });
    state.put(f.ns, "selection:work-1", selectionValue(atCap), f.actor, {
      expectRevision: 1,
    });
  });
  expect(eventReasons(source.db, "selection:work-1")).toEqual([overCap, atCap]);
  expect(admittedReasons("selection:work-1", source.db)).toEqual([
    { reason: `${head}...`, repaired: true },
    { reason: atCap, repaired: false },
  ]);
  const scratch = f.database();
  f.owner(scratch).initialize();
  const projected = currentState(source.db, scratch, source.manifest, limits);
  expect(projected.repaired).toEqual({ records: 0, historicalUpdates: 1 });
  const owner = f.owner(scratch);
  const current = owner.get(f.ns, "selection:work-1")!.value as {
    reason: string;
  };
  expect(current.reason).toBe(atCap);
  expect([...current.reason]).toHaveLength(300);
  expect(eventReasons(scratch, "selection:work-1")).toEqual([atCap]);
  expect(
    validateDeclaredWorkRecord(
      "selection:work-1",
      owner.get(f.ns, "selection:work-1")!.value,
    ),
  ).toBeUndefined();
  expect(source.bytes()).toBe(source.manifest.sha256);
});

test("at-cap selection reason at rev1 and over-cap reason at rev2 repairs only the current payload", () => {
  const head = patternedAsciiHead("selection-divergent-", 297);
  const truncated = `${head}...`;
  const overCap = `${head}TAIL`;
  const atCap = "x".repeat(300);
  const source = f.source(4, false, false, (_db, state) => {
    state.put(f.ns, "selection:work-1", selectionValue(atCap), f.actor, {
      expectRevision: 0,
    });
    state.put(f.ns, "selection:work-1", selectionValue(overCap), f.actor, {
      expectRevision: 1,
    });
  });
  expect(eventReasons(source.db, "selection:work-1")).toEqual([atCap, overCap]);
  expect(admittedReasons("selection:work-1", source.db)).toEqual([
    { reason: atCap, repaired: false },
    { reason: truncated, repaired: true },
  ]);
  const scratch = f.database();
  f.owner(scratch).initialize();
  const projected = currentState(source.db, scratch, source.manifest, limits);
  expect(projected.repaired).toEqual({ records: 1, historicalUpdates: 1 });
  const owner = f.owner(scratch);
  const current = owner.get(f.ns, "selection:work-1")!.value as {
    reason: string;
  };
  expect(current.reason).toBe(truncated);
  expect([...current.reason]).toHaveLength(300);
  expect(eventReasons(scratch, "selection:work-1")).toEqual([truncated]);
  expect(
    validateDeclaredWorkRecord(
      "selection:work-1",
      owner.get(f.ns, "selection:work-1")!.value,
    ),
  ).toBeUndefined();
  expect(source.bytes()).toBe(source.manifest.sha256);
});

test("over-cap reopen reason at rev1 and at-cap reason at rev2 repairs only the historical payload", () => {
  const head = patternedAsciiHead("reopen-divergent-", 65533);
  const overCap = `${head}TAIL`;
  const atCap = patternedAsciiHead("reopen-at-cap-", 65536);
  const source = f.source(4, false, false, (_db, state) => {
    state.put(
      f.ns,
      "reopen:work-1:1",
      { reason: overCap, holder: f.holder },
      f.actor,
      {
        expectRevision: 0,
      },
    );
    state.put(
      f.ns,
      "reopen:work-1:1",
      { reason: atCap, holder: f.holder },
      f.actor,
      {
        expectRevision: 1,
      },
    );
  });
  expect(eventReasons(source.db, "reopen:work-1:1")).toEqual([overCap, atCap]);
  expect(admittedReasons("reopen:work-1:1", source.db)).toEqual([
    { reason: `${head}...`, repaired: true },
    { reason: atCap, repaired: false },
  ]);
  const scratch = f.database();
  f.owner(scratch).initialize();
  const projected = currentState(source.db, scratch, source.manifest, limits);
  expect(projected.repaired).toEqual({ records: 0, historicalUpdates: 1 });
  const owner = f.owner(scratch);
  const current = owner.get(f.ns, "reopen:work-1:1")!.value as {
    reason: string;
  };
  expect(current.reason).toBe(atCap);
  expect([...current.reason]).toHaveLength(65536);
  expect(eventReasons(scratch, "reopen:work-1:1")).toEqual([atCap]);
  expect(
    validateDeclaredWorkRecord(
      "reopen:work-1:1",
      owner.get(f.ns, "reopen:work-1:1")!.value,
    ),
  ).toBeUndefined();
  expect(source.bytes()).toBe(source.manifest.sha256);
});

test("at-cap reopen reason at rev1 and over-cap reason at rev2 repairs only the current payload", () => {
  const head = patternedAsciiHead("reopen-divergent-", 65533);
  const truncated = `${head}...`;
  const overCap = `${head}TAIL`;
  const atCap = patternedAsciiHead("reopen-at-cap-", 65536);
  const source = f.source(4, false, false, (_db, state) => {
    state.put(
      f.ns,
      "reopen:work-1:1",
      { reason: atCap, holder: f.holder },
      f.actor,
      {
        expectRevision: 0,
      },
    );
    state.put(
      f.ns,
      "reopen:work-1:1",
      { reason: overCap, holder: f.holder },
      f.actor,
      {
        expectRevision: 1,
      },
    );
  });
  expect(eventReasons(source.db, "reopen:work-1:1")).toEqual([atCap, overCap]);
  expect(admittedReasons("reopen:work-1:1", source.db)).toEqual([
    { reason: atCap, repaired: false },
    { reason: truncated, repaired: true },
  ]);
  const scratch = f.database();
  f.owner(scratch).initialize();
  const projected = currentState(source.db, scratch, source.manifest, limits);
  expect(projected.repaired).toEqual({ records: 1, historicalUpdates: 1 });
  const owner = f.owner(scratch);
  const current = owner.get(f.ns, "reopen:work-1:1")!.value as {
    reason: string;
  };
  expect(current.reason).toBe(truncated);
  expect(current.reason.length).toBe(65536);
  expect([...current.reason]).toHaveLength(65536);
  expect(eventReasons(scratch, "reopen:work-1:1")).toEqual([truncated]);
  expect(
    validateDeclaredWorkRecord(
      "reopen:work-1:1",
      owner.get(f.ns, "reopen:work-1:1")!.value,
    ),
  ).toBeUndefined();
  expect(source.bytes()).toBe(source.manifest.sha256);
});

test("exactly 65536-character reopen reason is unchanged and uncounted", () => {
  const atCap = patternedAsciiHead("reopen-exact-cap-", 65536);
  const source = f.source(4, false, false, (_db, state) => {
    state.put(
      f.ns,
      "reopen:work-1:1",
      { reason: atCap, holder: f.holder },
      f.actor,
      {
        expectRevision: 0,
      },
    );
  });
  const scratch = f.database();
  f.owner(scratch).initialize();
  const projected = currentState(source.db, scratch, source.manifest, limits);
  expect(projected.repaired).toEqual({ records: 0, historicalUpdates: 0 });
  const owner = f.owner(scratch);
  const current = owner.get(f.ns, "reopen:work-1:1")!.value as {
    reason: string;
  };
  expect(current.reason).toBe(atCap);
  expect(current.reason.length).toBe(65536);
  expect(eventReasons(scratch, "reopen:work-1:1")).toEqual([atCap]);
  expect(admittedReasons("reopen:work-1:1", source.db)).toEqual([
    { reason: atCap, repaired: false },
  ]);
  expect(
    validateDeclaredWorkRecord(
      "reopen:work-1:1",
      owner.get(f.ns, "reopen:work-1:1")!.value,
    ),
  ).toBeUndefined();
  expect(source.bytes()).toBe(source.manifest.sha256);
});

test("154 one-time close repairs retain 8066 records and all six paged readback digests", () => {
  const source = f.source(8066, false, false, (_db, state) => {
    for (let n = 1; n <= 154; n++)
      state.put(
        f.ns,
        `issue:work-${n}`,
        { ...f.issueValue(`work-${n}`, `Synthetic ${n}`), status: "closed" },
        f.actor,
        { expectRevision: 1 },
      );
    state.putNext(
      f.ns,
      "comment:work-1:",
      () => ({ value: { id: "work-1", body: "valid comment" } }),
      f.actor,
    );
    state.putNext(
      f.ns,
      "link:work-1:",
      () => ({
        value: {
          id: "work-1",
          relation: "reference",
          url: "https://example.com/one",
        },
      }),
      f.actor,
    );
    state.delete(f.ns, "issue:work-8062", f.actor, { expectRevision: 1 });
    state.delete(f.ns, "issue:work-8063", f.actor, { expectRevision: 1 });
  });
  const scratch = f.database();
  f.owner(scratch).initialize();
  const projected = currentState(source.db, scratch, source.manifest, limits);
  expect(projected.records).toBe(8066);
  expect(projected.repaired).toEqual({ records: 154, historicalUpdates: 154 });
  for (const record of f.owner(scratch).list(f.ns)) {
    expect(
      validateDeclaredWorkRecord(record.key, record.value),
    ).toBeUndefined();
    if (
      record.key.startsWith("issue:") &&
      (record.value as { status: string }).status === "closed"
    )
      expect(record.value).toHaveProperty("withoutReceipt", repair);
  }
  const target = f.cloudDatabase(),
    owner = new StateOwner(target, { now: () => f.at }, [workFamilyPolicy]);
  owner.initialize([domain]);
  for (const page of pagesOf(scratch, limits))
    restorePage(target, owner, page, limits);
  expect(imageDigests(target)).toEqual(imageDigests(scratch));
  expect(owner.list(f.ns)).toHaveLength(8066);
  expect(source.bytes()).toBe(source.manifest.sha256);
});

test("all declared work families have an explicit import or acknowledged local disposition", () => {
  const dispositions = importDispositions;
  expect(dispositions).toBeDefined();
  expect(Object.keys(dispositions).sort()).toEqual(
    Object.keys(workFamilyDeclarations).sort(),
  );
  expect(
    Object.values(dispositions).every((row) => row.reason.trim().length > 0),
  ).toBe(true);
  const source = f.source(4, false, false, (_db, state) => {
    for (const [key, value] of [
      ["autopilot-clock:work-1", { startedAt: new Date(f.at).toISOString() }],
      ["autopilot-ask:work-1", {}],
      ["autopilot-event:work-1:1", {}],
    ] as const)
      state.put(f.ns, key, value, f.actor, { expectRevision: 0 });
  });
  const scratch = f.database();
  f.owner(scratch).initialize();
  const projected = currentState(source.db, scratch, source.manifest, limits);
  expect(projected.records).toBe(4);
  const rows = projected.leftBehind.report.records;
  for (const shape of [
    "autopilot-clock:*",
    "autopilot-ask:*",
    "autopilot-event:*",
  ]) {
    const expected = {
      namespace: f.ns,
      shape,
      count: 1,
      reason:
        "local runtime state; retained in the pre-cutover snapshot; never imported as live approvals",
    };
    expect(rows).toContainEqual(expected);
  }
});

test("projection scans admitted work records once and keeps verified numbering floors", () => {
  const source = f.source(4, true);
  const scratch = f.database();
  f.owner(scratch).initialize();
  const reads = spyOn(source.db, "all");
  try {
    const projected = projectSource(
      source.db,
      scratch,
      source.manifest,
      limits,
    );
    expect(
      reads.mock.calls.filter(([sql]) =>
        sql.startsWith("SELECT namespace,key,body FROM state_records"),
      ),
    ).toHaveLength(1);
    expect(
      new Map(projected.numberFloors).get("allocation:issue:work-"),
    ).toEqual({ prefix: "issue:work-", number: 12000 });
  } finally {
    reads.mockRestore();
  }
});

test("projection replays over 32 MiB of admitted records and repairs the last record once", async () => {
  const comments = 512;
  const comment = { id: "work-1", body: "x".repeat(65_000) };
  const sourceActor = { ...f.actor, id: "界".repeat(200) };
  const payloadBytes = Buffer.byteLength(comment.body + sourceActor.id);
  expect(comments * payloadBytes).toBeGreaterThan(32 * 1024 * 1024);
  const closed = { ...f.issueValue(), status: "closed" };
  const source = f.source(4, true, false, (_db, state) => {
    for (let n = 1; n <= comments; n++)
      state.put(f.ns, `comment:work-1:${n}`, comment, sourceActor, {
        expectRevision: 0,
      });
    state.put(f.ns, "issue:work-1", closed, f.actor, { expectRevision: 1 });
  });
  const firstPage = "SELECT namespace,key,body FROM state_records ORDER BY";
  let scans = 0;
  const countScans = (db: typeof source.db): typeof source.db => ({
    ...db,
    all(sql, params) {
      if (sql.startsWith(firstPage)) scans++;
      return db.all(sql, params);
    },
  });
  const db = countScans(source.db);
  const scratch = f.database();
  const owner = f.owner(scratch);
  owner.initialize();
  const projected = projectSource(db, scratch, source.manifest, limits);
  expect(projected.retained).toBeUndefined();
  expect(scans).toBe(3);
  expect(projected.summary).toMatchObject({
    records: comments + 1,
    floors: 3,
    events: comments + 4,
    repaired: { records: 1, historicalUpdates: 1 },
  });
  for (let n = 1; n <= comments; n++)
    expect(owner.get(f.ns, `comment:work-1:${n}`)?.value).toEqual(comment);
  expect(owner.get(f.ns, "issue:work-1")?.value).toEqual({
    ...closed,
    withoutReceipt: repair,
  });
  for (const [prefix, number] of [
    ["issue:work-", 12000],
    ["comment:work-1:", 9000],
    ["link:work-1:", 9000],
  ] as const)
    expect(owner.get(f.ns, `allocation:${prefix}`)?.value).toEqual({
      prefix,
      number,
    });

  const backup = source.db.get("PRAGMA database_list")?.file;
  if (typeof backup !== "string" || !backup) throw new Error("Missing backup");
  const manifest = `${backup}.json`;
  writeFileSync(manifest, JSON.stringify(source.manifest), { flag: "wx" });
  scans = 0;
  const { opened } = importSource;
  const spy = spyOn(importSource, "opened").mockImplementation(
    async (path, readOnly, handles, security) => {
      const copy = await opened(path, readOnly, handles, security);
      return readOnly ? countScans(copy) : copy;
    },
  );
  try {
    const converted = await loadProjection({ backup, manifest, limits });
    expect(scans).toBe(4);
    expect(converted.repaired).toEqual(projected.summary.repaired);
    expect(converted.issues).toEqual([
      {
        number: 1,
        value: { ...closed, withoutReceipt: repair },
        updatedAt: source.manifest.at,
        updatedBy: f.actor,
      },
    ]);
    expect(converted.comments).toHaveLength(comments);
    const ordered = converted.comments.toSorted(
      (a, b) => a.ordinal - b.ordinal,
    );
    for (const [index, entry] of ordered.entries())
      expect(entry).toEqual({
        number: 1,
        ordinal: index + 1,
        body: comment.body,
        updatedAt: source.manifest.at,
        updatedBy: sourceActor,
        payload: false,
      });
    expect(converted.issueFloor).toBe(12000);
    expect(converted.commentFloors).toEqual(new Map([[1, 9000]]));
    expect(converted.linkFloors).toEqual(new Map([[1, 9000]]));
  } finally {
    spy.mockRestore();
  }
});
