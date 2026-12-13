import { parseFrozenBatch, type FrozenBatch } from "./report-batch.ts";
import type { BatchWriteOptions, StateOwner } from "../core/state/index.ts";
import type { BatchEntry } from "../ports/state.ts";
import type { ReportPostOutcome } from "../ports/http-post.ts";
import { record } from "../surface/dispatch.ts";
import {
  parseSenderRecord,
  releaseSendSession,
  retryBusySync,
  type SenderRecord,
  type SendSession,
} from "./report-delivery-state.ts";
import { sharingSendableStrict } from "./report-sharing-migration.ts";
import {
  SHARING_NAMESPACE as NS,
  sharingDay,
  sharingTimestamp,
  validSharingDay,
} from "./report-sharing.ts";
import { REPORT_ACTOR } from "./reports.ts";
export { releaseSendSession };
export type RecordOutcomeOptions = { now: number; jitter?: number | undefined };
const HOUR_MS = 3_600_000;
const RETRY_DELAYS = [HOUR_MS, 4 * HOUR_MS, 12 * HOUR_MS, 24 * HOUR_MS];
interface Captured {
  readonly policyRevision: number;
  readonly senderRevision: number;
  readonly sender: SenderRecord;
  readonly pendingJson: string;
  readonly pending: readonly { day: number; rows: unknown }[] | undefined;
}
interface Transition {
  readonly validFrozen: boolean;
  readonly entries: (captured: Captured) => BatchEntry[];
  readonly privateWrites?: (
    captured: Captured,
  ) => NonNullable<BatchWriteOptions["private"]>;
}
const iso = (ms: number) => new Date(ms).toISOString();
const validNow = (now: number) =>
  Number.isFinite(now) && Number.isInteger(sharingDay(now));
function frozenMatches(
  value: unknown,
  frozen: FrozenBatch,
  valid: boolean,
): boolean {
  const fields = record(value);
  if (
    !fields ||
    fields.version !== 1 ||
    fields.day !== frozen.day ||
    fields.body !== frozen.body ||
    fields.digest !== frozen.digest
  )
    return false;
  return !valid || parseFrozenBatch(value) !== undefined;
}
function capture(
  owner: StateOwner,
  session: SendSession,
  validFrozen: boolean,
): Captured | undefined {
  const policy = owner.get(NS, "policy");
  if (!policy || !sharingSendableStrict(owner)) return undefined;
  const row = owner.get(NS, "sender");
  const sender = row
    ? parseSenderRecord(row.value, policy.revision)
    : undefined;
  if (!row || !sender || sender.day !== session.frozen.day) return undefined;
  const slot = owner.getPrivate(NS, "frozen");
  if (slot?.epoch !== policy.revision) return undefined;
  if (!frozenMatches(slot.value, session.frozen, validFrozen)) return undefined;
  const pendingSlot = owner.getPrivate(NS, "pending");
  if (pendingSlot && pendingSlot.epoch !== policy.revision) return undefined;
  const blocks = Array.isArray(pendingSlot?.value)
    ? pendingSlot.value.map(record)
    : undefined;
  if (
    pendingSlot &&
    (!blocks ||
      blocks.some(
        (b) =>
          !b ||
          Object.keys(b).length !== 2 ||
          !validSharingDay(b.day) ||
          !Array.isArray(b.rows),
      ))
  )
    return undefined;
  const pending = blocks?.map((b) => b as { day: number; rows: unknown });
  return {
    policyRevision: policy.revision,
    senderRevision: row.revision,
    sender,
    pendingJson: JSON.stringify(pendingSlot?.value ?? null),
    pending,
  };
}
function transact(
  owner: StateOwner,
  session: SendSession,
  transition: Transition,
): boolean {
  try {
    return retryBusySync(() =>
      owner.withoutBusyWait(() => {
        const captured = capture(owner, session, transition.validFrozen);
        if (!captured || !containsDay(session.frozen.day)(captured))
          return false;
        owner.putMany(NS, transition.entries(captured), REPORT_ACTOR, {
          fence: session.lease,
          readSet: [
            { key: "policy", expectRevision: captured.policyRevision },
            { key: "sender", expectRevision: captured.senderRevision },
          ],
          ...(transition.privateWrites
            ? { private: transition.privateWrites(captured) }
            : {}),
          admit: () => {
            const current = capture(owner, session, transition.validFrozen);
            if (
              !current ||
              !containsDay(session.frozen.day)(current) ||
              current.pendingJson !== captured.pendingJson
            )
              throw new Error("stale report delivery");
          },
        });
        return true;
      }),
    );
  } catch {
    return false;
  }
}
const containsDay =
  (day: number) =>
  (captured: Captured): boolean =>
    captured.pending?.some((entry) => entry.day === day) ?? false;
function senderEntry(
  captured: Captured,
  attempts: number,
  nextAttemptAt: string | null,
  code: string,
): BatchEntry {
  return {
    key: "sender",
    expectRevision: captured.senderRevision,
    value: {
      version: 1,
      epoch: captured.policyRevision,
      day: captured.sender.day,
      attempts,
      nextAttemptAt,
      code,
    },
  };
}
function completionWrites(captured: Captured, day: number) {
  const days = (captured.pending ?? []).filter((entry) => entry.day !== day);
  return [
    {
      key: "pending",
      epoch: captured.policyRevision,
      value: days.length ? days : null,
    },
    { key: "frozen", epoch: captured.policyRevision, value: null },
  ] as const;
}
function applyAcknowledgement(
  owner: StateOwner,
  session: SendSession,
): boolean {
  return transact(owner, session, {
    validFrozen: true,
    entries: (captured) => [
      senderEntry(
        captured,
        Math.max(1, captured.sender.attempts),
        null,
        "acknowledged",
      ),
    ],
    privateWrites: (captured) => completionWrites(captured, session.frozen.day),
  });
}
export function acknowledge(
  owner: StateOwner,
  session: SendSession,
  receipt: { readonly day: string; readonly digest: string },
): boolean {
  const day = sharingTimestamp(session.frozen.day).slice(0, 10);
  return receipt.day === day && receipt.digest === session.frozen.digest
    ? applyAcknowledgement(owner, session)
    : false;
}
export function reserveAttempt(
  owner: StateOwner,
  session: SendSession,
  now: number,
): boolean {
  if (!validNow(now)) return false;
  const at = Math.max(now, Date.now());
  return transact(owner, session, {
    validFrozen: true,
    entries: (c) => {
      const s = c.sender;
      if ((s.day + 8) * 86_400_000 <= at) throw new Error("report day expired");
      const due = !s.nextAttemptAt || Date.parse(s.nextAttemptAt) <= at;
      if (s.code === "dispatched" && !due) return [];
      if (!due || s.code === "acknowledged")
        throw new Error("report attempt is not due");
      return [senderEntry(c, s.attempts + 1, iso(at + HOUR_MS), "dispatched")];
    },
  });
}
function quotaDelay(raw: string | null, now: number): number {
  const clamp = (ms: number) => Math.min(24 * HOUR_MS, Math.max(HOUR_MS, ms));
  if (raw === null) return HOUR_MS;
  if (/^\d+$/u.test(raw)) return clamp(Number(raw) * 1000);
  const parsed = Date.parse(raw);
  return /^\w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(raw) &&
    Number.isFinite(parsed)
    ? clamp(parsed - now)
    : HOUR_MS;
}
export function recordOutcome(
  owner: StateOwner,
  session: SendSession,
  outcome: ReportPostOutcome,
  options: RecordOutcomeOptions,
): boolean {
  const { now } = options;
  if (!validNow(now)) return false;
  try {
    if (
      outcome.kind === "acknowledged" &&
      outcome.day === sharingTimestamp(session.frozen.day).slice(0, 10) &&
      outcome.digest === session.frozen.digest
    )
      return applyAcknowledgement(owner, session);
    const jitter = Number.isFinite(options.jitter) ? (options.jitter ?? 0) : 0;
    const factor = 1 + Math.min(0.1, Math.max(0, jitter));
    const retryNext = (attempts: number) => {
      const index = Math.min(RETRY_DELAYS.length, Math.max(1, attempts)) - 1;
      return iso(now + (RETRY_DELAYS[index] ?? 24 * HOUR_MS) * factor);
    };
    const kind = outcome.kind;
    const code =
      kind === "retryable" || kind === "cancelled"
        ? "network_error"
        : kind === "quota_exceeded"
          ? "quota_exceeded"
          : kind === "protocol" ||
              kind === "invalid_batch" ||
              kind === "payload_too_large" ||
              kind === "batch_conflict" ||
              kind === "unsupported_media_type" ||
              kind === "not_found" ||
              kind === "method_not_allowed"
            ? kind
            : "protocol";
    const expired = (session.frozen.day + 8) * 86_400_000 <= now;
    const drop =
      kind === "invalid_batch" ||
      kind === "payload_too_large" ||
      (expired && code !== "network_error" && code !== "quota_exceeded");
    const next = (attempts: number) =>
      kind === "retryable" || kind === "cancelled"
        ? retryNext(attempts)
        : kind === "quota_exceeded"
          ? iso(now + quotaDelay(outcome.retryAfter, now))
          : drop
            ? null
            : sharingTimestamp(session.frozen.day + 8);
    return transact(owner, session, {
      validFrozen: !drop,
      entries: (captured) => {
        const attempts = Math.max(1, captured.sender.attempts);
        return [senderEntry(captured, attempts, next(attempts), code)];
      },
      ...(drop
        ? {
            privateWrites: (captured: Captured) =>
              completionWrites(captured, session.frozen.day),
          }
        : {}),
    });
  } catch {
    return false;
  }
}
