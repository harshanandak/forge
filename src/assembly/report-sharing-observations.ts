import {
  eligibleClosedDay,
  isWireRow,
  MAX_CLOSED_DAYS,
  MAX_COUNT,
  MAX_ROWS,
  publicContext,
  type FieldReportRow,
} from "../../field-reports/src/contract.ts";
import { redactReport } from "../blocks/report/redact.ts";
import type { ReportHost } from "../blocks/report/types.ts";
import type { StateOwner } from "../core/state/index.ts";
import { refuse } from "../core/trust/index.ts";
import { record } from "../surface/dispatch.ts";
import {
  readSharingClock,
  SHARING_CLOCK_KEY,
  sharingClockValue,
  validClockDay,
  type ReadSharingClock,
} from "./report-sharing-clock.ts";
import {
  currentSharing,
  SHARING_NAMESPACE,
  sharingDay,
  sharingTimestamp,
  validSharingDay,
} from "./report-sharing.ts";
import { REPORT_ACTOR } from "./reports.ts";

type Observation = Omit<FieldReportRow, "line">;
const MAX_PENDING_BYTES = 250 * 1024;
interface Day {
  day: number;
  rows: Observation[];
}

export type SharingSuppression =
  | string
  | undefined
  | {
      readonly DO_NOT_TRACK?: string;
      readonly FORGE_REPORTS_DEBUG?: string;
    };

function sharingSuppressed(input: SharingSuppression): boolean {
  const suppressors = typeof input === "object" ? input : {};
  const dnt = typeof input === "string" ? input : suppressors.DO_NOT_TRACK;
  const debug = suppressors.FORGE_REPORTS_DEBUG;
  return Boolean((dnt && dnt !== "0") || (debug && debug !== "0"));
}

interface SharingSnapshot extends ReturnType<typeof currentSharing> {
  pending: ReturnType<StateOwner["getPrivate"]>;
  days: Day[];
  day: number;
  clock: ReadSharingClock | undefined;
  reason: "off" | "do-not-track" | "clock" | "invalid-pending" | "ready";
}

function validPending(value: unknown, startDay: number): value is Day[] {
  if (!Array.isArray(value) || value.length > MAX_CLOSED_DAYS) return false;
  let previous = startDay - 1;
  for (const item of value as unknown[]) {
    const block = record(item);
    if (!block || Object.keys(block).length !== 2) return false;
    const { day, rows } = block;
    if (
      !validSharingDay(day) ||
      day <= previous ||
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
  dnt: SharingSuppression,
  now: number,
): SharingSnapshot {
  const current = currentSharing(owner);
  const optedOut = sharingSuppressed(dnt);
  const startDay = current.install?.startDay ?? 0;
  const reading = current.enabled && !optedOut;
  const pending = reading
    ? owner?.getPrivate(SHARING_NAMESPACE, "pending")
    : undefined;
  const stored = pending?.epoch === current.revision ? pending.value : [];
  const days = validPending(stored, startDay) ? stored : undefined;
  const storedClock =
    reading && owner
      ? readSharingClock(
          owner,
          SHARING_NAMESPACE,
          current.revision,
          startDay,
          days?.at(-1)?.day ?? 0,
        )
      : undefined;
  const clock =
    days === undefined && storedClock?.bootstrapped ? undefined : storedClock;
  const day = sharingDay(now);
  const invalidDay =
    !validClockDay(day) ||
    day <
      Math.max(days?.at(-1)?.day ?? 0, startDay, clock?.value.day ?? startDay);
  const reason = !current.enabled
    ? "off"
    : optedOut
      ? "do-not-track"
      : clock === undefined || clock.bootstrapped || invalidDay
        ? "clock"
        : days === undefined
          ? "invalid-pending"
          : "ready";
  return { ...current, pending, days: days ?? [], day, clock, reason };
}

export function sharingObserver(
  owner: StateOwner,
  dnt: SharingSuppression,
  host: ReportHost,
): ReportHost["observe"] {
  if (sharingSuppressed(dnt)) return;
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
  dnt: SharingSuppression,
  host: ReportHost,
  fingerprint: string,
  kind: FieldReportRow["kind"],
  expectedRevision?: number,
): void {
  try {
    owner.withoutBusyWait(() => {
      const { reason, revision, day, days, pending, clock } = sharingSnapshot(
        owner,
        dnt,
        host.now(),
      );
      if (
        clock === undefined ||
        !validClockDay(day) ||
        day < clock.value.day ||
        (reason !== "ready" && !(clock.bootstrapped && reason === "clock")) ||
        (expectedRevision !== undefined && revision !== expectedRevision)
      )
        return;
      if (redactReport(kind, host.labels) !== kind) return;
      const previous = days.at(-1);
      const closed = days.filter((entry) => eligibleClosedDay(entry.day, day));
      const hasToday = previous?.day === day;
      const dayCapacityFull = !hasToday && closed.length === MAX_CLOSED_DAYS;
      let next: Day[] | undefined;
      if (!dayCapacityFull) {
        const today: Day = hasToday && previous ? previous : { day, rows: [] };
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
          forgeVersion: publicContext(
            "forgeVersion",
            host.context.forgeVersion,
          ),
          os: publicContext("os", host.context.os),
          harness: publicContext("harness", host.context.harness),
          op: "unknown",
          code: "unknown",
        };
        const candidate: Day[] = [
          ...closed,
          {
            ...today,
            rows: [...today.rows.filter((item) => item !== existing), row],
          },
        ];
        if (Buffer.byteLength(JSON.stringify(candidate)) > MAX_PENDING_BYTES)
          return;
        next = candidate;
      }
      const advanceClock =
        (clock.bootstrapped || day > clock.value.day) &&
        (next !== undefined || dayCapacityFull);
      if (next === undefined && !advanceClock) return;
      const entries = advanceClock
        ? [
            {
              key: SHARING_CLOCK_KEY,
              expectRevision: clock.revision,
              value: sharingClockValue(revision, day),
            },
          ]
        : [];
      owner.putMany(SHARING_NAMESPACE, entries, REPORT_ACTOR, {
        readSet: [
          { key: "policy", expectRevision: revision },
          ...(advanceClock
            ? []
            : [{ key: SHARING_CLOCK_KEY, expectRevision: clock.revision }]),
        ],
        private:
          next === undefined
            ? []
            : [{ key: "pending", epoch: revision, value: next }],
        appendEntries: () => {
          const latest = owner.getPrivate(SHARING_NAMESPACE, "pending");
          if (JSON.stringify(latest) !== JSON.stringify(pending))
            refuse(
              "REVISION_CONFLICT",
              "Pending sharing observations changed.",
            );
          return [];
        },
      });
    });
  } catch {
    return;
  }
}
