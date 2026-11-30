import { hasSecretPattern } from "../contract/errors.ts";
import { LIMITS } from "../contract/mcp.ts";
import type { DoorbellConfig } from "../contract/runtime.ts";
import type { T3Change, T3Fault, T3Reader } from "../contract/t3.ts";
import { unresolvedAgentPost } from "./agent-posts.ts";
import type { CoreContext } from "./core.ts";
import { createHostReply } from "./reply.ts";
import { createReplyIntents, newReplyIntentId } from "./reply-intents.ts";
import { createT3Notices } from "./t3-notices.ts";
import { str } from "./thread.ts";

const held =
  "The agent's final message looked like it contained a secret and was held.";
const terminal = /^(completed|failed|cancelled|interrupted|rolled_back)$/;
const scope = "source_instance=? AND thread_id=?";
const runScope = scope + " AND run_id=?";

export async function recoverReplyIntents(ctx: CoreContext) {
  const intents = createReplyIntents(ctx);
  const reply = createHostReply(ctx);
  for (const row of intents.recovering()) {
    const id = str(row.intentId);
    const person = ctx.deps.people.byPersonId(str(row.personId));
    if (row.phase === "sending") intents.markUnknown(id);
    else if (row.replayPaused) intents.refuse(id, true);
    else if (!person) intents.refuse(id);
    else
      await reply(
        { person, tokenId: "" },
        {
          sessionId: str(row.sessionId),
          conversationId: str(row.conversationId),
          text: str(row.text),
        },
        id,
      );
  }
}

export function createT3Delivery(
  ctx: CoreContext,
  bell: DoorbellConfig,
  source: string,
) {
  const { db, now, people } = ctx.deps;
  const { tx, guards } = ctx.store;
  const { personId, projectId, frontThreadId } = bell;
  const key = [JSON.stringify([source, personId, projectId]), frontThreadId];
  const person = people.byPersonId(personId);
  const notices = createT3Notices(ctx, key, person?.slackUserId);
  const stopItems = () =>
    JSON.stringify(
      Array.from(ctx.stopClaims.values()).flatMap(({ items }) => items),
    );
  const intents = createReplyIntents(ctx);
  const reply = createHostReply(ctx);
  const unresolved = unresolvedAgentPost(db);
  const atCursor = db.prepare(`SELECT sequence FROM t3_cursor WHERE ${scope}`);
  const cursor = () => Number(atCursor.get(...key)?.sequence ?? 0);
  const advance = db.prepare(`INSERT INTO t3_cursor VALUES (?,?,?)
    ON CONFLICT(source_instance,thread_id) DO UPDATE SET sequence=excluded.sequence`);
  const matchingOwed = `FROM reply_owed r JOIN sessions s USING (session_id)
    JOIN conversations c ON r.conversation_id=c.conversation_id AND r.session_id=c.session_id
    CROSS JOIN input
    WHERE s.person_id=person AND s.thread_id=thread AND c.person_id=person
      AND (r.answered=0 OR r.item_id IN (SELECT value FROM json_each(stop_items)))
      AND (s.project_id IS NULL OR s.project_id=project)
      AND (c.project_id=project OR (c.project_id IS NULL AND s.project_id=project))`;
  const hasOwed =
    db.prepare(`WITH input(thread,person,project,stop_items) AS (VALUES (?,?,?,?))
    SELECT 1 ${matchingOwed} LIMIT 1`);
  const record = db.prepare(`WITH
    input(source,thread,run,completed,person,project,cutoff,stop_items) AS (VALUES (?,?,?,?,?,?,?,?)),
    answer AS (SELECT text, live_seen_at FROM t3_candidates, input
      WHERE source_instance=source AND thread_id=thread AND run_id=run AND completed
        AND text<>'' ORDER BY final DESC, ordinal DESC, rowid DESC LIMIT 1),
    origins AS (SELECT c.conversation_id, c.chat_thread_id, s.session_id,
      json_group_array(r.item_id) AS items, count(*) OVER () AS total
      ${matchingOwed}
      AND r.created_at<=max(cutoff, coalesce((SELECT live_seen_at FROM answer), cutoff))
      AND EXISTS (SELECT 1 FROM answer)
      GROUP BY c.conversation_id LIMIT 1)
    INSERT INTO t3_outbox
    (source_instance,thread_id,run_id,destination,session_id,chat_thread,text,state,items)
    SELECT source,thread,run,CASE WHEN total=1 THEN conversation_id ELSE '' END,
      session_id,chat_thread_id,coalesce(answer.text,''),CASE WHEN answer.text IS NULL THEN 'no_text'
      WHEN total=1 THEN 'pending' WHEN total>1 THEN 'ambiguous_origin' ELSE 'no_origin' END,items
    FROM input LEFT JOIN answer ON true LEFT JOIN origins ON true WHERE true
    ON CONFLICT DO NOTHING`);
  const hasRun = db.prepare(`SELECT 1 FROM t3_outbox WHERE ${runScope}`);
  const clear = db.prepare(`DELETE FROM t3_candidates WHERE ${runScope}`);
  const save = db.prepare(`INSERT INTO t3_candidates
    (source_instance,thread_id,run_id,item_id,final,ordinal,text,live_seen_at) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(source_instance,thread_id,run_id,item_id) DO UPDATE SET
      final=excluded.final, ordinal=excluded.ordinal, text=excluded.text,
      live_seen_at=coalesce(t3_candidates.live_seen_at,excluded.live_seen_at)`);
  const state = db.prepare("UPDATE t3_outbox SET state=? WHERE rowid=?");
  const claimRow = db.prepare(
    "UPDATE t3_outbox SET state='posting' WHERE rowid=? AND state='pending'",
  );
  const outboxState = db.prepare("SELECT state FROM t3_outbox WHERE rowid=?");
  const pending = db.prepare(`SELECT rowid AS id,* FROM t3_outbox WHERE ${scope}
    AND state='pending' ORDER BY rowid`);

  let live = false;
  let requestedCursor = cursor();
  function beginReplay() {
    live = false;
    requestedCursor = cursor();
    return requestedCursor;
  }
  function candidate(run: string, payload: Readonly<Record<string, unknown>>) {
    const { id, status, streaming, delivery, phase, ordinal } = payload;
    if (typeof id !== "string" || hasSecretPattern(id)) return;
    const final = phase === "final_answer";
    let text = "";
    if (
      status === "completed" &&
      streaming === false &&
      delivery !== "async" &&
      (phase === undefined || final) &&
      typeof payload.text === "string"
    ) {
      const error = guards.outboundText(payload.text, "/text");
      if (payload.held === true || error?.code === "SECRET_IN_TEXT")
        text = held;
      else if (!error && payload.text.trim())
        text = payload.text.slice(0, LIMITS.replyText);
    }
    const order =
      typeof ordinal === "number" && Number.isSafeInteger(ordinal)
        ? ordinal
        : 0;
    save.run(
      ...key,
      run,
      id,
      Number(final),
      order,
      text,
      live && text ? now() : null,
    );
  }

  function accept(change: T3Change): void {
    if (notices.paused()) return;
    if (change.kind === "synchronized") {
      live = true;
      notices.connect();
      return;
    }
    if (change.kind === "snapshot") {
      notices.open("replay_unavailable", requestedCursor, change.sequence);
      return;
    }
    tx(() => {
      const prior = cursor();
      const seq = change.sequence;
      if (seq <= prior) return;
      const { type, threadId, payload, at } = change.event;
      if (threadId !== frontThreadId) throw new Error("Wrong T3 thread");
      const run = type === "run.updated" ? payload.id : payload.runId;
      if (
        typeof run === "string" &&
        !hasSecretPattern(run) &&
        !hasRun.get(...key, run)
      ) {
        if (
          type === "turn-item.updated" &&
          payload.type === "assistant_message"
        )
          candidate(run, payload);
        if (
          type === "run.updated" &&
          typeof payload.status === "string" &&
          terminal.test(payload.status)
        ) {
          const completed = Number(payload.status === "completed");
          record.run(
            ...key,
            run,
            completed,
            personId,
            projectId,
            at,
            stopItems(),
          );
          clear.run(...key, run);
        }
      }
      advance.run(...key, seq);
    });
  }

  async function postRows(): Promise<void> {
    if (!person) return;
    for (const row of pending.all(...key)) {
      const id = Number(row.id);
      const sessionId = str(row.session_id);
      const conversationId = str(row.destination);
      const input = { sessionId, conversationId, text: str(row.text) };
      const thread = str(row.chat_thread);
      const gate = () =>
        ctx.stopClaims.get(thread)?.settled ?? ctx.threadGates.get(thread);
      for (let waiting = gate(); waiting; waiting = gate()) await waiting;
      if (notices.paused()) return;
      const claimed = tx(() => {
        if (outboxState.get(id)?.state !== "pending") return;
        if (unresolved(sessionId, null)) {
          state.run("ambiguous", id);
          return;
        }
        const intentId = newReplyIntentId();
        const prepared = intents.prepare({
          ...input,
          intentId,
          kind: "t3",
          personId,
          itemIds: str(row.items),
          origin: {
            sourceInstance: str(row.source_instance),
            threadId: frontThreadId,
            runId: str(row.run_id),
          },
          inTransaction: true,
        });
        if (prepared.status === "prepared") {
          if (!claimRow.run(id).changes)
            throw new Error(
              "Could not move the claimed T3 outbox row to posting",
            );
          return intentId;
        }
        state.run(
          prepared.status === "blocked" ? "ambiguous" : "already_answered",
          id,
        );
      });
      if (!claimed) continue;
      await reply({ person, tokenId: "" }, input, claimed);
    }
  }

  async function postPending(): Promise<void> {
    await postRows();
    if (
      notices.paused() &&
      hasOwed.get(frontThreadId, personId, projectId, stopItems())
    )
      await notices.alert("replay_unavailable");
    await notices.reconcile();
  }

  const abandoned = db.prepare(`UPDATE t3_outbox SET state='ambiguous'
    WHERE ${scope} AND state='posting' AND NOT EXISTS (
      SELECT 1 FROM reply_intents AS i WHERE i.source_instance=t3_outbox.source_instance
      AND i.thread_id=t3_outbox.thread_id AND i.run_id=t3_outbox.run_id
      AND i.conversation_id=t3_outbox.destination AND i.phase='prepared')`);
  return {
    cursor,
    beginReplay,
    accept,
    postPending,
    notices,
    paused: notices.paused,
    recover: () => abandoned.run(...key),
  };
}

const disconnectGrace = 120_000;

function waitRetry(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

export function startT3Readers(
  ctx: CoreContext,
  reader: T3Reader,
  delay = waitRetry,
  scheduleNoticeRetry = (tick: () => Promise<void>) => {
    const timer = setInterval(() => void tick(), 1_000);
    return () => clearInterval(timer);
  },
): () => Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  const { now, log } = ctx.deps;
  const noticeRetries: ((signal: AbortSignal) => Promise<void>)[] = [];

  async function run(bell: DoorbellConfig) {
    const delivery = createT3Delivery(ctx, bell, reader.source);
    const { notices } = delivery;
    noticeRetries.push((signal) => notices.retryRefused(signal));
    delivery.recover();
    log.info("t3_reader_started");
    let posting: Promise<void> | undefined;
    let drainRequested = false;
    let reconciling: Promise<void> | undefined;
    let retry: ReturnType<typeof setInterval> | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let alerting: Promise<void> | undefined;
    let backoff = 1_000;
    const drain = () => {
      drainRequested = true;
      return (posting ??= Promise.resolve().then(async () => {
        try {
          while (drainRequested) {
            drainRequested = false;
            await delivery
              .postPending()
              .catch(() => log.warn("t3_reply_drain_failed"));
          }
        } finally {
          posting = undefined;
        }
      }));
    };
    const alertDisconnect = () =>
      notices.alert("disconnect", now() - disconnectGrace);
    const armGrace = (remaining: number) => {
      grace ??= setTimeout(() => {
        if (!signal.aborted)
          alerting = alertDisconnect().catch(() =>
            log.warn("t3_owner_alert_failed"),
          );
      }, remaining);
    };

    try {
      const startedOffline = notices.openedAt("disconnect");
      if (startedOffline !== undefined && !delivery.paused())
        armGrace(Math.max(0, startedOffline + disconnectGrace - now()));
      while (!signal.aborted) {
        if (delivery.paused()) {
          await drain();
          return;
        }
        reconciling ??= notices
          .reconcile()
          .catch(() => log.warn("t3_owner_alert_failed"))
          .finally(() => {
            reconciling = undefined;
          });
        const connection = new AbortController();
        const connected = AbortSignal.any([signal, connection.signal]);
        const receive = async (change: T3Change) => {
          if (connected.aborted) return;
          delivery.accept(change);
          if (delivery.paused()) {
            connection.abort();
            await drain();
            return;
          }
          if (change.kind === "synchronized") {
            backoff = 1_000;
            clearTimeout(grace);
            grace = undefined;
            retry ??= setInterval(() => void drain(), 30_000);
          }
          if (
            change.kind === "synchronized" ||
            (change.kind === "event" && change.event.type === "run.updated")
          )
            void drain();
        };
        let fault: T3Fault | void;
        try {
          fault = await reader.subscribe(
            bell.frontThreadId,
            delivery.beginReplay(),
            connected,
            receive,
          );
        } catch {
          fault = "disconnect";
        } finally {
          connection.abort();
          clearInterval(retry);
          retry = undefined;
        }
        if (signal.aborted || delivery.paused()) return;
        if (fault === "auth" || fault === "protocol") {
          notices.open(fault);
          await notices.alert(fault);
          return;
        }
        const opened = notices.open("disconnect");
        const remaining = opened + disconnectGrace - now();
        if (remaining > 0) armGrace(remaining);
        else await alertDisconnect();
        await delay(backoff, signal);
        backoff = Math.min(backoff * 2, 300_000);
      }
    } finally {
      clearTimeout(grace);
      await Promise.all([posting, alerting, reconciling]);
    }
  }

  const tasks = ctx.deps.config.doorbells.map((bell) =>
    run(bell).catch(() => {
      if (!signal.aborted) log.warn("t3_reader_failed");
    }),
  );
  let noticeWork: Promise<void[]> | undefined;
  const stopNoticeRetry = scheduleNoticeRetry(async () => {
    if (signal.aborted) return;
    await (noticeWork ??= Promise.all(
      noticeRetries.map((retry) =>
        retry(signal).catch(() => log.warn("t3_owner_alert_failed")),
      ),
    ).finally(() => {
      noticeWork = undefined;
    }));
  });
  return async () => {
    controller.abort();
    stopNoticeRetry();
    await Promise.all([...tasks, noticeWork]);
  };
}
