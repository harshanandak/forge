import type {
  ExtendedStateClient,
  StateEvent,
  StateRecord,
} from "../../contract/author.ts";
import type { Actor } from "../../generated/types.ts";

export type HistoryLevel = "device" | "project";
export type HistorySource = {
  readonly level: HistoryLevel;
  readonly origin:
    | { readonly level: "device" }
    | {
        readonly level: "project";
        readonly project: { readonly id: string; readonly name: string };
      };
  readonly prefix: string;
  readonly state: ExtendedStateClient;
  readonly readOnly: boolean;
};
export type HistoryNoteValue = {
  readonly text: string;
  readonly textAt?: string;
  readonly scope?: string;
  readonly kind?: string;
  readonly date?: string;
  readonly rawTrail?: readonly string[];
  readonly tags: readonly string[];
  readonly links: readonly string[];
  readonly previous: readonly {
    revision: number;
    text: string;
    at?: string | undefined;
  }[];
  readonly textRevision?: number;
  readonly deleted?: true;
  readonly proposedForget?: true;
  readonly movedTo?: string;
  readonly approval?: unknown;
  readonly status?: string;
};
export type HistoryServices = {
  readonly state: ExtendedStateClient;
  readonly levels: { inProject: boolean; defaultScope?: string | undefined };
  readonly crypto: { sha256(text: string): string };
};
export type HistoryNote = {
  readonly id: string;
  readonly number: number;
  readonly value: HistoryNoteValue;
  readonly record: StateRecord;
};
export type HistoryDeps = {
  ownProject(s: HistoryServices): Promise<HistorySource | undefined>;
  sourceFor(
    s: HistoryServices,
    id: string,
  ): Promise<
    { source: HistorySource; number: number } | { ref: string; status: string }
  >;
  followMoved(
    source: HistorySource,
    record: StateRecord,
    project?: HistorySource,
  ):
    | (HistoryNote & { source: HistorySource; movedFrom?: string })
    | { status: "moved"; to: string; next: string };
  noteKey(n: number): string;
  label(source: HistorySource): Record<string, unknown>;
  fence(text: string, source: string, at?: string): unknown;
  audit(approval: unknown, source: string): Record<string, unknown>;
  qualified(id: string): string;
  qualifiedLinks(links: readonly string[]): string[];
  canonical(value: unknown): string;
};

type Snapshot = {
  revision: number;
  at?: string;
  actor?: Actor;
  source: "event" | "record";
  wasForgotten?: true;
  value?: HistoryNoteValue;
  text: string;
};

const COMPARE = [
  "scope",
  "tags",
  "links",
  "kind",
  "date",
  "rawTrail",
  "status",
  "proposedForget",
] as const;

export function isCheckpointRequired(error: unknown): boolean {
  const msg =
    error instanceof Error
      ? error.message
      : (error as { error?: { message?: unknown } } | null)?.error?.message;
  return typeof msg === "string" && msg.includes("CHECKPOINT_REQUIRED");
}

export const actorOf = (actor: Actor): Actor => ({
  kind: actor.kind,
  id: actor.id,
});

export const eventValue = (event: StateEvent): HistoryNoteValue | undefined =>
  typeof event.data === "object" && event.data !== null
    ? (event.data as HistoryNoteValue)
    : undefined;

export async function memoryDiff(
  args: {
    input: { id: string; from?: number; to?: number };
    services: HistoryServices;
  },
  deps: HistoryDeps,
): Promise<Record<string, unknown>> {
  const { input, services } = args;
  const requested = deps.qualified(input.id);
  const found = await deps.sourceFor(services, requested);
  if ("status" in found)
    return found.status === "not_found"
      ? { status: "not_found" }
      : { status: "unavailable", project: found.ref };
  const initial = found.source.state.get(deps.noteKey(found.number));
  if (!initial) return { status: "not_found" };
  const resolved = deps.followMoved(
    found.source,
    initial,
    (initial.value as HistoryNoteValue).movedTo !== undefined &&
      services.levels.inProject
      ? await deps.ownProject(services)
      : undefined,
  );
  if ("status" in resolved) return resolved;
  const { source, record, value, id, movedFrom } = resolved;
  if (value.deleted === true)
    return {
      status: "forgotten",
      ...deps.audit(value.approval, `memory:${requested}`),
    };

  let compacted = false;
  let events: readonly StateEvent[] = [];
  try {
    events = source.state.history({ key: record.key, limit: 1000 });
  } catch (error) {
    if (!isCheckpointRequired(error)) throw error;
    compacted = true;
  }

  const stored = [
    ...value.previous,
    {
      revision: value.textRevision ?? record.revision,
      text: value.text,
      at: value.textAt ?? record.updatedAt,
    },
  ];
  const byRev = new Map(events.map((event) => [event.revision, event]));
  const load = (rev: number): Snapshot | undefined => {
    let event = byRev.get(rev);
    if (!event && !compacted && events.length === 1000) {
      const hit = source.state.history({
        key: record.key,
        before: rev + 1,
        limit: 1,
      })[0];
      if (hit?.revision === rev) event = hit;
    }
    if (event) {
      const snap = eventValue(event);
      const forgotten = snap?.deleted === true && snap.movedTo === undefined;
      return {
        revision: event.revision,
        at: event.at,
        actor: actorOf(event.actor),
        source: "event",
        ...(forgotten ? { wasForgotten: true as const } : {}),
        ...(snap && !forgotten ? { value: snap } : {}),
        text: forgotten ? "" : (snap?.text ?? ""),
      };
    }
    const version = stored.find((entry) => entry.revision === rev);
    if (!version) return undefined;
    const knownActor =
      rev === record.revision &&
      (value.textRevision === undefined ||
        value.textRevision === record.revision);
    return {
      revision: rev,
      ...(version.at === undefined ? {} : { at: version.at }),
      ...(knownActor ? { actor: actorOf(record.updatedBy) } : {}),
      source: "record",
      text: version.text,
    };
  };

  const toRev =
    input.to ??
    (!compacted && events[0]
      ? events[0].revision
      : (stored.at(-1)?.revision ?? record.revision));
  const fromRev =
    input.from ??
    (input.to !== undefined
      ? Math.max(1, input.to - 1)
      : !compacted && events[1]
        ? events[1].revision
        : !compacted && events[0]
          ? events[0].revision
          : (stored.at(-2)?.revision ?? toRev));
  const fromSnap = load(fromRev);
  const toSnap = load(toRev);
  if (!fromSnap || !toSnap)
    return {
      status: "version_unavailable",
      id,
      ...deps.label(source),
      ...(movedFrom === undefined ? {} : { movedFrom }),
      missing: [fromRev, ...(toRev === fromRev ? [] : [toRev])].filter((rev) =>
        rev === fromRev ? !fromSnap : !toSnap,
      ),
      compacted,
    };

  const fields: Record<string, { before: unknown; after: unknown }> = {};
  if (fromSnap.text !== toSnap.text)
    fields.text = {
      before: deps.fence(
        fromSnap.text,
        `memory:${id}:r${fromSnap.revision}`,
        fromSnap.at,
      ),
      after: deps.fence(
        toSnap.text,
        `memory:${id}:r${toSnap.revision}`,
        toSnap.at,
      ),
    };
  const pick = (v: HistoryNoteValue, f: (typeof COMPARE)[number]) =>
    f === "links"
      ? deps.qualifiedLinks(v.links)
      : f === "tags"
        ? [...v.tags]
        : f === "rawTrail"
          ? [...(v.rawTrail ?? [])]
          : f === "proposedForget"
            ? v.proposedForget === true
            : (v[f] ?? null);
  if (fromSnap.value && toSnap.value)
    for (const f of COMPARE) {
      const before = pick(fromSnap.value, f);
      const after = pick(toSnap.value, f);
      if (deps.canonical(before) !== deps.canonical(after))
        fields[f] = { before, after };
    }
  const meta = (s: Snapshot) => ({
    revision: s.revision,
    ...(s.at === undefined ? {} : { at: s.at }),
    ...(s.actor === undefined ? {} : { actor: s.actor }),
    source: s.source,
    ...(s.wasForgotten ? { wasForgotten: true } : {}),
  });
  return {
    status: "found",
    id,
    ...deps.label(source),
    ...(movedFrom === undefined ? {} : { movedFrom }),
    compacted,
    fromVersion: meta(fromSnap),
    toVersion: meta(toSnap),
    changed: Object.keys(fields).length > 0,
    fields,
  };
}
