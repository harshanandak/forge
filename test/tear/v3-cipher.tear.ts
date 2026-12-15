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
import type { DurableState, DurableStorage } from "../../cloud/src/store.ts";
import { storageOf } from "../../cloud/conformance/storage.ts";
import { V3_DEK } from "../../cloud/src/v3-dek.ts";
import { COMMITS } from "../../cloud/src/v3-store.ts";
import {
  type App,
  type Reply,
  command,
  listItems,
  send,
} from "./v3-harness.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const SEAL = "Zm9yZ2UtdGVhci1tb2RlbC1zZWFsLWtleS0zMi1ieXRlcyE";
const KEK = Buffer.alloc(32, 9).toString("base64url");

type Act =
  | { op: "create" }
  | { op: "enable" }
  | { op: "restart" }
  | { op: "hold" }
  | { op: "release" }
  | { op: "checkpoint" }
  | { op: "export" };

interface Item {
  id: string;
  title: string;
}

interface Snap {
  items: Item[];
  dekActive: number;
  heldRow: boolean | null;
  plaintextTitles: string[];
  firstSealedSequence: number | null;
  activationSeen: boolean;
  unseenCommits: number[];
}

type Out = Reply & {
  title?: string | undefined;
  before?: string | undefined;
  after?: string | undefined;
  held?: boolean | undefined;
  pin?: string | undefined;
  head?: number | undefined;
  plaintextSequence?: number | undefined;
  plaintextAfterActivation?: boolean | undefined;
  activationBoundary?: number | undefined;
};

interface CommitWrite {
  sequence: number;
  plaintext: boolean;
  dekActive: boolean;
  text: string | undefined;
}

interface CipherApp extends App {
  env: Record<string, unknown>;
  activationBoundary: number | null;
  maxCommitSequenceSeen: number;
  commitWrites: CommitWrite[];
  activationSeen: () => boolean;
}

async function openCipherApp(ctx: {
  clock?: { nowMs: () => number; advanceMs: (ms: number) => Promise<void> };
}): Promise<CipherApp> {
  const db = new Database(":memory:");
  const base = storageOf(db);
  let dekActive = false;
  const commitWrites: CommitWrite[] = [];
  const sql = base.storage.sql;
  const storage: DurableStorage = {
    ...base.storage,
    sql: {
      exec(statement, ...bindings) {
        if (statement.startsWith(`INSERT OR IGNORE INTO ${V3_DEK} `))
          dekActive = true;
        if (statement === `INSERT INTO ${COMMITS} VALUES (?, ?, ?)`) {
          const body = bindings[1];
          commitWrites.push({
            sequence: Number(bindings[0]),
            plaintext: typeof body === "string",
            dekActive,
            text: typeof body === "string" ? body : undefined,
          });
        }
        return sql.exec(statement, ...bindings);
      },
    },
  };
  storage.getAlarm = () => Promise.resolve(null);
  storage.setAlarm = () => Promise.resolve();
  const context = {
    storage,
    testV3: true,
    id: { toString: () => "a".repeat(64) },
  } as unknown as DurableState;
  const env: Record<string, unknown> = {
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    V3_SEAL_KEY: SEAL,
    FORGE_V3_PROJECTS: "a",
    PROJECTS: { idFromName: () => "a".repeat(64) },
  };
  const app: CipherApp = {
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
    env,
    activationBoundary: null,
    maxCommitSequenceSeen: 0,
    commitWrites,
    activationSeen: () => dekActive,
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

const picked = (items: Record<string, unknown>[]): Item[] =>
  items.map((i) => ({ id: String(i.id), title: String(i.title) }));

const canonItems = async (app: App) =>
  JSON.stringify(picked(await listItems(app)));

async function checkpointAll(app: App): Promise<Reply> {
  let reply: Reply = { status: 200, body: { ok: true } };
  for (let i = 0; i < 8; i++) {
    reply = await send(app, {
      route: "test-v3/checkpoint",
      body: {},
      headers: {},
    });
    if (reply.status !== 200) return reply;
    const value = (reply.body as unknown as { value?: { more?: boolean } })
      .value;
    if (!value?.more) return reply;
  }
  return reply;
}

const hasCommitsTable = (app: App): boolean =>
  app.db
    .query<{ n: number }, [string]>(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?",
    )
    .get("cloud_v3_commits")?.n === 1;

const maxCommitSequenceSeen = (app: CipherApp): number => {
  if (hasCommitsTable(app)) {
    const row = app.db
      .query<{ sequence: number | null }, []>(
        "SELECT MAX(sequence) AS sequence FROM cloud_v3_commits",
      )
      .get();
    if (row?.sequence !== null && row?.sequence !== undefined)
      app.maxCommitSequenceSeen = Math.max(
        app.maxCommitSequenceSeen,
        row.sequence,
      );
  }
  return app.maxCommitSequenceSeen;
};

const plaintextWriteOf = (
  app: CipherApp,
  title: string,
): CommitWrite | undefined =>
  [...app.commitWrites]
    .reverse()
    .find((write) => write.plaintext && write.text?.includes(title) === true);

async function run(app: CipherApp, a: Act): Promise<Out> {
  switch (a.op) {
    case "create": {
      const title = `canary-${app.seq}-marker`;
      const reply = await command(app, "a", "issue.create", { title });
      const plaintext =
        reply.status === 200 ? plaintextWriteOf(app, title) : undefined;
      return {
        ...reply,
        title,
        plaintextSequence: plaintext?.sequence,
        plaintextAfterActivation: plaintext?.dekActive,
      };
    }
    case "enable": {
      const before = await canonItems(app);
      app.env.CLOUD_KEK_CURRENT = KEK;
      app.restart();
      await app.project.alarm();
      if (app.activationBoundary === null)
        app.activationBoundary = maxCommitSequenceSeen(app);
      const after = await canonItems(app);
      return {
        status: 200,
        body: { ok: true },
        before,
        after,
        activationBoundary: app.activationBoundary,
      };
    }
    case "restart": {
      const before = await canonItems(app);
      app.restart();
      const after = await canonItems(app);
      return { status: 200, body: { ok: true }, before, after };
    }
    case "hold":
    case "release": {
      const reply = await send(app, {
        route: "hold",
        body: { action: a.op },
        headers: {},
      });
      const held = (reply.body as unknown as { value?: { held?: boolean } })
        .value?.held;
      return { ...reply, held };
    }
    case "checkpoint":
      return checkpointAll(app);
    case "export": {
      const checked = await checkpointAll(app);
      if (checked.status !== 200) return checked;
      const reply = await send(app, {
        route: "export",
        body: {},
        headers: {},
      });
      const value = (
        reply.body as unknown as {
          value?: { pin?: string; manifest?: { head?: number } };
        }
      ).value;
      return {
        ...reply,
        pin: value?.pin,
        head: value?.manifest?.head,
      };
    }
  }
}

const cipher = host<CipherApp, Act, Out, Snap>({
  clock: "virtual",
  open: openCipherApp,
  act: run,
  async round(app, actions) {
    const isLater = (a: Act) => a.op === "restart" || a.op === "checkpoint";
    const now = actions.filter((a) => !isLater(a));
    const later = actions.filter(isLater);
    const first = await Promise.all(now.map((a) => run(app, a)));
    const rest: Out[] = [];
    for (const a of later) rest.push(await run(app, a));
    const replies: Out[] = [];
    let i = 0;
    let j = 0;
    for (const a of actions)
      replies.push(isLater(a) ? rest[j++]! : first[i++]!);
    return replies;
  },
  async observe(app) {
    const items = picked(await listItems(app));
    const hasTable = (name: string) =>
      app.db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?",
        )
        .get(name)?.n === 1;
    let dekActive = 0;
    if (hasTable("cloud_v3_dek")) {
      const row = app.db
        .query<{ n: number }, []>(
          "SELECT COUNT(*) AS n FROM cloud_v3_dek WHERE retired_at IS NULL",
        )
        .get();
      dekActive = row?.n ?? 0;
    }
    let heldRow: boolean | null = null;
    if (hasTable("cloud_v3_hold")) {
      const row = app.db
        .query<{ held: number }, []>(
          "SELECT held FROM cloud_v3_hold WHERE id=1",
        )
        .get();
      heldRow = row?.held === 1;
    }
    const bodies: string[] = [];
    const seen = new Set(app.commitWrites.map((write) => write.sequence));
    const unseenCommits: number[] = [];
    const firstSealedSequence =
      app.commitWrites.find((write) => !write.plaintext)?.sequence ?? null;
    if (hasTable("cloud_v3_commits")) {
      for (const row of app.db
        .query<{ sequence: number; body: string | Uint8Array | null }, []>(
          "SELECT sequence, body FROM cloud_v3_commits ORDER BY sequence",
        )
        .all()) {
        app.maxCommitSequenceSeen = Math.max(
          app.maxCommitSequenceSeen,
          row.sequence,
        );
        if (!seen.has(row.sequence)) unseenCommits.push(row.sequence);
        if (typeof row.body === "string") bodies.push(row.body);
        else if (row.body instanceof Uint8Array)
          bodies.push(Buffer.from(row.body).toString("latin1"));
      }
    }
    return {
      items,
      dekActive,
      heldRow,
      plaintextTitles: items
        .filter((i) => bodies.some((b) => b.includes(i.title)))
        .map((i) => i.title),
      firstSealedSequence,
      activationSeen: app.activationSeen(),
      unseenCommits,
    };
  },
});

interface State {
  created: Item[];
  plaintextCommits: {
    title: string;
    sequence: number;
    afterActivation: boolean;
  }[];
  activationBoundary: number | null;
  cipherActive: boolean;
  held: boolean;
  lastExport?: { pin?: string | undefined; head?: number | undefined };
  dirtySinceExport: boolean;
  stepSeen: number;
  stepOps: string[];
}

export default test<Act, State, { cipher: typeof cipher }>({
  id: "v3-cipher",
  maxSteps: 12,
  concurrency: 2,
  hosts: { cipher },
  state: () => ({
    created: [],
    plaintextCommits: [],
    activationBoundary: null,
    cipherActive: false,
    held: false,
    dirtySinceExport: false,
    stepSeen: -1,
    stepOps: [],
  }),
  choices(w): Choice<Act>[] {
    const out: Choice<Act>[] = [
      choice<Act>({ op: "create" }, 3),
      choice<Act>({ op: "restart" }),
      choice<Act>({ op: "hold" }),
      choice<Act>({ op: "release" }),
      choice<Act>({ op: "checkpoint" }),
      choice<Act>({ op: "export" }),
    ];
    if (!w.state.cipherActive) out.push(choice<Act>({ op: "enable" }, 2));
    return out;
  },
  act(w, a) {
    if (w.state.stepSeen !== w.step) {
      w.state.stepSeen = w.step;
      w.state.stepOps = [];
    }
    w.state.stepOps.push(a.op);
    w.hosts.cipher.send(a);
  },
  reply(w, sent, raw) {
    const a = sent.action;
    const r = raw as Out;
    const peerCheckpoint =
      w.state.stepOps.filter((op) => op === "checkpoint" || op === "export")
        .length >= 2;
    assert(
      r.status < 500 ||
        (peerCheckpoint &&
          r.body.error?.code === "UNAVAILABLE" &&
          r.body.error?.message?.includes("checkpoint cannot be verified")),
      "no-5xx",
      `${a.op} -> ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`,
    );
    if (a.op === "create" && r.status === 200) {
      const heldFlippedThisStep =
        w.state.stepOps.includes("hold") || w.state.stepOps.includes("release");
      assert(
        !w.state.held || heldFlippedThisStep,
        "no-write-acked-while-held",
        `create acked while held: ${r.title}`,
      );
      const id = (r.body.result as { id: string }).id;
      w.state.created.push({ id, title: r.title! });
      if (r.plaintextSequence !== undefined)
        w.state.plaintextCommits.push({
          title: r.title!,
          sequence: r.plaintextSequence,
          afterActivation: r.plaintextAfterActivation === true,
        });
      w.state.dirtySinceExport = true;
    }
    if (a.op === "enable" && r.status === 200) {
      if (!w.state.stepOps.includes("create"))
        expect(r.after, "enable-preserves-items").toEqual(r.before);
      w.state.activationBoundary = r.activationBoundary ?? null;
      w.state.cipherActive = true;
      w.state.dirtySinceExport = true;
    }
    if (a.op === "restart")
      expect(r.after, "restart-preserves-items").toEqual(r.before);
    if (a.op === "hold" && r.status === 200) {
      expect(r.held, "hold-ack-held").toEqual(true);
      w.state.held = true;
    }
    if (a.op === "release" && r.status === 200) {
      expect(r.held, "release-ack-released").toEqual(false);
      w.state.held = false;
    }
    if (a.op === "export" && r.status === 200) {
      assert(
        r.pin !== undefined,
        "export-has-pin",
        "export acked without a pin",
      );
      const previous = w.state.lastExport;
      if (
        previous?.pin !== undefined &&
        !w.state.dirtySinceExport &&
        !w.state.stepOps.includes("create") &&
        !w.state.stepOps.includes("enable")
      ) {
        expect(r.pin, "export-stable-pin").toEqual(previous.pin);
        expect(r.head, "export-stable-head").toEqual(previous.head);
      }
      w.state.lastExport = { pin: r.pin, head: r.head };
      w.state.dirtySinceExport = false;
    }
  },
  check(w) {
    const s = w.snapshots.cipher;
    const byId = new Map(s.items.map((i) => [i.id, i.title]));
    expect(s.items.length, "acked-count-reads-back").toEqual(
      w.state.created.length,
    );
    for (const c of w.state.created)
      expect(byId.get(c.id), "acked-write-reads-back").toEqual(c.title);
    assert(s.dekActive <= 1, "one-active-data-key", `dekActive=${s.dekActive}`);
    if (w.state.cipherActive)
      expect(s.dekActive, "cipher-active-has-data-key").toEqual(1);
    expect(s.unseenCommits, "every-commit-write-observed").toEqual([]);
    if (s.dekActive > 0)
      expect(s.activationSeen, "key-activation-observed").toEqual(true);
    for (const committed of w.state.plaintextCommits) {
      const committedAfterFirstSealedCommit =
        s.firstSealedSequence !== null &&
        committed.sequence > s.firstSealedSequence;
      assert(
        !committed.afterActivation && !committedAfterFirstSealedCommit,
        "no-plaintext-commit-after-cipher",
        `${committed.title} sequence=${committed.sequence} afterActivation=${committed.afterActivation} activationBoundary=${w.state.activationBoundary} firstSealedSequence=${s.firstSealedSequence}`,
      );
    }
    expect(s.heldRow ?? false, "hold-row-matches-acks").toEqual(w.state.held);
  },
});
