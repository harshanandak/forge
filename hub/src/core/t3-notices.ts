import { redactSecretText } from "../contract/errors.ts";
import type { T3Fault } from "../contract/t3.ts";
import type { CoreContext } from "./core.ts";
import { str } from "./thread.ts";

type Incident = T3Fault | "replay_unavailable";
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
  const scope = "source_instance=? AND thread_id=?";
  const incident = db.prepare(
    `SELECT opened_at FROM t3_incidents WHERE ${scope} AND kind=?`,
  );
  const open = db.prepare(`INSERT INTO t3_incidents
    (source_instance,thread_id,kind,opened_at,requested_cursor,snapshot_sequence)
    VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING`);
  const claim = db.prepare(`UPDATE t3_incidents SET alerted=1
    WHERE ${scope} AND kind=? AND alerted=0 AND opened_at<=?`);
  const resolve = db.prepare(
    `DELETE FROM t3_incidents WHERE ${scope} AND kind<>'replay_unavailable'`,
  );
  const ambiguous =
    db.prepare(`SELECT rowid AS id,chat_thread,run_id,text FROM t3_outbox
    WHERE ${scope} AND state IN ('ambiguous','ambiguous_origin') AND alerted=0 ORDER BY rowid`);
  const claimRow = db.prepare(
    "UPDATE t3_outbox SET alerted=1 WHERE rowid=? AND alerted=0",
  );

  async function post(text: string) {
    if (!userId || !chat?.postDirect) return;
    try {
      await chat.postDirect(userId, text);
    } catch {
      ctx.deps.log.warn("t3_owner_alert_failed");
    }
  }

  return {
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
    async alert(kind: Incident, through = now()) {
      if (
        userId &&
        chat?.postDirect &&
        claim.run(...key, kind, through).changes
      )
        await post(notices[kind]);
    },
    async reconcile() {
      if (!userId || !chat?.postDirect) return;
      for (const row of ambiguous.all(...key)) {
        if (!claimRow.run(Number(row.id)).changes) continue;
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
        const preview = redactSecretText(str(row.text)).slice(0, 200);
        await post(
          [
            "Check Slack before sending this T3 reply again.",
            link,
            "Run " + run,
            preview,
          ]
            .filter(Boolean)
            .join("\n"),
        );
      }
    },
  };
}
