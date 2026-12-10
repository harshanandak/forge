import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import {
  type App,
  type Reply,
  type Who,
  command,
  listItems,
  openApp,
  send,
} from "./v3-harness.ts";

type Op =
  | "issue.create"
  | "issue.claim"
  | "issue.renew"
  | "issue.release"
  | "issue.update"
  | "issue.close";
type Act =
  | { op: "create" }
  | { op: "claim"; n: number; who: Who }
  | { op: "renew"; n: number; who: Who; gen: number }
  | { op: "release"; n: number; who: Who; gen: number }
  | { op: "update"; n: number; who: Who; gen: number; rev: number }
  | { op: "close"; n: number; who: Who; gen: number }
  | { op: "tick"; ms: number }
  | { op: "retry"; of: Op }
  | { op: "restart" };

interface Lease {
  holder: { session: { id: string; device?: string } };
  generation: number;
  expiresAt: string;
}
interface Item {
  id: string;
  status: string;
  revision: number;
  title: string;
  lease?: Lease;
}
interface Snap {
  now: number;
  items: Item[];
}
type Out = Reply & {
  first?: Reply;
  before?: string;
  after?: string;
  who?: string | undefined;
};

const canon = (v: unknown) => JSON.stringify(v);

async function run(app: App, a: Act): Promise<Out> {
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
    case "renew":
      return command(
        app,
        a.who,
        "issue.renew",
        { id: `forge-${a.n}`, ttlSeconds: 60 },
        ctx(a.who, a.gen),
      );
    case "release":
      return command(
        app,
        a.who,
        "issue.release",
        { id: `forge-${a.n}` },
        ctx(a.who, a.gen),
      );
    case "update":
      return command(
        app,
        a.who,
        "issue.update",
        { id: `forge-${a.n}`, expectRevision: a.rev, title: `u${app.seq}` },
        ctx(a.who, a.gen),
      );
    case "close":
      return command(
        app,
        a.who,
        "issue.close",
        { id: `forge-${a.n}`, withoutReceipt: "model" },
        ctx(a.who, a.gen),
      );
    case "tick":
      await app.advance(a.ms);
      return { status: 200, body: { ok: true } };
    case "retry": {
      const sent = app.last[a.of];
      const first = app.lastReply[a.of];
      if (!sent || !first) return { status: 204, body: { ok: true } };
      return {
        ...(await send(app, sent)),
        first,
        who: sent.headers["X-Forge-Owner"],
      };
    }
    case "restart": {
      const before = canon(await listItems(app));
      app.restart();
      const after = canon(await listItems(app));
      return { status: 200, body: { ok: true }, before, after };
    }
  }
}

const issues = host<App, Act, Out, Snap>({
  clock: "virtual",
  open: openApp,
  act: run,
  async round(app, actions) {
    const now = actions.filter((a) => a.op !== "restart");
    const later = actions.filter((a) => a.op === "restart");
    const first = await Promise.all(now.map((a) => run(app, a)));
    const rest: Out[] = [];
    for (const a of later) rest.push(await run(app, a));
    const replies: Out[] = [];
    let i = 0;
    let j = 0;
    for (const a of actions)
      replies.push(a.op === "restart" ? rest[j++]! : first[i++]!);
    return replies;
  },
  async observe(app) {
    return {
      now: app.now(),
      items: (await listItems(app)) as unknown as Item[],
    };
  },
});

interface Grant {
  step: number;
  id: string;
  gen: number;
  expiresAt: string;
  who: string;
}
interface State {
  created: string[];
  live: Record<string, { who: Who; gen: number; until: number }>;
  ops: Record<number, string[]>;
  grants: Grant[];
}

const OPS: Op[] = [
  "issue.create",
  "issue.claim",
  "issue.renew",
  "issue.release",
  "issue.update",
  "issue.close",
];

export default test<Act, State, { issues: typeof issues }>({
  id: "v3-retry",
  maxSteps: 14,
  concurrency: 2,
  hosts: { issues },
  state: () => ({ created: [], live: {}, ops: {}, grants: [] }),
  choices(w): Choice<Act>[] {
    const items = w.snapshots.issues?.items ?? [];
    const out: Choice<Act>[] = [
      choice<Act>({ op: "create" }, 2),
      choice<Act>({ op: "tick", ms: 61_000 }),
      choice<Act>({ op: "restart" }),
    ];
    for (const of of OPS) out.push(choice<Act>({ op: "retry", of }));
    items.forEach((it, k) => {
      const n = k + 1;
      const gen = it.lease?.generation ?? 1;
      for (const who of ["a", "b"] as const) {
        out.push(choice<Act>({ op: "claim", n, who }, 2));
        out.push(choice<Act>({ op: "renew", n, who, gen }));
        out.push(choice<Act>({ op: "release", n, who, gen }));
        out.push(choice<Act>({ op: "update", n, who, gen, rev: it.revision }));
        out.push(choice<Act>({ op: "close", n, who, gen }));
      }
    });
    return out;
  },
  act(w, a) {
    (w.state.ops[w.step] ??= []).push(
      a.op === "retry" ? `retry:${a.of}` : a.op,
    );
    w.hosts.issues.send(a);
  },
  reply(w, sent, raw) {
    const a = sent.action as Act;
    const r = raw as Out;
    assert(r.status < 500, "no-5xx", `${a.op} -> ${r.status} ${canon(r.body)}`);
    if (a.op === "restart")
      expect(r.after, "restart-durable").toEqual(r.before);
    if (
      (a.op === "create" || (a.op === "retry" && a.of === "issue.create")) &&
      r.status === 200
    ) {
      const id = (r.body.result as { id: string }).id;
      if (!w.state.created.includes(id)) w.state.created.push(id);
    }
    if (
      a.op === "retry" &&
      r.first &&
      r.first.status === 200 &&
      r.status === 200
    )
      expect(canon(r.body.result), "retry-same-success").toEqual(
        canon(r.first.body.result),
      );
    if (
      a.op === "retry" &&
      (a.of === "issue.claim" || a.of === "issue.renew") &&
      r.status === 200
    ) {
      const g = r.body.result as {
        id: string;
        generation: number;
        expiresAt: string;
      };
      w.state.grants.push({
        step: w.step,
        id: g.id,
        gen: g.generation,
        expiresAt: g.expiresAt,
        who: r.who!,
      });
    }
    const ops = w.state.ops[w.step] ?? [];
    const quiet = !ops.includes("tick");
    if (a.op === "claim" && r.status === 200) {
      const g = r.body.result as {
        id: string;
        generation: number;
        expiresAt: string;
      };
      const prior = w.state.live[g.id];
      if (prior && prior.who !== a.who && quiet)
        assert(
          prior.until <= w.snapshots.issues.now,
          "no-double-holder",
          `${g.id} to ${a.who} while ${prior.who} gen ${prior.gen}`,
        );
      w.state.live[g.id] = {
        who: a.who,
        gen: g.generation,
        until: Date.parse(g.expiresAt),
      };
    }
    if ((a.op === "release" || a.op === "close") && r.status === 200)
      delete w.state.live[`forge-${a.n}`];
  },
  check(w) {
    const s = w.snapshots.issues;
    expect(s.items.length, "no-duplicate-create").toEqual(
      w.state.created.length,
    );
    for (const it of s.items)
      assert(it.revision >= 1, "revision-positive", it.id);
    if ((w.state.ops[w.step] ?? []).length === 1)
      for (const g of w.state.grants.filter((x) => x.step === w.step)) {
        const lease = s.items.find((i) => i.id === g.id)?.lease;
        assert(
          lease !== undefined &&
            lease.generation === g.gen &&
            lease.expiresAt === g.expiresAt &&
            lease.holder.session.id === g.who &&
            Date.parse(lease.expiresAt) > s.now,
          "replayed-grant-is-live",
          `${g.id} replay gave gen ${g.gen} to ${g.who}; lease now ${canon(lease)}`,
        );
      }
  },
});
