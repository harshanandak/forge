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
  readonly from?: string;
  readonly deleted?: true;
  readonly proposal?: unknown;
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
  readonly searchWindow: number;
  readonly listBytes: number;
  readonly notesDefault: number;
  deviceSource(state: ExtendedStateClient): HistorySource;
  ownProject(s: HistoryServices): Promise<HistorySource | undefined>;
  requireProject(s: HistoryServices): void;
  notePage(
    source: HistorySource,
    options: { before?: number; limit: number; descending: boolean },
  ): readonly HistoryNote[];
  readReplacements(
    source: HistorySource,
    notes: readonly HistoryNote[],
  ): unknown;
  replacers(index: unknown, note: HistoryNote, config: unknown): string[];
  serializedBytes(value: unknown): number;
  fail(
    code: string,
    message: string,
    details?: {
      observed?: unknown;
      retry?: "never" | "safe" | "reconcile_first";
      expected?: unknown;
    },
  ): never;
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
  proposal(value: unknown, id: string): Record<string, unknown>;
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
  "proposal",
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
    const version = stored.find((entry) => entry.revision === rev);
    if (
      version &&
      event &&
      eventValue(event)?.text !== version.text &&
      !eventValue(event)?.deleted
    )
      event = undefined;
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
    if (rev === record.revision && (!version || version.text === value.text))
      return {
        revision: rev,
        at: record.updatedAt,
        actor: actorOf(record.updatedBy),
        source: "record",
        text: value.text,
        value,
      };
    if (!version) return undefined;
    return {
      revision: rev,
      ...(version.at === undefined ? {} : { at: version.at }),
      source: "record",
      text: version.text,
    };
  };

  const retained =
    events.length < 2 &&
    stored.length > 1 &&
    stored.at(-1)!.revision >= record.revision;
  const toRev =
    input.to ?? (retained ? stored.at(-1)!.revision : record.revision);
  const fromRev =
    input.from ??
    (input.to !== undefined
      ? Math.max(1, toRev - 1)
      : retained
        ? stored.at(-2)!.revision
        : (events[1]?.revision ?? stored.at(-1)!.revision));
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
    f === "proposal"
      ? v.proposal === undefined
        ? null
        : { ...deps.proposal(v.proposal, id), trust: "unreviewed" }
      : f === "links"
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
    ...(!fromSnap.value || !toSnap.value ? { metadataUnavailable: true } : {}),
    changed: Object.keys(fields).length > 0,
    fields,
  };
}

const BLAME_CURSOR = /^([dp]):([1-9][0-9]{0,8})$/;

function blameNote(source: HistorySource, note: HistoryNote) {
  const { id, record, value } = note;
  const base = {
    id,
    scope: value.scope!,
    ...(value.from === undefined ? {} : { movedFrom: value.from }),
  };
  if (value.from !== undefined) {
    let before: number | undefined;
    let scanned = 0;
    let match: StateEvent | undefined;
    try {
      while (scanned < 500) {
        const page = source.state.history({
          key: record.key,
          limit: 100,
          ...(before === undefined ? {} : { before }),
        });
        if (!page.length) break;
        let stop = false;
        for (const event of page) {
          scanned += 1;
          const snap = eventValue(event);
          if (
            snap?.deleted === true ||
            snap?.text !== value.text ||
            scanned >= 500
          ) {
            if (snap?.deleted !== true && snap?.text === value.text)
              match = event;
            stop = true;
            break;
          }
          match = event;
        }
        if (stop || page.length < 100) break;
        before = page.at(-1)!.revision;
      }
    } catch (error) {
      if (!isCheckpointRequired(error)) throw error;
      return {
        compacted: true,
        row: {
          ...base,
          revision: record.revision,
          at: value.textAt ?? record.updatedAt,
          actor: actorOf(record.updatedBy),
          compacted: true as const,
        },
      };
    }
    return {
      compacted: false,
      row: match
        ? {
            ...base,
            revision: match.revision,
            at: match.at,
            actor: actorOf(match.actor),
          }
        : {
            ...base,
            revision: record.revision,
            at: value.textAt ?? record.updatedAt,
            actor: actorOf(record.updatedBy),
          },
    };
  }
  const target = value.textRevision ?? record.revision;
  let event: StateEvent | undefined;
  try {
    event = source.state.history({
      key: record.key,
      before: target + 1,
      limit: 1,
    })[0];
  } catch (error) {
    if (!isCheckpointRequired(error)) throw error;
    const known = target === record.revision;
    const at = known ? (value.textAt ?? record.updatedAt) : value.textAt;
    return {
      compacted: true,
      row: {
        ...base,
        revision: target,
        ...(at === undefined ? {} : { at }),
        ...(known ? { actor: actorOf(record.updatedBy) } : {}),
        compacted: true as const,
      },
    };
  }
  if (event?.revision === target)
    return {
      compacted: false,
      row: {
        ...base,
        revision: event.revision,
        at: event.at,
        actor: actorOf(event.actor),
      },
    };
  const known = target === record.revision;
  const at = known ? (value.textAt ?? record.updatedAt) : value.textAt;
  return {
    compacted: false,
    row: {
      ...base,
      revision: target,
      ...(at === undefined ? {} : { at }),
      ...(known ? { actor: actorOf(record.updatedBy) } : {}),
    },
  };
}

export async function memoryBlame(
  args: {
    input: {
      scope: string;
      level?: HistoryLevel;
      after?: string;
      limit?: number;
    };
    config?: unknown;
    services: HistoryServices;
  },
  deps: HistoryDeps,
): Promise<Record<string, unknown>> {
  const { input, config = {}, services } = args;
  const match =
    input.after === undefined ? null : BLAME_CURSOR.exec(input.after);
  if (input.after !== undefined && !match)
    deps.fail("INPUT_INVALID", "Invalid blame cursor.");
  const startTag = match?.[1] as "d" | "p" | undefined;
  const startBefore = match ? Number(match[2]!) : undefined;
  const sources: { tag: "d" | "p"; source: HistorySource }[] = [];
  if (input.level !== "project")
    sources.push({ tag: "d", source: deps.deviceSource(services.state) });
  if (input.level === "project") deps.requireProject(services);
  if (
    input.level === "project" ||
    (input.level === undefined && services.levels.inProject)
  ) {
    const own = await deps.ownProject(services);
    if (own) sources.push({ tag: "p", source: own });
  }
  const limit = input.limit ?? deps.notesDefault;
  const entries: Record<string, unknown>[] = [];
  let bytes = 64;
  let compacted = false;
  let truncated = false;
  let next: string | undefined;
  let started = startTag === undefined;
  for (const { tag, source } of sources) {
    if (!started) {
      if (tag !== startTag) continue;
      started = true;
    }
    let before = tag === startTag ? startBefore : undefined;
    for (;;) {
      const records = deps.notePage(source, {
        ...(before === undefined ? {} : { before }),
        limit: deps.searchWindow,
        descending: true,
      });
      const index = deps.readReplacements(source, records);
      for (const note of records) {
        if (
          note.value.deleted === true ||
          note.value.scope !== input.scope ||
          deps.replacers(index, note, config).length > 0
        )
          continue;
        if (entries.length >= limit) {
          truncated = true;
          break;
        }
        const blamed = blameNote(source, note);
        compacted ||= blamed.compacted;
        const size = deps.serializedBytes(blamed.row) + 1;
        if (entries.length > 0 && bytes + size > deps.listBytes) {
          truncated = true;
          break;
        }
        entries.push(blamed.row);
        bytes += size;
        next = `${tag}:${note.number}`;
      }
      if (truncated || records.length < deps.searchWindow || !records.length)
        break;
      before = records.at(-1)!.number;
    }
    if (truncated) break;
  }
  return {
    scope: input.scope,
    entries,
    truncated,
    ...(truncated && next !== undefined ? { next } : {}),
    ...(compacted ? { compacted: true } : {}),
  };
}
