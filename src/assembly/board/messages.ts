import { createHash } from "node:crypto";
import { ForgeFailure } from "../../contract/failure.ts";
import {
  DEFAULT_PARSE_LIMITS,
  parseUntrustedJson,
} from "../../contract/untrusted.ts";
import type { ExtendedStateClient } from "../../ports/state.ts";
import { record } from "../../surface/dispatch.ts";
import { activeIds, activityEntries, activityOrder } from "./activity.ts";
import { storeFailure } from "./channels.ts";
import { boardError } from "./errors.ts";
import { prepareMentions, type Mention } from "./mentions.ts";
import type { BoardCaller, BoardRoute } from "./routes.ts";
import {
  channelKey,
  counter,
  isChannelPath,
  readChannel,
  sequenceKey,
  type BoardStore,
} from "./store.ts";

const maxRef = 128;
const decimal = /^[1-9]\d{0,127}$/;
const limits = {
  ...DEFAULT_PARSE_LIMITS,
  maxDepth: 32,
  maxStringLength: 10_000,
};
const fields = new Set("channel re text labels noSync id after".split(" "));
const invalid = boardError(400, "invalid_request", "Invalid message request.");
const invalidCursor = boardError(
  400,
  "invalid_cursor",
  "Invalid message cursor.",
);
const forbidden = boardError(403, "forbidden", "Channel access is required.");
const missing = boardError(404, "message_not_found", "Message not found.");
const noPost = boardError(404, "post_not_found", "Post not found.");
const duplicate = boardError(409, "duplicate_id", "ID used in another thread.");
const newer = boardError(409, "newer_message", "Newer message exists.");
const unavailable = boardError(503, "unavailable", "Board store unavailable.");
const answer = (message: Message, status = 200, mentions?: Mention[]) => ({
  status,
  body: { message, ...(mentions?.length ? { mentions } : {}) },
});

function isRef(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxRef &&
    value !== "." &&
    value !== ".." &&
    !value.includes("\0") &&
    value.isWellFormed()
  );
}

function parsePost(body: Uint8Array) {
  const parsed = parseUntrustedJson(body, limits);
  const input = parsed.ok && record(parsed.value);
  if (!input || Object.keys(input).some((key) => !fields.has(key))) return;
  const { channel, re, text, labels, noSync, id, after } = input;
  if (re !== undefined && !isRef(re)) return;
  const entries = record(labels ?? {});
  if (
    (channel === undefined) === (re === undefined) ||
    (channel !== undefined && !isChannelPath(channel)) ||
    typeof text !== "string" ||
    !text.trim() ||
    !text.isWellFormed() ||
    text.includes("\0") ||
    (id !== undefined && !isRef(id)) ||
    (after !== undefined && (!isRef(after) || re === undefined)) ||
    (noSync !== undefined && typeof noSync !== "boolean") ||
    labels === null ||
    !entries ||
    Object.entries(entries).some(
      ([key, value]) =>
        !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(key) ||
        Object.hasOwn(Object.prototype, key) ||
        typeof value !== "string" ||
        value.length > 256 ||
        !value.isWellFormed() ||
        /\p{Cc}/u.test(value),
    )
  )
    return;
  return { channel, re, text, labels: entries, noSync, id, after };
}

type PostInput = NonNullable<ReturnType<typeof parsePost>>;

function newMessage(
  input: PostInput,
  target: {
    id: string;
    channel: string;
    re: string | null;
    replyTo: string | null;
  },
  caller: BoardCaller,
) {
  const { actor, principal, profile, kind, handle, name, avatar, via } =
    caller.me;
  return {
    ...target,
    thread: target.re ?? target.id,
    text: input.text,
    labels: input.labels,
    noSync: input.noSync ?? false,
    by: { actor, principal, profile },
    author: { kind, handle, name, avatar, ...(via ? { via } : {}) },
    createdAt: new Date().toISOString(),
    editedAt: null,
    deleted: false,
    version: 1,
    revision: 1,
    reactions: {},
    undelivered: {},
    from: null,
    origin: null,
    blocks: [],
    attachments: [],
    links: [],
  };
}
type Message = ReturnType<typeof newMessage>;

const messageKey = (id: string) => `msg:${id.padStart(maxRef, "0")}`;
const channelMessages = (key: string) => `by-channel:${key}:`;
const channelMessageKey = (prefix: string, id: string) =>
  prefix + id.padStart(maxRef, "0");
const threadReplies = (thread: string) => `reply:${thread}:`;
const threadCount = (thread: string) => `reply-count:${thread}`;
const eventKey = (id: string) => `ev:${id.padStart(maxRef, "0")}`;
const postKey = (principal: string, id: string) =>
  `post:${createHash("sha256")
    .update(JSON.stringify([principal, id]))
    .digest("hex")}`;

function getMessage(owner: ExtendedStateClient | undefined, id: string) {
  if (decimal.test(id))
    return owner?.get(messageKey(id))?.value as Message | undefined;
}

function getPost(
  owner: ExtendedStateClient | undefined,
  principal: string,
  clientId: string,
) {
  const entry = record(owner?.get(postKey(principal, clientId))?.value);
  if (!entry) return;
  if (
    entry.principal !== principal ||
    entry.clientId !== clientId ||
    typeof entry.id !== "string" ||
    !decimal.test(entry.id)
  )
    throw new Error("Invalid Board client ID record.");
  const event = record(owner?.get(eventKey(entry.id))?.value);
  if (!event?.message) throw new Error("Missing Board post event.");
  return {
    message: event.message as Message,
    mentions: entry.mentions as Mention[] | undefined,
  };
}

const entry = (key: string, value: unknown, expectRevision = 0) => ({
  key,
  value,
  expectRevision,
});

function write(
  owner: ExtendedStateClient,
  input: PostInput,
  channel: string,
  caller: BoardCaller,
) {
  const parentRow =
    input.re === undefined ? undefined : owner.get(messageKey(input.re));
  const parent = parentRow?.value as Message | undefined;
  if (input.re !== undefined && (parent?.channel !== channel || parent.deleted))
    return missing;
  const principal = caller.me.principal;
  const thread = parent?.re ?? parent?.id;
  const previous = input.id && getPost(owner, principal, input.id);
  if (previous)
    return previous.message.channel === channel &&
      previous.message.re === (thread ?? null)
      ? answer(previous.message, 201, previous.mentions)
      : duplicate;

  const headKey = `head:${thread ?? ""}`;
  const head = thread ? owner.get(headKey) : undefined;
  if (thread && !head) throw new Error("Missing Board thread head.");
  if (input.after !== undefined && head?.value !== input.after) return newer;

  const seq = owner.get(sequenceKey);
  const id = counter((BigInt(seq ? counter(seq.value) : "0") + 1n).toString());
  const key = channelKey(channel);
  const row = owner.get(key);
  if (row && readChannel(key, row.value).path !== channel)
    throw new Error("Board channel key collision.");
  const replyTo = parent && parent.id !== thread ? parent.id : null;
  const mention = prepareMentions(owner, caller, channel, input.text);
  if (mention.text.length > limits.maxStringLength) return invalid;
  const message = newMessage(
    { ...input, text: mention.text },
    { id, channel, re: thread ?? null, replyTo },
    caller,
  );
  const posted = { cursor: id, type: "message.posted", message };
  const entries = [
    entry(sequenceKey, id, seq?.revision),
    entry(messageKey(id), message),
    entry(channelMessageKey(channelMessages(key), id), id),
    entry(key, row?.value ?? { path: channel }, row?.revision),
    entry(thread ? headKey : `head:${id}`, id, head?.revision),
    entry(eventKey(id), posted),
    ...mention.entries,
    ...activityEntries(owner, "*", id, head?.value as string | undefined),
    ...activityEntries(owner, key, id, head?.value as string | undefined),
  ];
  if (thread) {
    const count = owner.get(threadCount(thread));
    const replies = Number(count?.value ?? 0) + 1;
    entries.push(entry(threadCount(thread), replies, count?.revision));
    entries.push(entry(channelMessageKey(threadReplies(thread), id), id));
  }
  if (input.id) {
    entries.push(
      entry(postKey(principal, input.id), {
        id,
        principal,
        clientId: input.id,
        ...(mention.mentions.length ? { mentions: mention.mentions } : {}),
      }),
    );
  }
  owner.putMany(entries, {
    readSet: [head, parentRow].flatMap((row) =>
      row ? [{ key: row.key, expectRevision: row.revision }] : [],
    ),
  });
  return answer(message, 201, mention.mentions);
}

async function post(
  store: BoardStore,
  input: PostInput,
  caller: BoardCaller,
  signal: AbortSignal,
) {
  const parent =
    input.re === undefined
      ? undefined
      : await store(false, caller.actor, signal, (owner) =>
          getMessage(owner, input.re!),
        );
  const channel = input.channel ?? parent?.channel;
  if (parent?.deleted || typeof channel !== "string") return missing;
  if (!caller.allows("read", channel))
    return input.re === undefined ? forbidden : missing;
  if (!caller.allows("post", channel)) return forbidden;
  for (let retried = false; ; retried = true) {
    try {
      return await store(true, caller.actor, signal, (owner) =>
        owner ? write(owner, input, channel, caller) : unavailable,
      );
    } catch (error) {
      if (
        retried ||
        !(error instanceof ForgeFailure) ||
        error.error.code !== "REVISION_CONFLICT"
      )
        throw error;
    }
  }
}

const cursorPattern = /^[0-9]{1,128}$/;

function messageListQuery(query: URLSearchParams) {
  const keys = [...query.keys()];
  const channel = query.get("channel");
  const after = query.get("after");
  const limit = query.get("limit");
  if (after !== null && !cursorPattern.test(after)) return invalidCursor;
  if (
    !isChannelPath(channel) ||
    keys.length !== new Set(keys).size ||
    keys.some((key) => !["channel", "after", "limit"].includes(key)) ||
    (limit !== null &&
      (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 500))
  )
    return invalid;
  return {
    channel,
    after: after === null ? null : BigInt(after).toString(),
    limit: Number(limit ?? 50),
  };
}

function listMessages(
  owner: ExtendedStateClient | undefined,
  {
    channel,
    after,
    limit,
  }: Exclude<ReturnType<typeof messageListQuery>, { status: number }>,
) {
  const key = channelKey(channel);
  const found = owner?.get(key);
  if (!owner || !found) return { messages: [], cursor: after ?? "0" };
  if (readChannel(key, found.value).path !== channel)
    throw new Error("Board channel key collision.");
  return listIndexedMessages(
    owner,
    channelMessages(key),
    channel,
    after,
    limit,
  );
}

function listIndexedMessages(
  owner: ExtendedStateClient,
  prefix: string,
  channel: string,
  after: string | null,
  limit: number,
) {
  const descending = after === null;
  const rows = owner.listRange({
    from: `${channelMessageKey(prefix, after ?? "0")}\0`,
    to: prefix.slice(0, -1) + ";",
    limit: limit + (descending ? 0 : 1),
    descending,
  });
  const messages = rows
    .slice(0, limit)
    .map((row) => readIndexedMessage(owner, prefix, channel, row));
  if (descending) messages.reverse();
  const cursor = messages.at(-1)?.id ?? after ?? "0";
  return { messages, cursor, ...(rows.length > limit && { next: cursor }) };
}

function readIndexedMessage(
  owner: ExtendedStateClient,
  prefix: string,
  channel: string,
  row: { key: string; value: unknown },
) {
  const id = counter(row.value);
  const message = getMessage(owner, id);
  if (
    row.key !== channelMessageKey(prefix, id) ||
    !message ||
    message.id !== id ||
    message.channel !== channel
  )
    throw new Error("Invalid Board channel message index.");
  return message;
}

function readThread(
  owner: ExtendedStateClient | undefined,
  id: string,
  after: string | null,
  limit: number,
  caller: BoardCaller,
) {
  const message = getMessage(owner, id);
  const root = message && getMessage(owner, message.thread);
  if (
    !owner ||
    !root ||
    root.channel !== message?.channel ||
    !caller.allows("read", root.channel)
  )
    return missing;
  if (after !== null && getMessage(owner, after)?.thread !== root.id)
    return invalid;
  const { messages: replies } = listIndexedMessages(
    owner,
    threadReplies(root.id),
    root.channel,
    after,
    limit,
  );
  return {
    status: 200,
    body: {
      message: root,
      replies,
      cursor: replies.at(-1)?.id ?? after ?? root.id,
      schedules: [],
    },
  };
}

function threadOptions(query: URLSearchParams, detail: boolean) {
  const before = query.get("before");
  if (
    query.getAll("before").length > 1 ||
    (before !== null && query.has("after"))
  )
    return invalid;
  if (before !== null && !cursorPattern.test(before)) return invalidCursor;
  const label = query.getAll("label").map((item) => item.split(/=(.*)/s, 2));
  const page = new URLSearchParams(query);
  page.delete("before");
  page.delete("label");
  const channel = page.get("channel");
  if (
    detail
      ? before !== null || label.length || channel !== null
      : label.length && channel === null
  )
    return invalid;
  if (channel === null) page.set("channel", "board");
  const options = messageListQuery(page);
  if ("status" in options) return options;
  return { ...options, channel, before, label };
}

function listThreads(
  owner: ExtendedStateClient | undefined,
  options: Exclude<ReturnType<typeof threadOptions>, { status: number }>,
  caller: BoardCaller,
) {
  const { channel, after, before, limit, label } = options;
  const threads: { message: Message; last: Message | null; replies: number }[] =
    [];
  const bound = after ?? before;
  if (owner && (channel === null || caller.allows("read", channel))) {
    for (const id of activeIds(
      owner,
      channel === null ? "*" : channelKey(channel),
      bound === null ? null : activityOrder(BigInt(bound).toString()),
      after === null,
    )) {
      const recent = getMessage(owner, id);
      if (!recent) continue;
      const root = getMessage(owner, recent.thread);
      if (
        !root ||
        (channel ?? recent.channel) !== root.channel ||
        !caller.allows("read", root.channel)
      )
        continue;
      if (
        !label.every(([key = "", allowed]) =>
          [root, recent].some(
            ({ labels }) =>
              Object.hasOwn(labels, key) &&
              (!allowed || allowed.split("|").includes(String(labels[key]))),
          ),
        )
      )
        continue;
      threads.push({
        message: root,
        replies: Number(owner.get(threadCount(root.id))?.value ?? 0),
        last: recent.re === null ? null : recent,
      });
      if (threads.length > limit) break;
    }
  }
  const page = threads.slice(0, limit);
  if (after === null) page.reverse();
  const activity = (item?: (typeof page)[number]) =>
    item?.last?.id ?? item?.message.id;
  return {
    threads: page,
    cursor: activity(page.at(-1)) ?? after ?? "0",
    older:
      after === null
        ? threads.length > limit
          ? activity(page[0])
          : null
        : undefined,
  };
}

export function messageRoutes(store: BoardStore): readonly BoardRoute[] {
  return [
    {
      method: "POST",
      path: /^\/messages$/,
      handle({ body, signal }, caller) {
        const input = parsePost(body);
        return input
          ? post(store, input, caller, signal).catch(storeFailure)
          : invalid;
      },
    },
    {
      method: "GET",
      path: /^\/threads$/,
      handle({ query, signal }, caller) {
        const options = threadOptions(query, false);
        return "status" in options
          ? options
          : store(false, caller.actor, signal, (owner) => ({
              status: 200,
              body: listThreads(owner, options, caller),
            })).catch(storeFailure);
      },
    },
    {
      method: "GET",
      path: /^\/messages$/,
      handle({ query, signal }, caller) {
        const options = messageListQuery(query);
        if ("status" in options) return options;
        return store(false, caller.actor, signal, (owner) => ({
          status: 200,
          body: listMessages(
            caller.allows("read", options.channel) ? owner : undefined,
            options,
          ),
        })).catch(storeFailure);
      },
    },
    {
      method: "GET",
      path: /^\/(?:messages|posts)\/[^/]+$/,
      handle({ path, query, signal }, caller) {
        const byClient = path.startsWith("/posts/");
        let id: string;
        try {
          id = decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
        } catch {
          return invalid;
        }
        if (!isRef(id)) return invalid;
        const page = byClient ? null : threadOptions(query, true);
        if (page && "status" in page) return page;
        return store(false, caller.actor, signal, (owner) => {
          if (page)
            return readThread(owner, id, page.after, page.limit, caller);
          const post = getPost(owner, caller.me.principal, id);
          return post && caller.allows("read", post.message.channel)
            ? answer(post.message, 200, post.mentions)
            : noPost;
        }).catch(storeFailure);
      },
    },
  ];
}
