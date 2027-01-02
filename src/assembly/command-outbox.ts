import { pendingMarker, sendable } from "./command-wake.ts";
import { resolve } from "node:path";
import { pathExists } from "../adapters/store-sqlite/file-ops.ts";
import { openDeviceRecordStore } from "../adapters/store-sqlite/index.ts";
import { deviceStoreSecurity } from "./state.ts";
import type { Actor, Session } from "../generated/types.ts";
import type { SqlRow } from "../ports/store.ts";
import { checkCapacity, openOutbox } from "./outbox-store.ts";

import { screen } from "./stream-outbox.ts";

type Destination = { origin: string; project: string };
type Ref = `Q${number}`;
type Command = Destination & {
  op: "issue.comment" | "issue.create" | "memory.add";
  input: unknown;
  requestId: string;
  actor: Actor;
  session: Session & { device: string };
  tokenId: string;
  epoch: string;
  savedAt: number;
};
type Attempt = { firstSendAt: number; replayDeadline: number };
type Status =
  | { state: "waiting" }
  | ({ state: "attempting" } & Attempt)
  | { state: "blocked"; reason: string; maybeSent?: boolean }
  | { state: "sent"; permanentId: string };
type Entry = Command & Status & { ref: Ref; notified?: number };
type Validator = (op: Command["op"], input: unknown) => boolean;

function encode(command: Command, validate: Validator) {
  const { op, input, actor, session } = command;
  const { origin, project, requestId, tokenId, epoch, savedAt } = command;
  let text: string;
  try {
    if (
      !["issue.comment", "issue.create", "memory.add"].includes(op) ||
      ![
        origin,
        project,
        requestId,
        actor.id,
        session.id,
        session.device,
        tokenId,
        epoch,
      ].every((x) => typeof x === "string" && x.length) ||
      !Number.isSafeInteger(savedAt) ||
      !input ||
      typeof input !== "object" ||
      Array.isArray(input)
    )
      throw new Error();
    const identity = { origin, project, requestId, tokenId, epoch, savedAt };
    const { id, device, agent, harness } = session;
    text = JSON.stringify(
      {
        ...identity,
        op,
        input,
        actor: { id: actor.id, kind: actor.kind },
        session: { id, device, agent, harness },
      },
      (key: string, value: unknown) =>
        typeof value === "number" ? screen(key, value) : value,
    );
  } catch {
    throw new Error("Invalid offline command");
  }
  checkCapacity(undefined, text);
  const stored = JSON.parse(text, screen) as Command;
  try {
    if (!validate(op, stored.input)) throw new Error();
  } catch {
    throw new Error("Invalid offline command");
  }
  screen("", text);
  return text;
}

function decode(row: SqlRow): Entry {
  return {
    ...(JSON.parse(String(row.payload)) as Command),
    ...(JSON.parse(String(row.status)) as Status),
    ref: `Q${Number(row.id)}`,
  };
}

export async function inspectCommands(
  root: string,
  cursor?: { last?: number },
  home?: Destination,
): Promise<Entry[]> {
  const path = resolve(root, "command-outbox.sqlite");
  if (!pathExists(path)) {
    if (pathExists(path + "-wal") || pathExists(path + "-journal"))
      throw new Error("Command outbox unavailable");
    return [];
  }
  const opened = await openDeviceRecordStore(
    path,
    true,
    () => deviceStoreSecurity(true),
    true,
  );
  if (!opened?.ok) throw new Error("Command outbox unavailable");
  try {
    const db = opened.handle.value;
    if (Number(db.get("PRAGMA user_version")?.user_version) !== 1)
      throw new Error("Unsupported command outbox schema");
    if (home)
      return db
        .all(
          "SELECT * FROM commands WHERE origin=? AND project=? AND (json_extract(status,'$.notified') IS NULL OR json_extract(status,'$.state')='blocked') ORDER BY id",
          [home.origin, home.project],
        )
        .map(decode);
    const rows = db.all(
      "SELECT commands.*, seq FROM (SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='commands'),0) AS seq) LEFT JOIN commands ON 1 ORDER BY id",
    );
    if (cursor) cursor.last = Number(rows[0]?.seq);
    return rows.filter((row) => row.id !== null).map(decode);
  } finally {
    await opened.handle.close();
  }
}

class Refusal extends Error {}
function local<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof Refusal) throw error;
  }
  throw new Error("Command outbox unavailable");
}

export interface CommandOutbox {
  close(): Promise<void>;
  lock(): Promise<{ release(): void }>;
  enqueue(command: Command, validate: Validator): Ref;
  get(ref: Ref): Entry | undefined;
  list(destination: Destination): Entry[];
  count(destination: Destination): number;
  attempt(ref: Ref, firstSendAt: number, replayDeadline: number): void;
  sent(ref: Ref, id: string): void;
  block(ref: Ref, reason: string, maybeSent?: boolean): void;
  notify(ref: Ref, state: Status["state"]): boolean;
  acknowledge(ref: Ref): void;
  discard(ref: Ref): void;
}
export async function openCommandOutbox(root: string): Promise<CommandOutbox> {
  const { handle, lock } = await openOutbox(root, "command");
  const db = handle.value;
  try {
    local(() =>
      db.transaction(() => {
        const version = Number(db.get("PRAGMA user_version")?.user_version);
        if (version === 1) return;
        if (version !== 0)
          throw new Refusal("Unsupported command outbox schema");
        db.exec(
          "CREATE TABLE commands(id INTEGER PRIMARY KEY AUTOINCREMENT,origin TEXT,project TEXT,payload TEXT,status TEXT); PRAGMA user_version=1",
        );
      }),
    );
  } catch (error) {
    await handle.close();
    throw error;
  }
  const match = " WHERE origin=? AND project=?";
  function change(ref: Ref, allowed: string[], status?: Status) {
    const id = Number(ref.slice(1));
    if (ref !== `Q${id}`) throw new Refusal("Invalid command reference");
    const condition =
      " WHERE id=? AND json_extract(status,'$.state') IN (" +
      allowed.map(() => "?").join(",") +
      ")";
    const params = [id, ...allowed];
    const target = status?.state === "attempting" ? undefined : box.get(ref);
    local(() =>
      db.transaction(() => {
        const result = status
          ? db.run("UPDATE commands SET status=?" + condition, [
              JSON.stringify(status),
              ...params,
            ])
          : db.run("DELETE FROM commands" + condition, params);
        if (!result.changes)
          throw new Refusal("Command missing or in the wrong state");
      }),
    );
    if (target && !box.list(target).some(sendable))
      pendingMarker(root, target).clear();
  }
  function detail(value: string) {
    if (typeof value !== "string" || !value || value.length > 1024)
      throw new Refusal("Invalid command status");
    screen("", value);
    return value;
  }
  const box: CommandOutbox = {
    close: () => handle.close(),
    lock,
    enqueue(command: Command, validate: Validator): Ref {
      const text = encode(command, validate);
      return local(() =>
        db.transaction(() => {
          const usage = db.get(
            "SELECT count(*) AS n,total(length(CAST(payload AS BLOB))) AS bytes FROM commands",
          );
          try {
            checkCapacity(usage, text);
          } catch {
            throw new Refusal("Command outbox full");
          }
          const { lastInsertRowid } = db.run(
            "INSERT INTO commands(origin,project,payload,status) VALUES(?,?,?,?)",
            [
              command.origin,
              command.project,
              text,
              JSON.stringify({ state: "waiting" }),
            ],
          );
          pendingMarker(root, command).mark();
          return `Q${lastInsertRowid}` as Ref;
        }),
      );
    },
    get(ref: Ref) {
      return local(() => {
        const row = db.get("SELECT * FROM commands WHERE id=?", [
          Number(ref.slice(1)),
        ]);
        return row && ref === `Q${Number(row.id)}` ? decode(row) : undefined;
      });
    },
    list({ origin, project }) {
      const sql = "SELECT * FROM commands" + match + " ORDER BY id";
      return local(() => db.all(sql, [origin, project]).map(decode));
    },
    count({ origin, project }) {
      const sql = "SELECT count(*) AS n FROM commands" + match;
      return local(() => Number(db.get(sql, [origin, project])?.n));
    },
    attempt(ref: Ref, firstSendAt: number, replayDeadline: number) {
      if (
        !Number.isSafeInteger(firstSendAt) ||
        !Number.isSafeInteger(replayDeadline) ||
        firstSendAt >= replayDeadline
      )
        throw new Refusal("Invalid replay window");
      change(ref, ["waiting"], {
        state: "attempting",
        firstSendAt,
        replayDeadline,
      });
    },
    sent: (ref: Ref, id: string) =>
      change(ref, ["attempting"], { state: "sent", permanentId: detail(id) }),
    block: (ref: Ref, reason: string, maybeSent = false) =>
      change(ref, ["waiting", "attempting"], {
        state: "blocked",
        reason: detail(reason),
        ...(maybeSent ? { maybeSent } : {}),
      }),
    notify: (ref, state) =>
      local(
        () =>
          !!db.run(
            "UPDATE commands SET status=json_set(status,'$.notified',1) WHERE id=? AND json_extract(status,'$.state')=? AND json_extract(status,'$.notified') IS NULL",
            [Number(ref.slice(1)), state],
          ).changes,
      ),
    acknowledge: (ref: Ref) => change(ref, ["sent"]),
    discard: (ref: Ref) =>
      change(ref, ["waiting", "attempting", "blocked", "sent"]),
  };
  return box;
}
