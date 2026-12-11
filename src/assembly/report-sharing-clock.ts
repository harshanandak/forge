import type { StateOwner } from "../core/state/index.ts";
import type { StateRecord } from "../generated/types.ts";
import { record } from "../surface/dispatch.ts";

const DAY_MS = 86_400_000;
const DAY_LIMIT = Date.UTC(10_000, 0, 1) / DAY_MS;

export const SHARING_CLOCK_KEY = "clock";

export interface SharingClock {
  readonly version: 1;
  readonly epoch: number;
  readonly day: number;
}

export interface ReadSharingClock {
  readonly record: StateRecord;
  readonly value: SharingClock;
}

function validClockDay(day: unknown): day is number {
  return (
    typeof day === "number" &&
    Number.isInteger(day) &&
    day >= 0 &&
    day < DAY_LIMIT
  );
}

export function sharingClockValue(epoch: number, day: number): SharingClock {
  return { version: 1, epoch, day };
}

export function parseSharingClock(
  value: unknown,
  epoch: number,
  startDay: number,
): SharingClock | undefined {
  const fields = record(value);
  const day = fields?.day;
  if (
    !fields ||
    Object.keys(fields).length !== 3 ||
    fields.version !== 1 ||
    fields.epoch !== epoch ||
    !validClockDay(day) ||
    day < startDay
  )
    return undefined;
  return { version: 1, epoch, day };
}

export function readSharingClock(
  owner: StateOwner,
  namespace: string,
  epoch: number,
  startDay: number,
): ReadSharingClock | undefined {
  const stored = owner.get(namespace, SHARING_CLOCK_KEY);
  const value = parseSharingClock(stored?.value, epoch, startDay);
  return stored && value ? { record: stored, value } : undefined;
}
