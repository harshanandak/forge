import type { StateOwner } from "../core/state/index.ts";
import type { HttpPost, ReportPostOutcome } from "../ports/http-post.ts";
import { parseFrozenBatch } from "./report-batch.ts";
import {
  parseSenderRecord,
  SEND_SUBJECT,
  type SendSession,
} from "./report-delivery-state.ts";
import { sharingSendable } from "./report-sharing-migration.ts";
import type { SharingSuppression } from "./report-sharing-observations.ts";
import {
  SHARING_NAMESPACE as NS,
  sharingTimestamp,
} from "./report-sharing.ts";
import { REPORT_ACTOR } from "./reports.ts";

export type ReportDispatchOutcome =
  | ReportPostOutcome
  | { readonly kind: "stale" };

export interface DispatchOptions {
  readonly signal?: AbortSignal;
  readonly now?: number;
  readonly suppressors?: SharingSuppression;
}

export async function dispatchFrozenReport(
  owner: StateOwner,
  session: SendSession,
  post: HttpPost,
  options: DispatchOptions = {},
): Promise<ReportDispatchOutcome> {
  const stale = (): ReportDispatchOutcome => {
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
      (session.frozen.day + 8) * 86_400_000 <= Date.now() ||
      lease?.generation !== session.lease.generation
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
        },
      }),
    );
  } catch {
    return stale();
  }
  return post.post({
    body: session.frozen.body,
    day: sharingTimestamp(session.frozen.day).slice(0, 10),
    digest: session.frozen.digest,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}
