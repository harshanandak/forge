import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  makeDatabase,
  makeOpener,
  type TestDatabase,
} from "../serve/support.ts";

const { ProjectStore } = (await import(
  new URL("../../dist/src/serve/project-store.js", import.meta.url).href
)) as typeof import("../../src/serve/project-store.ts");
const { Registry } = (await import(
  new URL("../../dist/src/serve/registry.js", import.meta.url).href
)) as typeof import("../../src/serve/registry.ts");
const { createServeServer } = (await import(
  new URL("../../dist/src/serve/server.js", import.meta.url).href
)) as typeof import("../../src/serve/server.ts");
const { createServeV3Host } = (await import(
  new URL("../../dist/src/assembly/serve/commands.js", import.meta.url).href
)) as typeof import("../../src/assembly/serve/commands.ts");

const PROJECTS = ["pa", "pb", "pc"] as const;
type P = (typeof PROJECTS)[number];
const PATHS: Record<P, string> = {
  pa: "/data/pa.sqlite",
  pb: "/data/pb.sqlite",
  pc: "/data/pc.sqlite",
};

type Act =
  | { op: "issue"; p: P }
  | { op: "revoke"; k: number }
  | { op: "cmd"; k: number; p: P };

interface Tok {
  project: P;
  id: string;
  token: string;
  revokeDone: boolean;
  revokeStarted: boolean;
}
interface App {
  url: string;
  admin: string;
  close: () => Promise<void>;
  toks: Tok[];
  seq: number;
}
interface Reply {
  skip?: boolean;
  status: number;
  code?: string | undefined;
  tok?: {
    project: P;
    revokedAtSend: boolean;
    revokeStartedAtSend: boolean;
    k: number;
  };
}

const post = (url: string, path: string, token: string, body: unknown) =>
  fetch(`${url}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });

const codeOf = async (r: Response) => {
  const b = (await r.json().catch(() => ({}))) as { error?: { code?: string } };
  return b.error?.code;
};

const serve = host<App, Act, Reply, { tokens: number }>({
  async open() {
    const registry = new Registry(makeDatabase());
    const admin = registry.init();
    for (const p of PROJECTS) registry.register(p, PATHS[p], 1);
    const opener = makeOpener();
    const projects = new ProjectStore(registry, "/data", opener.open, (db) =>
      (db as TestDatabase).close(),
    );
    const v3 = await createServeV3Host();
    const server = createServeServer({
      registry,
      projects,
      handler: (call) => v3.handler(call),
      tokens: v3.tokens,
      closeRegistry: () => undefined,
    });
    const { port } = await server.listen(0);
    const url = `http://127.0.0.1:${port}`;
    try {
      for (const p of PROJECTS) {
        const r = await post(url, `/p/${p}/provision`, admin, {});
        if (r.status !== 200)
          throw new Error(`provision ${p}: ${r.status} ${await codeOf(r)}`);
      }
    } catch (error) {
      await server.close();
      throw error;
    }
    return { url, admin, close: () => server.close(), toks: [], seq: 0 };
  },
  async close(app) {
    await app.close();
  },
  async act(app, a) {
    app.seq += 1;
    switch (a.op) {
      case "issue": {
        const r = await post(app.url, `/p/${a.p}/devices`, app.admin, {
          device: `d${app.seq}`,
          session: `s${app.seq}`,
          agent: "agent-1",
          harness: "test",
          ttlMs: 3_600_000,
        });
        if (r.status !== 200)
          return { status: r.status, code: await codeOf(r) };
        const v = ((await r.json()) as { value: { id: string; token: string } })
          .value;
        app.toks.push({
          project: a.p,
          id: v.id,
          token: v.token,
          revokeDone: false,
          revokeStarted: false,
        });
        return { status: 200 };
      }
      case "revoke": {
        const t = app.toks[a.k];
        if (!t) return { skip: true, status: 0 };
        t.revokeStarted = true;
        const r = await post(app.url, `/p/${t.project}/revoke`, app.admin, {
          id: t.id,
        });
        if (r.status === 200) t.revokeDone = true;
        return {
          status: r.status,
          code: r.status === 200 ? undefined : await codeOf(r),
        };
      }
      case "cmd": {
        const t = app.toks[a.k];
        if (!t) return { skip: true, status: 0 };
        const revokedAtSend = t.revokeDone;
        const revokeStartedAtSend = t.revokeStarted;
        const r = await post(app.url, `/p/${a.p}/command`, t.token, {
          requestId: `r${app.seq}`,
          op: "issue.create",
          input: { title: `t${app.seq}` },
          context: { actor: { kind: "agent", id: "agent-1" } },
        });
        return {
          status: r.status,
          code: r.status === 200 ? undefined : await codeOf(r),
          tok: {
            project: t.project,
            revokedAtSend,
            revokeStartedAtSend,
            k: a.k,
          },
        };
      }
    }
  },
  observe(app) {
    return { tokens: app.toks.length };
  },
});

export default test<Act, undefined, { serve: typeof serve }>({
  id: "serve-auth",
  maxSteps: 16,
  concurrency: 2,
  hosts: { serve },
  choices(): Choice<Act>[] {
    const out: Choice<Act>[] = [];
    for (const p of PROJECTS) out.push(choice<Act>({ op: "issue", p }, 2));
    for (const k of [0, 1, 2]) {
      out.push(choice<Act>({ op: "revoke", k }, 3));
      for (const p of PROJECTS) out.push(choice<Act>({ op: "cmd", k, p }, 2));
    }
    return out;
  },
  act(w, a) {
    w.hosts.serve.send(a);
  },
  reply(_w, sent, raw) {
    const a = sent.action;
    const r = raw as Reply;
    if (r.skip) return;
    assert(r.status < 500, "no-5xx", `${a.op}: ${r.status} ${r.code}`);
    if (a.op === "issue" || a.op === "revoke")
      assert(
        r.status === 200,
        "admin-op-succeeds",
        `${a.op}: ${r.status} ${r.code}`,
      );
    if (a.op === "cmd" && r.tok) {
      if (r.tok.project === a.p && !r.tok.revokeStartedAtSend)
        assert(
          r.status === 200,
          "live-token-accepted",
          `unrevoked token ${r.tok.k} of ${a.p} refused: ${r.status} ${r.code}`,
        );
      if (r.status === 200) {
        assert(
          r.tok.project === a.p,
          "no-cross-project-token",
          `token ${r.tok.k} of ${r.tok.project} accepted at ${a.p}`,
        );
        assert(
          !r.tok.revokedAtSend,
          "no-post-revoke-acceptance",
          `token ${r.tok.k} accepted after its revoke completed`,
        );
      } else {
        assert(
          /^AUTH_[A-Z_]+$/.test(r.code ?? ""),
          "auth-refusal",
          `cmd ${r.status} ${r.code}`,
        );
      }
    }
  },
});
