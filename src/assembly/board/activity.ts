import type { BatchEntry, ExtendedStateClient } from "../../ports/state.ts";

export const activityOrder = (id: string): string =>
  id.length.toString().padStart(3, "0") + id;
const node = (scope: string, path: string) =>
  `activity:${scope}:${path.slice(0, -1)}:${path.at(-1)}`;

export function activityEntries(
  owner: ExtendedStateClient,
  scope: string,
  id: string,
  previous?: string,
): BatchEntry[] {
  const added = activityOrder(id);
  const removed = previous ? activityOrder(previous) : "";
  const entries: BatchEntry[] = [];
  for (const delta of [1, -1]) {
    const [path, other] = delta === 1 ? [added, removed] : [removed, added];
    for (let depth = 1; depth <= path.length; depth++) {
      const edge = path.slice(0, depth);
      if (other.startsWith(edge)) continue;
      const key = node(scope, edge);
      const row = owner.get(key);
      entries.push({
        key,
        value: Number(row?.value ?? 0) + delta,
        expectRevision: row?.revision ?? 0,
      });
    }
  }
  return entries;
}

export function* activeIds(
  owner: ExtendedStateClient,
  scope: string,
  bound: string | null,
  descending: boolean,
  path = "",
): Generator<string> {
  const prefix = `activity:${scope}:${path}`;
  for (const row of owner.listRange({
    from: prefix + ":",
    to: prefix + ";",
    descending,
    limit: 10,
  })) {
    if (!row.value) continue;
    const next = path + row.key.at(-1);
    const terminal = next.length === Number(next.slice(0, 3)) + 3;
    if (bound !== null) {
      const pivot = bound.slice(0, next.length);
      if (descending ? next > pivot : next < pivot) continue;
      if (terminal && next === bound) continue;
    }
    if (terminal) yield next.slice(3);
    else yield* activeIds(owner, scope, bound, descending, next);
  }
}
