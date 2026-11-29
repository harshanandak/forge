import * as BunTest from "bun:test";
import type { LeaseStateClient } from "../../../src/assembly/state-client.ts";
import type { StateRecord } from "../../../src/generated/types.ts";
import * as fixture from "./lane-evidence-fixture.ts";

const { afterEach, beforeEach, expect, setDefaultTimeout, test } = BunTest;
setDefaultTimeout(30_000);
type Put = Parameters<LeaseStateClient["put"]>;
type Data = Record<string, unknown>;
const settle = {
  transition: "settle",
  expectRevision: 1,
  reservation: 1,
  result: "PASS",
};
let f: Awaited<ReturnType<typeof fixture.evidenceFixture>>;
beforeEach(async () => {
  f = await fixture.evidenceFixture();
});
afterEach(() => f.dispose());

function unchanged(code: string, run: () => unknown) {
  const before = f.snapshot();
  expect(fixture.errorCode(run)).toBe(code);
  expect(f.snapshot()).toEqual(before);
}

test.each(["A", "B"])("B9 %s loses the stale CAS", async (first) => {
  const before = f.snapshot();
  const caller = f.client(first),
    peer = f.client(first === "A" ? "B" : "A");
  let committed: StateRecord | undefined,
    attempts = 0;
  const put = (...args: Put) => {
    expect(args[0]).toBe(fixture.key);
    const { subject } = fixture;
    const readSet = [
      { key: subject, expectRevision: 1 },
      { key: fixture.global, expectRevision: 0 },
    ];
    expect(args[2]).toEqual({ subject, expectRevision: 0, readSet });
    committed = peer.put(...structuredClone(args));
    attempts += 2;
    return caller.put(...args);
  };
  const seen = fixture.errorCode(() => f.call({}, { ...caller, put }));
  expect(seen).toBe("REVISION_CONFLICT");
  expect(attempts).toBe(2);
  expect(committed?.revision).toBe(1);
  expect(committed?.value).toMatchObject(fixture.reserved);
  const after = f.snapshot();
  expect(after.records).toHaveLength(before.records.length + 1);
  expect(after.events).toHaveLength(before.events.length + 1);
  fixture.expectUnrelated(after, before);
  await f.reopen();
  expect(f.read()).toEqual(committed);
  unchanged("INPUT_CONFLICT", () => f.call({ expectRevision: 1 }));
});

test("B4/B5 a released lease, stale generation and expired replacement refuse", () => {
  const original = f.client("original");
  f.release();
  unchanged("LEASE_NOT_HELD", () => f.call({}, original));
  f.reacquire();
  unchanged("LEASE_STALE", () => f.call({ generation: 1 }));
  unchanged("LEASE_STALE", () => f.call({}, original));
  f.advance(86_400_000);
  unchanged("LEASE_EXPIRED", () => f.call());
});

const faults = {
  generation() {
    f.release();
    f.reacquire();
  },
  stop: () => f.seed(fixture.global, { stopped: {}, stopAll: fixture.at }),
  close: () =>
    f.seed(fixture.subject, {
      ...fixture.issue,
      status: "closed",
      withoutReceipt: "fixture",
    }),
};
const changes = Object.entries(faults);
test.each(changes)("B5/B7/B8 %s at put", (fault, inject) => {
  const state = f.client("attempt");
  let changed: ReturnType<typeof f.snapshot> | undefined;
  const put = (...args: Put) => {
    inject();
    changed = f.snapshot();
    return state.put(...args);
  };
  const code = fault === "generation" ? "LEASE_STALE" : "REVISION_CONFLICT";
  expect(fixture.errorCode(() => f.call({}, { ...state, put }))).toBe(code);
  expect(changed).toBeDefined();
  expect(f.snapshot()).toEqual(changed!);
});

test("P1 reserve and settle bind admission to the owner's generation", () => {
  const state = f.client("future", 2);
  let reachedPut = false;
  const put = (...args: Put) => {
    reachedPut = true;
    faults.generation();
    return state.put(...args);
  };
  const bound = { ...state, put };
  unchanged("LEASE_STALE", () => f.call({}, bound));
  f.call();
  unchanged("LEASE_STALE", () => f.call(settle, bound));
  expect(reachedPut).toBe(false);
  faults.generation();
  unchanged("INPUT_CONFLICT", () => f.call(settle));
});

test("B7 disabled, frozen and unreadable policies refuse", () => {
  const config = { lanes: { autopilot: { enabled: false } } };
  unchanged("INPUT_CONFLICT", () => f.call({}, undefined, config));
  f.seed(fixture.global, { stopped: {}, frozen: fixture.at });
  unchanged("UNAVAILABLE", () => f.call());
  const state = f.client("malformed");
  const get = (key: string) => {
    const record = state.get(key);
    return key === fixture.global && record
      ? { ...record, value: { stopped: false } }
      : record;
  };
  unchanged("UNAVAILABLE", () => f.call({}, { ...state, get }));
});

const loss = ["lost reply", "readback"];
test.each(loss)("B10/B14 pending after %s", async (fault) => {
  const state = f.client(fault);
  let accepted: StateRecord | undefined;
  const put = (...args: Put) => {
    const [key, value, options] = args;
    if (typeof value !== "object" || value === null)
      throw new Error("Expected object");
    const malformed = { ...value, result: "PASS" };
    unchanged("INPUT_INVALID", () => state.put(key, malformed, options));
    accepted = state.put(...args);
    if (fault === "lost reply") throw new Error(fault);
    return accepted;
  };
  const get = (key: string) =>
    key === accepted?.key ? undefined : state.get(key);
  const run = () => f.call({}, { ...state, put, get });
  if (fault === "lost reply") expect(run).toThrow(fault);
  else expect(fixture.errorCode(run)).toBe("INTERNAL");
  const saved = f.read();
  expect(saved?.revision).toBe(1);
  expect(saved?.value).toMatchObject({ phase: "reserved", actions: 1 });
  await f.reopen();
  unchanged("REVISION_CONFLICT", () => f.call());
  const different = {
    expectRevision: 1,
    kind: "ci-observe",
    head: "b".repeat(40),
  };
  unchanged("INPUT_CONFLICT", () => f.call(different));
  faults.generation();
  unchanged("INPUT_CONFLICT", () => f.call({ expectRevision: 1 }));
  expect(f.read()).toEqual(saved);
});

test("B11 settlement matches the pending binding and revision", () => {
  f.call();
  const mismatch = [
    { reservation: 2 },
    { kind: "ci-observe", result: "observed" },
    { head: "b".repeat(40) },
    { pr: "https://github.com/example/project/pull/8" },
    { digest: "sha256:" + "b".repeat(64) },
  ];
  for (const changes of mismatch)
    unchanged("INPUT_CONFLICT", () => f.call({ ...settle, ...changes }));
  unchanged("LEASE_STALE", () => f.call({ ...settle, generation: 2 }));
  const accepted = f.call(settle);
  expect(accepted.revision).toBe(2);
  expect(accepted.value).toMatchObject({
    phase: "settled",
    result: "PASS",
    actions: 1,
  });
  unchanged("REVISION_CONFLICT", () => f.call(settle));
});

const budgets = [
  ["calls", "PASS"],
  ["reviewRounds", "PASS"],
  ["reviewRounds", "FAIL"],
  ["reviewRounds", "INCOMPLETE"],
  ["ciFixRounds", "reserved"],
  ["activeHours", "PASS"],
];
test.each(budgets)("B12 %s stays spent after %s", (budget, result) => {
  const kind = budget === "ciFixRounds" ? "reserve-fix" : "gate";
  const value = {
    actions: 1,
    reviewRounds: Number(kind === "gate"),
    ciFixRounds: Number(kind === "reserve-fix"),
  };
  const config = { lanes: { autopilot: { budgets: { [budget]: 1 } } } };
  const call = (changes: Data) =>
    f.call({ kind, ...changes }, undefined, config);
  expect(call({})).toMatchObject({ revision: 1, value });
  if (budget === "activeHours") f.advance(3_600_000);
  expect(call({ ...settle, result })).toMatchObject({
    revision: 2,
    value: { ...value, result },
  });
  const next = { expectRevision: 2, head: "b".repeat(40) };
  const rejectKinds = () => {
    for (const kind of ["ci-observe", "gate", "reserve-fix"])
      unchanged("INPUT_CONFLICT", () => call({ ...next, kind }));
  };
  rejectKinds();
  faults.generation();
  rejectKinds();
  expect(f.read()?.value).toMatchObject(value);
});

test("B13 missing authority or lane and ambiguous registry refuse", () => {
  unchanged("UNAVAILABLE", () => f.call({}, undefined, undefined, {}));
  f.registry([]);
  unchanged("NOT_FOUND", () => f.call());
  f.registry([fixture.lane, fixture.lane]);
  unchanged("INPUT_CONFLICT", () => f.call());
  f.registry([fixture.lane]);
  unchanged("INPUT_CONFLICT", () => f.call({ workspace: "/other" }));
});
