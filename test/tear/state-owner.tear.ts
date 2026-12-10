import { tmpdir } from "node:os";
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";

const NS = "forge/test";
const actor = { kind: "agent" as const, id: "tear" };
const KEYS = ["k0", "k1"];

type Act =
  | { op: "put"; k: string; expect: "current" | "zero" | "stale" }
  | { op: "del"; k: string }
  | { op: "next" }
  | { op: "delNext"; key: string }
  | { op: "compact" }
  | { op: "restore" }
  | { op: "tick" };

interface Row {
  key: string;
  revision: number;
  value: unknown;
}
type Reply =
  | {
      ok: true;
      key?: string;
      revision?: number;
      number?: number;
      before?: string;
      after?: string;
      used?: number;
      cur?: number;
    }
  | { ok: false; code: string };

interface App {
  owner: StateOwner;
  now: number;
  seq: number;
}

async function freshOwner(app: { now: number }) {
  const opened = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const owner = new StateOwner(opened.handle.value as SqlDatabase, {
    now: () => app.now,
  });
  owner.initialize();
  return owner;
}

const rows = (owner: StateOwner): Row[] =>
  owner
    .list(NS)
    .map((r) => ({ key: r.key, revision: r.revision, value: r.value }));

const caught = (error: unknown): Reply => ({
  ok: false,
  code:
    (error as { error?: { code?: string } }).error?.code ??
    String((error as Error).message ?? error),
});

const store = host<App, Act, Reply, { rows: Row[] }>({
  async open() {
    const app = { now: Date.UTC(2026, 0, 1), seq: 0 } as App;
    app.owner = await freshOwner(app);
    return app;
  },
  async act(app, a) {
    app.seq += 1;
    const current = (k: string) => app.owner.get(NS, k)?.revision ?? 0;
    try {
      switch (a.op) {
        case "put": {
          const cur = current(a.k);
          const expectRevision =
            a.expect === "current"
              ? cur
              : a.expect === "zero"
                ? 0
                : Math.max(cur - 1, 0);
          const r = app.owner.put(NS, a.k, { seq: app.seq }, actor, {
            expectRevision,
          });
          return {
            ok: true,
            key: a.k,
            revision: r.revision,
            used: expectRevision,
            cur,
          };
        }
        case "del": {
          const e = app.owner.delete(NS, a.k, actor, {
            expectRevision: current(a.k),
          });
          return { ok: true, key: a.k, revision: e.revision };
        }
        case "next": {
          const r = app.owner.putNext(
            NS,
            "item:",
            (_key, number) => ({ value: { number } }),
            actor,
          );
          return {
            ok: true,
            key: r.key,
            revision: r.revision,
            number: Number(r.key.slice(5)),
          };
        }
        case "delNext": {
          const e = app.owner.delete(NS, a.key, actor, {
            expectRevision: current(a.key),
          });
          return { ok: true, key: a.key, revision: e.revision };
        }
        case "compact": {
          const before = JSON.stringify(rows(app.owner));
          app.owner.checkpoint();
          app.owner.compact(256, 0, 0);
          return { ok: true, before, after: JSON.stringify(rows(app.owner)) };
        }
        case "restore": {
          const snapshot = app.owner.export();
          const before = JSON.stringify(rows(app.owner));
          const next = await freshOwner(app);
          next.restore(snapshot);
          app.owner = next;
          return { ok: true, before, after: JSON.stringify(rows(app.owner)) };
        }
        case "tick":
          app.now += 60_000;
          return { ok: true };
      }
    } catch (error) {
      return caught(error);
    }
  },
  observe(app) {
    return { rows: rows(app.owner) };
  },
});

interface State {
  maxRev: Record<string, number>;
  numbers: number[];
}

export default test<Act, State, { store: typeof store }>({
  id: "state-owner",
  maxSteps: 16,
  hosts: { store },
  state: () => ({ maxRev: {}, numbers: [] }),
  choices(w): Choice<Act>[] {
    const out: Choice<Act>[] = [];
    for (const k of KEYS) {
      out.push(choice<Act>({ op: "put", k, expect: "current" }, 3));
      out.push(choice<Act>({ op: "put", k, expect: "zero" }));
      out.push(choice<Act>({ op: "put", k, expect: "stale" }));
      out.push(choice<Act>({ op: "del", k }, 2));
    }
    out.push(choice<Act>({ op: "next" }, 2));
    for (const r of w.snapshots.store?.rows ?? [])
      if (r.key.startsWith("item:"))
        out.push(choice<Act>({ op: "delNext", key: r.key }));
    out.push(
      choice<Act>({ op: "compact" }, 2),
      choice<Act>({ op: "restore" }),
      choice<Act>({ op: "tick" }),
    );
    return out;
  },
  act(w, a) {
    w.hosts.store.send(a);
  },
  reply(w, sent, raw) {
    const a = sent.action as Act;
    const r = raw as Reply;
    if (!r.ok) {
      assert(
        !/^(INTERNAL|[A-Z][a-z])/.test(r.code),
        "no-internal-error",
        `${a.op}: ${r.code}`,
      );
      return;
    }
    if (a.op === "put")
      assert(
        r.used === r.cur,
        "stale-put-refused",
        `put ${a.k} expecting ${r.used} accepted while current was ${r.cur}`,
      );
    if (r.key !== undefined && r.revision !== undefined) {
      const seen = w.state.maxRev[r.key] ?? 0;
      assert(
        r.revision > seen,
        "revision-never-reused",
        `${a.op} ${r.key} got revision ${r.revision}, already saw ${seen}`,
      );
      w.state.maxRev[r.key] = r.revision;
    }
    if (a.op === "next" && r.number !== undefined) {
      assert(
        !w.state.numbers.includes(r.number),
        "number-never-reused",
        `item ${r.number} allocated twice`,
      );
      w.state.numbers.push(r.number);
    }
    if (a.op === "compact")
      expect(r.after, "compact-preserves-records").toEqual(r.before);
    if (a.op === "restore")
      expect(r.after, "restore-roundtrip").toEqual(r.before);
  },
});
