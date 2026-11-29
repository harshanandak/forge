import { createHash, randomBytes } from "node:crypto";
import {
  HOLD_ACTION_PREFIX,
  type ChatActionEvent,
  type ChatMessageRef,
  type ChatMessageEvent,
  type HoldCardView,
} from "../contract/chat.ts";
import { redactSecretText } from "../contract/errors.ts";
import { LIMITS } from "../contract/mcp.ts";
import type { HubDb, SqlValue } from "../contract/runtime.ts";
import type { CoreContext } from "./core.ts";
import { bestEffort } from "./doorbell.ts";
import { insertHold } from "./schema.ts";
import { byConversation } from "./thread.ts";

const lifetime = 86_400_000;
const hash = (token: string) =>
  createHash("sha256").update(token).digest("hex");
export const isHoldToken = (token: string) =>
  /^[A-Za-z0-9_-]{21}[AQgw]$/.test(token);
const column = (value: SqlValue | undefined) =>
  typeof value === "string" ? value : undefined;

export const approvedItem = `(i.not_your_owner = 0 OR i.sender_person_id = i.owner_person_id OR EXISTS (
  SELECT 1 FROM message_holds h WHERE h.item_id = i.item_id AND h.state IN ('approved','legacy')
))`;

const sourceRef = (ref?: Partial<ChatMessageRef>) =>
  [
    ref?.channelId ?? null,
    ref?.chatThreadId ?? null,
    ref?.chatMessageId ?? null,
  ] as const;
const snapshotFiles = (files: readonly string[]) =>
  JSON.stringify(files.map(redactSecretText));
type Row = Record<string, SqlValue>;
type State = HoldCardView["state"];
const select = `SELECT h.*,i.sender_name,i.project_id,i.conversation_id,i.target_session_id,i.delivered_to_session_id,i.held
  FROM message_holds h JOIN inbox_items i USING (item_id)`;

export function createHold(
  ctx: CoreContext,
  itemId: string,
  source?: Partial<ChatMessageEvent>,
): string {
  const id = randomBytes(16).toString("hex"),
    at = ctx.deps.now();
  const fromItem = `
    SELECT ?,item_id,1,'held',owner_person_id,'slack',?,?,?,?,sender_person_id,?,text,?,'pending',?,?
    FROM inbox_items WHERE item_id=?`;
  const stmt = ctx.deps.db.prepare(insertHold + fromItem);
  stmt.run(
    id,
    ctx.deps.config.slack.teamId ?? null,
    ...sourceRef(source),
    source?.slackUserId ?? null,
    snapshotFiles(source?.fileNames ?? []),
    at,
    at + lifetime,
    itemId,
  );
  return id;
}

export function bindHoldSource(db: HubDb, id: string, ref?: ChatMessageRef) {
  const update =
    "UPDATE message_holds SET channel_id=?,chat_thread_id=?,chat_message_id=? WHERE hold_id=?";
  db.prepare(update).run(...sourceRef(ref), id);
}

function card(row: Row, state: State): HoldCardView {
  const safe = redactSecretText(String(row.snapshot_text));
  return {
    sender: String(row.sender_name),
    channelId: column(row.channel_id) ?? "Private message",
    preview: [...safe].slice(0, 200).join(""),
    state,
  };
}

async function editCard(
  ctx: CoreContext,
  row: Row,
  state: State,
  ref?: ChatMessageRef,
) {
  if (!ref && !row.prompt_message_id) return;
  const target = ref ?? {
    channelId: String(row.prompt_channel_id),
    chatThreadId: String(row.prompt_thread_id),
    chatMessageId: String(row.prompt_message_id),
  };
  await bestEffort(ctx, async () => {
    await ctx.chat?.editHoldDm?.(target, card(row, state));
  });
}

export function approvalWorkspace(ctx: CoreContext, personId?: string) {
  const { config, people } = ctx.deps;
  if (!ctx.chat?.postHoldDm || (config.chat?.adapter ?? "slack") !== "slack")
    return;
  if (!personId || people.byPersonId(personId)?.slackUserId)
    return config.slack.teamId;
}

export async function postPendingPrompts(
  ctx: CoreContext,
  ids?: readonly string[],
) {
  const { db, people, now, log } = ctx.deps;
  const { chat } = ctx;
  const workspace = approvalWorkspace(ctx);
  if (!chat?.postHoldDm || !workspace) return;
  const pending = "h.state='held' AND h.prompt_state IN ('pending','failed')";
  const list = db.prepare(
    "SELECT h.hold_id FROM message_holds h WHERE " + pending,
  );
  const candidates = ids ?? list.all().map(({ hold_id }) => String(hold_id));
  const find = db.prepare(
    select + " WHERE h.hold_id=? AND h.expires_at>? AND " + pending,
  );
  const mint = db.prepare(
    "UPDATE message_holds SET token_hash=?,workspace_id=?,prompt_state='posting' WHERE hold_id=?",
  );
  const finish = db.prepare(`UPDATE message_holds
    SET prompt_state=?,prompt_channel_id=?,prompt_thread_id=?,prompt_message_id=?
    WHERE hold_id=? AND token_hash=? AND state='held'`);
  for (const id of candidates) {
    const row = find.get(id, now());
    if (!row || (row.workspace_id !== null && row.workspace_id !== workspace))
      continue;
    const user = people.byPersonId(String(row.owner_person_id))?.slackUserId;
    if (!user) continue;
    const token = randomBytes(16).toString("base64url"),
      digest = hash(token);
    mint.run(digest, workspace, id);
    const ref = await chat
      .postHoldDm(user, card(row, { kind: "held", token }))
      .catch(() => {
        log.warn("chat_notice_failed");
        return undefined;
      });
    const state = ref ? "posted" : "failed";
    const done = finish.run(state, ...sourceRef(ref), id, digest);
    if (ref && !done.changes) {
      const status = db.prepare(
        "SELECT state FROM message_holds WHERE hold_id=?",
      );
      const result = status.get(id);
      if (result?.state === "withdrawn" || result?.state === "superseded")
        await editCard(ctx, row, { kind: result.state }, ref);
    }
  }
}

export async function decideHold(ctx: CoreContext, event: ChatActionEvent) {
  const { db, people, config, log, now } = ctx.deps;
  const action = event.actionId.slice(HOLD_ACTION_PREFIX.length);
  const decision =
    action === "approve"
      ? "approved"
      : action === "deny"
        ? "denied"
        : undefined;
  const owner = people.bySlackUserId(event.slackUserId);
  const workspace = event.workspaceId;
  const at = now(),
    digest = isHoldToken(event.value) ? hash(event.value) : null;
  if (owner && decision && workspace && workspace === config.slack.teamId) {
    const settled = ctx.store.tx(() => {
      const match = db.prepare(
        select +
          ` WHERE h.token_hash=? AND h.state='held' AND h.owner_person_id=? AND h.workspace_id=?
        AND h.prompt_channel_id=? AND h.prompt_thread_id=? AND h.prompt_message_id=?`,
      );
      const ref = sourceRef(event.message);
      const row = match.get(digest, owner.personId, workspace, ...ref);
      if (!row) return;
      const kind = Number(row.expires_at) <= at ? "expired" : decision;
      if (
        kind === "approved" &&
        row.chat_thread_id !== null &&
        row.chat_message_id === null
      )
        return;
      const update =
        db.prepare(`UPDATE message_holds SET state=?,decided_by_person_id=?,decided_by_chat_user_id=?,decided_at=?
        WHERE hold_id=? AND state='held' AND version=? AND token_hash=?`);
      const actor = [owner.personId, event.slackUserId, at] as const;
      const holdId = String(row.hold_id),
        version = Number(row.version);
      if (!update.run(kind, ...actor, holdId, version, digest).changes) return;
      const targetId = column(
        row.delivered_to_session_id ?? row.target_session_id,
      );
      const target = targetId && ctx.store.sessions.session(targetId);
      const session =
        target &&
        (target.projectId === undefined ||
          target.projectId === row.project_id) &&
        (at - target.lastSeenAt <= LIMITS.liveSessionMs ||
          ctx.waiters.isParked(target.sessionId, (id) =>
            ctx.store.credentials.isTokenCurrent(id),
          ))
          ? targetId
          : undefined;
      let itemId = String(row.item_id);
      if (kind === "approved") {
        const text = String(row.snapshot_text);
        if (row.delivered_to_session_id !== null) {
          const revision = ctx.store.newId("item");
          const copy = db.prepare(`INSERT INTO inbox_items
            (item_id,dedupe_key,owner_person_id,target_session_id,for_subagent_session_id,conversation_id,project_id,
             kind,sender_kind,sender_person_id,sender_session_id,sender_name,not_your_owner,held,text,chat_message_id,received_at)
            SELECT ?,?,owner_person_id,?,for_subagent_session_id,conversation_id,project_id,kind,sender_kind,
              sender_person_id,sender_session_id,sender_name,not_your_owner,held,?,chat_message_id,?
            FROM inbox_items WHERE item_id=?`);
          copy.run(revision, revision, session ?? null, text, at, itemId);
          db.prepare("UPDATE message_holds SET item_id=? WHERE hold_id=?").run(
            revision,
            holdId,
          );
          itemId = revision;
        } else {
          const release = db.prepare(
            "UPDATE inbox_items SET text=?,target_session_id=? WHERE item_id=?",
          );
          release.run(text, session ?? null, itemId);
        }
      }
      return { row, session, kind, itemId } as const;
    });
    if (settled) {
      const { row, kind, session, itemId } = settled;
      const projectId = column(row.project_id);
      if (kind === "approved" && projectId && row.held === 0) {
        const conversation = byConversation(db, String(row.conversation_id));
        await ctx.notify({
          person: owner,
          projectId,
          items: [itemId],
          answers: [],
          ...(session && { session }),
          ...(conversation && { conversation }),
        });
      }
      const by = redactSecretText(owner.displayName);
      await editCard(ctx, row, { kind, by });
      if (kind !== "expired") return {};
    }
  }
  const findHold = db.prepare(
    "SELECT hold_id FROM message_holds WHERE token_hash=?",
  );
  const hold = findHold.get(digest);
  log.warn("message_hold_refused", {
    userId: event.slackUserId,
    holdId: String(hold?.hold_id ?? ""),
    reason: "binding_or_state",
  });
  return { ephemeralText: "This message approval is no longer available." };
}

export function changeHolds(
  ctx: CoreContext,
  ref: ChatMessageRef,
  change?: { text: string; files: readonly string[] },
) {
  const { db, config, now } = ctx.deps,
    at = now();
  const latest = db.prepare(`WITH versions AS (
    SELECT h.*,row_number() OVER (PARTITION BY h.owner_person_id ORDER BY h.version DESC) AS rank
    FROM message_holds h WHERE h.adapter='slack' AND (h.workspace_id IS NULL OR h.workspace_id=?)
      AND h.channel_id=? AND h.chat_thread_id=? AND h.chat_message_id=?
  )
  SELECT h.*,i.sender_name FROM versions h JOIN inbox_items i ON i.item_id=h.item_id
  WHERE h.rank=1 AND h.state IN ('held','approved','legacy')`);
  const rows = latest.all(config.slack.teamId ?? null, ...sourceRef(ref));
  const effects: (() => Promise<void>)[] = [];
  const files = snapshotFiles(change?.files ?? []);
  const revise = db.prepare(
    insertHold +
      `
    SELECT ?,item_id,version+1,'held',owner_person_id,adapter,workspace_id,channel_id,chat_thread_id,chat_message_id,
      sender_person_id,sender_chat_user_id,?,?,'pending',?,? FROM message_holds WHERE hold_id=?`,
  );
  for (const row of rows) {
    if (row.state === "held" && Number(row.expires_at) <= at && change)
      continue;
    const id = String(row.hold_id);
    if (row.state === "held") {
      const kind = change ? "superseded" : "withdrawn";
      db.prepare("UPDATE message_holds SET state=? WHERE hold_id=?").run(
        kind,
        id,
      );
      effects.push(() => editCard(ctx, row, { kind }));
    }
    if (change) {
      const next = randomBytes(16).toString("hex");
      revise.run(next, change.text, files, at, at + lifetime, id);
      effects.push(() => postPendingPrompts(ctx, [next]));
    }
  }
  return effects;
}
