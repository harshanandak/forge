import { randomUUID } from "node:crypto";
import { eligibleClosedDay } from "../../field-reports/src/contract.ts";
import type { StateOwner } from "../core/state/index.ts";
import { record } from "../surface/dispatch.ts";
import { buildFrozenCandidate, validateFrozenBatch } from "./report-batch.ts";
import {
  SHARING_CLOCK_KEY,
  sharingClockValue,
} from "./report-sharing-clock.ts";
import { sharingSendable } from "./report-sharing-migration.ts";
import { sharingSnapshot } from "./report-sharing-observations.ts";
import type { SharingSuppression } from "./report-sharing-observations.ts";
import { SHARING_NAMESPACE, validSharingDay } from "./report-sharing.ts";
import { REPORT_ACTOR } from "./reports.ts";
export const SEND_SUBJECT = "send";
export interface SenderRecord {
  readonly version: 1;
  readonly epoch: number;
  readonly day: number;
  readonly attempts: number;
  readonly nextAttemptAt: string | null;
  readonly code: string | null;
}
export interface PrepareSendOptions {
  readonly now: number;
  readonly sessionId?: string;
  readonly requestId?: string;
  readonly dnt?: SharingSuppression;
  readonly build?: typeof buildFrozenCandidate;
}
export interface SendSession {
  readonly frozen: NonNullable<Awaited<ReturnType<typeof validateFrozenBatch>>>;
  readonly lease: ReturnType<StateOwner["acquire"]>;
  release(): void;
}
export function parseSenderRecord(
  value: unknown,
  epoch: number,
): SenderRecord | undefined {
  const fields = record(value);
  const { version, day, attempts, nextAttemptAt, code } = fields ?? {};
  if (
    !fields ||
    Object.keys(fields).length !== 6 ||
    version !== 1 ||
    fields.epoch !== epoch ||
    !validSharingDay(day) ||
    typeof attempts !== "number" ||
    !Number.isSafeInteger(attempts) ||
    attempts < 0 ||
    (nextAttemptAt !== null && typeof nextAttemptAt !== "string") ||
    (code !== null && typeof code !== "string")
  )
    return undefined;
  return { version: 1, epoch, day, attempts, nextAttemptAt, code };
}
const retryDue = (sender: SenderRecord | undefined, day: number, now: number) =>
  !sender ||
  sender.day !== day ||
  sender.nextAttemptAt === null ||
  Date.parse(sender.nextAttemptAt) <= now;
function candidate(owner: StateOwner, dnt: SharingSuppression, now: number) {
  if (!sharingSendable(owner)) return undefined;
  const snapshot = sharingSnapshot(owner, dnt, now);
  const found = snapshot.days.find((day) =>
    eligibleClosedDay(day.day, snapshot.day),
  );
  if (snapshot.reason !== "ready" || !snapshot.install || !found) return;
  const row = owner.get(SHARING_NAMESPACE, "sender");
  const sender = parseSenderRecord(row?.value, snapshot.revision);
  if ((row && !sender) || !retryDue(sender, found.day, now)) return;
  const entry = { day: found.day, rows: found.rows };
  const slot = owner.getPrivate(SHARING_NAMESPACE, "frozen");
  return { snapshot, entry, row, sender, slot };
}
type Gate = NonNullable<ReturnType<typeof candidate>>;
const dispatched = ({ sender, entry }: Gate) =>
  sender?.day === entry.day && sender.attempts > 0;
async function validFrozen(gate: Gate, now: number) {
  if (!gate.slot) return;
  if (gate.slot.epoch !== gate.snapshot.revision) return null;
  const frozen = await validateFrozenBatch(gate.slot.value, now);
  const match =
    frozen?.day === gate.entry.day && gate.sender?.day === frozen.day;
  return match ? frozen : null;
}
export async function prepareSendSession(
  owner: StateOwner,
  options: PrepareSendOptions,
): Promise<SendSession | undefined> {
  const { dnt, now } = options;
  const sessionId = options.sessionId ?? randomUUID();
  const requestId = options.requestId ?? `send-${sessionId}`;
  const holder = { actor: REPORT_ACTOR, session: { id: sessionId } };
  try {
    const first = owner.withoutBusyWait(() => candidate(owner, dnt, now));
    if (!first) return undefined;
    const existing = await owner.withoutBusyWait(() => validFrozen(first, now));
    if (existing === null || (!existing && dispatched(first))) return;
    const firstRevision = first.snapshot.revision;
    const lease = owner.withoutBusyWait(() =>
      owner.acquire(
        SHARING_NAMESPACE,
        SEND_SUBJECT,
        holder,
        30_000,
        requestId,
        { readSet: [{ key: "policy", expectRevision: firstRevision }] },
      ),
    );
    const generation = lease.generation;
    const fence = { subject: SEND_SUBJECT, holder, generation };
    const release = () => {
      try {
        owner.withoutBusyWait(() => owner.release(SHARING_NAMESPACE, fence));
      } catch {
        return;
      }
    };
    let done = false;
    try {
      const gate = owner.withoutBusyWait(() => candidate(owner, dnt, now));
      if (!gate) return undefined;
      const reuse = await owner.withoutBusyWait(() => validFrozen(gate, now));
      if (reuse === null || (!reuse && dispatched(gate))) return;
      const revision = gate.snapshot.revision;
      const readSet = [{ key: "policy", expectRevision: revision }];
      let frozen = reuse;
      if (!frozen) {
        frozen = await (options.build ?? buildFrozenCandidate)(
          gate.snapshot.install!,
          gate.entry,
          now,
        );
        if (!frozen) return undefined;
        const { snapshot, sender, row } = gate;
        const prior = sender?.day === frozen.day ? sender : undefined;
        const value: SenderRecord = {
          version: 1,
          epoch: revision,
          day: frozen.day,
          attempts: prior?.attempts ?? 0,
          nextAttemptAt: prior?.nextAttemptAt ?? null,
          code: prior?.code ?? null,
        };
        const inputOf = (current: typeof snapshot) =>
          JSON.stringify([current.revision, current.pending, current.install]);
        const input = inputOf(snapshot);
        owner.withoutBusyWait(() =>
          owner.putMany(
            SHARING_NAMESPACE,
            [{ key: "sender", expectRevision: row?.revision ?? 0, value }],
            REPORT_ACTOR,
            {
              fence,
              readSet,
              private: [{ key: "frozen", epoch: revision, value: frozen }],
              admit: () => {
                const current = candidate(owner, dnt, now);
                if (!current || inputOf(current.snapshot) !== input)
                  throw new Error("report sender input changed");
              },
            },
          ),
        );
      }
      const clock = gate.snapshot.clock;
      if (clock && gate.snapshot.day > clock.value.day)
        owner.withoutBusyWait(() =>
          owner.put(
            SHARING_NAMESPACE,
            SHARING_CLOCK_KEY,
            sharingClockValue(revision, gate.snapshot.day),
            REPORT_ACTOR,
            { expectRevision: clock.revision, fence, readSet },
          ),
        );
      done = true;
      return { frozen, lease, release };
    } finally {
      if (!done) release();
    }
  } catch {
    return undefined;
  }
}
