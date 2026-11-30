import { ChatWriteFailure } from "../contract/chat.ts";
import { redactSecretText, SECRET_REMOVED_TEXT } from "../contract/errors.ts";
import type { HubStatement } from "../contract/runtime.ts";
import type { T3Fault } from "../contract/t3.ts";
import type { CoreContext } from "./core.ts";
import { str } from "./thread.ts";

type Incident = T3Fault | "replay_unavailable";
const eligible =
  "notice_state IN ('pending','refused') AND notice_retry_at<=? AND (NOT ? OR notice_state='refused')";
const settleNotice =
  "SET notice_state=?, notice_retry_at=? WHERE rowid=? AND notice_state='sending'";
const compactJwt = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*\.[A-Za-z0-9_.-]*/;
const notices: Record<Incident, string> = {
  auth: "Forge Hub could not authenticate to T3. Renew the read credential to resume automatic replies.",
  protocol:
    "Forge Hub could not connect using T3 protocol 2. Check the T3 and Hub versions to resume automatic replies.",
  disconnect:
    "Forge Hub has been disconnected from T3 for at least two minutes. Chat replies may be delayed.",
  replay_unavailable:
    "T3 replay unavailable. Forge Hub paused automatic replies for this thread. Check Slack and T3 for outstanding replies.",
};

export function createT3Notices(
  ctx: CoreContext,
  key: readonly string[],
  userId: string | undefined,
) {
  const { db, now } = ctx.deps;
  const chat =
    ctx.deps.config.chat?.adapter === "telegram" ? undefined : ctx.chat;
  const send = userId ? chat?.postDirect?.bind(chat, userId) : undefined;
  const frontIds = ctx.deps.config.doorbells.map(({ frontThreadId }) =>
    frontThreadId.toLowerCase(),
  );
  const scope = "source_instance=? AND thread_id=?";
  const incident = db.prepare(
    `SELECT opened_at FROM t3_incidents WHERE ${scope} AND kind=?`,
  );
  const open = db.prepare(`INSERT INTO t3_incidents
    (source_instance,thread_id,kind,opened_at,requested_cursor,snapshot_sequence)
    VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING`);
  const claim = db.prepare(`UPDATE t3_incidents SET notice_state='sending'
    WHERE ${scope} AND kind=? AND ${eligible} AND opened_at<=? RETURNING id`);
  const settleIncident = db.prepare("UPDATE t3_incidents " + settleNotice);
  const refusedIncidents = db.prepare(`SELECT kind FROM t3_incidents
    WHERE ${scope} AND notice_state='refused' AND notice_retry_at<=?`);
  const resolve = db.prepare(
    `DELETE FROM t3_incidents WHERE ${scope} AND kind<>'replay_unavailable'`,
  );
  const ambiguous =
    db.prepare(`SELECT rowid AS id,chat_thread,run_id,text FROM t3_outbox
    WHERE ${scope} AND state IN ('ambiguous','ambiguous_origin') AND ${eligible} ORDER BY rowid`);
  const claimRow = db.prepare(
    `UPDATE t3_outbox SET notice_state='sending' WHERE rowid=? AND ${eligible}`,
  );
  const settleRow = db.prepare("UPDATE t3_outbox " + settleNotice);

  async function post(text: string, id: number, settle: HubStatement) {
    if (!send) return;
    let state = "sent";
    let retryAt = 0;
    try {
      await send(text);
    } catch (error) {
      if (error instanceof ChatWriteFailure && error.effect === "refused") {
        state = "refused";
        retryAt = now() + (error.retryAfterMs ?? 1_000);
      } else state = "unknown";
      ctx.deps.log.warn("t3_owner_alert_failed");
    }
    settle.run(state, retryAt, id);
  }

  function preview(text: string) {
    const lower = text.toLowerCase();
    if (
      compactJwt.test(text) ||
      frontIds.some((id) => id && lower.includes(id))
    )
      return SECRET_REMOVED_TEXT;
    return redactSecretText(text).slice(0, 200);
  }

  const alerts = {
    openedAt: (kind: Incident) => {
      const row = incident.get(...key, kind);
      return row && Number(row.opened_at);
    },
    paused: () => !!incident.get(...key, "replay_unavailable"),
    connect: () => resolve.run(...key),
    open(
      kind: Incident,
      requested: number | null = null,
      snapshot: number | null = null,
    ) {
      const at = now();
      open.run(...key, kind, at, requested, snapshot);
      return Number(incident.get(...key, kind)?.opened_at ?? at);
    },
    async alert(kind: Incident, through = now(), retryOnly = false) {
      if (!send) return;
      const row = claim.get(...key, kind, now(), Number(retryOnly), through);
      if (row) await post(notices[kind], Number(row.id), settleIncident);
    },
    async reconcile(retryOnly = false, signal?: AbortSignal) {
      if (!send) return;
      const mode = Number(retryOnly);
      for (const row of ambiguous.all(...key, now(), mode)) {
        if (signal?.aborted) return;
        const id = Number(row.id);
        if (!claimRow.run(id, now(), mode).changes) continue;
        const target = /^slack:([A-Z][A-Z0-9]+):(\d+)\.(\d+)$/.exec(
          str(row.chat_thread),
        );
        const link = target
          ? "https://app.slack.com/archives/" +
            target[1] +
            "/p" +
            target[2] +
            target[3]
          : "";
        const run = redactSecretText(str(row.run_id));
        const excerpt = preview(str(row.text));
        await post(
          [
            "Check Slack before sending this T3 reply again.",
            link,
            "Run " + run,
            excerpt,
          ]
            .filter(Boolean)
            .join("\n"),
          id,
          settleRow,
        );
      }
    },
    async retryRefused(signal: AbortSignal): Promise<void> {
      if (!send) return;
      for (const row of refusedIncidents.all(...key, now())) {
        if (signal.aborted) return;
        const kind = str(row.kind);
        if (Object.hasOwn(notices, kind))
          await alerts.alert(kind as Incident, now(), true);
      }
      if (!signal.aborted) await alerts.reconcile(true, signal);
    },
  };
  return alerts;
}
