import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV3Host } from "../../cloud/src/serve-bridge.ts";
import { createCloudHttp } from "../../src/adapters/http/index.ts";
import { cloudCommandPolicy } from "../../src/assembly/cloud-state-client.ts";
import { drainCommands } from "../../src/assembly/command-drain.ts";
import { openCommandOutbox } from "../../src/assembly/command-outbox.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { fromFailure } from "../../src/serve/errors.ts";
import { makeDatabase } from "../serve/support.ts";

const seal = "A".repeat(43);
const origin = "https://home.example";
const project = "proj";
const key = { origin, project, identity: "local" };
const opts = { numRuns: 40, ...(process.env.CI ? { seed: 3409 } : {}) };
type Op = "create" | "comment" | "note";
type Fault = "ok" | "dropAfter" | "dropBefore";
type Step = { kind: string; op?: Op; slot?: 0 | 1; fault?: Fault };

const opArb = fc.constantFrom<Op>("create", "comment", "note");
const faultArb = fc.constantFrom<Fault>("ok", "dropAfter", "dropBefore");
const addArb = fc.record({
  kind: fc.constant("add"),
  op: opArb,
  slot: fc.constantFrom<0 | 1>(0, 1),
});
const sendArb = fc.record({ kind: fc.constant("send"), fault: faultArb });
const basicArb = fc.oneof(
  { arbitrary: addArb, weight: 4 },
  { arbitrary: sendArb, weight: 4 },
  { arbitrary: fc.constant({ kind: "restart" }), weight: 1 },
);
const orderArb = fc.oneof(
  { arbitrary: addArb, weight: 4 },
  { arbitrary: sendArb, weight: 4 },
  { arbitrary: fc.constant({ kind: "switch" }), weight: 1 },
  { arbitrary: fc.constant({ kind: "restart" }), weight: 1 },
);
const scopeArb = fc.oneof(
  { arbitrary: addArb, weight: 4 },
  { arbitrary: sendArb, weight: 4 },
  { arbitrary: fc.constant({ kind: "switch" }), weight: 1 },
  { arbitrary: fc.constant({ kind: "rotate" }), weight: 1 },
  { arbitrary: fc.constant({ kind: "restart" }), weight: 1 },
);
const renewArb = fc.oneof(
  addArb,
  sendArb,
  fc
    .constantFrom("lose", "recover", "revoke", "restart")
    .map((kind) => ({ kind })),
);
const arr = <T>(arb: fc.Arbitrary<T>) =>
  fc.array(arb, { minLength: 3, maxLength: 20 });

async function exercise(
  steps: Step[],
  mode: "basic" | "order" | "scope" | "renew",
) {
  const root = mkdtempSync(join(tmpdir(), "forge-outbox-prop-"));
  let box = await openCommandOutbox(root);
  const db = makeDatabase();
  const host = createV3Host();
  let time = Date.now();
  const issue = (device: string, session: string) =>
    host.tokens.issue(db, seal, { device, session, ttlMs: 3_600_000 }, time);
  const tokens = [
    await issue("laptop", "s1"),
    await issue(mode === "scope" ? "laptop" : "tablet", "s2"),
  ] as const;
  let slot: 0 | 1 = 0;
  let fault: Fault = "ok";
  let auth: "live" | "pending" | "revoked" = "live";
  let seedId: string | undefined;
  let seq = 0;
  const applied = new Map<string, number>();
  const order: Array<{ s: string; i: number }> = [];
  const posts: Array<{
    owner: string;
    presented: string;
    epoch: string;
    serverEpoch: string;
    applied: boolean;
  }> = [];
  const items: Array<{
    ref: `Q${number}`;
    id: string;
    s: string;
    t: string;
    i: number;
  }> = [];
  const byId = new Map<string, (typeof items)[number]>();
  const http = createCloudHttp({
    origin,
    project,
    commandPolicy: cloudCommandPolicy,
    fetch: async (_, init) => {
      const write = init.method === "POST";
      const tok = tokens[slot];
      if (write && fault === "dropBefore") throw new Error("lost before");
      if (auth !== "live")
        return Response.json(
          { ok: false, error: { code: "AUTH_INVALID" } },
          { status: 401 },
        );
      const before = host.sync.info(db, seal)!;
      const body = init.body ?? "";
      const parsed = write
        ? (JSON.parse(body) as {
            requestId: string;
            input?: { title?: string; body?: string; text?: string };
            guard?: { epoch?: string };
          })
        : undefined;
      const editId =
        parsed?.input?.title ?? parsed?.input?.body ?? parsed?.input?.text;
      const m = parsed
        ? (byId.get(parsed.requestId) ??
          (editId ? byId.get(editId) : undefined))
        : undefined;
      const post = parsed
        ? {
            owner: m?.t ?? "",
            presented: tok.tokenId,
            epoch: parsed.guard?.epoch ?? "",
            serverEpoch: before.epoch,
            applied: false,
          }
        : undefined;
      if (post) posts.push(post);
      try {
        const res = await host.handler({
          db,
          seal,
          now: time,
          project,
          route: write ? "command" : "capabilities",
          method: write ? "POST" : "GET",
          body,
          state: false,
          search: "",
          presented: tok.token,
          auth: {
            kind: "device",
            tokenId: tok.tokenId,
            device: tok.device,
            session: tok.session,
            expiresAt: tok.expiresAt,
          },
        });
        if (parsed && post) {
          const ok = host.sync.info(db, seal)!.head > before.head;
          post.applied = ok;
          if (ok) {
            const keyId = m?.id ?? parsed.requestId;
            applied.set(keyId, (applied.get(keyId) ?? 0) + 1);
            if (m) order.push({ s: m.s, i: m.i });
          }
          if (fault === "dropAfter") throw new Error("lost after");
        }
        return Response.json(res.body, { status: res.status });
      } catch (e) {
        if (!(e instanceof ForgeFailure)) throw e;
        const r = fromFailure(e);
        return Response.json(r.body, { status: r.status });
      }
    },
  });
  const add = (op: Op, who: 0 | 1) => {
    const tok = tokens[who];
    const id = "r-" + ++seq;
    const input =
      op === "comment"
        ? { id: seedId ?? "work-1", body: id }
        : op === "note"
          ? { kind: "note", text: id, tags: [], links: [] }
          : { title: id };
    const ref = box.enqueue(
      {
        origin,
        project,
        epoch: host.sync.info(db, seal)!.epoch,
        tokenId: tok.tokenId,
        savedAt: time,
        actor: { kind: "agent", id: "a" },
        session: { id: tok.session!, device: tok.device },
        requestId: id,
        op:
          op === "comment"
            ? "issue.comment"
            : op === "note"
              ? "memory.add"
              : "issue.create",
        input,
      },
      () => true,
    );
    const m = { ref, id, s: tok.session!, t: tok.tokenId, i: items.length };
    items.push(m);
    byId.set(id, m);
    return ref;
  };
  const drain = () => {
    const tok = tokens[slot];
    return drainCommands({
      box,
      key,
      http,
      now: () => time,
      ...(mode === "order" ? { saved: () => true } : {}),
      credentials: {
        lookup: () => ({
          id: tok.tokenId,
          device: tok.device,
          token: tok.token,
        }),
        ...(mode === "renew"
          ? { renewalMayRecover: () => Promise.resolve(auth === "pending") }
          : {}),
      },
      validate: () => true,
    });
  };
  try {
    const seedRef = add("create", 0);
    await drain();
    const seeded = box.get(seedRef);
    if (seeded?.state === "sent") seedId = seeded.permanentId;
    items.length = order.length = posts.length = 0;
    applied.clear();
    byId.clear();
    let revoked = false;
    for (const s of steps) {
      time += 1000;
      if (s.kind === "add")
        add(s.op!, mode === "basic" || mode === "renew" ? 0 : s.slot!);
      else if (s.kind === "restart") {
        await box.close();
        box = await openCommandOutbox(root);
      } else if (s.kind === "switch")
        slot = mode === "order" ? (slot === 0 ? 1 : 0) : 1;
      else if (s.kind === "rotate") host.sync.rotateEpoch(db);
      else if (s.kind === "lose" && !revoked) auth = "pending";
      else if (s.kind === "recover" && !revoked) auth = "live";
      else if (s.kind === "revoke") {
        revoked = true;
        auth = "revoked";
      } else if (s.kind === "send") {
        fault = s.fault!;
        await drain();
      }
    }
    if (mode === "basic" || mode === "renew")
      for (const m of items) {
        const n = applied.get(m.id) ?? 0;
        const e = box.get(m.ref);
        expect(n).toBeLessThanOrEqual(1);
        expect(e).toBeDefined();
        expect(["waiting", "attempting", "blocked", "sent"]).toContain(
          e!.state,
        );
        if (e!.state === "sent") expect(n).toBe(1);
        if (mode === "renew" && !revoked && e!.state === "blocked")
          expect(e!.reason).not.toBe(
            "Sign-in ended, check before sending again",
          );
      }
    if (mode === "order") {
      const last = new Map<string, number>();
      for (const o of order) {
        expect(o.i).toBeGreaterThan(last.get(o.s) ?? -1);
        last.set(o.s, o.i);
      }
    }
    if (mode === "scope")
      for (const p of posts) {
        if (p.owner) expect(p.presented).toBe(p.owner);
        expect(p.epoch).toBe(p.serverEpoch);
      }
  } finally {
    await box.close();
    await host.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("at most once and never silently lost", async () => {
  await fc.assert(
    fc.asyncProperty(arr(basicArb), (s) => exercise(s, "basic")),
    opts,
  );
}, 10_000);
test("edits send in acceptance order per session", async () => {
  await fc.assert(
    fc.asyncProperty(arr(orderArb), (s) => exercise(s, "order")),
    opts,
  );
}, 10_000);
test("second sign-in or changed epoch never sends first edits", async () => {
  await fc.assert(
    fc.asyncProperty(arr(scopeArb), (s) => exercise(s, "scope")),
    opts,
  );
}, 10_000);
test("lost renewal answer keeps edits waiting or held", async () => {
  await fc.assert(
    fc.asyncProperty(arr(renewArb), (s) => exercise(s, "renew")),
    opts,
  );
}, 10_000);
