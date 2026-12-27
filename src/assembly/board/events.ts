import { canonicalReactions } from "./reactions.ts";
import type { ExtendedStateClient, BatchEntry } from "../../ports/state.ts";
import { record } from "../../surface/dispatch.ts";
import { storeFailure } from "./channels.ts";
import { boardError } from "./errors.ts";
import type { BoardCaller, BoardRoute } from "./routes.ts";
import { counter, sequenceKey, type BoardStore } from "./store.ts";
export const maxEventWaitSeconds = 25;
const maxEventWaiters = 64;
const eventPage = 200;
const eventCursor = /^[0-9]{1,128}$/;
const labelValue = /^[a-z0-9][a-z0-9_.-]*(=.*)?$/;
export const eventKey = (id: string): string => `ev:${id.padStart(128, "0")}`;
const messageKey = (id: string): string => `msg:${id.padStart(128, "0")}`;
function eventView(parsed: ParsedEvent) {
  const { message, id, channel } = parsed;
  const by = record(message.by) ?? {};
  const author = record(message.author) ?? {};
  return {
    cursor: id,
    type: "message.posted",
    createdAt: message.createdAt,
    payload: {
      channel,
      text: message.text,
      re: message.re,
      replyTo: message.replyTo,
      thread: message.thread,
      labels: message.labels,
      noSync: message.noSync,
      by,
      from: message.from ?? null,
      origin: message.origin ?? null,
      attachments: [],
      links: [],
    },
    message,
    actor: { id: by.actor, ...author },
  };
}
export function eventEntry(cursor: string, event: unknown): BatchEntry {
  return { key: eventKey(cursor), value: event, expectRevision: 0 };
}
export function cappedWaitSeconds(raw: number): number {
  return Math.min(raw, maxEventWaitSeconds);
}
let notifications = 0;
const waiters = new Set<() => void>();
export function notifyBoardEvent(): void {
  notifications += 1;
  for (const wake of [...waiters]) wake();
}
interface LabelNeed {
  readonly key: string;
  readonly values: readonly string[] | null;
}
interface EventsFilter {
  readonly channel?: string | undefined;
  readonly label: readonly LabelNeed[];
  readonly after?: string | undefined;
  readonly waitMs: number;
  readonly all: boolean;
  readonly last?: number | undefined;
}
const queryNames = new Set(
  "channel re by mentions label from text after wait all last".split(" "),
);
const invalid = boardError(400, "invalid_request", "Invalid event request.");
const invalidCursor = boardError(
  400,
  "invalid_cursor",
  "Invalid event cursor.",
);
const unsupported = boardError(501, "not_supported", "Unsupported filter.");
const overloaded = boardError(503, "unavailable", "Event waiters are full.");
function parseEventsQuery(
  query: URLSearchParams,
): EventsFilter | typeof invalid {
  if ([...query.keys()].some((key) => !queryNames.has(key))) return invalid;
  for (const key of queryNames)
    if (key !== "label" && query.getAll(key).length > 1) return invalid;
  const after = query.get("after") ?? undefined;
  if (after !== undefined && !eventCursor.test(after)) return invalidCursor;
  for (const key of ["by", "mentions", "from", "text", "re"] as const)
    if (query.get(key) !== null) return unsupported;
  const wait = Number(query.get("wait") ?? 0);
  if (!Number.isFinite(wait) || wait < 0 || wait > 300) return invalid;
  const lastRaw = query.get("last");
  const last = lastRaw === null ? undefined : Number(lastRaw);
  if (last !== undefined && (!Number.isInteger(last) || last < 1 || last > 100))
    return invalid;
  if (last !== undefined && (after || query.get("wait") !== null))
    return invalid;
  const all = query.get("all");
  if (all !== null && !["true", "1", "false", "0"].includes(all))
    return invalid;
  const label: LabelNeed[] = [];
  for (const entry of query.getAll("label")) {
    if (!labelValue.test(entry)) return invalid;
    const at = entry.indexOf("=");
    label.push(
      at === -1
        ? { key: entry, values: null }
        : { key: entry.slice(0, at), values: entry.slice(at + 1).split("|") },
    );
  }
  return {
    channel: query.get("channel") ?? undefined,
    label,
    after,
    waitMs: cappedWaitSeconds(wait) * 1000,
    all: all === "true" || all === "1",
    last,
  };
}
function eventMessage(value: unknown) {
  const event = record(value);
  const message = record(event?.message);
  const id = message?.id;
  const channel = message?.channel;
  const thread = message?.thread;
  if (
    !message ||
    typeof event?.cursor !== "string" ||
    typeof id !== "string" ||
    typeof channel !== "string" ||
    typeof thread !== "string"
  )
    throw new Error("Invalid Board event record.");
  return { event, message, id, channel, thread };
}
type ParsedEvent = ReturnType<typeof eventMessage>;
function currentEvent(
  owner: ExtendedStateClient,
  value: unknown,
  latest = false,
): ParsedEvent {
  const parsed = eventMessage(value);
  const current = record(owner.get(messageKey(parsed.id))?.value);
  return current && (latest || current.deleted === true)
    ? {
        ...parsed,
        message: {
          ...current,
          reactions: canonicalReactions(
            current.reactions as Record<string, string[]>,
          ),
        },
      }
    : parsed;
}
function matchesLabel(labels: unknown, need: LabelNeed): boolean {
  const got = record(labels)?.[need.key];
  if (need.values === null) return got !== undefined;
  return typeof got === "string" && need.values.includes(got);
}
function matchesEvent(
  owner: ExtendedStateClient | undefined,
  parsed: ParsedEvent,
  filter: EventsFilter,
  caller: BoardCaller,
): boolean {
  const { message, id, channel, thread } = parsed;
  if (filter.channel !== undefined) {
    if (filter.channel.endsWith("/")) {
      if (!channel.startsWith(filter.channel)) return false;
    } else if (channel !== filter.channel) return false;
  }
  if (filter.label.length > 0) {
    const root =
      thread === id ? message : record(owner?.get(messageKey(thread))?.value);
    for (const need of filter.label)
      if (
        !matchesLabel(message.labels, need) &&
        !matchesLabel(root?.labels, need)
      )
        return false;
  }
  return caller.allows("read", channel);
}
function readHead(owner: ExtendedStateClient | undefined): string {
  const sequence = owner?.get(sequenceKey);
  return sequence ? counter(sequence.value) : "0";
}
function scanRange(
  owner: ExtendedStateClient,
  start: string,
  from: string,
  filter: EventsFilter,
  caller: BoardCaller,
) {
  const rows = owner.listRange({ from, to: "ev;", limit: eventPage });
  const events: unknown[] = [];
  let cursor = start;
  for (const row of rows) {
    const at = record(row.value)?.cursor;
    if (typeof at === "string" && eventCursor.test(at))
      cursor = BigInt(at).toString();
    const parsed = currentEvent(owner, row.value);
    if (matchesEvent(owner, parsed, filter, caller))
      events.push(eventView(parsed));
  }
  return { events, cursor, rows: rows.length };
}
async function pollEvents(
  store: BoardStore,
  caller: BoardCaller,
  signal: AbortSignal,
  filter: EventsFilter,
) {
  if (filter.last !== undefined) {
    const count = filter.last;
    return store(false, caller.actor, signal, (owner) => {
      if (!owner) return { status: 200, body: { events: [], cursor: "0" } };
      const head = readHead(owner);
      const rows = owner.listRange({
        from: "ev:",
        to: "ev;",
        limit: 1000,
        descending: true,
      });
      const found: unknown[] = [];
      for (const row of rows) {
        const parsed = currentEvent(owner, row.value, true);
        if (!matchesEvent(owner, parsed, filter, caller)) continue;
        found.unshift(eventView(parsed));
        if (found.length >= count) break;
      }
      return { status: 200, body: { events: found, cursor: head } };
    }).catch(storeFailure);
  }
  const openPage = async (start: string | null) => {
    try {
      return await store(false, caller.actor, signal, (owner) => {
        if (!owner) return { events: [], cursor: start ?? "0", full: true };
        const head = readHead(owner);
        const from =
          start === null || BigInt(start) > BigInt(head)
            ? head
            : BigInt(start).toString();
        const page = scanRange(
          owner,
          from,
          `${eventKey(from)}\0`,
          filter,
          caller,
        );
        return {
          events: page.events,
          cursor: page.cursor,
          full: page.rows >= eventPage,
        };
      });
    } catch (error) {
      if (signal.aborted)
        return { events: [], cursor: start ?? "0", full: true };
      throw error;
    }
  };
  const first = await openPage(filter.after ?? null);
  if (first.events.length > 0 || first.full || filter.waitMs <= 0)
    return {
      status: 200,
      body: { events: first.events, cursor: first.cursor },
    };
  if (waiters.size >= maxEventWaiters) return overloaded;
  const deadline = Date.now() + filter.waitMs;
  const events = [...first.events];
  let cursor = first.cursor;
  let gate: (() => void) | undefined;
  const wake = (): void => gate?.();
  signal.addEventListener("abort", wake, { once: true });
  waiters.add(wake);
  try {
    while (!signal.aborted) {
      const seen = notifications;
      const page = await openPage(cursor);
      cursor = page.cursor;
      events.push(...page.events);
      if (events.length > 0 || page.full || Date.now() >= deadline) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(finish, deadline - Date.now());
        function finish(): void {
          clearTimeout(timer);
          gate = undefined;
          resolve();
        }
        if (notifications !== seen) finish();
        else gate = finish;
      });
    }
  } finally {
    waiters.delete(wake);
    signal.removeEventListener("abort", wake);
  }
  return { status: 200, body: { events, cursor } };
}
export function eventRoutes(store: BoardStore): readonly BoardRoute[] {
  return [
    {
      method: "GET",
      path: /^\/events$/,
      handle({ query, signal }, caller) {
        const filter = parseEventsQuery(query);
        if ("status" in filter) return filter;
        return pollEvents(store, caller, signal, filter).catch(storeFailure);
      },
    },
  ];
}
