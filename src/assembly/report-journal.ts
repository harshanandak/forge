import { lockHostIdentity } from "../adapters/fs/clone-files.ts";
import {
  processIsGone,
  processScope,
  processStartTime,
} from "../adapters/process/index.ts";
import type { StateOwner } from "../core/state/index.ts";
import { digest, refuse } from "../core/trust/index.ts";
import { record } from "../surface/dispatch.ts";
import { REPORT_ACTOR } from "./reports.ts";

const NAMESPACE = "~builtin/forge-report-posting-v1";
type Fields = Readonly<Record<string, unknown>>;
type Reader = Pick<StateOwner, "get">;
type Claim = { revision: number; target: string; hash: string };

interface ReportJournal {
  readonly previous: Fields | undefined;
  readonly active: boolean;
  save(value: Fields): void;
  begin(claim: Claim): (commentId: string) => undefined;
  reconcile(reader: Reader, target: string, issue: string): string | undefined;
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
  const scope = processScope();
  const local = Boolean(scope) && previous?.scope === scope;
  const sameHost = machine !== "unknown" && previous?.machine === machine;
  const gone =
    pending && local && sameHost && processIsGone(pid, previous.started);
  const active = pending && !gone;
  const started = processStartTime(process.pid);
  const holder = {
    machine,
    pid: process.pid,
    scope: scope ?? null,
    started: started ?? null,
  };
  const save = (value: Fields): void => {
    if (active) refuse("REVISION_CONFLICT", "Report delivery claim is active");
    const prior = record(row?.value);
    const unresolved =
      prior?.status === "uncertain" || prior?.status === "appending";
    const receipt =
      value.status === "failed" && unresolved ? `failed/${key}` : key;
    const before = receipt === key ? row : owner.get(NAMESPACE, receipt);
    const written = owner.put(NAMESPACE, receipt, value, REPORT_ACTOR, {
      expectRevision: before?.revision ?? 0,
    });
    if (receipt === key) row = written;
  };
  return {
    previous,
    active,
    save,
    begin(claim) {
      if (claim.revision <= Number(record(row?.value)?.revision ?? 0))
        refuse("REVISION_CONFLICT", "Report revision already claimed");
      const pinned = { ...claim, ...holder };
      save({ ...pinned, status: "pending" });
      const revision = row?.revision;
      return (commentId) => {
        if (row?.revision !== revision)
          refuse("REVISION_CONFLICT", "Report allocation claim changed");
        save({ ...pinned, status: "appending", commentId });
      };
    },
    reconcile(reader, target, issue) {
      const oldKey = previous?.commentId;
      if (previous?.target !== target || typeof oldKey !== "string") return;
      if (gone || status === "uncertain")
        return matchesReportComment(reader, issue, oldKey, previous.hash)
          ? oldKey
          : undefined;
    },
  };
}
