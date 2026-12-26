import type {
  ExtendedStateClient,
  StateEvent,
  StateRecord,
} from "../../contract/author.ts";
import type { Actor } from "../../generated/types.ts";

export type HistoryLevel = "device" | "project";

export type HistoryOrigin =
  | { readonly level: "device" }
  | {
      readonly level: "project";
      readonly project: { readonly id: string; readonly name: string };
    };

export interface HistorySource {
  readonly level: HistoryLevel;
  readonly origin: HistoryOrigin;
  readonly prefix: string;
  readonly state: ExtendedStateClient;
  readonly readOnly: boolean;
}

export interface HistoryVersion {
  readonly revision: number;
  readonly text: string;
  readonly at?: string | undefined;
}

export interface HistoryNoteValue {
  readonly text: string;
  readonly createdAt?: string;
  readonly changedAt?: string;
  readonly textAt?: string;
  readonly scope?: string;
  readonly kind?: "note" | "brainstorm";
  readonly date?: string;
  readonly rawTrail?: readonly string[];
  readonly tags: readonly string[];
  readonly links: readonly string[];
  readonly previous: readonly HistoryVersion[];
  readonly textRevision?: number;
  readonly replaces?: readonly string[];
  readonly restored?: {
    readonly id: string;
    readonly sourceId: string;
    readonly pending?: readonly string[];
  };
  readonly from?: string;
  readonly deleted?: true;
  readonly proposedForget?: true;
  readonly movedTo?: string;
  readonly forgotten?: HistoryNoteValue;
  readonly approval?: unknown;
  readonly status?: "proposed" | "rejected" | "withdrawn";
}

export interface HistoryUntrusted {
  readonly kind: "untrusted";
  readonly source: string;
  readonly receivedAt?: string;
  readonly text: string;
}

export interface HistoryServices {
  readonly state: ExtendedStateClient;
  readonly levels: {
    readonly inProject: boolean;
    readonly defaultScope?: string | undefined;
  };
  readonly crypto: {
    sha256(text: string): string;
  };
}

export interface HistoryNoteEntry {
  readonly id: string;
  readonly number: number;
  readonly value: HistoryNoteValue;
  readonly record: StateRecord;
}

export type HistoryUnreached =
  | { readonly ref: string; readonly status: "not_found" }
  | { readonly ref: string; readonly status: "unavailable" }
  | { readonly ref: string; readonly status: "ambiguous" };

export interface HistoryDeps {
  readonly notePrefix: string;
  readonly searchWindow: number;
  readonly listBytes: number;
  readonly notesDefault: number;
  deviceSource(state: ExtendedStateClient): HistorySource;
  ownProject(services: HistoryServices): Promise<HistorySource | undefined>;
  requireProject(services: HistoryServices): void;
  sourceFor(
    services: HistoryServices,
    id: string,
  ): Promise<{ source: HistorySource; number: number } | HistoryUnreached>;
  unreached(found: object): found is HistoryUnreached;
  followMoved(
    source: HistorySource,
    record: StateRecord,
    project?: HistorySource,
  ):
    | (HistoryNoteEntry & {
        readonly source: HistorySource;
        readonly movedFrom?: string;
      })
    | { readonly status: "moved"; readonly to: string; readonly next: string };
  noteKey(number: number): string;
  notePage(
    source: HistorySource,
    options: {
      readonly after?: number;
      readonly before?: number;
      readonly limit: number;
      readonly descending: boolean;
    },
  ): readonly HistoryNoteEntry[];
  readReplacements(
    source: HistorySource,
    notes: readonly HistoryNoteEntry[],
  ): unknown;
  replacers(index: unknown, note: HistoryNoteEntry, config: unknown): string[];
  trustOf(
    record: StateRecord,
    value: HistoryNoteValue,
    revision?: number,
  ): "owner" | "agent" | "unreviewed";
  label(source: HistorySource): {
    readonly level: HistoryLevel;
    readonly origin: HistoryOrigin;
    readonly readOnly?: true;
  };
  fence(text: string, source: string, receivedAt?: string): HistoryUntrusted;
  audit(approval: unknown, source: string): Record<string, unknown>;
  qualified(id: string): string;
  qualifiedLinks(links: readonly string[]): string[];
  resolvedScope(config: unknown, services: HistoryServices): string;
  serializedBytes(value: unknown): number;
  canonical(value: unknown): string;
  fail(
    code: string,
    message: string,
    details?: {
      readonly observed?: unknown;
      readonly repair?: string;
      readonly retry?: "never" | "safe" | "reconcile_first";
      readonly expected?: unknown;
    },
  ): never;
}

type ReflogKind =
  "added" | "revised" | "replaced" | "moved" | "forgotten" | "restored";

interface ReflogRow {
  readonly id: string;
  readonly level: HistoryLevel;
  readonly origin: HistoryOrigin;
  readonly readOnly?: true;
  readonly revision: number;
  readonly at: string;
  readonly actor: Actor;
  readonly kind: ReflogKind;
  readonly scope?: string;
}

interface Snapshot {
  readonly revision: number;
  readonly at?: string;
  readonly actor?: Actor;
  readonly source: "event" | "record";
  readonly actorUnavailable?: true;
  readonly wasForgotten?: true;
  readonly value?: HistoryNoteValue;
  readonly text: string;
}

interface DiffLine {
  readonly kind: "equal" | "removed" | "added";
  readonly text: HistoryUntrusted;
}

const REFLOG_CURSOR = /^rf1:([0-9a-f]{16}):(0|[1-9][0-9]{0,8})$/;
const BLAME_CURSOR = /^([dp]):([1-9][0-9]{0,8})$/;
const MAX_DIFF_LINES = 200;
const MAX_LCS_CELLS = 40_000;
const MAX_HISTORY_SCAN = 500;
const HISTORY_PAGE = 100;

function isCheckpointRequired(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if (error instanceof Error && error.message.includes("CHECKPOINT_REQUIRED"))
    return true;
  const nested = (error as { error?: { message?: unknown } }).error?.message;
  return typeof nested === "string" && nested.includes("CHECKPOINT_REQUIRED");
}

function actorOf(actor: Actor): Actor {
  return { kind: actor.kind, id: actor.id };
}

function noteNumberFromKey(key: string, prefix: string): number {
  return Number(key.slice(prefix.length));
}

function eventValue(event: StateEvent): HistoryNoteValue | undefined {
  return typeof event.data === "object" && event.data !== null
    ? (event.data as HistoryNoteValue)
    : undefined;
}

function classifyChange(
  revision: number,
  curr: HistoryNoteValue | undefined,
  prev: HistoryNoteValue | undefined,
): ReflogKind {
  if (curr?.deleted === true)
    return curr.movedTo !== undefined ? "moved" : "forgotten";
  if (prev?.deleted === true) return "restored";
  if (revision === 1) {
    if (curr?.from !== undefined) return "moved";
    if ((curr?.replaces?.length ?? 0) > 0) return "replaced";
    if (curr?.restored !== undefined) return "restored";
    return "added";
  }
  return "revised";
}

function scopeOfEvent(
  curr: HistoryNoteValue | undefined,
  prev: HistoryNoteValue | undefined,
): string | undefined {
  if (curr?.deleted === true) return curr.forgotten?.scope ?? prev?.scope;
  return curr?.scope;
}

function visibleScope(
  source: HistorySource,
  rowScope: string | undefined,
  requested: string | undefined,
  effective: string,
): boolean {
  if (requested !== undefined) return rowScope === requested;
  if (source.level === "project") return true;
  const label = rowScope ?? "general";
  return label === "general" || label === effective;
}

function readSourceEvents(
  source: HistorySource,
  prefix: string,
): { readonly events: readonly StateEvent[]; readonly compacted: boolean } {
  try {
    const all = source.state.events();
    return {
      events: all.filter((event) => event.key.startsWith(prefix)),
      compacted: false,
    };
  } catch (error) {
    if (isCheckpointRequired(error)) return { events: [], compacted: true };
    throw error;
  }
}

function diffLines(
  before: string,
  after: string,
  source: string,
  fence: HistoryDeps["fence"],
): { readonly lines: DiffLine[]; readonly truncated: boolean } {
  const left = before === "" ? [] : before.split("\n");
  const right = after === "" ? [] : after.split("\n");
  const raw: { kind: DiffLine["kind"]; text: string }[] = [];
  if (left.length * right.length > MAX_LCS_CELLS) {
    for (const line of left) raw.push({ kind: "removed", text: line });
    for (const line of right) raw.push({ kind: "added", text: line });
  } else {
    const cols = right.length + 1;
    const table = new Uint32Array((left.length + 1) * cols);
    for (let i = left.length - 1; i >= 0; i -= 1) {
      for (let j = right.length - 1; j >= 0; j -= 1) {
        table[i * cols + j] =
          left[i] === right[j]
            ? table[(i + 1) * cols + j + 1]! + 1
            : Math.max(table[(i + 1) * cols + j]!, table[i * cols + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < left.length && j < right.length) {
      if (left[i] === right[j]) {
        raw.push({ kind: "equal", text: left[i]! });
        i += 1;
        j += 1;
      } else if (table[(i + 1) * cols + j]! >= table[i * cols + j + 1]!) {
        raw.push({ kind: "removed", text: left[i]! });
        i += 1;
      } else {
        raw.push({ kind: "added", text: right[j]! });
        j += 1;
      }
    }
    while (i < left.length) {
      raw.push({ kind: "removed", text: left[i]! });
      i += 1;
    }
    while (j < right.length) {
      raw.push({ kind: "added", text: right[j]! });
      j += 1;
    }
  }
  const truncated = raw.length > MAX_DIFF_LINES;
  const shown = truncated ? raw.slice(0, MAX_DIFF_LINES) : raw;
  return {
    lines: shown.map((entry) => ({
      kind: entry.kind,
      text: fence(entry.text, source),
    })),
    truncated,
  };
}

function versionSummary(snap: Snapshot) {
  return {
    revision: snap.revision,
    ...(snap.at === undefined ? {} : { at: snap.at }),
    ...(snap.actor === undefined ? {} : { actor: snap.actor }),
    source: snap.source,
    ...(snap.actorUnavailable ? { actorUnavailable: true as const } : {}),
    ...(snap.wasForgotten ? { wasForgotten: true as const } : {}),
  };
}

export async function memoryReflog(
  args: {
    input?: {
      level?: HistoryLevel;
      scope?: string;
      limit?: number;
      cursor?: string;
    };
    config?: unknown;
    services: HistoryServices;
  },
  deps: HistoryDeps,
): Promise<Record<string, unknown>> {
  const input = args.input ?? {};
  const { services, config = {} } = args;
  let offset = 0;
  let expectedDigest: string | undefined;
  if (input.cursor !== undefined) {
    const match = REFLOG_CURSOR.exec(input.cursor);
    if (!match)
      deps.fail(
        "INPUT_INVALID",
        "Invalid reflog cursor; run memory.reflog again without a cursor.",
      );
    expectedDigest = match[1]!;
    offset = Number(match[2]!);
  }
  const sources: HistorySource[] = [];
  if (input.level === "project") {
    deps.requireProject(services);
    const own = await deps.ownProject(services);
    if (own) sources.push(own);
  } else {
    sources.push(deps.deviceSource(services.state));
    if (input.level === undefined && services.levels.inProject) {
      const own = await deps.ownProject(services);
      if (own) sources.push(own);
    }
  }
  const effectiveScope = deps.resolvedScope(config, services);
  const compactedSources: string[] = [];
  const snapshotParts: unknown[] = [
    effectiveScope,
    input.level ?? null,
    input.scope ?? null,
  ];
  const collected: {
    readonly row: ReflogRow;
    readonly timeMs: number;
    readonly sourcePrefix: string;
    readonly sequenceIndex: number;
    readonly key: string;
  }[] = [];

  for (const source of sources) {
    const { events, compacted } = readSourceEvents(source, deps.notePrefix);
    if (compacted) compactedSources.push(source.prefix);
    const head = events.at(-1);
    const tail = events[0];
    snapshotParts.push([
      source.prefix,
      compacted,
      events.length,
      head ? [head.key, head.revision, head.at] : null,
      tail ? [tail.key, tail.revision, tail.at] : null,
    ]);
    if (compacted) continue;
    const priorByKey = new Map<string, HistoryNoteValue>();
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index]!;
      const curr = eventValue(event);
      const prev = priorByKey.get(event.key);
      if (curr !== undefined) priorByKey.set(event.key, curr);
      const rowScope = scopeOfEvent(curr, prev);
      if (!visibleScope(source, rowScope, input.scope, effectiveScope))
        continue;
      const number = noteNumberFromKey(event.key, deps.notePrefix);
      const id = `${source.prefix}/note-${number}`;
      const kind = classifyChange(event.revision, curr, prev);
      const timeMs = Date.parse(event.at);
      collected.push({
        row: {
          id,
          ...deps.label(source),
          revision: event.revision,
          at: event.at,
          actor: actorOf(event.actor),
          kind,
          ...(rowScope === undefined ? {} : { scope: rowScope }),
        },
        timeMs: Number.isNaN(timeMs) ? 0 : timeMs,
        sourcePrefix: source.prefix,
        sequenceIndex: index,
        key: event.key,
      });
    }
  }

  const digest = services.crypto
    .sha256(JSON.stringify(snapshotParts))
    .slice(0, 16);
  if (expectedDigest !== undefined && expectedDigest !== digest)
    deps.fail(
      "STALE_SNAPSHOT",
      "Memory history changed since the previous reflog page; run memory.reflog again without a cursor.",
      {
        retry: "reconcile_first",
        expected: expectedDigest,
        observed: digest,
      },
    );

  collected.sort((a, b) => {
    if (b.timeMs !== a.timeMs) return b.timeMs - a.timeMs;
    if (a.sourcePrefix !== b.sourcePrefix)
      return a.sourcePrefix < b.sourcePrefix ? -1 : 1;
    if (b.sequenceIndex !== a.sequenceIndex)
      return b.sequenceIndex - a.sequenceIndex;
    if (b.key !== a.key) return b.key > a.key ? 1 : -1;
    return b.row.revision - a.row.revision;
  });

  const limit = input.limit ?? deps.notesDefault;
  const entries: ReflogRow[] = [];
  let bytes = 64;
  let index = offset;
  while (index < collected.length && entries.length < limit) {
    const entry = collected[index]!.row;
    const size = deps.serializedBytes(entry) + 1;
    if (entries.length > 0 && bytes + size > deps.listBytes) break;
    entries.push(entry);
    bytes += size;
    index += 1;
  }
  const truncated = index < collected.length;
  return {
    entries,
    truncated,
    ...(truncated ? { next: `rf1:${digest}:${index}` } : {}),
    ...(compactedSources.length > 0
      ? { compacted: true as const, compactedSources }
      : {}),
  };
}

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
  if (deps.unreached(found)) {
    if (found.status === "not_found") return { status: "not_found" as const };
    return { status: "unavailable" as const, project: found.ref };
  }
  const initial = found.source.state.get(deps.noteKey(found.number));
  if (!initial) return { status: "not_found" as const };
  const initialValue = initial.value as HistoryNoteValue;
  const resolved = deps.followMoved(
    found.source,
    initial,
    initialValue.movedTo !== undefined && services.levels.inProject
      ? await deps.ownProject(services)
      : undefined,
  );
  if ("status" in resolved) return resolved;
  const { source, record, value, id } = resolved;
  const movedFrom = "movedFrom" in resolved ? resolved.movedFrom : undefined;
  if (value.deleted === true)
    return {
      status: "forgotten" as const,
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

  const recordVersions: {
    readonly revision: number;
    readonly text: string;
    readonly at?: string | undefined;
  }[] = [
    ...value.previous.map((version) => ({
      revision: version.revision,
      text: version.text,
      ...(version.at === undefined ? {} : { at: version.at }),
    })),
    {
      revision: value.textRevision ?? record.revision,
      text: value.text,
      at: value.textAt ?? record.updatedAt,
    },
  ];

  const eventByRev = new Map<number, StateEvent>();
  for (const event of events) eventByRev.set(event.revision, event);

  const loadSnapshot = (rev: number): Snapshot | undefined => {
    const cached = eventByRev.get(rev);
    let event = cached;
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
        ...(snap === undefined || forgotten ? {} : { value: snap }),
        text: forgotten ? "" : (snap?.text ?? ""),
      };
    }
    const stored = recordVersions.find((version) => version.revision === rev);
    if (stored) {
      const isCurrentActorKnown =
        rev === record.revision &&
        (value.textRevision === undefined ||
          value.textRevision === record.revision);
      return {
        revision: rev,
        ...(stored.at === undefined ? {} : { at: stored.at }),
        ...(isCurrentActorKnown ? { actor: actorOf(record.updatedBy) } : {}),
        source: "record",
        ...(isCurrentActorKnown ? {} : { actorUnavailable: true as const }),
        text: stored.text,
      };
    }
    return undefined;
  };

  let toRev: number;
  let fromRev: number;
  if (input.to !== undefined && input.from !== undefined) {
    fromRev = input.from;
    toRev = input.to;
  } else if (input.to !== undefined) {
    toRev = input.to;
    fromRev = input.to > 1 ? input.to - 1 : input.to;
  } else if (input.from !== undefined) {
    fromRev = input.from;
    toRev = record.revision;
  } else if (!compacted && events.length >= 2) {
    toRev = events[0]!.revision;
    fromRev = events[1]!.revision;
  } else if (!compacted && events.length === 1) {
    toRev = events[0]!.revision;
    fromRev = events[0]!.revision;
  } else if (recordVersions.length >= 2) {
    toRev = recordVersions[recordVersions.length - 1]!.revision;
    fromRev = recordVersions[recordVersions.length - 2]!.revision;
  } else {
    toRev = record.revision;
    fromRev = record.revision;
  }

  const fromSnap = loadSnapshot(fromRev);
  const toSnap = loadSnapshot(toRev);
  const missing: number[] = [];
  if (!fromSnap) missing.push(fromRev);
  if (!toSnap && toRev !== fromRev) missing.push(toRev);
  if (!fromSnap || !toSnap)
    return {
      status: "version_unavailable" as const,
      id,
      ...deps.label(source),
      ...(movedFrom === undefined ? {} : { movedFrom }),
      fromRev,
      toRev,
      missing,
      compacted,
    };

  const fields: Record<string, unknown> = {};
  if (fromSnap.text !== toSnap.text) {
    const computed = diffLines(
      fromSnap.text,
      toSnap.text,
      `memory:${id}:diff`,
      (text, src, at) => deps.fence(text, src, at),
    );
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
      lines: computed.lines,
      ...(computed.truncated ? { linesTruncated: true as const } : {}),
    };
  }
  const metadataAvailable =
    fromSnap.value !== undefined && toSnap.value !== undefined;
  const metadataUnavailable = !metadataAvailable;
  if (metadataAvailable) {
    const before = fromSnap.value;
    const after = toSnap.value;
    if (before.scope !== after.scope)
      fields.scope = {
        before: before.scope ?? null,
        after: after.scope ?? null,
      };
    if (deps.canonical(before.tags) !== deps.canonical(after.tags))
      fields.tags = { before: [...before.tags], after: [...after.tags] };
    const beforeLinks = deps.qualifiedLinks(before.links);
    const afterLinks = deps.qualifiedLinks(after.links);
    if (deps.canonical(beforeLinks) !== deps.canonical(afterLinks))
      fields.links = { before: beforeLinks, after: afterLinks };
    if (before.kind !== after.kind)
      fields.kind = { before: before.kind ?? null, after: after.kind ?? null };
    if (before.date !== after.date)
      fields.date = { before: before.date ?? null, after: after.date ?? null };
    if (
      deps.canonical(before.rawTrail ?? []) !==
      deps.canonical(after.rawTrail ?? [])
    )
      fields.rawTrail = {
        before: [...(before.rawTrail ?? [])],
        after: [...(after.rawTrail ?? [])],
      };
    if (before.status !== after.status)
      fields.status = {
        before: before.status ?? null,
        after: after.status ?? null,
      };
    if ((before.proposedForget === true) !== (after.proposedForget === true))
      fields.proposedForget = {
        before: before.proposedForget === true,
        after: after.proposedForget === true,
      };
  }

  return {
    status: "found" as const,
    id,
    ...deps.label(source),
    ...(movedFrom === undefined ? {} : { movedFrom }),
    compacted,
    ...(metadataUnavailable ? { metadataUnavailable: true as const } : {}),
    fromVersion: versionSummary(fromSnap),
    toVersion: versionSummary(toSnap),
    changed: Object.keys(fields).length > 0,
    fields,
  };
}

function blameNote(
  source: HistorySource,
  note: HistoryNoteEntry,
  deps: HistoryDeps,
): {
  readonly row: Record<string, unknown>;
  readonly compacted: boolean;
} {
  const { id, record, value } = note;
  const targetRevision = value.textRevision ?? record.revision;
  const base = {
    id,
    ...deps.label(source),
    scope: value.scope!,
    recordRevision: record.revision,
    tags: [...value.tags],
    trust: deps.trustOf(record, value),
  };

  if (value.from !== undefined) {
    let before: number | undefined;
    let scanned = 0;
    let oldestMatch: StateEvent | undefined;
    try {
      while (scanned < MAX_HISTORY_SCAN) {
        const page = source.state.history({
          key: record.key,
          limit: HISTORY_PAGE,
          ...(before === undefined ? {} : { before }),
        });
        if (page.length === 0) break;
        let stopped = false;
        for (const event of page) {
          scanned += 1;
          const snap = eventValue(event);
          if (snap?.deleted === true || snap?.text !== value.text) {
            stopped = true;
            break;
          }
          oldestMatch = event;
          if (scanned >= MAX_HISTORY_SCAN) {
            stopped = true;
            break;
          }
        }
        if (stopped || page.length < HISTORY_PAGE) break;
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
          movedFrom: value.from,
          ...(value.textRevision === undefined
            ? {}
            : { originTextRevision: value.textRevision }),
          compacted: true as const,
        },
      };
    }
    if (oldestMatch)
      return {
        compacted: false,
        row: {
          ...base,
          revision: oldestMatch.revision,
          at: oldestMatch.at,
          actor: actorOf(oldestMatch.actor),
          movedFrom: value.from,
          ...(value.textRevision === undefined
            ? {}
            : { originTextRevision: value.textRevision }),
        },
      };
    return {
      compacted: false,
      row: {
        ...base,
        revision: record.revision,
        at: value.textAt ?? record.updatedAt,
        actor: actorOf(record.updatedBy),
        movedFrom: value.from,
        ...(value.textRevision === undefined
          ? {}
          : { originTextRevision: value.textRevision }),
        historyUnavailable: true as const,
      },
    };
  }

  let event: StateEvent | undefined;
  try {
    event = source.state.history({
      key: record.key,
      before: targetRevision + 1,
      limit: 1,
    })[0];
  } catch (error) {
    if (!isCheckpointRequired(error)) throw error;
    const known = targetRevision === record.revision;
    const at = known ? (value.textAt ?? record.updatedAt) : value.textAt;
    return {
      compacted: true,
      row: {
        ...base,
        revision: targetRevision,
        ...(at === undefined ? { timeUnavailable: true as const } : { at }),
        ...(known
          ? { actor: actorOf(record.updatedBy) }
          : { actorUnavailable: true as const }),
        compacted: true as const,
      },
    };
  }
  if (event?.revision === targetRevision)
    return {
      compacted: false,
      row: {
        ...base,
        revision: event.revision,
        at: event.at,
        actor: actorOf(event.actor),
      },
    };
  if (targetRevision === record.revision)
    return {
      compacted: false,
      row: {
        ...base,
        revision: record.revision,
        at: value.textAt ?? record.updatedAt,
        actor: actorOf(record.updatedBy),
      },
    };
  return {
    compacted: false,
    row: {
      ...base,
      revision: targetRevision,
      ...(value.textAt === undefined
        ? { timeUnavailable: true as const }
        : { at: value.textAt }),
      actorUnavailable: true as const,
      historyUnavailable: true as const,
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
  let startTag: "d" | "p" | undefined;
  let startBefore: number | undefined;
  if (input.after !== undefined) {
    const match = BLAME_CURSOR.exec(input.after);
    if (!match)
      deps.fail(
        "INPUT_INVALID",
        "Invalid blame cursor; run memory.blame again without a cursor.",
      );
    startTag = match[1] as "d" | "p";
    startBefore = Number(match[2]!);
  }
  const taggedSources: { tag: "d" | "p"; source: HistorySource }[] = [];
  if (input.level !== "project")
    taggedSources.push({
      tag: "d",
      source: deps.deviceSource(services.state),
    });
  if (input.level === "project") {
    deps.requireProject(services);
    const own = await deps.ownProject(services);
    if (own) taggedSources.push({ tag: "p", source: own });
  } else if (input.level === undefined && services.levels.inProject) {
    const own = await deps.ownProject(services);
    if (own) taggedSources.push({ tag: "p", source: own });
  }

  const limit = input.limit ?? deps.notesDefault;
  const entries: Record<string, unknown>[] = [];
  let bytes = 64;
  let compacted = false;
  let truncated = false;
  let next: string | undefined;
  let started = startTag === undefined;

  for (const { tag, source } of taggedSources) {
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
        const blamed = blameNote(source, note, deps);
        if (blamed.compacted) compacted = true;
        const size = deps.serializedBytes(blamed.row) + 1;
        if (entries.length > 0 && bytes + size > deps.listBytes) {
          truncated = true;
          break;
        }
        entries.push(blamed.row);
        bytes += size;
        next = `${tag}:${note.number}`;
      }
      if (truncated) break;
      const last = records.at(-1);
      if (records.length < deps.searchWindow || !last) break;
      before = last.number;
    }
    if (truncated) break;
  }

  return {
    scope: input.scope,
    entries,
    truncated,
    ...(truncated && next !== undefined ? { next } : {}),
    ...(compacted ? { compacted: true as const } : {}),
  };
}
