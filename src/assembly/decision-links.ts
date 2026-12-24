import { issueIds, numberOf } from "./issue-ids.ts";

type Rec = Readonly<Record<string, unknown>>;
const obj = (v: unknown): Rec | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Rec)
    : undefined;
const arr = (v: unknown): readonly unknown[] =>
  Array.isArray(v) ? (v as readonly unknown[]) : [];
export const decisionText = (d: Rec): string =>
  [...arr(d.evidence), ...arr(d.rawTrail)]
    .filter((s): s is string => typeof s === "string")
    .join(" ");

export async function withPredecessorLinks(
  adopted: readonly unknown[],
  readSuperseded: () => Promise<readonly unknown[]>,
  options?: { readonly allSuccessors?: boolean },
): Promise<readonly unknown[]> {
  const needsHistory = (row: unknown) => {
    const d = obj(row);
    return (
      typeof d?.supersedes === "string" &&
      (options?.allSuccessors === true || arr(d.pendingDocTargets).length > 0)
    );
  };
  if (!adopted.some(needsHistory)) return adopted;
  const older = new Map(
    (await readSuperseded()).map((row) => [obj(row)?.id, obj(row)] as const),
  );
  return adopted.map((row) => {
    if (!needsHistory(row)) return row;
    const d = obj(row)!;
    const evidence = [...arr(d.evidence)];
    const seen = new Set<unknown>([d.id]);
    let id = d.supersedes;
    while (typeof id === "string" && !seen.has(id)) {
      seen.add(id);
      const previous = older.get(id);
      if (previous === undefined)
        throw new Error(`Superseded decision ${id} could not be read`);
      evidence.push(...arr(previous.evidence), ...arr(previous.rawTrail));
      id = previous.supersedes;
    }
    return { ...d, evidence };
  });
}

export async function matchAdoptedDecisions(
  rows: readonly unknown[],
  ids: readonly string[],
  readIssue: (id: string) => Promise<Rec | undefined>,
): Promise<Rec[]> {
  const found: Rec[] = [];
  for (const row of rows) {
    const d = obj(row);
    if (d?.status !== "adopted" || typeof d.id !== "string") continue;
    let hit = false;
    if (ids.length > 0) {
      for (const named of issueIds(decisionText(d))) {
        if (ids.includes(named)) {
          hit = true;
          break;
        }
        if (
          ids.some((id) => numberOf(id) === numberOf(named)) &&
          ids.includes(String((await readIssue(named))?.id))
        ) {
          hit = true;
          break;
        }
      }
    }
    if (hit) found.push(d);
  }
  return found;
}
