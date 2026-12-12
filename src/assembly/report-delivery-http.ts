import type { StateOwner } from "../core/state/index.ts";
import type { HttpPost } from "../ports/http-post.ts";
import type { SendSession } from "./report-delivery-state.ts";
import {
  dispatchFrozenReport,
  type DispatchOptions,
  type ReportDispatchOutcome,
} from "./report-dispatch.ts";

export type ReportDeliveryOutcome = ReportDispatchOutcome;

export async function deliverFrozenReport(
  owner: StateOwner,
  session: SendSession,
  post: HttpPost,
  options?: DispatchOptions,
): Promise<ReportDeliveryOutcome> {
  return dispatchFrozenReport(owner, session, post, options);
}
