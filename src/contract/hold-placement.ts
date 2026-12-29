export const HOLD_DEVICE_HEADER = "x-forge-hold-device";
export const WIRE_DEVICE: RegExp = /^[A-Za-z0-9][\w.:-]{0,127}$/;

export type HoldPlacement =
  | "not-recorded"
  | "unverified"
  | { readonly placedAt: string; readonly reportedDevice?: string };

const isTime = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const at = Date.parse(value);
  return !Number.isNaN(at) && new Date(at).toISOString() === value;
};

export function placementOf(value: unknown): HoldPlacement {
  if (value === undefined || value === "not-recorded") return "not-recorded";
  if (typeof value !== "object" || value === null) return "unverified";
  const { placedAt, reportedDevice } = value as Record<string, unknown>;
  if (!isTime(placedAt)) return "unverified";
  if (reportedDevice === undefined) return { placedAt };
  return typeof reportedDevice === "string" && WIRE_DEVICE.test(reportedDevice)
    ? { placedAt, reportedDevice }
    : "unverified";
}

export function placementText(placement: HoldPlacement): string {
  if (placement === "not-recorded")
    return "Who placed the hold was not recorded.";
  if (placement === "unverified")
    return "The record of who placed the hold could not be verified.";
  const { placedAt, reportedDevice } = placement;
  return reportedDevice === undefined
    ? `The hold was placed at ${placedAt}; device not reported.`
    : `The hold was placed at ${placedAt} from device "${reportedDevice}" (reported by the client, not verified).`;
}
