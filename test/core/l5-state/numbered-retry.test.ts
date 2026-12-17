import { expect, test } from "bun:test";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { tmpdir } from "node:os";
import {
  StateOwner,
  type NumberedOptions,
} from "../../../src/core/state/index.ts";
import {
  RECEIPT_CONFLICT_MESSAGE,
  REPLAY_ENDED_MESSAGE,
  REPLAY_WINDOW_MS,
} from "../../../src/contract/retry-key.ts";

const ns = "forge/test";
const actor = { kind: "agent" as const, id: "numbered" };
const prefix = "item:x-";
const START = 1000;

async function open() {
  const opened = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const db = opened.handle.value;
  const clock = { now: START };
  const owner = new StateOwner(db, { now: () => clock.now });
  owner.initialize();
  const add = (
    title: string,
    request: NumberedOptions["request"] = { id: "once", input: { title } },
    by = actor,
  ) => owner.putNext(ns, prefix, () => ({ value: { title } }), by, { request });
  return { db, owner, clock, add, close: () => opened.handle.close() };
}

const run = (body: (f: Awaited<ReturnType<typeof open>>) => unknown) => {
  return async () => {
    const f = await open();
    try {
      await body(f);
    } finally {
      await f.close();
    }
  };
};

test(
  "a repeated request returns the first record and writes nothing",
  run(({ owner, add, clock }) => {
    const first = add("A");
    owner.put(ns, first.key, { title: "B" }, actor, { expectRevision: 1 });
    const events = owner.events(ns).length;
    clock.now = START + REPLAY_WINDOW_MS - 1;
    expect(add("A")).toEqual(first);
    expect(owner.events(ns)).toHaveLength(events);
    expect(add("A", { id: "twice", input: {} }).key).toBe("item:x-2");
  }),
  60_000,
);

test(
  "a reused request with another input or actor is refused",
  run(({ owner, add }) => {
    add("A");
    expect(() => add("B")).toThrow(RECEIPT_CONFLICT_MESSAGE);
    expect(() => add("A", undefined, { ...actor, id: "other" })).toThrow(
      RECEIPT_CONFLICT_MESSAGE,
    );
    expect(owner.get(ns, "item:x-2")).toBeUndefined();
  }),
  60_000,
);

test(
  "a request older than the replay window is refused",
  run(({ owner, add, clock }) => {
    add("A");
    clock.now = START + REPLAY_WINDOW_MS;
    expect(() => add("A")).toThrow(REPLAY_ENDED_MESSAGE);
    expect(owner.get(ns, "item:x-2")).toBeUndefined();
  }),
  60_000,
);

test(
  "a refused build leaves its request free to retry",
  run(({ owner, add }) => {
    expect(() =>
      owner.putNext(
        ns,
        prefix,
        () => {
          throw new Error("not ready");
        },
        actor,
        { request: { id: "once", input: { title: "A" } } },
      ),
    ).toThrow("not ready");
    expect(add("A").key).toBe("item:x-1");
  }),
  60_000,
);

const addBatch = (
  owner: StateOwner,
  number: number,
  input: unknown = { title: "A" },
) =>
  owner.putMany(
    ns,
    [
      { key: "meta/last", value: number, expectRevision: number - 1 },
      { key: `note/00${number}`, value: { number }, expectRevision: 0 },
    ],
    actor,
    { receipt: { id: "once", input, key: `note/00${number}` } },
  );
const prior = (owner: StateOwner, input: unknown = { title: "A" }) =>
  owner.priorNumbered(ns, "note/", actor, { id: "once", input });

test(
  "a batch receipt returns its numbered record and lets no second batch through",
  run(({ owner, clock }) => {
    expect(prior(owner)).toBeUndefined();
    const [, first] = addBatch(owner, 1);
    expect(prior(owner)).toEqual(first);
    const events = owner.events(ns).length;
    expect(() => addBatch(owner, 2)).toThrow("already wrote its record");
    expect(() => addBatch(owner, 2, { title: "B" })).toThrow(
      RECEIPT_CONFLICT_MESSAGE,
    );
    expect(() => prior(owner, { title: "B" })).toThrow(
      RECEIPT_CONFLICT_MESSAGE,
    );
    expect(owner.events(ns)).toHaveLength(events);
    clock.now = START + REPLAY_WINDOW_MS;
    expect(() => prior(owner)).toThrow(REPLAY_ENDED_MESSAGE);
  }),
  60_000,
);

test(
  "a batch receipt must name a new numbered entry and survives a restore",
  run(async ({ owner }) => {
    for (const key of ["meta/last", "note/009", "note/000"])
      expect(() =>
        owner.putMany(
          ns,
          [
            {
              key: key === "note/000" ? key : "meta/last",
              value: 1,
              expectRevision: 0,
            },
          ],
          actor,
          { receipt: { id: "once", input: {}, key } },
        ),
      ).toThrow("one new numbered entry");
    const [, first] = addBatch(owner, 1);
    const target = await open();
    try {
      target.owner.restore(owner.export());
      expect(prior(target.owner)).toEqual(first);
    } finally {
      await target.close();
    }
  }),
  60_000,
);

test(
  "a batch receipt cannot shift a leading zero into its prefix on restore",
  run(async ({ owner, db }) => {
    addBatch(owner, 1);
    const row = db.get("SELECT fingerprint FROM state_requests")!;
    const fingerprint = JSON.parse(String(row.fingerprint)) as Record<
      string,
      unknown
    >;
    db.run("UPDATE state_requests SET fingerprint=?", [
      JSON.stringify({ ...fingerprint, prefix: "note/0" }),
    ]);
    const target = await open();
    try {
      expect(() => target.owner.restore(owner.export())).toThrow();
    } finally {
      await target.close();
    }
  }),
  60_000,
);

test(
  "a restore keeps the request, and refuses one that does not match its event",
  run(async ({ owner, db, add }) => {
    const first = add("A");
    const restoreOnly = async () => {
      const target = await open();
      try {
        target.owner.restore(owner.export());
      } finally {
        await target.close();
      }
    };
    const replayed = async () => {
      const target = await open();
      try {
        target.owner.restore(owner.export());
        return target.add("A");
      } finally {
        await target.close();
      }
    };
    expect(await replayed()).toEqual(first);
    const saved = db.get("SELECT fingerprint, created_at FROM state_requests")!;
    const fingerprint = String(saved.fingerprint);
    const createdAt = Number(saved.created_at);
    for (const changed of [
      { prefix: "item:y-" },
      { prefix: "item:x-1" },
      { actor: { ...actor, id: "other" } },
      { input: "A" },
      { extra: true },
    ]) {
      db.run("UPDATE state_requests SET fingerprint=?, created_at=?", [
        JSON.stringify({ ...JSON.parse(fingerprint), ...changed }),
        createdAt,
      ]);
      await expect(restoreOnly()).rejects.toThrow();
    }
    db.run("UPDATE state_requests SET fingerprint=?, created_at=?", [
      fingerprint,
      createdAt + 1_000,
    ]);
    await expect(restoreOnly()).rejects.toThrow();
  }),
  60_000,
);
