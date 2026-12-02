import { lockHostIdentity } from "../adapters/fs/clone-files.ts";
import { processIsGone } from "../adapters/process/index.ts";
import type { StateOwner } from "../core/state/index.ts";
import { digest, refuse } from "../core/trust/index.ts";
import { record } from "../surface/dispatch.ts";
import { REPORT_ACTOR } from "./reports.ts";

const NAMESPACE = "~builtin/forge-report-posting-v1";
const flights = new Map<string, Promise<void>>();
type Fields = Readonly<Record<string, unknown>>;
type Reader = Pick<StateOwner, "get">;
type Claim = {
  readonly revision: number;
  readonly target: string;
  readonly hash: string;
};

interface ReportJournal {
  readonly previous: Fields | undefined;
  readonly active: boolean;
  readonly commentId: string | undefined;
  save(value: Fields): void;
  begin(claim: Claim): void;
  allocated(commentId: string): void;
  reconcile(reader: Reader, target: string, issue: string): string | undefined;
}

export async function serializeReportDelivery(
  lock: string,
  deliver: () => Promise<void>,
): Promise<void> {
  const flight = Promise.resolve(flights.get(lock))
    .then(deliver)
    .catch(() => undefined);
  flights.set(lock, flight);
  await flight;
  if (flights.get(lock) === flight) flights.delete(lock);
}

export function matchesReportComment(
  reader: Reader,
  issue: string,
  key: string,
  hash: unknown,
): boolean {
  const id = `work-${issue.slice(issue.lastIndexOf("-") + 1)}`;
  if (!key.startsWith(`comment:${id}:`)) return false;
  const row = reader.get("forge/work", key);
  if (row?.key !== key) return false;
  const { id: actual, body } = record(row.value) ?? {};
  return actual === id && typeof body === "string" && digest(body) === hash;
}

export function openReportJournal(
  owner: StateOwner,
  key: string,
): ReportJournal {
  let row = owner.get(NAMESPACE, key);
  const previous = record(row?.value);
  const machine = lockHostIdentity();
  const { status, pid } = previous ?? {};
  const pending = status === "pending" || status === "appending";
  const local = machine !== "unknown" && previous?.machine === machine;
  const gone = pending && local && processIsGone(pid);
  const active = pending && !gone;
  const holder = { machine, pid: process.pid };
  let claim: Claim | undefined;
  let commentId: string | undefined;
  const save = (value: Fields): void => {
    if (active) refuse("REVISION_CONFLICT", "Report delivery claim is active");
    row = owner.put(NAMESPACE, key, value, REPORT_ACTOR, {
      expectRevision: row?.revision ?? 0,
    });
  };
  return {
    previous,
    active,
    get commentId() {
      return commentId;
    },
    save,
    begin(next) {
      if (claim || next.revision <= Number(previous?.revision ?? 0))
        refuse("REVISION_CONFLICT", "Report revision already claimed");
      save({ ...next, ...holder, status: "pending" });
      claim = next;
    },
    allocated(key) {
      if (!claim || commentId)
        refuse("REVISION_CONFLICT", "Report allocation has no fresh claim");
      save({ ...claim, ...holder, status: "appending", commentId: key });
      commentId = key;
    },
    reconcile(reader, target, issue) {
      const oldKey = previous?.commentId;
      return !active &&
        (gone || status === "uncertain") &&
        previous?.target === target &&
        typeof oldKey === "string" &&
        matchesReportComment(reader, issue, oldKey, previous.hash)
        ? oldKey
        : undefined;
    },
  };
}
