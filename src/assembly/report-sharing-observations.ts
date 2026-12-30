import {
  requireReport,
  reportAvailable,
  type ReportKind,
  type ReportHost,
} from "../registration.ts";
import {
  eligibleClosedDay,
  isWireRow,
  MAX_CLOSED_DAYS,
  MAX_COUNT,
  MAX_ROWS,
  MAX_USAGE_COUNT,
  MAX_USAGE_KEYS,
  publicContext,
  type FieldReportRow,
} from "../../field-reports/src/contract.ts";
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
import { LocalState } from "./state.ts";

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
      readonly FORGE_NO_TELEMETRY?: string;
    };

function sharingSuppressed(input: SharingSuppression): boolean {
  const suppressors = typeof input === "object" ? input : {};
  const dnt = typeof input === "string" ? input : suppressors.DO_NOT_TRACK;
  const debug = suppressors.FORGE_REPORTS_DEBUG;
  const noTelemetry = suppressors.FORGE_NO_TELEMETRY;
  return Boolean(
    (dnt && dnt !== "0") ||
    (debug && debug !== "0") ||
    (noTelemetry && noTelemetry !== "0"),
  );
}

export interface UsageDay {
  day: number;
  opCounts: Record<string, number>;
}
const USAGE_OP_KEY =
  /^(other|[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/u;
export function usageKeyFor(
  op: string | undefined,
  allowlist: ReadonlySet<string>,
): string {
  return op !== undefined &&
    op.length <= 43 &&
    USAGE_OP_KEY.test(op) &&
    allowlist.has(op)
    ? op
    : "other";
}
function validUsage(value: unknown, startDay: number): value is UsageDay[] {
  if (!Array.isArray(value) || value.length > MAX_CLOSED_DAYS + 1) return false;
  let previous = startDay - 1;
  for (const item of value as unknown[]) {
    const block = record(item);
    if (!block || Object.keys(block).length !== 2) return false;
    const { day, opCounts } = block;
    const counts = record(opCounts);
    if (!validSharingDay(day) || day <= previous || !counts) return false;
    previous = day;
    const entries = Object.entries(counts);
    if (entries.length < 1 || entries.length > MAX_USAGE_KEYS) return false;
    for (const [op, count] of entries) {
      if (
        op.length > 43 ||
        !USAGE_OP_KEY.test(op) ||
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < 1 ||
        count > MAX_USAGE_COUNT
      )
        return false;
    }
  }
  return Buffer.byteLength(JSON.stringify(value)) <= MAX_PENDING_BYTES;
}

interface SharingSnapshot extends ReturnType<typeof currentSharing> {
  pending: ReturnType<StateOwner["getPrivate"]>;
  days: Day[];
  usage: ReturnType<StateOwner["getPrivate"]>;
  usageDays: UsageDay[];
  usageInvalid: boolean;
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
  const usage = reading
    ? owner?.getPrivate(SHARING_NAMESPACE, "usage")
    : undefined;
  const storedUsage = usage?.epoch === current.revision ? usage.value : [];
  const usageValid = validUsage(storedUsage, startDay);
  const usageDays = usageValid ? storedUsage : [];
  const usageInvalid =
    !usageValid && usage?.epoch === current.revision && usage.value != null;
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
  return {
    ...current,
    pending,
    days: days ?? [],
    usage,
    usageDays,
    usageInvalid,
    day,
    clock,
    reason,
  };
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
  kind: ReportKind,
  expectedRevision?: number,
): void {
  try {
    if (!reportAvailable()) return;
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
      if (
        kind === "friction" ||
        requireReport().redactReport(kind, host.labels) !== kind
      )
        return;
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

export function observeOpUsage(
  owner: StateOwner,
  dnt: SharingSuppression,
  now: number,
  op: string | undefined,
  allowlist: ReadonlySet<string>,
): void {
  if (sharingSuppressed(dnt)) return;
  try {
    if (!reportAvailable()) return;
    owner.withoutBusyWait(() => {
      const snapshot = sharingSnapshot(owner, dnt, now);
      const { reason, revision, day, clock, usageDays, usageInvalid } =
        snapshot;
      if (
        !snapshot.enabled ||
        usageInvalid ||
        clock === undefined ||
        !validClockDay(day) ||
        day < clock.value.day ||
        (reason !== "ready" && !(clock.bootstrapped && reason === "clock"))
      )
        return;
      if (usageDays.some((entry) => entry.day > day)) return;
      const kept = usageDays.filter(
        (entry) => entry.day === day || eligibleClosedDay(entry.day, day),
      );
      const today = kept.find((entry) => entry.day === day);
      const counts = { ...(today?.opCounts ?? {}) };
      let key = usageKeyFor(op, allowlist);
      if (
        !Object.hasOwn(counts, key) &&
        Object.keys(counts).length >= MAX_USAGE_KEYS
      ) {
        if (key !== "other" && Object.hasOwn(counts, "other")) key = "other";
        else return;
      }
      const currentCount = counts[key] ?? 0;
      const pruned = kept.length !== usageDays.length;
      if (currentCount >= MAX_USAGE_COUNT && !pruned) return;
      counts[key] = Math.min(currentCount + 1, MAX_USAGE_COUNT);
      const candidate: UsageDay[] = [
        ...kept.filter((entry) => entry.day !== day),
        { day, opCounts: counts },
      ];
      if (Buffer.byteLength(JSON.stringify(candidate)) > MAX_PENDING_BYTES)
        return;
      const advanceClock = clock.bootstrapped || day > clock.value.day;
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
        private: [{ key: "usage", epoch: revision, value: candidate }],
        appendEntries: () => {
          const latest = owner.getPrivate(SHARING_NAMESPACE, "usage");
          if (JSON.stringify(latest) !== JSON.stringify(snapshot.usage))
            refuse("REVISION_CONFLICT", "Pending sharing usage changed.");
          return [];
        },
      });
    });
  } catch {
    return;
  }
}

export async function countSharedOpUsage(
  deviceRoot: string,
  dnt: SharingSuppression,
  signal: AbortSignal | undefined,
  op: string | undefined,
  allowlist: ReadonlySet<string>,
): Promise<void> {
  if (sharingSuppressed(dnt)) return;
  try {
    const reader = LocalState.deviceRecords(deviceRoot, true);
    try {
      const owner = await reader.open(false, signal);
      if (!owner || !currentSharing(owner).enabled) return;
    } finally {
      await reader.close();
    }
    const writer = LocalState.deviceRecords(deviceRoot, false, "skip");
    try {
      const lease = await writer.acquire(true, signal);
      try {
        if (lease.value)
          observeOpUsage(lease.value, dnt, Date.now(), op, allowlist);
      } finally {
        await lease.close();
      }
    } finally {
      await writer.close();
    }
  } catch {
    return;
  }
}
