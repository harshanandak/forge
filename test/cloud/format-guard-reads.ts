export const GUARD_TABLE_PROBE =
  "SELECT name FROM sqlite_schema WHERE type='table' AND name=?";
export const GUARD_MARKER_READ =
  "SELECT value FROM domain_cloud_pragma WHERE name=?";

export const STAMPED_GUARD_COST = {
  rows: 2,
  bytes: Buffer.byteLength("domain_cloud_pragma") + 8,
} as const;

export function stripGuardReads(calls: readonly string[]): string[] {
  if (calls[0] !== GUARD_TABLE_PROBE) return [...calls];
  const rest = calls.slice(1);
  if (rest[0] === GUARD_MARKER_READ) return rest.slice(1);
  return rest;
}
