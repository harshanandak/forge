import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { createStateClient } from "../../src/assembly/state-client.ts";
import {
  attachReadTrace,
  createReadTraceStore,
  READ_TRACE_MISS,
  readTraceDiagnostics,
  showReadTraceKey,
} from "../../src/assembly/read-trace.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { instrument, reads } from "../core/l5-state/numbered-fixture.ts";

const namespace = "forge/work";
const actor = { kind: "agent" as const, id: "trace" };
const context = {
  variant: "project" as const,
  actor,
  project: { id: "root" },
};
let tick = 1000;
const clock = { now: () => tick };
const holder = { actor, session: { id: "trace-session" } };
const SHOW_INPUT = { id: "work-1" };

function showKey(store: string) {
  return showReadTraceKey({
    store,
    namespace,
    op: "issue.show",
    declaredOp: "issue.show",
    version: "0.0.0",
    visibility: { caller: "agent", actor },
    input: SHOW_INPUT,
  });
}

async function open(root = tmpdir(), path = ":memory:") {
  const opened = await createSqliteStore(root).open({ path, readOnly: false });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const instrumented = instrument(opened.handle.value);
  let snapshots = 0;
  const db: SqlDatabase = { ...instrumented.db };
  const snapshot = instrumented.db.readSnapshot?.bind(instrumented.db);
  if (snapshot !== undefined)
    db.readSnapshot = (read) => {
      snapshots++;
      return snapshot(read);
    };
  const owner = new StateOwner(db, clock);
  return {
    owner,
    log: instrumented.log,
    hooks: instrumented.hooks,
    snapshots: () => snapshots,
    close: () => opened.handle.close(),
  };
}

type Owner = StateOwner;
function client(owner: Owner | undefined) {
  return createStateClient({
    owner,
    namespace,
    context,
    write: false,
    requestId: "req",
  });
}

function showReads(state: ReturnType<typeof client>) {
  return {
    prefixes: state.list("issue:"),
    slots: state.get("slots:work-1"),
    issue: state.get("issue:work-1"),
    lease: state.lease("issue:work-1"),
    evidence: state.count("evidence:work-1:"),
    events: state.events("issue:work-1"),
  };
}

const recordQueries = (log: Parameters<typeof reads>[0]) =>
  reads(log).filter((access) => !access.sql.includes("state_store_generation"));

function session(
  store: ReturnType<typeof createReadTraceStore>,
  rig: Awaited<ReturnType<typeof open>>,
  key = showKey(":memory:"),
) {
  const attached = attachReadTrace(store, {
    owner: rig.owner,
    client: client(rig.owner),
    key,
  });
  if (attached === undefined) throw new Error("trace did not attach");
  return attached;
}

function recordPass(
  store: ReturnType<typeof createReadTraceStore>,
  rig: Awaited<ReturnType<typeof open>>,
  key = showKey(":memory:"),
  run: (state: ReturnType<typeof client>) => unknown = showReads,
) {
  const records = readTraceDiagnostics.records;
  const attached = session(store, rig, key);
  run(attached.client);
  attached.finish();
  expect(readTraceDiagnostics.records).toBe(records + 1);
}

function warm(
  store: ReturnType<typeof createReadTraceStore>,
  rig: Awaited<ReturnType<typeof open>>,
  key = showKey(":memory:"),
  run: (state: ReturnType<typeof client>) => unknown = showReads,
) {
  recordPass(store, rig, key, run);
  const fills = readTraceDiagnostics.fills;
  const attached = session(store, rig, key);
  run(attached.client);
  attached.finish();
  expect(readTraceDiagnostics.fills).toBe(fills + 1);
}

test("a warm hit replays every recorded read byte-identically with zero record queries", async () => {
  const rig = await open();
  try {
    rig.owner.initialize();
    rig.owner.put(
      namespace,
      "issue:work-1",
      { title: "t", dependsOn: [] },
      actor,
      {
        expectRevision: 0,
      },
    );
    const store = createReadTraceStore();
    const key = showKey(":memory:");

    rig.log.length = 0;
    const first = session(store, rig, key);
    const uncachedOut = showReads(first.client);
    first.finish();
    const uncachedQueries = recordQueries(rig.log).length;
    expect(uncachedQueries).toBeGreaterThan(0);
    expect(rig.snapshots()).toBe(0);

    rig.log.length = 0;
    const second = session(store, rig, key);
    const fillOut = showReads(second.client);
    second.finish();
    expect(fillOut).toEqual(uncachedOut);
    expect(rig.snapshots()).toBe(1);
    expect(recordQueries(rig.log)).toHaveLength(uncachedQueries);

    rig.log.length = 0;
    const third = session(store, rig, key);
    const hitOut = showReads(third.client);
    third.finish();
    expect(JSON.stringify(hitOut)).toBe(JSON.stringify(uncachedOut));
    expect(recordQueries(rig.log)).toHaveLength(0);
    expect(rig.snapshots()).toBe(2);
    expect(hitOut.issue).not.toBe(uncachedOut.issue);
    expect(hitOut.issue).toEqual(uncachedOut.issue);
  } finally {
    await rig.close();
  }
}, 30_000);

test("a same-process write forces a miss and fresh values", async () => {
  const rig = await open();
  try {
    rig.owner.initialize();
    rig.owner.put(namespace, "issue:work-1", { title: "old" }, actor, {
      expectRevision: 0,
    });
    const store = createReadTraceStore();
    const key = showKey(":memory:");
    warm(store, rig, key);
    rig.owner.put(namespace, "issue:work-1", { title: "new" }, actor, {
      expectRevision: 1,
    });
    rig.log.length = 0;
    const drops = readTraceDiagnostics.drops;
    const after = session(store, rig, key);
    const out = showReads(after.client);
    after.finish();
    expect((out.issue?.value as { title: string }).title).toBe("new");
    expect(recordQueries(rig.log).length).toBeGreaterThan(0);
    expect(readTraceDiagnostics.drops).toBe(drops + 1);
  } finally {
    await rig.close();
  }
}, 30_000);

test("another process's write forces a miss", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-trace-peer-"));
  const path = join(root, "state.sqlite");
  const first = await open(root, path);
  try {
    first.owner.initialize();
    first.owner.put(namespace, "issue:work-1", { title: "old" }, actor, {
      expectRevision: 0,
    });
    const store = createReadTraceStore();
    const key = showKey(path);
    warm(store, first, key);
    const second = await open(root, path);
    try {
      second.owner.put(namespace, "issue:work-1", { title: "new" }, actor, {
        expectRevision: 1,
      });
    } finally {
      await second.close();
    }
    const drops = readTraceDiagnostics.drops;
    const after = session(store, first, key);
    const out = showReads(after.client);
    after.finish();
    expect((out.issue?.value as { title: string }).title).toBe("new");
    expect(readTraceDiagnostics.drops).toBe(drops + 1);
  } finally {
    await first.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("a store file replaced with the same counter misses on identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-trace-swap-"));
  const path = join(root, "state.sqlite");
  let rig = await open(root, path);
  rig.owner.initialize();
  rig.owner.put(namespace, "issue:work-1", { title: "first" }, actor, {
    expectRevision: 0,
  });
  const store = createReadTraceStore();
  const key = showKey(path);
  warm(store, rig, key);
  await rig.close();
  rmSync(path);
  rig = await open(root, path);
  try {
    rig.owner.initialize();
    rig.owner.put(namespace, "issue:work-1", { title: "second" }, actor, {
      expectRevision: 0,
    });
    const drops = readTraceDiagnostics.drops;
    const after = session(store, rig, key);
    const out = showReads(after.client);
    after.finish();
    expect((out.issue?.value as { title: string }).title).toBe("second");
    expect(readTraceDiagnostics.drops).toBe(drops + 1);
  } finally {
    await rig.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("a missing owner wal journal or unsupported snapshot bypasses the trace", async () => {
  const rig = await open();
  try {
    rig.owner.initialize();
    const store = createReadTraceStore();
    expect(
      attachReadTrace(store, {
        owner: undefined,
        client: client(undefined),
        key: "k",
      }),
    ).toBeUndefined();
    expect(
      attachReadTrace(store, {
        owner: rig.owner,
        client: client(rig.owner),
        key: "k",
        wal: true,
      }),
    ).toBeUndefined();
    const plain: SqlDatabase = {
      exec: () => undefined,
      run: () => ({ changes: 0, lastInsertRowid: 0n }),
      get: () => undefined,
      all: () => [],
      transaction: (work) => work(),
    };
    const withoutSnapshots = new StateOwner(plain, clock);
    expect(withoutSnapshots.supportsSnapshots).toBe(false);
    expect(
      attachReadTrace(store, {
        owner: withoutSnapshots,
        client: client(withoutSnapshots),
        key: "k",
      }),
    ).toBeUndefined();
    expect(store.unsupported()).toBe(true);
  } finally {
    await rig.close();
  }
}, 30_000);

test("a diverging read sequence drops the entry and refuses with the sentinel", async () => {
  const rig = await open();
  try {
    rig.owner.initialize();
    rig.owner.put(namespace, "issue:work-1", { title: "t" }, actor, {
      expectRevision: 0,
    });
    const store = createReadTraceStore();
    const key = showKey(":memory:");
    const record = session(store, rig, key);
    showReads(record.client);
    record.finish();
    const fill = session(store, rig, key);
    showReads(fill.client);
    fill.finish();
    const drops = readTraceDiagnostics.drops;
    const diverging = session(store, rig, key);
    let failure: ForgeFailure | undefined;
    try {
      diverging.client.get("issue:work-9");
    } catch (error) {
      failure = error as ForgeFailure;
    }
    diverging.finish();
    expect(failure).toBeInstanceOf(ForgeFailure);
    expect(failure?.error.code).toBe(READ_TRACE_MISS);
    expect(store.size()).toBe(0);
    expect(readTraceDiagnostics.drops).toBe(drops + 1);
    const retried = session(store, rig, key);
    const out = showReads(retried.client);
    retried.finish();
    expect(out.issue?.value).toEqual({ title: "t" });
  } finally {
    await rig.close();
  }
}, 30_000);

test("an untracked method poisons the record and stores nothing", async () => {
  const rig = await open();
  try {
    rig.owner.initialize();
    const store = createReadTraceStore();
    const key = showKey(":memory:");
    const attached = session(store, rig, key);
    attached.client.get("issue:work-1");
    expect(() =>
      attached.client.put("issue:work-9", {}, { expectRevision: 0 }),
    ).toThrow(/GRANT_REQUIRED/);
    attached.finish();
    expect(store.size()).toBe(0);
  } finally {
    await rig.close();
  }
}, 30_000);

test("entry and byte bounds evict oldest entries and refuse oversized entries", async () => {
  const rig = await open();
  try {
    rig.owner.initialize();
    const store = createReadTraceStore(2, 1_000_000);
    for (const id of ["a", "b", "c"]) {
      const key = showReadTraceKey({
        store: ":memory:",
        namespace,
        op: "issue.show",
        declaredOp: "issue.show",
        version: "0.0.0",
        visibility: {},
        input: { id },
      });
      const attached = session(store, rig, key);
      attached.client.get("issue:work-1");
      attached.finish();
    }
    expect(store.size()).toBe(2);
    const tiny = createReadTraceStore(10, 5);
    const attached = attachReadTrace(tiny, {
      owner: rig.owner,
      client: client(rig.owner),
      key: "small",
    });
    attached?.client.get("issue:work-1");
    attached?.finish();
    expect(tiny.size()).toBe(0);
  } finally {
    await rig.close();
  }
}, 30_000);

test("a hit leaves the store file deletable", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-trace-delete-"));
  const path = join(root, "state.sqlite");
  const rig = await open(root, path);
  let closed = false;
  try {
    rig.owner.initialize();
    const store = createReadTraceStore();
    const key = showKey(path);
    warm(store, rig, key);
    const hits = readTraceDiagnostics.hits;
    const hit = session(store, rig, key);
    showReads(hit.client);
    hit.finish();
    expect(readTraceDiagnostics.hits).toBe(hits + 1);
    await rig.close();
    closed = true;
    rmSync(path);
  } finally {
    if (!closed) await rig.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("a rolled-back write leaves the trace valid and the hit replays", async () => {
  const rig = await open();
  try {
    rig.owner.initialize();
    rig.owner.put(namespace, "issue:work-1", { title: "t" }, actor, {
      expectRevision: 0,
    });
    const store = createReadTraceStore();
    const key = showKey(":memory:");
    warm(store, rig, key);
    rig.hooks.fail = ({ sql }) => sql.startsWith("INSERT INTO state_events");
    expect(() =>
      rig.owner.put(namespace, "issue:work-2", { title: "x" }, actor, {
        expectRevision: 0,
      }),
    ).toThrow("injected write failure");
    rig.hooks.fail = undefined;
    rig.log.length = 0;
    const hit = session(store, rig, key);
    const out = showReads(hit.client);
    hit.finish();
    expect(recordQueries(rig.log)).toHaveLength(0);
    expect((out.issue?.value as { title: string }).title).toBe("t");
  } finally {
    await rig.close();
  }
}, 30_000);

test("a lease expiring without a store write still hits and recomputes time", async () => {
  const rig = await open();
  try {
    rig.owner.initialize();
    rig.owner.put(namespace, "issue:work-1", { title: "t" }, actor, {
      expectRevision: 0,
    });
    rig.owner.acquire(namespace, "issue:work-1", holder, 500, "claim");
    const store = createReadTraceStore();
    const key = showKey(":memory:");
    warm(store, rig, key);
    tick = 5000;
    rig.log.length = 0;
    const hit = session(store, rig, key);
    const out = showReads(hit.client);
    hit.finish();
    expect(recordQueries(rig.log)).toHaveLength(0);
    expect(out.lease?.generation).toBe(1);
    expect(Date.parse(out.lease!.expiresAt) < hit.client.now()).toBe(true);
  } finally {
    tick = 1000;
    await rig.close();
  }
}, 30_000);

test("a peer commit inside the fill snapshot is locked out and its later commit forces a miss", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-trace-fill-"));
  const path = join(root, "state.sqlite");
  const rig = await open(root, path);
  try {
    rig.owner.initialize();
    rig.owner.put(namespace, "issue:work-1", { title: "old" }, actor, {
      expectRevision: 0,
    });
    const store = createReadTraceStore();
    const key = showKey(path);
    recordPass(store, rig, key);
    const peer = await open(root, path);
    try {
      let injected = false;
      const inner = client(rig.owner);
      const wrapped = {
        ...inner,
        list: (prefix?: string) => {
          const value = inner.list(prefix);
          if (!injected) {
            injected = true;
            expect(() =>
              peer.owner.withoutBusyWait(() =>
                peer.owner.put(
                  namespace,
                  "issue:work-1",
                  { title: "new" },
                  actor,
                  { expectRevision: 1 },
                ),
              ),
            ).toThrow(/locked/);
          }
          return value;
        },
      };
      const fill = attachReadTrace(store, {
        owner: rig.owner,
        client: wrapped,
        key,
      });
      if (fill === undefined) throw new Error("trace did not attach");
      showReads(fill.client);
      fill.finish();
      expect(injected).toBe(true);
      peer.owner.put(namespace, "issue:work-1", { title: "new" }, actor, {
        expectRevision: 1,
      });
      const drops = readTraceDiagnostics.drops;
      const after = session(store, rig, key);
      const out = showReads(after.client);
      after.finish();
      expect((out.issue?.value as { title: string }).title).toBe("new");
      expect(readTraceDiagnostics.drops).toBe(drops + 1);
    } finally {
      await peer.close();
    }
  } finally {
    await rig.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("an abandoned attach closes its snapshot and a later write and read stay fresh", async () => {
  const rig = await open();
  try {
    rig.owner.initialize();
    rig.owner.put(namespace, "issue:work-1", { title: "old" }, actor, {
      expectRevision: 0,
    });
    const store = createReadTraceStore();
    const key = showKey(":memory:");
    recordPass(store, rig, key);
    const abandoned = attachReadTrace(store, {
      owner: rig.owner,
      client: client(rig.owner),
      key,
    });
    if (abandoned === undefined) throw new Error("trace did not attach");
    rig.owner.put(namespace, "issue:work-1", { title: "new" }, actor, {
      expectRevision: 1,
    });
    const drops = readTraceDiagnostics.drops;
    const after = session(store, rig, key);
    const out = showReads(after.client);
    after.finish();
    expect((out.issue?.value as { title: string }).title).toBe("new");
    expect(readTraceDiagnostics.drops).toBe(drops + 1);
  } finally {
    await rig.close();
  }
}, 30_000);

test("a restore advances generation and forces a miss", async () => {
  const rig = await open();
  const image = await open();
  try {
    rig.owner.initialize();
    image.owner.initialize();
    const reads9 = (state: ReturnType<typeof client>) => ({
      ...showReads(state),
      restored: state.get("issue:work-9"),
    });
    const store = createReadTraceStore();
    const key = showKey(":memory:");
    warm(store, rig, key, reads9);
    const hits = readTraceDiagnostics.hits;
    const hit = session(store, rig, key);
    const warmed = reads9(hit.client);
    hit.finish();
    expect(readTraceDiagnostics.hits).toBe(hits + 1);
    expect(warmed.restored).toBeUndefined();
    image.owner.put(namespace, "issue:work-9", { title: "restored" }, actor, {
      expectRevision: 0,
    });
    rig.owner.restore(image.owner.export());
    const drops = readTraceDiagnostics.drops;
    rig.log.length = 0;
    const after = session(store, rig, key);
    const out = reads9(after.client);
    after.finish();
    expect(readTraceDiagnostics.drops).toBe(drops + 1);
    expect(recordQueries(rig.log).length).toBeGreaterThan(0);
    expect((out.restored as { value: { title: string } }).value.title).toBe(
      "restored",
    );
    expect(rig.owner.get(namespace, "issue:work-9")?.value).toEqual({
      title: "restored",
    });
  } finally {
    await rig.close();
    await image.close();
  }
}, 30_000);
