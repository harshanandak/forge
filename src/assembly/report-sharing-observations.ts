import {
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
import {
  currentSharing,
  SHARING_NAMESPACE,
  sharingDay,
  sharingIdentity,
  sharingTimestamp,
} from "./report-sharing.ts";
import { REPORT_ACTOR } from "./reports.ts";

type Observation = Omit<FieldReportRow, "line">;
interface Day {
  day: number;
  installId: string;
  rows: Observation[];
}

interface SharingSnapshot extends ReturnType<typeof currentSharing> {
  pending: ReturnType<StateOwner["get"]>;
  days: Day[];
  day: number;
  reason: "off" | "do-not-track" | "clock" | "ready";
}

export function sharingSnapshot(
  owner: StateOwner | undefined,
  dnt: string | undefined,
  now: number,
): SharingSnapshot {
  const current = currentSharing(owner);
  const optedOut = Boolean(dnt && dnt !== "0");
  const pending =
    current.enabled && !optedOut
      ? owner?.get(SHARING_NAMESPACE, "pending")
      : undefined;
  const days = Array.isArray(pending?.value) ? (pending.value as Day[]) : [];
  const day = sharingDay(now);
  const invalidDay =
    !Number.isInteger(day) ||
    day < (days.at(-1)?.day ?? current.install?.day ?? 0);
  const reason = !current.enabled
    ? "off"
    : optedOut
      ? "do-not-track"
      : invalidDay
        ? "clock"
        : "ready";
  return { ...current, pending, days, day, reason };
}

export function observeSharing(
  owner: StateOwner,
  dnt: string | undefined,
  host: ReportHost,
  fingerprint: string,
  kind: FieldReportRow["kind"],
): void {
  try {
    owner.withoutBusyWait(() => {
      const { reason, install, revision, identity, day, days, pending } =
        sharingSnapshot(owner, dnt, host.now());
      if (reason !== "ready" || !install) return;
      const line = publicLine(kind);
      if (redactReport(line, host.labels) !== line) return;
      const rotated = sharingIdentity(day, install);
      const previous = days.at(-1);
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
        ...days.filter((entry) => entry.day < day && entry.day > day - 7),
        {
          ...today,
          rows: [...today.rows.filter((item) => item !== existing), row],
        },
      ];
      if (Buffer.byteLength(JSON.stringify(next)) > 250 * 1024) return;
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
