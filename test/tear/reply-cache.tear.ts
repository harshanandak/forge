import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assert,
  choice,
  host,
  knownBug,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { selectCloud } from "../../src/assembly/cloud-authority.ts";
import {
  credentialStore,
  openCloudFiles,
} from "../../src/assembly/cloud-profile.ts";
import { openReplyCache } from "../../src/adapters/store-sqlite/reply-cache.ts";
import {
  createCloudReplyRefresher,
  type CloudReplyRefresher,
} from "../../src/assembly/cloud-refresher.ts";
import { cloudReplyCacheSecurity } from "../../src/assembly/cloud-replica.ts";
import type { ReplyCache } from "../../src/ports/reply-cache.ts";
import type { InvocationRequest } from "../../src/generated/types.ts";

const ORIGIN = "https://forge.example.test";
const IDENTITY = "11111111-1111-4111-8111-111111111111";
const PROJECT = "proj";
const START = Date.UTC(2026, 10, 11);
const KEY = { origin: ORIGIN, identity: IDENTITY, project: PROJECT };
const SHOW_INPUT = { id: "forge-1" };

type Act =
  | { op: "read" }
  | { op: "deliver"; which: "oldest" | "newest" }
  | { op: "remoteWrite" }
  | { op: "localWrite" }
  | { op: "hint" }
  | { op: "tick"; ms: number };

interface Served {
  rev: number;
  cached: boolean;
  localAtStart: number;
  startedAt: number;
}
type Reply =
  | { kind: "served"; served: Served }
  | { kind: "pending" }
  | { kind: "none" }
  | { kind: "wrote"; rev: number; startedAt: number }
  | { kind: "refreshed"; rev: number; startedAt: number };

interface Pending {
  rev: number;
  startedAt: number;
  release: () => void;
  done: Promise<Served>;
  fetched: () => void;
}

interface App {
  dir: string;
  now: number;
  rev: number;
  local: number;
  seq: number;
  pending: Pending[];
  deps: Parameters<typeof selectCloud>[0];
  cache: ReplyCache;
  refresher: CloudReplyRefresher;
}

const item = (rev: number) => ({
  id: "forge-1",
  title: `rev ${rev}`,
  status: "open",
  labels: [],
  dependsOn: [],
  createdAt: new Date(START - 1000).toISOString(),
  updatedAt: new Date(START).toISOString(),
  revision: rev,
});

const envelope = (op: string, result: unknown) =>
  new Response(
    JSON.stringify({ ok: true, op, status: "OK", result, warnings: [] }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );

const runtime = {
  deadline: () => ({ remaining: () => 5000 }),
  preflight: (
    value: InvocationRequest,
    accepted?: (valid: InvocationRequest) => void,
  ) => {
    accepted?.(value);
    return {
      request: value,
      context: { variant: "project" },
      config: {},
      block: {
        manifest: { id: "forge/work" },
        shipped: true,
        validate: () => true,
      },
      operation: {
        declaredOp: value.op,
        declaration: {
          output: "schemas/TrackerItem.json",
          effects: value.op === "issue.update" ? ["issue:write"] : [],
        },
      },
    };
  },
};

function call(app: App, op: string, input: object) {
  app.seq += 1;
  const request: InvocationRequest = {
    schemaVersion: "forge.invocation/1",
    requestId: `req-${app.seq}`,
    op,
    input,
    caller: "agent",
    context: {},
  };
  return selectCloud(
    app.deps,
    runtime as never,
    request,
    undefined,
    undefined,
    { cacheReplies: true },
  );
}

const revOf = (envelope: unknown) =>
  (envelope as { result: { revision: number } }).result.revision;
const cachedOf = (envelope: unknown) =>
  ((envelope as { warnings: { code: string }[] }).warnings ?? []).some(
    (w) => w.code === "CLOUD_REPLY_CACHED",
  );

const replies = host<
  App,
  Act,
  Reply,
  { now: number; rev: number; pending: number }
>({
  async open() {
    const dir = mkdtempSync(join(tmpdir(), "tear-reply-cache-"));
    try {
      const root = join(dir, "project");
      const home = join(dir, "home");
      mkdirSync(join(root, ".forge"), { recursive: true });
      mkdirSync(home);
      writeFileSync(
        join(root, ".forge", "project.json"),
        `${JSON.stringify({ schema: 1, id: IDENTITY })}\n`,
      );
      writeFileSync(
        join(root, ".forge", "cloud.json"),
        `${JSON.stringify({ schema: 1, identity: IDENTITY, origin: ORIGIN, project: PROJECT })}\n`,
      );
      await credentialStore(openCloudFiles(home)).save({
        origin: ORIGIN,
        identity: IDENTITY,
        project: PROJECT,
        localDevice: "dev-1",
        id: "aaaaaaaaaaaaaaaa",
        token: `fct_${"a".repeat(16)}.${"O".repeat(43)}`,
        device: "dev-1",
        expiresAt: new Date(START + 30 * 86_400_000).toISOString(),
      });
      const app = {
        dir,
        now: START,
        rev: 1,
        local: 0,
        seq: 0,
        pending: [],
      } as unknown as App;
      const fetch = (_url: string, init: { body?: string }) => {
        const body = JSON.parse(init.body ?? "{}") as { op: string };
        if (body.op === "issue.update") {
          app.rev += 1;
          return Promise.resolve(envelope(body.op, item(app.rev)));
        }
        const rev = app.rev;
        return new Promise<Response>((resolve) => {
          const entry = app.pending.at(-1)!;
          entry.rev = rev;
          entry.release = () => resolve(envelope(body.op, item(rev)));
          entry.fetched();
        });
      };
      app.deps = {
        root,
        deviceRoot: join(dir, "device"),
        scope: () => {},
        env: { HOME: home, FORGE_DEVICE_ID: "dev-1" },
        cloud: { fetch: fetch as never, now: () => app.now },
        refresher: false,
      } as never;
      app.cache = (await openReplyCache(home, KEY, cloudReplyCacheSecurity()))!;
      app.refresher = createCloudReplyRefresher({
        cache: app.cache,
        fetch: () => Promise.resolve(item(app.rev)),
        now: () => app.now,
        wait: async () => {},
      });
      return app;
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  },
  async act(app, a) {
    switch (a.op) {
      case "read": {
        let fetched = () => {};
        const sawFetch = new Promise<"wait">(
          (r) => (fetched = () => r("wait")),
        );
        const startedAt = app.now;
        const entry: Pending = {
          rev: -1,
          startedAt,
          release: () => {},
          done: undefined as unknown as Promise<Served>,
          fetched,
        };
        app.pending.push(entry);
        const localAtStart = app.local;
        const result = call(app, "issue.show", SHOW_INPUT);
        const raced = await Promise.race([
          result.then(() => "done" as const),
          sawFetch,
        ]);
        if (raced === "done") {
          app.pending.splice(app.pending.indexOf(entry), 1);
          const env = await result;
          const cached = cachedOf(env);
          const row = cached
            ? app.cache.read("issue.show", JSON.stringify(SHOW_INPUT), app.now)
            : undefined;
          return {
            kind: "served",
            served: {
              rev: revOf(env),
              cached,
              localAtStart,
              startedAt: cached ? (row?.fetchedAt ?? -1) : startedAt,
            },
          };
        }
        entry.done = result.then((env) => ({
          rev: revOf(env),
          cached: cachedOf(env),
          localAtStart,
          startedAt,
        }));
        return { kind: "pending" };
      }
      case "deliver": {
        const ready = app.pending.filter((p) => p.rev !== -1);
        if (ready.length === 0) return { kind: "none" };
        const entry = a.which === "oldest" ? ready[0]! : ready.at(-1)!;
        app.pending.splice(app.pending.indexOf(entry), 1);
        entry.release();
        return { kind: "served", served: await entry.done };
      }
      case "remoteWrite":
        app.rev += 1;
        return { kind: "wrote", rev: app.rev, startedAt: app.now };
      case "localWrite": {
        const startedAt = app.now;
        const env = await call(app, "issue.update", {
          id: "forge-1",
          expectRevision: app.rev,
          title: "x",
        });
        app.local = Math.max(app.local, revOf(env));
        return { kind: "wrote", rev: revOf(env), startedAt };
      }
      case "hint": {
        const rev = app.rev;
        const startedAt = app.now;
        await app.refresher.refreshNow([
          { op: "issue.show", input: JSON.stringify(SHOW_INPUT) },
        ]);
        return { kind: "refreshed", rev, startedAt };
      }
      case "tick":
        app.now += a.ms;
        return { kind: "none" };
    }
  },
  observe(app) {
    return { now: app.now, rev: app.rev, pending: app.pending.length };
  },
  async close(app) {
    for (const p of app.pending) p.release();
    await Promise.allSettled(app.pending.map((p) => p.done));
    app.cache.close();
    rmSync(app.dir, { recursive: true, force: true });
  },
});

interface State {
  floor: number;
  floorStartedAt: number;
  local: number;
}

const raiseFloor = (state: State, rev: number, startedAt: number): void => {
  if (rev > state.floor) {
    state.floor = rev;
    state.floorStartedAt = startedAt;
  } else if (rev === state.floor) {
    state.floorStartedAt = Math.max(state.floorStartedAt, startedAt);
  }
};

export default test<Act, State, { replies: typeof replies }>({
  id: "reply-cache",
  maxSteps: 12,
  hosts: { replies },
  allowPending: true,
  state: () => ({ floor: 0, floorStartedAt: -1, local: 0 }),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "read" }, 3),
      choice<Act>({ op: "deliver", which: "oldest" }, 2),
      choice<Act>({ op: "deliver", which: "newest" }),
      choice<Act>({ op: "remoteWrite" }),
      choice<Act>({ op: "localWrite" }),
      choice<Act>({ op: "hint" }),
      choice<Act>({ op: "tick", ms: 500 }),
    ];
  },
  act(w, a) {
    w.hosts.replies.send(a);
  },
  reply(w, sent, raw) {
    const r = raw as Reply;
    if (r.kind === "wrote" && sent.action.op === "localWrite") {
      w.state.local = Math.max(w.state.local, r.rev);
      raiseFloor(w.state, r.rev, r.startedAt);
    }
    if (r.kind === "refreshed") raiseFloor(w.state, r.rev, r.startedAt);
    if (r.kind === "served")
      assert(
        r.served.rev >= r.served.localAtStart,
        "read-your-writes",
        `read started after a local write returned rev ${r.served.localAtStart} but served rev ${r.served.rev}`,
      );
    if (r.kind === "served" && !r.served.cached)
      raiseFloor(w.state, r.served.rev, r.served.startedAt);
    if (r.kind === "served" && r.served.cached) {
      assert(
        r.served.rev >= w.state.local,
        "cached-read-your-writes",
        `cache served rev ${r.served.rev} after a local write returned rev ${w.state.local}`,
      );
      if (r.served.rev < w.state.floor) {
        assert(
          r.served.startedAt === w.state.floorStartedAt,
          "cached-older-than-newer-store",
          `cache served rev ${r.served.rev} started at ${r.served.startedAt} after rev ${w.state.floor} started at ${w.state.floorStartedAt}`,
        );
        knownBug("cached-older-than-newer-store", { issue: "forge-2660" });
      }
    }
  },
});
