import { createHash } from "node:crypto";
import { ForgeFailure } from "../../contract/failure.ts";
import type { StateOwner } from "../../core/state/index.ts";
import type { Actor } from "../../generated/types.ts";
import { record } from "../../surface/dispatch.ts";
import type { LocalState } from "../state.ts";

export type OpenBoardStores = () => {
  readonly device: LocalState;
  readonly project: LocalState;
};
export type BoardStore = <T>(
  write: boolean,
  signal: AbortSignal,
  run: (owner: StateOwner | undefined) => T | Promise<T>,
) => Promise<T>;

export function boardStore(open: OpenBoardStores): BoardStore {
  return async (write, signal, run) => {
    const { device, project } = open();
    try {
      const lease = await project.acquire(write, signal);
      try {
        signal.throwIfAborted();
        return await run(lease.value);
      } finally {
        await lease.close();
      }
    } finally {
      await Promise.all([project.close(), device.close()]);
    }
  };
}

const namespace = "~builtin/board";
const sequenceKey = "sequence";
const pathPattern = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
export const maxChannelPath = 2048;

export function isChannelPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length <= maxChannelPath &&
    pathPattern.exec(path)?.[0] === path
  );
}

type Channel = { path: string };

const channelKey = (path: string) =>
  `chan:${createHash("sha256").update(path).digest("hex")}`;

function readChannel(key: string, value: unknown): Channel {
  const path = record(value)?.path;
  if (!isChannelPath(path) || channelKey(path) !== key)
    throw new Error("Invalid Board channel record.");
  return { path };
}

function findChannel(owner: StateOwner, key: string, path: string) {
  const row = owner.get(namespace, key);
  if (!row) return;
  const channel = readChannel(key, row.value);
  if (channel.path !== path) throw new Error("Board channel key collision.");
  return channel;
}

function counter(value: unknown): string {
  if (typeof value === "string" && /^\d{1,128}$/.test(value)) return value;
  throw new Error("Invalid Board counter.");
}

export function createChannel(
  owner: StateOwner,
  path: string,
  actor: Actor,
): {
  channel: Channel;
  created: boolean;
} {
  const key = channelKey(path);
  const found = findChannel(owner, key, path);
  if (found) return { channel: found, created: false };
  const channel = { path };
  const sequence = owner.get(namespace, sequenceKey);
  const next = (
    BigInt(sequence ? counter(sequence.value) : "0") + 1n
  ).toString();
  try {
    owner.putMany(
      namespace,
      [
        { key, value: channel, expectRevision: 0 },
        {
          key: sequenceKey,
          value: counter(next),
          expectRevision: sequence?.revision ?? 0,
        },
      ],
      actor,
    );
  } catch (error) {
    if (
      error instanceof ForgeFailure &&
      error.error.code === "REVISION_CONFLICT"
    ) {
      const existing = findChannel(owner, key, path);
      if (existing) return { channel: existing, created: false };
    }
    throw error;
  }
  return { channel, created: true };
}

export function listChannels(
  owner: StateOwner | undefined,
  query: { prefix: string; after: string; limit: number },
  readable: (path: string) => boolean,
): { channels: Channel[]; cursor: string; next: string | null } {
  const channels: Channel[] = [];
  const sequence = owner?.get(namespace, sequenceKey);
  for (let from = "chan:"; owner;) {
    const rows = owner.listRange(namespace, { from, to: "chan;", limit: 1000 });
    for (const row of rows) {
      const channel = readChannel(row.key, row.value);
      if (
        channel.path > query.after &&
        channel.path.startsWith(query.prefix) &&
        readable(channel.path)
      )
        channels.push(channel);
    }
    channels.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    if (channels.length > query.limit + 1) channels.length = query.limit + 1;
    if (rows.length < 1000) break;
    from = `${rows.at(-1)!.key}\0`;
  }
  return {
    channels: channels.slice(0, query.limit),
    cursor: sequence ? counter(sequence.value) : "0",
    next:
      channels.length > query.limit ? channels[query.limit - 1]!.path : null,
  };
}
