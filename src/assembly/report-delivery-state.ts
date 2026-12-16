import { randomUUID } from "node:crypto";
import { eligibleClosedDay } from "../../field-reports/src/contract.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { StateOwner } from "../core/state/index.ts";
import type { BatchEntry } from "../ports/state.ts";
import { record } from "../surface/dispatch.ts";
import {
  buildFrozenCandidate,
  parseFrozenBatch,
  validateFrozenBatch,
  type FrozenBatch,
} from "./report-batch.ts";
import {
  SHARING_CLOCK_KEY as CLOCK_KEY,
  sharingClockValue,
} from "./report-sharing-clock.ts";
import {
  sharingSendable,
  sharingSendableStrict,
} from "./report-sharing-migration.ts";
import { sharingSnapshot } from "./report-sharing-observations.ts";
import type { SharingSuppression } from "./report-sharing-observations.ts";
import {
  SHARING_NAMESPACE as NS,
  sharingTimestamp,
  validSharingDay,
} from "./report-sharing.ts";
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
  readonly frozen: FrozenBatch;
  readonly lease: ReturnType<StateOwner["acquire"]>;
  release(): void;
}
export function parseSenderRecord(
  value: unknown,
  epoch?: number,
): SenderRecord | undefined {
  const fields = record(value);
  const { version, day, attempts, nextAttemptAt, code } = fields ?? {};
  const senderEpoch = typeof fields?.epoch === "number" ? fields.epoch : NaN;
  if (
    !fields ||
    Object.keys(fields).length !== 6 ||
    version !== 1 ||
    !Number.isSafeInteger(senderEpoch) ||
    (epoch !== undefined && senderEpoch !== epoch) ||
    !validSharingDay(day) ||
    typeof attempts !== "number" ||
    !Number.isSafeInteger(attempts) ||
    attempts < 0 ||
    (nextAttemptAt !== null &&
      (typeof nextAttemptAt !== "string" ||
        !Number.isFinite(Date.parse(nextAttemptAt)))) ||
    (code !== null && typeof code !== "string")
  )
    return undefined;
  return { version: 1, epoch: senderEpoch, day, attempts, nextAttemptAt, code };
}
export function currentSender(
  value: unknown,
  revision: number,
  day: number,
): SenderRecord | null | undefined {
  if (value === undefined) return;
  const fields = record(value);
  const sender = parseSenderRecord(value);
  const superseded =
    (Number.isSafeInteger(fields?.epoch) && fields?.epoch !== revision) ||
    (validSharingDay(fields?.day) && fields?.day !== day);
  if (sender?.epoch === revision && sender.day === day) return sender;
  return superseded ? undefined : null;
}
const retryDue = (sender: SenderRecord | undefined, now: number) =>
  !sender?.nextAttemptAt || Date.parse(sender.nextAttemptAt) <= now;
function candidate(
  owner: StateOwner,
  dnt: SharingSuppression,
  now: number,
  strict = false,
) {
  if (strict) {
    if (!sharingSendableStrict(owner)) return undefined;
  } else if (!sharingSendable(owner)) return undefined;
  const snapshot = sharingSnapshot(owner, dnt, now);
  const days = snapshot.days;
  const found = days.find((day) => eligibleClosedDay(day.day, snapshot.day));
  if (snapshot.reason !== "ready" || !snapshot.install || !found) return;
  const row = owner.get(NS, "sender");
  const sender = currentSender(row?.value, snapshot.revision, found.day);
  if (sender === null || !retryDue(sender, now)) return;
  const usageDay = snapshot.usageDays.find((entry) => entry.day === found.day);
  const entry = {
    day: found.day,
    rows: found.rows,
    ...(usageDay && Object.keys(usageDay.opCounts).length
      ? {
          usage: {
            day: sharingTimestamp(found.day).slice(0, 10),
            opCounts: usageDay.opCounts,
          },
        }
      : {}),
  };
  const slot = owner.getPrivate(NS, "frozen");
  return { snapshot, entry, row, sender, slot };
}
type Gate = NonNullable<ReturnType<typeof candidate>>;
const dispatched = ({ sender }: Gate) => (sender?.attempts ?? 0) > 0;
export async function reusableFrozen(
  slot: { epoch: number; value: unknown } | undefined,
  revision: number,
  day: number,
  sender: SenderRecord | undefined,
  now: number,
): Promise<FrozenBatch | null | undefined> {
  if (!slot || slot.epoch !== revision) return;
  if (slot.value === null) return;
  const parsed = parseFrozenBatch(slot.value);
  if (parsed && parsed.day !== day) return;
  const frozen = parsed ? await validateFrozenBatch(parsed, now) : undefined;
  return frozen && sender?.day === day ? frozen : null;
}
export type ReleaseExpectation = {
  policyRevision: number;
  senderRevision: number;
};
function releaseLease(
  owner: StateOwner,
  lease: SendSession["lease"],
  want?: ReleaseExpectation,
): boolean {
  try {
    return owner.withoutBusyWait(() => {
      const options = want
        ? {
            readSet: [
              { key: "policy", expectRevision: want.policyRevision },
              { key: "sender", expectRevision: want.senderRevision },
            ],
          }
        : {};
      owner.release(NS, lease, options);
      return true;
    });
  } catch {
    return false;
  }
}
export function releaseSendSession(
  owner: StateOwner,
  session: SendSession,
  expected?: ReleaseExpectation,
): boolean {
  return releaseLease(owner, session.lease, expected);
}
const BUSY_STEP_ATTEMPTS = 50;
const BUSY_STEP_RETRY_MS = 10;
export function isBusyStep(error: unknown): boolean {
  if (error instanceof ForgeFailure)
    return (
      error.error.code === "UNAVAILABLE" &&
      error.error.retry === "safe" &&
      /Another Forge process is.*try again/u.test(error.error.message)
    );
  if (typeof error !== "object" || error === null) return false;
  const shaped = error as {
    code?: unknown;
    errcode?: unknown;
    errno?: unknown;
    message?: unknown;
  };
  return (
    shaped.code === "SQLITE_BUSY" ||
    shaped.errcode === 5 ||
    shaped.errno === 5 ||
    (typeof shaped.message === "string" &&
      /database is locked|database table is locked|SQLITE_BUSY/iu.test(
        shaped.message,
      ))
  );
}
async function retryLeaseStep<T>(
  owner: StateOwner,
  lease: SendSession["lease"],
  step: () => T | Promise<T>,
): Promise<T> {
  let busyAttempts = 0;
  let unconfirmed: { error: unknown } | undefined;
  for (;;) {
    if (unconfirmed === undefined) {
      try {
        return await step();
      } catch (error) {
        if (!isBusyStep(error) || busyAttempts + 1 >= BUSY_STEP_ATTEMPTS)
          throw error;
        busyAttempts += 1;
        unconfirmed = { error };
      }
    } else {
      let current: ReturnType<StateOwner["lease"]>;
      try {
        current = owner.withoutBusyWait(() => owner.lease(NS, lease.subject));
      } catch (checkError) {
        if (!isBusyStep(checkError) || busyAttempts + 1 >= BUSY_STEP_ATTEMPTS)
          throw checkError;
        busyAttempts += 1;
        await new Promise((resolve) => setTimeout(resolve, BUSY_STEP_RETRY_MS));
        continue;
      }
      if (
        current?.generation !== lease.generation ||
        current.releasedAt !== undefined
      )
        throw unconfirmed.error;
      unconfirmed = undefined;
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, BUSY_STEP_RETRY_MS));
  }
}
export async function retryBusyStep<T>(step: () => T | Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await step();
    } catch (error) {
      if (!isBusyStep(error) || attempt + 1 >= BUSY_STEP_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, BUSY_STEP_RETRY_MS));
    }
  }
}
export function retryBusySync<T>(step: () => T): T {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return step();
    } catch (error) {
      if (!isBusyStep(error) || attempt + 1 >= BUSY_STEP_ATTEMPTS) throw error;
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        BUSY_STEP_RETRY_MS,
      );
    }
  }
}
export async function prepareSendSession(
  owner: StateOwner,
  options: PrepareSendOptions,
): Promise<SendSession | undefined> {
  const { dnt, now } = options;
  const sessionId = options.sessionId ?? randomUUID();
  const requestId = options.requestId ?? `send-${sessionId}`;
  const holder = { actor: REPORT_ACTOR, session: { id: sessionId } };
  const noWait = <T>(run: () => T) => owner.withoutBusyWait(run);
  const frozenFor = ({ slot, snapshot, entry, sender }: Gate) =>
    reusableFrozen(slot, snapshot.revision, entry.day, sender, now);
  try {
    const first = await retryBusyStep(() =>
      noWait(() => candidate(owner, dnt, now, true)),
    );
    if (!first) return undefined;
    const existing = await noWait(() => frozenFor(first));
    if (existing === null || (!existing && dispatched(first))) return;
    const revision = first.snapshot.revision;
    const readSet = [{ key: "policy", expectRevision: revision }];
    const lease = await retryBusyStep(() =>
      noWait(() =>
        owner.acquire(NS, SEND_SUBJECT, holder, 30_000, requestId, { readSet }),
      ),
    );
    const release = () => {
      releaseLease(owner, lease);
    };
    let done = false;
    try {
      const gate = await retryLeaseStep(owner, lease, () =>
        noWait(() => candidate(owner, dnt, now, true)),
      );
      if (!gate) return undefined;
      const reuse = await retryLeaseStep(owner, lease, () =>
        noWait(() => frozenFor(gate)),
      );
      if (reuse === null || (!reuse && dispatched(gate))) return;
      let frozen = reuse;
      const inputOf = (current: typeof gate.snapshot) =>
        JSON.stringify([
          current.revision,
          current.pending,
          current.usage,
          current.install,
        ]);
      const input = inputOf(gate.snapshot);
      const admit = () => {
        const current = candidate(owner, dnt, now, true);
        if (!current || inputOf(current.snapshot) !== input)
          throw new Error("report sender input changed");
      };
      const checked = { fence: lease, readSet, admit };
      const entries: BatchEntry[] = [];
      if (!frozen) {
        const build = options.build ?? buildFrozenCandidate;
        frozen = await build(gate.snapshot.install!, gate.entry, now);
        if (!frozen) return undefined;
        const prior = gate.sender?.day === frozen.day ? gate.sender : undefined;
        const value: SenderRecord = Object.assign(
          { attempts: 0, nextAttemptAt: null, code: null },
          prior,
          { version: 1, epoch: revision, day: frozen.day },
        );
        const senderRevision = gate.row?.revision ?? 0;
        entries.push({ key: "sender", expectRevision: senderRevision, value });
      }
      const clock = gate.snapshot.clock;
      if (clock && gate.snapshot.day > clock.value.day) {
        const value = sharingClockValue(revision, gate.snapshot.day);
        entries.push({ key: CLOCK_KEY, expectRevision: clock.revision, value });
      }
      const privateWrite = { key: "frozen", epoch: revision, value: frozen };
      await retryLeaseStep(owner, lease, () =>
        noWait(() =>
          owner.putMany(NS, entries, REPORT_ACTOR, {
            ...checked,
            ...(reuse ? {} : { private: [privateWrite] }),
          }),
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
