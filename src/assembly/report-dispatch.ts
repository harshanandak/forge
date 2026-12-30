import { reportAvailable } from "../registration.ts";
import { eligibleClosedDay } from "../../field-reports/src/contract.ts";
import type { StateOwner } from "../core/state/index.ts";
import type { HttpPost, ReportPostOutcome } from "../ports/http-post.ts";
import { parseFrozenBatch } from "./report-batch.ts";
import {
  isBusyStep,
  parseSenderRecord,
  retryBusyStep,
  SEND_SUBJECT,
  type SendSession,
} from "./report-delivery-state.ts";
import { sharingSendableStrict } from "./report-sharing-migration.ts";
import {
  sharingSnapshot,
  type SharingSuppression,
} from "./report-sharing-observations.ts";
import { SHARING_NAMESPACE as NS, sharingTimestamp } from "./report-sharing.ts";
import { REPORT_ACTOR } from "./reports.ts";

export type ReportDispatchOutcome =
  ReportPostOutcome | { readonly kind: "stale" };

export interface DispatchOptions {
  readonly signal?: AbortSignal;
  readonly now?: number;
  readonly suppressors?: SharingSuppression;
}

function check(
  owner: StateOwner,
  session: SendSession,
  now: number,
  suppressors: SharingSuppression,
) {
  const policy = owner.get(NS, "policy");
  if (!policy || !sharingSendableStrict(owner))
    throw new Error("stale report delivery");
  const snapshot = sharingSnapshot(owner, suppressors, now);
  if (
    snapshot.reason !== "ready" ||
    !snapshot.install ||
    !eligibleClosedDay(session.frozen.day, snapshot.day) ||
    !snapshot.days.some((entry) => entry.day === session.frozen.day)
  )
    throw new Error("stale report delivery");
  const senderRow = owner.get(NS, "sender");
  const sender = senderRow
    ? parseSenderRecord(senderRow.value, policy.revision)
    : undefined;
  if (
    !senderRow ||
    !sender ||
    sender.day !== session.frozen.day ||
    (sender.code !== null && sender.code !== "dispatched")
  )
    throw new Error("stale report delivery");
  const slot = owner.getPrivate(NS, "frozen");
  const parsed = parseFrozenBatch(slot?.value);
  if (
    slot?.epoch !== policy.revision ||
    !parsed ||
    parsed.day !== session.frozen.day ||
    parsed.body !== session.frozen.body ||
    parsed.digest !== session.frozen.digest
  )
    throw new Error("stale report delivery");
  const lease = owner.lease(NS, SEND_SUBJECT);
  if (!lease || lease.generation !== session.lease.generation)
    throw new Error("stale report delivery");
  return {
    policyRevision: policy.revision,
    senderRevision: senderRow.revision,
  };
}

export async function dispatchFrozenReport(
  owner: StateOwner,
  session: SendSession,
  post: HttpPost,
  options: DispatchOptions = {},
): Promise<ReportDispatchOutcome> {
  const now = options.now ?? Date.now();
  const suppressors = options.suppressors;
  const stale = (): ReportDispatchOutcome => {
    session.release();
    return { kind: "stale" };
  };
  let expected: ReturnType<typeof check>;
  const attemptCheck = () =>
    owner.withoutBusyWait(() => check(owner, session, now, suppressors));
  try {
    if (!reportAvailable()) return stale();
    expected = attemptCheck();
  } catch (error) {
    if (!isBusyStep(error)) return stale();
    try {
      expected = await retryBusyStep(attemptCheck);
    } catch {
      return stale();
    }
  }
  let started: Promise<ReportPostOutcome> | undefined;
  const start = () => {
    if (started) return;
    try {
      started = Promise.resolve(
        post.post({
          body: session.frozen.body,
          day: sharingTimestamp(session.frozen.day).slice(0, 10),
          digest: session.frozen.digest,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }),
      );
    } catch {
      started = Promise.reject(new Error("report transport failed"));
    }
    started.catch(() => undefined);
  };
  const attemptPutMany = () =>
    owner.withoutBusyWait(() =>
      owner.putMany(NS, [], REPORT_ACTOR, {
        fence: session.lease,
        readSet: [
          { key: "policy", expectRevision: expected.policyRevision },
          { key: "sender", expectRevision: expected.senderRevision },
        ],
        admit: () => {
          const current = check(owner, session, now, suppressors);
          if (
            current.policyRevision !== expected.policyRevision ||
            current.senderRevision !== expected.senderRevision
          )
            throw new Error("stale report delivery");
          start();
        },
      }),
    );
  try {
    attemptPutMany();
  } catch (error) {
    if (!started && isBusyStep(error)) {
      try {
        await retryBusyStep(attemptPutMany);
      } catch {
        if (!started) return stale();
      }
    } else if (!started) return stale();
  }
  try {
    return await started!;
  } catch {
    return { kind: "retryable" };
  }
}
