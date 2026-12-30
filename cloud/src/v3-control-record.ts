import type { LaneControlGlobal } from "../../src/hosted/families.ts";
import { hosted } from "./hosted-registration.ts";
import { isObject } from "../../src/core/config/pointer.ts";
import { isNat, keysOf } from "./v3-authority.ts";
const text = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 256 &&
  value.trim() === value &&
  !/[\p{Cc}]/u.test(value);
const time = (value: unknown): value is string =>
  typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) &&
  new Date(value).toJSON() ===
    (value.length === 20 ? value.replace("Z", ".000Z") : value);

export const globalKeys = "epoch,incarnation,resumeAllEpoch,stopAll,version";
export const issueKeys = "epoch,id,incarnation,stoppedAt,version";
export function storedControl(
  global: unknown,
  issue?: unknown,
  scope?: { id: string },
) {
  const lanes = hosted.workRecords?.lanes;
  if (lanes) return lanes.read(global, issue, scope).ok;
  if (
    !isObject(global) ||
    keysOf(global) !== globalKeys ||
    global.version !== 1 ||
    !text(global.incarnation) ||
    !isNat(global.epoch) ||
    !isNat(global.resumeAllEpoch) ||
    global.resumeAllEpoch > global.epoch ||
    (global.stopAll !== null &&
      (!time(global.stopAll) || global.resumeAllEpoch === global.epoch))
  )
    return false;
  if (
    scope &&
    (keysOf(scope) !== "id" || !text(scope.id) || !/^work-\d+$/.test(scope.id))
  )
    return false;
  if (issue == null) return true;
  return (
    isObject(issue) &&
    keysOf(issue) === issueKeys &&
    issue.version === 1 &&
    issue.incarnation === global.incarnation &&
    (!scope || issue.id === scope.id) &&
    text(issue.id) &&
    /^work-\d+$/.test(issue.id) &&
    isNat(issue.epoch) &&
    issue.epoch > 0 &&
    issue.epoch <= global.epoch &&
    (issue.stoppedAt === null || time(issue.stoppedAt))
  );
}
export function activationStop(
  incarnation: string,
  now: string,
): LaneControlGlobal | undefined {
  const lanes = hosted.workRecords?.lanes;
  if (!lanes)
    return text(incarnation) && time(now)
      ? { version: 1, incarnation, epoch: 1, resumeAllEpoch: 0, stopAll: now }
      : undefined;
  const stop = lanes.transition(
    { version: 1, incarnation, epoch: 0, resumeAllEpoch: 0, stopAll: null },
    undefined,
    { action: "stop", scope: { all: true } },
    { project: incarnation, policyIdentity: "restore.activate", now },
  );
  return stop.ok ? stop.result.candidate.global : undefined;
}
export function replayResume(
  stopped: LaneControlGlobal,
  now: string,
  expiresAt: string,
) {
  if (
    !time(now) ||
    !time(expiresAt) ||
    Date.parse(expiresAt) <= Date.parse(now) ||
    stopped.epoch === Number.MAX_SAFE_INTEGER
  )
    return;
  const epoch = stopped.epoch + 1;
  return { ...stopped, epoch, resumeAllEpoch: epoch, stopAll: null };
}
