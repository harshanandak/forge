export const SNAPSHOT_REV_PATTERN: RegExp = /^sha256:[0-9a-f]{64}$/;
export const SNAPSHOT_REV_INVALID_MESSAGE =
  "snapshot_rev must be sha256:<64 lowercase hex characters>";
export const STALE_SNAPSHOT_MAX_ITEMS = 20;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function computeSnapshotRev(
  incarnation: string,
  visibility: string,
  activeDecisions: readonly {
    readonly id: string;
    readonly revision: number;
  }[],
  sha256: (text: string) => string,
): string {
  const decisions = [...activeDecisions]
    .sort((a, b) => cmp(a.id, b.id) || a.revision - b.revision)
    .map(({ id, revision }) => ({ id, revision }));
  const payload = JSON.stringify({ incarnation, visibility, decisions });
  return `sha256:${sha256(payload)}`;
}
