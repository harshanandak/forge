import {
  eligibleClosedDay,
  isWireRow,
  MAX_CLOSED_DAYS,
  MAX_COUNT,
  MAX_ROWS,
  publicContext,
  publicLine,
  type FieldReportRow,
} from "../../field-reports/src/contract.ts";
import { redactReport } from "../blocks/report/redact.ts";
import type { ReportHost } from "../blocks/report/types.ts";
import type { StateOwner } from "../core/state/index.ts";
import type { BatchEntry } from "../ports/state.ts";
import { record } from "../surface/dispatch.ts";
import {
  currentSharing,
  SHARING_NAMESPACE,
  sharingDay,
  sharingIdentity,
  sharingTimestamp,
  validSharingDay,
  validSharingId,
} from "./report-sharing.ts";
import { REPORT_ACTOR } from "./reports.ts";

type Observation = Omit<FieldReportRow, "line">;
const MAX_PENDING_BYTES = 250 * 1024;
interface Day {
  day: number;
  installId: string;
  rows: Observation[];
}

interface SharingSnapshot extends ReturnType<typeof currentSharing> {
  pending: ReturnType<StateOwner["get"]>;
  days: Day[];
  day: number;
  reason: "off" | "do-not-track" | "clock" | "invalid-pending" | "ready";
}

function validPending(value: unknown): value is Day[] {
  if (!Array.isArray(value) || value.length > MAX_CLOSED_DAYS) return false;
  let previous = -1;
  for (const item of value as unknown[]) {
    const block = record(item);
    if (!block || Object.keys(block).length !== 3) return false;
    const { day, installId, rows } = block;
    if (
      !validSharingDay(day) ||
      day <= previous ||
      !validSharingId(installId) ||
      !Array.isArray(rows) ||
      rows.length < 1 ||
      rows.length > MAX_ROWS
    )
      return false;
    previous = day;
    const midnight = sharingTimestamp(day);
    const fingerprints = new Set<string>();
    for (const item of rows as unknown[]) {
      const row = record(item);
      if (
        !row ||
        Object.hasOwn(row, "line") ||
        !isWireRow({ ...row, line: "" }) ||
        row.firstSeen !== midnight ||
        row.lastSeen !== midnight ||
        typeof row.fingerprint !== "string" ||
        fingerprints.has(row.fingerprint)
      )
        return false;
      fingerprints.add(row.fingerprint);
    }
  }
  return Buffer.byteLength(JSON.stringify(value)) <= MAX_PENDING_BYTES;
}

export function sharingSnapshot(
  owner: StateOwner | undefined,
  dnt: string | undefined,
  now: number,
): SharingSnapshot {
  const records = owner?.list(SHARING_NAMESPACE) ?? [];
  const current = currentSharing(owner, records);
  const optedOut = Boolean(dnt && dnt !== "0");
  const pending =
    current.enabled && !optedOut
      ? records.find(({ key }) => key === "pending")
      : undefined;
  const stored = pending?.value ?? [];
  const days = validPending(stored) ? stored : undefined;
  const day = sharingDay(now);
  const invalidDay =
    !Number.isInteger(day) ||
    day < Math.max(days?.at(-1)?.day ?? 0, current.install?.day ?? 0);
  const reason = !current.enabled
    ? "off"
    : optedOut
      ? "do-not-track"
      : invalidDay
        ? "clock"
        : days === undefined
          ? "invalid-pending"
          : "ready";
  return { ...current, pending, days: days ?? [], day, reason };
}

export function sharingObserver(
  owner: StateOwner,
  dnt: string | undefined,
  host: ReportHost,
): ReportHost["observe"] {
  if (dnt && dnt !== "0") return;
  try {
    const { enabled, revision } = owner.withoutBusyWait(() =>
      currentSharing(owner),
    );
    if (enabled)
      return (fingerprint, kind) =>
        observeSharing(owner, dnt, host, fingerprint, kind, revision);
  } catch {
    return;
  }
}

export function observeSharing(
  owner: StateOwner,
  dnt: string | undefined,
  host: ReportHost,
  fingerprint: string,
  kind: FieldReportRow["kind"],
  expectedRevision?: number,
): void {
  try {
    owner.withoutBusyWait(() => {
      const { reason, install, revision, identity, day, days, pending } =
        sharingSnapshot(owner, dnt, host.now());
      if (
        reason !== "ready" ||
        !install ||
        (expectedRevision !== undefined && revision !== expectedRevision)
      )
        return;
      const line = publicLine(kind);
      if (redactReport(line, host.labels) !== line) return;
      const previous = days.at(-1);
      const closed = days.filter((entry) => eligibleClosedDay(entry.day, day));
      if (closed.length === MAX_CLOSED_DAYS) return;
      const rotated = sharingIdentity(day, install);
      const today =
        previous?.day === day
          ? previous
          : { day, installId: rotated.id, rows: [] };
      const existing = today.rows.find(
        (row) => row.fingerprint === fingerprint,
      );
      if (
        existing?.count === MAX_COUNT ||
        (!existing && today.rows.length >= MAX_ROWS)
      )
        return;
      const midnight = sharingTimestamp(day);
      const row: Observation = {
        fingerprint,
        kind,
        count: (existing?.count ?? 0) + 1,
        firstSeen: midnight,
        lastSeen: midnight,
        forgeVersion: publicContext("forgeVersion", host.context.forgeVersion),
        os: publicContext("os", host.context.os),
        harness: publicContext("harness", host.context.harness),
        op: "unknown",
        code: "unknown",
      };
      const next = [
        ...closed,
        {
          ...today,
          rows: [...today.rows.filter((item) => item !== existing), row],
        },
      ];
      if (Buffer.byteLength(JSON.stringify(next)) > MAX_PENDING_BYTES) return;
      const writes: BatchEntry[] = [
        { key: "pending", value: next, expectRevision: pending?.revision ?? 0 },
      ];
      if (rotated !== install && identity)
        writes.push({
          key: "identity",
          value: rotated,
          expectRevision: identity.revision,
        });
      owner.putMany(SHARING_NAMESPACE, writes, REPORT_ACTOR, {
        readSet: [{ key: "policy", expectRevision: revision }],
      });
    });
  } catch {
    return;
  }
}
