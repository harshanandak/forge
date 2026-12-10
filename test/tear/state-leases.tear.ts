import { tmpdir } from "node:os";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";

const NS = "forge/test";
const SUBJECT = "lease:s";
const actor = { kind: "agent" as const, id: "tear" };
type Who = "a" | "b";
const holder = (who: Who) => ({ actor, session: { id: who } });

type Act =
  | { op: "acquire"; who: Who }
  | { op: "retryAcquire" }
  | { op: "renew"; who: Who }
  | { op: "release"; who: Who }
  | { op: "write"; who: Who }
  | { op: "compact" }
  | { op: "restore" }
  | { op: "tick"; ms: number };

interface Lease {
  holder: { session: { id: string } };
  generation: number;
  expiresAt: string;
  releasedAt?: string;
}
interface Reply {
  ok: boolean;
  code?: string | undefined;
  who?: string | undefined;
  generation?: number | undefined;
  expiresAt?: string | undefined;
  before?: Lease | undefined;
  after?: Lease | undefined;
  now: number;
}
interface App {
  owner: StateOwner;
  now: number;
  seq: number;
  lastAcquire?: { who: Who; requestId: string };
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

const leaseNow = (app: App) =>
  app.owner.lease(NS, SUBJECT) as Lease | undefined;
const fenceFor = (app: App, who: Who) => ({
  subject: SUBJECT,
  holder: holder(who),
  generation: leaseNow(app)?.generation ?? 1,
});

const leases = host<App, Act, Reply, { lease?: Lease | undefined; now: number }>({
  async open() {
    const app = { now: Date.UTC(2026, 0, 1), seq: 0 } as App;
    app.owner = await freshOwner(app);
    return app;
  },
  async act(app, a) {
    app.seq += 1;
    const before = leaseNow(app);
    const done = (extra: Partial<Reply>): Reply => ({
      ok: true,
      before,
      after: leaseNow(app),
      now: app.now,
      ...extra,
    });
    try {
      switch (a.op) {
        case "acquire": {
          const requestId = `acq-${app.seq}`;
          app.lastAcquire = { who: a.who, requestId };
          const l = app.owner.acquire(
            NS,
            SUBJECT,
            holder(a.who),
            60_000,
            requestId,
          ) as unknown as Lease;
          return done({
            who: a.who,
            generation: l.generation,
            expiresAt: l.expiresAt,
          });
        }
        case "retryAcquire": {
          if (!app.lastAcquire) return done({});
          const { who, requestId } = app.lastAcquire;
          const l = app.owner.acquire(
            NS,
            SUBJECT,
            holder(who),
            60_000,
            requestId,
          ) as unknown as Lease;
          return done({
            who,
            generation: l.generation,
            expiresAt: l.expiresAt,
          });
        }
        case "renew": {
          const l = app.owner.renew(
            NS,
            fenceFor(app, a.who),
            60_000,
          ) as unknown as Lease;
          return done({
            who: a.who,
            generation: l.generation,
            expiresAt: l.expiresAt,
          });
        }
        case "release":
          app.owner.release(NS, fenceFor(app, a.who));
          return done({ who: a.who });
        case "write": {
          const cur = app.owner.get(NS, "k0")?.revision ?? 0;
          const fence = fenceFor(app, a.who);
          app.owner.put(NS, "k0", { by: a.who, seq: app.seq }, actor, {
            expectRevision: cur,
            fence,
          });
          return done({ who: a.who, generation: fence.generation });
        }
        case "compact":
          app.owner.checkpoint();
          app.owner.compact(256, 0, 0);
          return done({});
        case "restore": {
          const snapshot = app.owner.export();
          const next = await freshOwner(app);
          next.restore(snapshot);
          app.owner = next;
          return done({});
        }
        case "tick":
          app.now += a.ms;
          return done({});
      }
    } catch (error) {
      const code =
        (error as { error?: { code?: string } }).error?.code ??
        String((error as Error).message ?? error);
      return { ok: false, code, before, now: app.now };
    }
  },
  observe(app) {
    return { lease: leaseNow(app), now: app.now };
  },
});

const liveFor = (l: Lease | undefined, now: number) =>
  l !== undefined && l.releasedAt === undefined && Date.parse(l.expiresAt) > now
    ? l.holder.session.id
    : undefined;

export default test<Act, undefined, { leases: typeof leases }>({
  id: "state-leases",
  maxSteps: 16,
  hosts: { leases },
  choices(): Choice<Act>[] {
    const out: Choice<Act>[] = [];
    for (const who of ["a", "b"] as const)
      out.push(
        choice<Act>({ op: "acquire", who }, 2),
        choice<Act>({ op: "renew", who }),
        choice<Act>({ op: "release", who }),
        choice<Act>({ op: "write", who }, 2),
      );
    out.push(
      choice<Act>({ op: "retryAcquire" }, 2),
      choice<Act>({ op: "compact" }),
      choice<Act>({ op: "restore" }),
      choice<Act>({ op: "tick", ms: 30_000 }),
      choice<Act>({ op: "tick", ms: 61_000 }),
    );
    return out;
  },
  act(w, a) {
    w.hosts.leases.send(a);
  },
  reply(_w, sent, raw) {
    const a = sent.action as Act;
    const r = raw as Reply;
    if (!r.ok) {
      assert(
        /^[A-Z_]+$/.test(r.code ?? ""),
        "typed-refusal",
        `${a.op}: ${r.code}`,
      );
      return;
    }
    const heldBefore = liveFor(r.before, r.now);
    if ((a.op === "acquire" || a.op === "retryAcquire") && r.who !== undefined)
      assert(
        heldBefore === undefined || heldBefore === r.who,
        "no-double-holder",
        `${a.op} granted to ${r.who} gen ${r.generation} while ${heldBefore} held gen ${r.before?.generation}`,
      );
    if (
      (a.op === "acquire" || a.op === "retryAcquire" || a.op === "renew") &&
      r.who !== undefined
    )
      assert(
        liveFor(r.after, r.now) === r.who &&
          r.after?.generation === r.generation &&
          r.after?.expiresAt === r.expiresAt,
        "grant-is-current-lease",
        `${a.op} returned gen ${r.generation} to ${r.who} but lease is ${JSON.stringify(r.after)}`,
      );
    if (a.op === "write")
      assert(
        heldBefore === a.who && r.before?.generation === r.generation,
        "fenced-write-needs-live-lease",
        `write by ${a.who} gen ${r.generation} accepted; lease was ${JSON.stringify(r.before)} at ${r.now}`,
      );
    if (a.op === "release" || a.op === "renew")
      assert(
        heldBefore === a.who,
        "held-op-needs-live-lease",
        `${a.op} by ${a.who} accepted; lease ${JSON.stringify(r.before)}`,
      );
  },
});
