import { timingSafeEqual } from "node:crypto";
import { Database } from "bun:sqlite";
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { Project } from "../../cloud/src/project.ts";
import type { DurableState } from "../../cloud/src/store.ts";
import { storageOf } from "../../cloud/conformance/storage.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

type Who = "a" | "b";
type Act =
  | { op: "create"; deps: number[] }
  | { op: "claim"; n: number; who: Who }
  | { op: "release"; n: number; who: Who; gen: number }
  | { op: "close"; n: number; who: Who; gen: number }
  | { op: "tick"; ms: number };

interface Lease {
  holder: { session: { id: string; device?: string } };
  generation: number;
  expiresAt: string;
}
interface Item {
  id: string;
  status: string;
  dependsOn: string[];
  lease?: Lease;
  revision: number;
}
interface Snap {
  now: number;
  items: Item[];
  ready: string[];
  blocked: string[];
}
interface Reply {
  status: number;
  body: {
    ok: boolean;
    result?: Record<string, unknown>;
    error?: { code: string };
  };
}

interface App {
  project: Project;
  seq: number;
  now: () => number;
  advance: (ms: number) => Promise<void>;
}

const SEAL = "Zm9yZ2UtdGVhci1tb2RlbC1zZWFsLWtleS0zMi1ieXRlcyE";
const FAR = Date.parse("2099-01-01T00:00:00Z");
const actor = { kind: "agent", id: "model" };

async function send(
  app: App,
  route: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const res = await app.project.fetch(
    new Request(`https://fixture.example/p/a/${route}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as Reply["body"] };
}

function command(
  app: App,
  who: Who,
  op: string,
  input: unknown,
  context: Record<string, unknown> = {},
) {
  app.seq += 1;
  return send(
    app,
    "test-v3/command",
    { op, requestId: `r${app.seq}`, input, context: { actor, ...context } },
    { "X-Forge-Owner": who, "X-Forge-Owner-Expires": String(FAR) },
  );
}

const issues = host<App, Act, Reply, Snap>({
  clock: "virtual",
  async open(ctx) {
    const db = new Database(":memory:");
    const { storage } = storageOf(db);
    storage.getAlarm = () => Promise.resolve(null);
    storage.setAlarm = () => Promise.resolve();
    const context = {
      storage,
      testV3: true,
      id: { toString: () => "a".repeat(64) },
    } as unknown as DurableState;
    const env = {
      FORGE_CLOUD_PROJECT: "a",
      FORGE_CLOUD_ID_PREFIX: "forge",
      V3_SEAL_KEY: SEAL,
      FORGE_V3_PROJECTS: "a",
      PROJECTS: { idFromName: () => "a".repeat(64) },
    };
    const app: App = {
      project: new Project(context, env),
      seq: 0,
      now: () => ctx.clock!.nowMs(),
      advance: (ms) => ctx.clock!.advanceMs(ms),
    };
    const provisioned = await send(app, "test-v3", {});
    if (provisioned.status !== 200)
      throw new Error(`provision failed ${JSON.stringify(provisioned)}`);
    return app;
  },
  async act(app, a) {
    switch (a.op) {
      case "create":
        return command(app, "a", "issue.create", {
          title: `t${app.seq}`,
          ...(a.deps.length
            ? { dependsOn: a.deps.map((d) => `forge-${d}`) }
            : {}),
        });
      case "claim":
        return command(
          app,
          a.who,
          "issue.claim",
          { id: `forge-${a.n}`, ttlSeconds: 60 },
          {
            session: { id: a.who },
          },
        );
      case "release":
        return command(
          app,
          a.who,
          "issue.release",
          { id: `forge-${a.n}` },
          {
            session: { id: a.who },
            leaseGeneration: a.gen,
          },
        );
      case "close":
        return command(
          app,
          a.who,
          "issue.close",
          { id: `forge-${a.n}`, withoutReceipt: "model" },
          {
            session: { id: a.who },
            leaseGeneration: a.gen,
          },
        );
      case "tick":
        await app.advance(a.ms);
        return { status: 200, body: { ok: true } };
    }
  },
  async observe(app) {
    const read = async (op: string) => {
      const r = await command(app, "a", op, {});
      if (r.status !== 200)
        throw new Error(`${op} failed ${JSON.stringify(r.body)}`);
      return (r.body.result as { items: Item[] }).items;
    };
    const items = await read("issue.list");
    const ready = (await read("issue.ready")).map((i) => i.id);
    const blocked = (await read("issue.blocked")).map((i) => i.id);
    return { now: app.now(), items, ready, blocked };
  },
});

interface State {
  live: Record<string, { who: Who; gen: number; until: number }>;
  tickStep: number;
}

const issueCount = (w: { snapshots: { issues: Snap } }) =>
  w.snapshots.issues?.items.length ?? 0;

export default test<Act, State, { issues: typeof issues }>({
  id: "v3-issues",
  maxSteps: 14,
  concurrency: 2,
  hosts: { issues },
  state: () => ({ live: {}, tickStep: -1 }),
  choices(w): Choice<Act>[] {
    const count = issueCount(w);
    const out: Choice<Act>[] = [choice<Act>({ op: "create", deps: [] }, 2)];
    out.push(choice<Act>({ op: "tick", ms: 61_000 }));
    for (let n = 1; n <= count; n++) {
      const lease = w.snapshots.issues.items.find(
        (i) => i.id === `forge-${n}`,
      )?.lease;
      for (const who of ["a", "b"] as const) {
        out.push(choice<Act>({ op: "claim", n, who }, 2));
        out.push(
          choice<Act>({ op: "release", n, who, gen: lease?.generation ?? 1 }),
        );
        out.push(
          choice<Act>({ op: "close", n, who, gen: lease?.generation ?? 1 }),
        );
      }
    }
    return out;
  },
  act(w, a) {
    if (a.op === "tick") w.state.tickStep = w.step;
    w.hosts.issues.send(a);
  },
  reply(w, sent, raw) {
    const a = sent.action as Act;
    const reply = raw as Reply;
    if (a.op === "claim" && reply.status === 200) {
      const r = reply.body.result as {
        id: string;
        generation: number;
        expiresAt: string;
      };
      const prior = w.state.live[r.id];
      if (prior && prior.who !== a.who && w.state.tickStep !== w.step)
        assert(
          prior.until <= w.snapshots.issues.now,
          "no-double-holder",
          `${r.id} granted to ${a.who} while ${prior.who} held gen ${prior.gen} until ${prior.until}`,
        );
      if (prior && prior.who !== a.who)
        assert(
          prior.gen !== r.generation,
          "claim-generation-unique",
          `${r.id} gen ${r.generation} granted to ${a.who} and ${prior.who}`,
        );
      w.state.live[r.id] = {
        who: a.who,
        gen: r.generation,
        until: Date.parse(r.expiresAt),
      };
    }
    if ((a.op === "release" || a.op === "close") && reply.status === 200)
      delete w.state.live[`forge-${a.n}`];
    assert(
      reply.status < 500,
      "no-5xx",
      `${a.op} -> ${reply.status} ${JSON.stringify(reply.body)}`,
    );
  },
  check(w) {
    const s = w.snapshots.issues;
    const byId = new Map(s.items.map((i) => [i.id, i]));
    const liveLease = (i: Item) =>
      i.lease !== undefined && Date.parse(i.lease.expiresAt) > s.now;
    for (const id of s.ready) {
      const i = byId.get(id)!;
      expect(i?.status, "ready-is-open").toEqual("open");
      assert(
        i.dependsOn.every((d) => byId.get(d)?.status === "closed"),
        "ready-deps-closed",
        id,
      );
      assert(!liveLease(i), "ready-not-held", id);
    }
    for (const id of s.blocked) {
      const i = byId.get(id)!;
      expect(i?.status, "blocked-is-open").toEqual("open");
      assert(
        i.dependsOn.some((d) => byId.get(d)?.status !== "closed"),
        "blocked-has-open-dep",
        id,
      );
      assert(!s.ready.includes(id), "ready-blocked-disjoint", id);
    }
    for (const i of s.items)
      if (
        i.status === "open" &&
        !liveLease(i) &&
        i.dependsOn.every((d) => byId.get(d)?.status === "closed")
      )
        assert(s.ready.includes(i.id), "unheld-open-unblocked-is-ready", i.id);
  },
});
