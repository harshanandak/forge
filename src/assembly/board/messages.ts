import { createHash } from "node:crypto";
import { ForgeFailure } from "../../contract/failure.ts";
import {
  DEFAULT_PARSE_LIMITS,
  parseUntrustedJson,
} from "../../contract/untrusted.ts";
import type { ExtendedStateClient } from "../../ports/state.ts";
import type { BoardHttpResponse } from "../../ports/board-http.ts";
import { record } from "../../surface/dispatch.ts";
import { storeFailure } from "./channels.ts";
import { boardError } from "./errors.ts";
import { eventKey, notifyBoardEvent } from "./events.ts";
import { prepareMentions, type Mention } from "./mentions.ts";
import type { BoardCaller, BoardRoute } from "./routes.ts";
import {
  channelKey,
  counter,
  isChannelPath,
  readChannel,
  sequenceKey,
  threadActivityKey,
  type BoardOwner,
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
const revisionConflict = boardError(
  409,
  "revision_conflict",
  "The message changed since it was read.",
);
const labelConflict = (key: string) =>
  boardError(
    409,
    "label_conflict",
    `Label ${key} is not what the request expected.`,
  );
const reservedLabel = boardError(
  400,
  "reserved_label",
  "Labels under board. are kept by the board.",
);
const messageDeleted = boardError(
  400,
  "message_deleted",
  "The message was deleted.",
);
const notAuthor = (verb: string) =>
  boardError(403, "forbidden", `Only the author can ${verb} a message.`);
const done = { status: 200, body: { ok: true } };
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
    editedAt: null as string | null,
    deleted: false,
    version: 1,
    revision: 1,
    reactions: {} as Record<string, string[]>,
    undelivered: {},
    from: null,
    origin: null,
    blocks: [],
    attachments: [],
    links: [],
  };
}
type Message = ReturnType<typeof newMessage>;
export type ThreadMessage = Readonly<Record<string, unknown>> & {
  readonly id: string;
  readonly channel: string;
  readonly labels: Readonly<Record<string, unknown>>;
};

const messageKey = (id: string) => `msg:${id.padStart(maxRef, "0")}`;
const channelMessages = (key: string) => `by-channel:${key}:`;
const channelMessageKey = (prefix: string, id: string) =>
  prefix + id.padStart(maxRef, "0");
export const threadReplies = (thread: string) => `reply:${thread}:`;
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
  const current = getMessage(owner, entry.id);
  if (!event?.message || !current) throw new Error("Missing Board post event.");
  const gone = current.deleted;
  return {
    message: gone ? current : (event.message as Message),
    mentions: gone ? undefined : (entry.mentions as Mention[] | undefined),
  };
}

const entry = (key: string, value: unknown, expectRevision = 0) => ({
  key,
  value,
  expectRevision,
});

function write(
  owner: BoardOwner,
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
  const superseded =
    head && owner.get(threadActivityKey(key, String(head.value)));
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
    entry(threadActivityKey(key, id), thread ?? id, 0),
    entry(eventKey(id), posted),
    ...mention.entries,
  ];
  if (thread) {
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
  owner.putManyRemoving(
    entries,
    superseded
      ? [{ key: superseded.key, expectRevision: superseded.revision }]
      : [],
    {
      readSet: [head, parentRow].flatMap((row) =>
        row ? [{ key: row.key, expectRevision: row.revision }] : [],
      ),
    },
  );
  notifyBoardEvent();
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
  const keys = Object.keys(input.labels);
  if (keys.some((key) => key.startsWith("board."))) return reservedLabel;
  if (keys.length && !caller.allows("label", channel)) return forbidden;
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

const editFields = new Set(["text", "revision"]);
const deleteFields = new Set(["revision"]);
const reactionFields = new Set(["emoji", "remove"]);
const labelFields = new Set(["set", "unset", "if"]);
const typingFields = new Set(["status"]);
const labelKeyPattern = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const emojiPattern = /^[a-z0-9_+-]{1,64}$/;

function isLabelKey(key: string) {
  return labelKeyPattern.test(key) && !Object.hasOwn(Object.prototype, key);
}

function isLabelValue(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 256 &&
    value.isWellFormed() &&
    !value.includes("\0") &&
    !/\p{Cc}/u.test(value)
  );
}

function normalizeEmoji(input: unknown) {
  if (typeof input !== "string") return;
  const trimmed = input.trim();
  const bare =
    trimmed.length > 2 && trimmed.startsWith(":") && trimmed.endsWith(":")
      ? trimmed.slice(1, -1)
      : trimmed;
  const name = bare.toLowerCase();
  if (!emojiPattern.test(name) || Object.hasOwn(Object.prototype, name)) return;
  return name;
}

function parseReaction(body: Uint8Array) {
  const input = parseBody(body, reactionFields);
  if (!input) return;
  const emoji = normalizeEmoji(input.emoji);
  const { remove } = input;
  if (
    emoji === undefined ||
    (remove !== undefined && typeof remove !== "boolean")
  )
    return;
  return { emoji, remove: remove ?? false };
}

function parseLabels(body: Uint8Array) {
  const input = parseBody(body, labelFields);
  if (!input) return;
  const { set, unset, if: expected } = input;
  if (set === undefined && unset === undefined) return;
  const sets = set === undefined ? {} : record(set);
  const unsets = unset === undefined ? [] : unset;
  const projections = expected === undefined ? {} : record(expected);
  if (
    !sets ||
    !projections ||
    !Array.isArray(unsets) ||
    Object.entries(sets).some(
      ([key, value]) => !isLabelKey(key) || !isLabelValue(value),
    ) ||
    unsets.some((key) => typeof key !== "string" || !isLabelKey(key)) ||
    Object.keys(projections).length > 16 ||
    Object.entries(projections).some(
      ([key, value]) =>
        !isLabelKey(key) || (value !== null && !isLabelValue(value)),
    )
  )
    return;
  return {
    set: sets as Record<string, string>,
    unset: unsets as string[],
    if: projections as Record<string, string | null>,
  };
}

function parseTyping(body: Uint8Array) {
  if (body.length === 0) return {};
  const input = parseBody(body, typingFields);
  if (!input) return;
  const { status } = input;
  if (status === undefined) return {};
  if (
    typeof status !== "string" ||
    status.trim().length < 1 ||
    status.length > 50 ||
    !status.isWellFormed() ||
    status.includes("\0")
  )
    return;
  return { status };
}

function isMessageText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= limits.maxStringLength &&
    value.isWellFormed() &&
    !value.includes("\0")
  );
}

function parseBody(body: Uint8Array, allowed: ReadonlySet<string>) {
  if (body.length === 0) return {};
  const parsed = parseUntrustedJson(body, limits);
  const input = parsed.ok && record(parsed.value);
  if (!input || Object.keys(input).some((key) => !allowed.has(key))) return;
  return input;
}

function parseMutation(body: Uint8Array, allowed: ReadonlySet<string>) {
  const input = parseBody(body, allowed);
  if (!input) return;
  const { revision, text } = input;
  if (
    revision !== undefined &&
    (typeof revision !== "number" ||
      !Number.isInteger(revision) ||
      revision <= 0)
  )
    return;
  return { revision, text };
}

function ownTarget(
  owner: ExtendedStateClient,
  id: string,
  caller: BoardCaller,
  verb: "edit" | "delete",
) {
  if (!decimal.test(id)) return missing;
  const row = owner.get(messageKey(id));
  const message = row?.value as Message | undefined;
  if (!row || !message) return missing;
  if (!caller.allows("read", message.channel)) return missing;
  const byAuthor =
    message.by.principal === caller.me.principal &&
    (caller.me.profile === null || message.by.actor === caller.me.actor);
  if (!byAuthor) return notAuthor(verb);
  if (!caller.allows("post", message.channel)) return forbidden;
  return { row, message };
}

function mutationId(path: string, suffix: string) {
  try {
    const id = decodeURIComponent(
      path.slice("/messages/".length, -suffix.length),
    );
    return isRef(id) ? id : undefined;
  } catch {
    return;
  }
}

async function mutate(
  store: BoardStore,
  caller: BoardCaller,
  signal: AbortSignal,
  run: (owner: ExtendedStateClient) => BoardHttpResponse,
): Promise<BoardHttpResponse> {
  return settle(store, caller, signal, revisionConflict, run);
}

async function settle(
  store: BoardStore,
  caller: BoardCaller,
  signal: AbortSignal,
  terminal: BoardHttpResponse,
  run: (owner: ExtendedStateClient) => BoardHttpResponse,
): Promise<BoardHttpResponse> {
  for (let retried = false; ; retried = true) {
    try {
      return await store(true, caller.actor, signal, (owner) =>
        owner ? run(owner) : unavailable,
      );
    } catch (error) {
      if (
        !(error instanceof ForgeFailure) ||
        error.error.code !== "REVISION_CONFLICT"
      )
        throw error;
      if (retried) return terminal;
    }
  }
}

async function settleReaction(
  store: BoardStore,
  caller: BoardCaller,
  signal: AbortSignal,
  run: (owner: ExtendedStateClient) => BoardHttpResponse,
): Promise<BoardHttpResponse> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await store(true, caller.actor, signal, (owner) =>
        owner ? run(owner) : unavailable,
      );
    } catch (error) {
      if (
        !(error instanceof ForgeFailure) ||
        error.error.code !== "REVISION_CONFLICT" ||
        attempt >= 3
      )
        throw error;
    }
  }
}

function writeTarget(
  owner: ExtendedStateClient,
  id: string,
  caller: BoardCaller,
  permission: "react" | "label",
) {
  if (!decimal.test(id)) return missing;
  const row = owner.get(messageKey(id));
  const message = row?.value as Message | undefined;
  if (!row || !message) return missing;
  if (!caller.allows("read", message.channel)) return missing;
  if (!caller.allows(permission, message.channel)) return forbidden;
  return { row, message };
}

function applyReaction(
  owner: ExtendedStateClient,
  id: string,
  input: { emoji: string; remove: boolean },
  caller: BoardCaller,
) {
  const target = writeTarget(owner, id, caller, "react");
  if ("status" in target) return target;
  const { row, message } = target;
  if (message.deleted) return messageDeleted;
  const actors = message.reactions[input.emoji] ?? [];
  const held = actors.includes(caller.me.actor);
  if (held !== input.remove) return done;
  const next = input.remove
    ? actors.filter((actor) => actor !== caller.me.actor)
    : [...actors, caller.me.actor];
  const reactions = { ...message.reactions };
  if (next.length > 0) reactions[input.emoji] = next;
  else delete reactions[input.emoji];
  owner.putMany(
    [
      {
        key: row.key,
        value: { ...message, reactions, version: message.version + 1 },
        expectRevision: row.revision,
      },
    ],
    { readSet: [{ key: row.key, expectRevision: row.revision }] },
  );
  return done;
}

function applyLabels(
  owner: ExtendedStateClient,
  id: string,
  input: {
    set: Record<string, string>;
    unset: string[];
    if: Record<string, string | null>;
  },
  caller: BoardCaller,
) {
  const target = writeTarget(owner, id, caller, "label");
  if ("status" in target) return target;
  const { row, message } = target;
  if (message.deleted) return messageDeleted;
  for (const [key, want] of Object.entries(input.if)) {
    const now = Object.hasOwn(message.labels, key)
      ? message.labels[key]
      : undefined;
    if (want === null ? now !== undefined : now !== want)
      return labelConflict(key);
  }
  const labels = { ...message.labels };
  for (const [key, value] of Object.entries(input.set)) labels[key] = value;
  for (const key of input.unset) delete labels[key];
  owner.putMany(
    [
      {
        key: row.key,
        value: { ...message, labels, version: message.version + 1 },
        expectRevision: row.revision,
      },
    ],
    { readSet: [{ key: row.key, expectRevision: row.revision }] },
  );
  return done;
}

function applyOwn(
  owner: ExtendedStateClient,
  id: string,
  verb: "edit" | "delete",
  input: { revision: number | undefined; text: unknown },
  caller: BoardCaller,
) {
  const target = ownTarget(owner, id, caller, verb);
  if ("status" in target) return target;
  const { row, message } = target;
  if (message.deleted) {
    if (input.revision !== undefined && input.revision !== message.revision)
      return revisionConflict;
    return verb === "edit" ? messageDeleted : done;
  }
  if (input.revision !== undefined && input.revision !== message.revision)
    return revisionConflict;
  if (verb === "delete") {
    owner.putMany(
      [
        {
          key: row.key,
          value: {
            ...message,
            text: "",
            labels: {},
            reactions: {},
            attachments: [],
            links: [],
            deleted: true,
            version: message.version + 1,
            revision: message.revision + 1,
          },
          expectRevision: row.revision,
        },
      ],
      { readSet: [{ key: row.key, expectRevision: row.revision }] },
    );
    return done;
  }
  if (!isMessageText(input.text)) return invalid;
  const mention = prepareMentions(owner, caller, message.channel, input.text);
  if (mention.text.length > limits.maxStringLength) return invalid;
  owner.putMany(
    [
      {
        key: row.key,
        value: {
          ...message,
          text: mention.text,
          editedAt: new Date().toISOString(),
          version: message.version + 1,
          revision: message.revision + 1,
        },
        expectRevision: row.revision,
      },
      ...mention.entries,
    ],
    { readSet: [{ key: row.key, expectRevision: row.revision }] },
  );
  return done;
}

function pageQuery(query: URLSearchParams, allowChannel = false) {
  const keys = [...query.keys()];
  const after = query.get("after");
  const limit = query.get("limit");
  if (after !== null && !cursorPattern.test(after)) return invalidCursor;
  if (
    keys.length !== new Set(keys).size ||
    keys.some(
      (key) =>
        key !== "after" &&
        key !== "limit" &&
        !(allowChannel && key === "channel"),
    ) ||
    (limit !== null &&
      (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 500))
  )
    return invalid;
  return {
    after: after === null ? null : BigInt(after).toString(),
    limit: Number(limit ?? 50),
  };
}

function messageListQuery(query: URLSearchParams) {
  const page = pageQuery(query, true);
  if ("status" in page) return page;
  const channel = query.get("channel");
  return isChannelPath(channel) ? { ...page, channel } : invalid;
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

export function readIndexedMessage(
  owner: ExtendedStateClient,
  prefix: string,
  channel: string,
  row: { key: string; value: unknown },
): ThreadMessage {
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
  const { messages: replies, next } = listIndexedMessages(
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
      ...(next === undefined ? {} : { next }),
      schedules: [],
    },
  };
}

export function readThreadRoot(
  owner: ExtendedStateClient,
  id: string,
): ThreadMessage | undefined {
  return getMessage(owner, id);
}

function mutationRoute(
  store: BoardStore,
  suffix: "/edit" | "/delete",
  verb: "edit" | "delete",
): BoardRoute {
  return {
    method: "POST",
    path: new RegExp(`^/messages/[^/]+${suffix}$`),
    handle({ path, body, signal }, caller) {
      const id = mutationId(path, suffix);
      const input =
        id === undefined
          ? undefined
          : parseMutation(body, verb === "edit" ? editFields : deleteFields);
      if (id === undefined || !input) return invalid;
      return mutate(store, caller, signal, (owner) =>
        applyOwn(owner, id, verb, input, caller),
      ).catch(storeFailure);
    },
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
    mutationRoute(store, "/edit", "edit"),
    mutationRoute(store, "/delete", "delete"),
    {
      method: "POST",
      path: /^\/messages\/[^/]+\/reactions$/,
      handle({ path, body, signal }, caller) {
        const id = mutationId(path, "/reactions");
        const input = id === undefined ? undefined : parseReaction(body);
        if (id === undefined || !input) return invalid;
        return settleReaction(store, caller, signal, (owner) =>
          applyReaction(owner, id, input, caller),
        ).catch(storeFailure);
      },
    },
    {
      method: "POST",
      path: /^\/messages\/[^/]+\/labels$/,
      handle({ path, body, signal }, caller) {
        const id = mutationId(path, "/labels");
        const input = id === undefined ? undefined : parseLabels(body);
        if (id === undefined || !input) return invalid;
        if (
          [...Object.keys(input.set), ...input.unset].some((key) =>
            key.startsWith("board."),
          )
        )
          return reservedLabel;
        return settleReaction(store, caller, signal, (owner) =>
          applyLabels(owner, id, input, caller),
        ).catch(storeFailure);
      },
    },
    {
      method: "POST",
      path: /^\/messages\/[^/]+\/typing$/,
      handle({ path, body, signal }, caller) {
        const id = mutationId(path, "/typing");
        const input = id === undefined ? undefined : parseTyping(body);
        if (id === undefined || !input) return invalid;
        return store(false, caller.actor, signal, (owner) => {
          const message = owner ? getMessage(owner, id) : undefined;
          if (
            !message ||
            !caller.allows("read", message.channel) ||
            message.deleted
          )
            return missing;
          if (!caller.allows("post", message.channel)) return forbidden;
          return { status: 200, body: { targets: [] } };
        }).catch(storeFailure);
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
        const page = byClient ? null : pageQuery(query);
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
