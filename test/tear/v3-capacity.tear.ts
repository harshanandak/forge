import { choice, host, knownBug, test, type Choice } from "@anomaly/tear/mbt";
import {
  type App,
  type Reply,
  type Who,
  command,
  listItems,
  openApp,
} from "./v3-harness.ts";

const LIVE_LEASE_CAP = 16;

type Act =
  | { op: "create" }
  | { op: "claim"; n: number; who: Who }
  | { op: "release"; n: number; who: Who; gen: number }
  | { op: "tick"; ms: number };

interface Lease {
  holder: { session: { id: string } };
  generation: number;
  expiresAt: string;
}
interface Item {
  id: string;
  status: string;
  lease?: Lease;
}
interface Snap {
  now: number;
  items: Item[];
}

const live = (s: Snap, i: Item) =>
  i.lease !== undefined && Date.parse(i.lease.expiresAt) > s.now;

const capacity = host<App, Act, Reply, Snap>({
  clock: "virtual",
  open: openApp,
  async act(app, a) {
    const ctx = (who: Who, gen?: number) => ({
      session: { id: who },
      ...(gen === undefined ? {} : { leaseGeneration: gen }),
    });
    switch (a.op) {
      case "create":
        return command(app, "a", "issue.create", { title: `t${app.seq}` });
      case "claim":
        return command(
          app,
          a.who,
          "issue.claim",
          { id: `forge-${a.n}`, ttlSeconds: 60 },
          ctx(a.who),
        );
      case "release":
        return command(
          app,
          a.who,
          "issue.release",
          { id: `forge-${a.n}` },
          ctx(a.who, a.gen),
        );
      case "tick":
        await app.advance(a.ms);
        return { status: 200, body: { ok: true } };
    }
  },
  async observe(app) {
    return {
      now: app.now(),
      items: (await listItems(app)) as unknown as Item[],
    };
  },
});

export default test<Act, { upTo: number }, { capacity: typeof capacity }>({
  id: "v3-capacity",
  maxSteps: 60,
  concurrency: 2,
  hosts: { capacity },
  state: () => ({ upTo: 0 }),
  choices(w): Choice<Act>[] {
    const s = w.snapshots.capacity;
    const out: Choice<Act>[] = [
      choice<Act>({ op: "create" }, 3),
      choice<Act>({ op: "tick", ms: 61_000 }),
    ];
    const fresh = s.items.find(
      (i) => Number(i.id.split("-")[1]) === w.state.upTo + 1,
    );
    if (fresh) {
      const n = w.state.upTo + 1;
      out.push(
        choice<Act>({ op: "claim", n, who: "a" }, 3),
        choice<Act>({ op: "claim", n, who: "b" }, 2),
      );
    }
    for (const i of s.items.filter((x) => live(s, x)))
      out.push(
        choice<Act>(
          {
            op: "release",
            n: Number(i.id.split("-")[1]),
            who: i.lease!.holder.session.id as Who,
            gen: i.lease!.generation,
          },
          2,
        ),
      );
    return out;
  },
  act(w, a) {
    w.hosts.capacity.send(a);
  },
  reply(w, sent, raw) {
    const a = sent.action as Act;
    const r = raw as Reply;
    if (a.op === "claim" && r.status === 200)
      w.state.upTo = Math.max(w.state.upTo, a.n);
    if (a.op !== "claim" || r.body.error?.code !== "STORAGE_LIMIT_EXCEEDED")
      return;
    const s = w.snapshots.capacity;
    const liveCount = s.items.filter((i) => live(s, i)).length;
    if (liveCount < LIVE_LEASE_CAP - 1)
      knownBug("claim-refused-under-live-cap", { issue: "forge-2696" });
  },
});
