import { newKey } from "../cloud/v3-project.fixture.ts";
import { timingSafeEqual } from "node:crypto";
import { Database } from "bun:sqlite";
import type { HostCtx } from "@anomaly/tear/mbt";
import { Project } from "../../cloud/src/project.ts";
import type { DurableState } from "../../cloud/src/store.ts";
import { storageOf } from "../../cloud/conformance/storage.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

export type Who = "a" | "b";
export interface Reply {
  status: number;
  body: {
    ok: boolean;
    result?: Record<string, unknown>;
    error?: { code: string; message?: string };
  };
}
export interface Sent {
  route: string;
  body: unknown;
  headers: Record<string, string>;
}
export interface App {
  project: Project;
  restart: () => void;
  db: Database;
  seq: number;
  now: () => number;
  advance: (ms: number) => Promise<void>;
  last: Record<string, Sent>;
  lastReply: Record<string, Reply>;
}

const SEAL = newKey();
export const FAR = Date.parse("2099-01-01T00:00:00Z");
export const actor = { kind: "agent", id: "model" };

export async function send(app: App, sent: Sent): Promise<Reply> {
  const res = await app.project.fetch(
    new Request(`https://fixture.example/p/a/${sent.route}`, {
      method: "POST",
      headers: sent.headers,
      body: JSON.stringify(sent.body),
    }),
  );
  const text = await res.text();
  let body: Reply["body"];
  try {
    body = JSON.parse(text) as Reply["body"];
  } catch {
    body = {
      ok: false,
      error: { code: "NON_JSON", message: text.slice(0, 200) },
    };
  }
  return { status: res.status, body };
}

export async function command(
  app: App,
  who: Who,
  op: string,
  input: unknown,
  context: Record<string, unknown> = {},
  remember = true,
): Promise<Reply> {
  app.seq += 1;
  const sent: Sent = {
    route: "test-v3/command",
    body: {
      op,
      requestId: `r${app.seq}`,
      input,
      context: { actor, ...context },
    },
    headers: { "X-Forge-Owner": who, "X-Forge-Owner-Expires": String(FAR) },
  };
  const reply = await send(app, sent);
  if (remember) {
    app.last[op] = sent;
    app.lastReply[op] = reply;
  }
  return reply;
}

export async function openApp(ctx: HostCtx): Promise<App> {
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
    restart: () => {
      app.project = new Project(context, env);
    },
    db,
    seq: 0,
    now: () => ctx.clock!.nowMs(),
    advance: (ms) => ctx.clock!.advanceMs(ms),
    last: {},
    lastReply: {},
  };
  const provisioned = await send(app, {
    route: "test-v3",
    body: {},
    headers: {},
  });
  if (provisioned.status !== 200)
    throw new Error(`provision failed ${JSON.stringify(provisioned)}`);
  return app;
}

export async function listItems(app: App, op = "issue.list") {
  const r = await command(app, "a", op, {}, {}, false);
  if (r.status !== 200)
    throw new Error(`${op} failed ${JSON.stringify(r.body)}`);
  return (r.body.result as { items: Record<string, unknown>[] }).items;
}
