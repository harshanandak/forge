import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../../../src/blocks/work/forge.block.json" with { type: "json" };
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import {
  createStateClient,
  type LeaseStateClient,
} from "../../../src/assembly/state-client.ts";
import { workFamilyPolicy } from "../../../src/blocks/work/state-families.ts";
import type { HandlerCall } from "../../../src/contract/author.ts";
import {
  bindContext,
  type ContextDeclaration,
} from "../../../src/contract/context.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import { refuse } from "../../../src/core/trust/index.ts";
import type { StateRecord } from "../../../src/generated/types.ts";

setDefaultTimeout(30_000);
type Data = Record<string, unknown>;
type Put = Parameters<LeaseStateClient["put"]>;
type Handler = (call: HandlerCall<Data>) => StateRecord;
const ops = require("../../../src/blocks/work/entry.cts") as Record<
  string,
  Handler
>;
const declaration = manifest.operations["lane.evidence"] as ContextDeclaration;
const globals = globalThis as Data;
const ns = "forge/work",
  subject = "issue:work-1",
  key = "lane-evidence:work-1";
const global = "autopilot:global",
  at = "2026-01-01T00:00:00.000Z";
const actor = { kind: "agent", id: "builder" } as const;
const holder = { actor, session: { id: "session", device: "device" } };
const id = "work-1",
  branch = "feat/lane",
  workspace = "/lane";
const lane = { issue: id, branch, worktree: workspace, brief: "/brief.md" };
const input = {
  id,
  branch,
  workspace,
  head: "a".repeat(40),
  digest: "sha256:" + "a".repeat(64),
  pr: "https://github.com/example/project/pull/7",
  expectRevision: 0,
  transition: "reserve",
  kind: "gate",
};
const settle = {
  transition: "settle",
  expectRevision: 1,
  reservation: 1,
  result: "PASS",
};
const issue = {
  id: lane.issue,
  title: "Evidence",
  status: "open",
  labels: [],
  dependsOn: [],
  createdAt: at,
};
let f: Awaited<ReturnType<typeof fixture>>;
const previousFail = globals.fail;
beforeEach(async () => {
  f = await fixture();
  globals.fail = refuse;
});
afterEach(async () => {
  if (previousFail === undefined) delete globals.fail;
  else globals.fail = previousFail;
  await f.dispose();
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "forge-evidence-owner-"));
  let time = Date.parse(at);
  const now = () => time;
  async function open() {
    const path = join(root, "state.sqlite");
    const result = await createSqliteStore(root).open({
      path,
      readOnly: false,
    });
    if (!result.ok) throw new Error(result.unavailable.reason);
    return result.handle;
  }
  let db = await open();
  const load = () => new StateOwner(db.value, { now }, [workFamilyPolicy]);
  let owner = load();
  owner.initialize();
  const seed = (key: string, value: unknown) => {
    const expectRevision = owner.get(ns, key)?.revision ?? 0;
    return owner.put(ns, key, value, actor, { expectRevision });
  };
  seed(subject, issue);
  const acquire = (id: string) =>
    owner.acquire(ns, subject, holder, 86_400_000, id);
  let lease = acquire("first"),
    lanes = [lane],
    locked = false;
  const unlock = () => {
    locked = false;
  };
  const files = {
    read: () => JSON.stringify(lanes),
    lock(paths: string[]) {
      expect(paths).toEqual(["forge-lanes-registry.lock"]);
      expect(locked).toBe(false);
      locked = true;
      return { release: unlock };
    },
  };
  function client(requestId: string, leaseGeneration = lease.generation) {
    const ambient = { ...holder, project: { id: "fixture" }, leaseGeneration };
    const bound = bindContext(declaration, ambient);
    if (!bound.ok) throw new Error(bound.error.message);
    const { context } = bound;
    const options = { owner, namespace: ns, write: true, requestId, context };
    return { ...createStateClient(options), now };
  }
  function call(
    changes: Data = {},
    state = client("call"),
    config?: Data,
    services: Data = { state, files },
  ) {
    const signal = new AbortController().signal;
    const fields = { ...input, generation: lease.generation, ...changes };
    const deadline = Number.MAX_SAFE_INTEGER;
    return ops["lane.evidence"]!({
      input: fields,
      services,
      config,
      signal,
      deadline,
    });
  }
  return {
    call,
    client,
    seed,
    read: () => owner.get(ns, key),
    registry: (next: typeof lanes) => (lanes = next),
    release: () => owner.release(ns, lease),
    reacquire: () => (lease = acquire("second")),
    advance: (ms: number) => (time += ms),
    snapshot() {
      const { image: _image, ...data } = owner.export();
      return data;
    },
    async reopen() {
      await db.close();
      db = await open();
      owner = load();
    },
    async dispose() {
      await db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function errorCode(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return (error as { error?: { code?: string } }).error?.code;
  }
  return undefined;
}

function unchanged(code: string, run: () => unknown) {
  const before = f.snapshot();
  expect(errorCode(run)).toBe(code);
  expect(f.snapshot()).toEqual(before);
}

for (const first of ["A", "B"]) {
  test(`B9 real owner refuses stale CAS when ${first} arrives after its peer`, async () => {
    const before = f.snapshot();
    const caller = f.client(first),
      peer = f.client(first === "A" ? "B" : "A");
    let committed: StateRecord | undefined,
      attempts = 0;
    const put = (...args: Put) => {
      expect(args[0]).toBe(key);
      const readSet = [
        { key: subject, expectRevision: 1 },
        { key: global, expectRevision: 0 },
      ];
      expect(args[2]).toEqual({ subject, expectRevision: 0, readSet });
      committed = peer.put(...structuredClone(args));
      attempts += 2;
      return caller.put(...args);
    };
    const seen = errorCode(() => f.call({}, { ...caller, put }));
    expect(seen).toBe("REVISION_CONFLICT");
    expect(attempts).toBe(2);
    expect(committed?.revision).toBe(1);
    const reserved = { phase: "reserved", reservation: 1, actions: 1 };
    expect(committed?.value).toMatchObject(reserved);
    const after = f.snapshot();
    const unrelated = (row: { key: string }) => row.key !== key;
    expect(after.records).toHaveLength(before.records.length + 1);
    expect(after.records.filter(unrelated)).toEqual([...before.records]);
    expect(after.events).toHaveLength(before.events.length + 1);
    expect(after.events.filter(unrelated)).toEqual([...before.events]);
    expect(after.leases).toEqual(before.leases);
    expect(after.requests).toEqual(before.requests);
    await f.reopen();
    expect(f.read()).toEqual(committed);
    unchanged("INPUT_CONFLICT", () => f.call({ expectRevision: 1 }));
  });
}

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
  stop: () => f.seed(global, { stopped: {}, stopAll: at }),
  close: () =>
    f.seed(subject, { ...issue, status: "closed", withoutReceipt: "fixture" }),
};
for (const [fault, inject] of Object.entries(faults)) {
  test(`B5/B7/B8 owner refuses a ${fault} change at put`, () => {
    const state = f.client("attempt");
    let changed: ReturnType<typeof f.snapshot> | undefined;
    const put = (...args: Put) => {
      inject();
      changed = f.snapshot();
      return state.put(...args);
    };
    const code = fault === "generation" ? "LEASE_STALE" : "REVISION_CONFLICT";
    expect(errorCode(() => f.call({}, { ...state, put }))).toBe(code);
    expect(changed).toBeDefined();
    expect(f.snapshot()).toEqual(changed!);
  });
}

test("B7 disabled, frozen and unreadable policies refuse", () => {
  const config = { lanes: { autopilot: { enabled: false } } };
  unchanged("INPUT_CONFLICT", () => f.call({}, undefined, config));
  f.seed(global, { stopped: {}, frozen: at });
  unchanged("UNAVAILABLE", () => f.call());
  const state = f.client("malformed");
  const get = (key: string) => {
    const record = state.get(key);
    return key === global && record
      ? { ...record, value: { stopped: false } }
      : record;
  };
  unchanged("UNAVAILABLE", () => f.call({}, { ...state, get }));
});

for (const fault of ["lost reply", "readback"] as const) {
  test("B10/B14 " + fault + " keeps a pending reserve", async () => {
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
    else expect(errorCode(run)).toBe("INTERNAL");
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
    f.release();
    f.reacquire();
    unchanged("INPUT_CONFLICT", () => f.call({ expectRevision: 1 }));
    expect(f.read()).toEqual(saved);
  });
}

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

for (const budget of ["calls", "reviewRounds", "ciFixRounds", "activeHours"]) {
  test(`B12 ${budget} survives reacquisition and settlement spends no budget`, () => {
    const kind = budget === "ciFixRounds" ? "reserve-fix" : "gate";
    const result = kind === "gate" ? "PASS" : "reserved";
    const config = { lanes: { autopilot: { budgets: { [budget]: 1 } } } };
    const call = (changes: Data) =>
      f.call({ kind, ...changes }, undefined, config);
    expect(call({}).revision).toBe(1);
    if (budget === "activeHours") f.advance(3_600_000);
    expect(call({ ...settle, result }).revision).toBe(2);
    f.release();
    f.reacquire();
    const next = { expectRevision: 2, head: "b".repeat(40) };
    unchanged("INPUT_CONFLICT", () => call(next));
    expect(f.read()?.value).toMatchObject({ actions: 1 });
  });
}

test("B13 missing authority or lane and ambiguous registry refuse", () => {
  unchanged("UNAVAILABLE", () => f.call({}, undefined, undefined, {}));
  f.registry([]);
  unchanged("NOT_FOUND", () => f.call());
  f.registry([lane, lane]);
  unchanged("INPUT_CONFLICT", () => f.call());
  f.registry([lane]);
  unchanged("INPUT_CONFLICT", () => f.call({ workspace: "/other" }));
});
