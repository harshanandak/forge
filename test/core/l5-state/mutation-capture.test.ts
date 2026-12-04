import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import { instrument } from "./numbered-fixture.ts";

const namespace = "forge/test";
const actor = { kind: "human", id: "capture" } as const;
const clock = { now: () => 1000 };
type Capture = {
  captureMutation?<T>(mutate: () => T): { value: T; changed: boolean };
};

function capture<T>(owner: StateOwner, mutate: () => T) {
  return (
    (owner as StateOwner & Capture).captureMutation?.(mutate) ?? {
      value: mutate(),
      changed: false,
    }
  );
}

async function open(root: string, path = ":memory:") {
  const opened = await createSqliteStore(root).open({ path, readOnly: false });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  return opened.handle;
}

test("capture distinguishes a committed owner mutation from reads and replays", async () => {
  const handle = await open(tmpdir());
  try {
    const owner = new StateOwner(handle.value, clock);
    owner.initialize();
    const put = () =>
      owner.put(namespace, "row", 1, actor, {
        expectRevision: 0,
        requestId: "stable-request",
      });
    const inserted = capture(owner, put);
    expect(inserted.changed).toBe(true);
    expect(owner.get(namespace, "row")).toEqual(inserted.value);
    expect(capture(owner, put)).toEqual({
      value: inserted.value,
      changed: false,
    });
    expect(capture(owner, () => owner.get(namespace, "row")).changed).toBe(
      false,
    );
    expect(capture(owner, () => owner.putMany(namespace, [], actor))).toEqual({
      value: [],
      changed: false,
    });
    expect(() => capture(owner, () => ({ then() {} }))).toThrow(/synchronous/i);
  } finally {
    await handle.close();
  }
}, 30_000);

test("preview, rollback after event insertion, and a caught nested failure leave no signal", async () => {
  const handle = await open(tmpdir());
  try {
    const { db, hooks } = instrument(handle.value);
    const owner = new StateOwner(db, clock);
    owner.initialize();
    const entries = [
      { key: "first", value: 1, expectRevision: 0 },
      { key: "second", value: 2, expectRevision: 0 },
    ];
    const preview = capture(owner, () => {
      expect(() =>
        owner.putMany(namespace, entries, actor, {
          admit(records, events) {
            expect(records).toHaveLength(2);
            expect(events).toHaveLength(2);
            expect(owner.events(namespace)).toEqual([]);
            throw new Error("preview refused");
          },
        }),
      ).toThrow("preview refused");
      return owner.putMany(namespace, [], actor);
    });
    expect(preview).toEqual({ value: [], changed: false });
    let events = 0;
    hooks.fail = ({ sql }) =>
      sql.startsWith("INSERT INTO state_events") && ++events === 2;
    const outer = capture(owner, () => {
      expect(() =>
        capture(owner, () => owner.putMany(namespace, entries, actor)),
      ).toThrow("injected write failure");
      return owner.putMany(namespace, [], actor);
    });
    expect(events).toBe(2);
    expect(outer).toEqual({ value: [], changed: false });
    expect(owner.events(namespace)).toEqual([]);
    expect(owner.list(namespace)).toEqual([]);
    hooks.fail = undefined;
    expect(
      capture(owner, () => owner.putMany(namespace, entries, actor)).changed,
    ).toBe(true);
  } finally {
    await handle.close();
  }
}, 30_000);

test("another connection advancing the namespace during replay cannot mark this owner call", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-mutation-replay-"));
  try {
    const path = join(root, "records.sqlite");
    const first = await open(root, path);
    try {
      const { db, hooks } = instrument(first.value);
      const owner = new StateOwner(db, clock);
      owner.initialize();
      const second = await open(root, path);
      try {
        const external = new StateOwner(second.value, clock);
        const put = () =>
          owner.put(namespace, "original", 1, actor, {
            requestId: "replayed",
            expectRevision: 0,
          });
        const value = put();
        const before = owner.namespaceRevision(namespace);
        hooks.entry = () => {
          external.put(namespace, "external", 2, actor, { expectRevision: 0 });
        };
        expect(capture(owner, put)).toEqual({ value, changed: false });
        expect(owner.namespaceRevision(namespace)).toBeGreaterThan(before);
        expect(owner.get(namespace, "external")?.value).toBe(2);
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("catching a transaction rollback in the same capture does not report a commit", async () => {
  const handle = await open(tmpdir());
  try {
    const { db, hooks } = instrument(handle.value);
    const owner = new StateOwner(db, clock);
    owner.initialize();
    let inserts = 0;
    hooks.fail = ({ sql }) =>
      sql.startsWith("INSERT INTO state_events") && ++inserts === 2;
    const result = capture(owner, () => {
      expect(() =>
        owner.putMany(
          namespace,
          [
            { key: "first", value: 1, expectRevision: 0 },
            { key: "second", value: 2, expectRevision: 0 },
          ],
          actor,
        ),
      ).toThrow("injected write failure");
      return owner.putMany(namespace, [], actor);
    });
    expect(inserts).toBe(2);
    expect(owner.events(namespace)).toEqual([]);
    expect(owner.list(namespace)).toEqual([]);
    expect(result).toEqual({ value: [], changed: false });
  } finally {
    await handle.close();
  }
}, 30_000);
