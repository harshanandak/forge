import type { ExtendedStateClient } from "../../ports/state.ts";
import { record } from "../../surface/dispatch.ts";
import { storeFailure } from "./channels.ts";
import { boardError } from "./errors.ts";
import {
  getMessage,
  readIndexedMessage,
  threadReplies,
  type Message,
} from "./messages.ts";
import type { BoardCaller, BoardRoute } from "./routes.ts";
import {
  channelKey,
  counter,
  isChannelPath,
  readChannel,
  sequenceKey,
  threadActivityKey,
  threadActivityPrefix,
  type BoardStore,
} from "./store.ts";
type ThreadLabel = { key: string; values: readonly string[] | null };
type ThreadQuery = {
  channel: string | undefined;
  labels: readonly ThreadLabel[];
  after: string | null;
  before: string | null;
  limit: number;
};
type ThreadPage = { message: Message; replies: number; last: Message | null };
type LiveThread = { activity: string; page: ThreadPage };
const invalid = boardError(400, "invalid_request", "Invalid threads request.");
const invalidCursor = boardError(
  400,
  "invalid_cursor",
  "Invalid threads cursor.",
);
const decimal = /^[0-9]{1,128}$/;
const olderPattern = /^([0-9]{1,128})\.([0-9]{1,128})$/;
const labelPattern = /^[a-z0-9][a-z0-9_.-]*(=.*)?$/;
const threadKeys = new Set(
  "channel label after before limit by mentions from re".split(" "),
);
function threadQuery(query: URLSearchParams) {
  const single = [...query.keys()].filter((key) => key !== "label");
  const unknown =
    single.length !== new Set(single).size ||
    single.some((key) => !threadKeys.has(key));
  if (unknown) return invalid;
  const narrowed =
    query.has("by") ||
    query.has("mentions") ||
    query.has("from") ||
    query.has("re");
  if (narrowed)
    return boardError(501, "not_supported", "No search index is kept here.");
  const channel = query.get("channel");
  if (channel !== null && !isChannelPath(channel)) return invalid;
  const labels: ThreadLabel[] = [];
  for (const value of query.getAll("label")) {
    if (!labelPattern.test(value)) return invalid;
    const cut = value.indexOf("=");
    labels.push({
      key: cut === -1 ? value : value.slice(0, cut),
      values: cut === -1 ? null : value.slice(cut + 1).split("|"),
    });
  }
  const after = query.get("after");
  if (after !== null && !decimal.test(after)) return invalidCursor;
  const before = query.get("before");
  const older = before === null ? null : olderPattern.exec(before);
  if (before !== null && older === null) return invalidCursor;
  if (after !== null && before !== null)
    return boardError(400, "invalid_request", "Threads take before or after.");
  const limit = query.get("limit");
  const badLimit =
    limit !== null &&
    (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 500);
  if (badLimit) return invalid;
  return {
    channel: channel ?? undefined,
    labels,
    after: after === null ? null : BigInt(after).toString(),
    before: older ? BigInt(older[1]!).toString() : null,
    limit: Number(limit ?? 50),
  };
}
function matchesLabels(message: Message, labels: readonly ThreadLabel[]) {
  const current = record(message.labels ?? {});
  return labels.every(({ key, values }) => {
    const value = current?.[key];
    return (
      typeof value === "string" && (values === null || values.includes(value))
    );
  });
}
function readRoot(owner: ExtendedStateClient, channel: string, root: string) {
  const message = getMessage(owner, root);
  const valid =
    message !== undefined && message.id === root && message.channel === channel;
  if (!valid) throw new Error("Invalid Board thread activity index.");
  return message!;
}
function channelThreads(
  owner: ExtendedStateClient,
  channel: string,
  labels: readonly ThreadLabel[],
  start: string,
  end: string,
  descending: boolean,
  want: number,
) {
  const key = channelKey(channel);
  const prefix = threadActivityPrefix(key);
  const found: LiveThread[] = [];
  let low = descending ? prefix : start;
  let high = descending ? end : `${prefix.slice(0, -1)};`;
  for (;;) {
    const rows = owner.listRange(
      descending
        ? { from: low, to: high, limit: 100, descending: true }
        : { from: low, to: high, limit: 100 },
    );
    if (rows.length === 0) return found;
    for (const row of rows) {
      const activity = row.key.slice(prefix.length);
      if (
        typeof row.value !== "string" ||
        !decimal.test(row.value) ||
        !/^[0-9]{128}$/.test(activity)
      )
        throw new Error("Invalid Board thread activity index.");
      const at = BigInt(activity).toString();
      if (owner.get(`head:${row.value}`)?.value !== at) continue;
      const message = readRoot(owner, channel, row.value);
      let matched = labels.length === 0 || matchesLabels(message, labels);
      const replyPrefix = threadReplies(row.value);
      if (!matched) {
        const replyEnd = `${replyPrefix.slice(0, -1)};`;
        for (let from = replyPrefix; !matched;) {
          const replies = owner.listRange({ from, to: replyEnd, limit: 100 });
          if (replies.length === 0) break;
          for (const reply of replies) {
            from = `${reply.key}\0`;
            matched = matchesLabels(
              readIndexedMessage(owner, replyPrefix, channel, reply),
              labels,
            );
            if (matched) break;
          }
        }
        if (!matched) continue;
      }
      const replies = owner.count(replyPrefix);
      const last =
        replies === 0
          ? undefined
          : owner
              .listRange({
                from: replyPrefix,
                to: `${replyPrefix.slice(0, -1)};`,
                descending: true,
                limit: 1,
              })
              .at(0);
      if (replies > 0 && !last)
        throw new Error("Invalid Board thread reply index.");
      const page = {
        message,
        replies,
        last: last
          ? readIndexedMessage(owner, replyPrefix, channel, last)
          : null,
      };
      found.push({ activity: at, page });
      if (found.length === want) return found;
    }
    const edge = rows.at(-1)!.key;
    if (descending) high = edge;
    else low = `${edge}\0`;
  }
}
function readableChannels(owner: ExtendedStateClient, caller: BoardCaller) {
  const paths: string[] = [];
  for (let from = "chan:"; ;) {
    const rows = owner.listRange({ from, to: "chan;", limit: 1000 });
    if (rows.length === 0) return paths;
    for (const row of rows) {
      const channel = readChannel(row.key, row.value);
      if (caller.allows("read", channel.path)) paths.push(channel.path);
    }
    from = `${rows.at(-1)!.key}\0`;
  }
}
function byActivity(a: LiveThread, b: LiveThread) {
  return (
    a.activity.length - b.activity.length ||
    (a.activity < b.activity ? -1 : a.activity > b.activity ? 1 : 0)
  );
}
function listThreads(
  owner: ExtendedStateClient | undefined,
  query: ThreadQuery,
  caller: BoardCaller,
) {
  const sequence = owner?.get(sequenceKey);
  const cursor = sequence ? counter(sequence.value) : "0";
  const names =
    owner === undefined
      ? []
      : query.channel === undefined
        ? readableChannels(owner, caller)
        : caller.allows("read", query.channel)
          ? [query.channel]
          : [];
  const collected: LiveThread[] = [];
  const forward = query.after !== null;
  for (const channel of names) {
    const key = channelKey(channel);
    const top = `${threadActivityPrefix(key).slice(0, -1)};`;
    const bound = query.after ?? query.before ?? null;
    const [start, end] = forward
      ? [`${threadActivityKey(key, bound!)}\0`, top]
      : ["", bound === null ? top : threadActivityKey(key, bound)];
    for (const thread of channelThreads(
      owner!,
      channel,
      query.labels,
      start,
      end,
      !forward,
      query.limit + (forward ? 0 : 1),
    ))
      collected.push(thread);
  }
  collected.sort(forward ? byActivity : (a, b) => byActivity(b, a));
  const page = collected.slice(0, query.limit + (forward ? 0 : 1));
  const shown = forward ? page : page.slice(0, query.limit);
  const oldest = forward ? undefined : shown.at(-1);
  const threads = (forward ? shown : shown.reverse()).map(
    ({ page: thread }) => thread,
  );
  if (forward) return { status: 200, body: { threads, cursor } };
  return {
    status: 200,
    body: {
      threads,
      cursor,
      older:
        page.length > query.limit && oldest
          ? `${oldest.activity}.${oldest.page.message.id}`
          : null,
    },
  };
}
export function threadRoutes(store: BoardStore): readonly BoardRoute[] {
  return [
    {
      method: "GET",
      path: /^\/threads$/,
      handle({ query, signal }, caller) {
        const options = threadQuery(query);
        if ("status" in options) return options;
        return store(false, caller.actor, signal, (owner) =>
          listThreads(owner, options, caller),
        ).catch(storeFailure);
      },
    },
  ];
}
