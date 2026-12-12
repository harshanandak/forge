import type { StateOwner } from "../core/state/index.ts";
import type { HttpPost, ReportPostOutcome } from "../ports/http-post.ts";
import { parseFrozenBatch } from "./report-batch.ts";
import {
  parseSenderRecord,
  SEND_SUBJECT,
  type SendSession,
} from "./report-delivery-state.ts";
import { sharingSendable } from "./report-sharing-migration.ts";
import { SHARING_NAMESPACE as NS, sharingTimestamp } from "./report-sharing.ts";
import { REPORT_ACTOR } from "./reports.ts";

export type ReportDeliveryOutcome =
  ReportPostOutcome | { readonly kind: "stale" };

export async function deliverFrozenReport(
  owner: StateOwner,
  session: SendSession,
  post: HttpPost,
  options?: { readonly signal?: AbortSignal },
): Promise<ReportDeliveryOutcome> {
  const stale = (): ReportDeliveryOutcome => {
    session.release();
    return { kind: "stale" };
  };
  const check = () => {
    const policy = owner.get(NS, "policy");
    const senderRow = owner.get(NS, "sender");
    const sender =
      senderRow === undefined ? undefined : parseSenderRecord(senderRow.value);
    const slot = owner.getPrivate(NS, "frozen");
    const parsed = parseFrozenBatch(slot?.value);
    const lease = owner.lease(NS, SEND_SUBJECT);
    if (
      !policy ||
      !senderRow ||
      !sender ||
      sender.epoch !== policy.revision ||
      sender.day !== session.frozen.day ||
      slot?.epoch !== policy.revision ||
      !parsed ||
      parsed.day !== session.frozen.day ||
      parsed.body !== session.frozen.body ||
      parsed.digest !== session.frozen.digest ||
      !sharingSendable(owner) ||
      lease?.generation !== session.lease.generation ||
      JSON.stringify(lease?.holder) !== JSON.stringify(session.lease.holder)
    )
      throw new Error("stale report delivery");
    return {
      policyRevision: policy.revision,
      senderRevision: senderRow.revision,
    };
  };
  let expected: ReturnType<typeof check>;
  try {
    expected = owner.withoutBusyWait(check);
  } catch {
    return stale();
  }
  let started: Promise<ReportPostOutcome> | undefined;
  try {
    owner.withoutBusyWait(() =>
      owner.putMany(NS, [], REPORT_ACTOR, {
        fence: session.lease,
        readSet: [
          { key: "policy", expectRevision: expected.policyRevision },
          { key: "sender", expectRevision: expected.senderRevision },
        ],
        admit: () => {
          const current = check();
          if (
            current.policyRevision !== expected.policyRevision ||
            current.senderRevision !== expected.senderRevision
          )
            throw new Error("stale report delivery");
          started = post.post({
            body: session.frozen.body,
            day: sharingTimestamp(session.frozen.day).slice(0, 10),
            digest: session.frozen.digest,
            ...(options?.signal === undefined
              ? {}
              : { signal: options.signal }),
          });
        },
      }),
    );
  } catch {
    if (started !== undefined) return started;
    return stale();
  }
  return started ?? stale();
}
