import { createHash } from "node:crypto";
import { ForgeFailure } from "../../contract/failure.ts";
import type { ExtendedStateClient } from "../../ports/state.ts";
import type { RemovingStateClient } from "../state-client.ts";
import type { Actor, Warning } from "../../generated/types.ts";
import { record } from "../../surface/dispatch.ts";
import { openLevels } from "../levels.ts";
import type { LocalState } from "../state.ts";

export type BoardOwner = ExtendedStateClient & RemovingStateClient;

export type BoardStore = <T>(
  write: boolean,
  actor: Actor,
  signal: AbortSignal,
  run: (owner: BoardOwner | undefined) => T | Promise<T>,
) => Promise<T>;

type BoardLevels = Omit<
  Parameters<typeof openLevels>[0],
  "namespace" | "servesProject" | "caller" | "actor" | "write" | "signal"
>;

function isBoardOwner(state: ExtendedStateClient): state is BoardOwner {
  return typeof (state as Partial<BoardOwner>).putManyRemoving === "function";
}

type BoardReaders = Pick<BoardLevels, "projectState" | "deviceState">;

export function boardStore(
  writers: BoardLevels,
  readers?: BoardReaders,
  note: (warning: Warning) => void = (warning) =>
    process.emitWarning(warning.message, { code: warning.code }),
): BoardStore {
  return async (write, actor, signal, run) => {
    signal.throwIfAborted();
    const options = write || !readers ? writers : { ...writers, ...readers };
    let register: (() => void) | undefined;
    const scope = openLevels({
      ...options,
      deferRegistration(publish) {
        register = publish;
      },
      namespace,
      servesProject: true,
      write,
      actor,
      caller: actor.kind === "human" ? "human" : "agent",
    });
    try {
      const project = await scope.levels.project();
      signal.throwIfAborted();
      const state = project?.state;
      if (state && !isBoardOwner(state))
        throw new Error("Board store cannot remove records in a batch.");
      const result = await run(state);
      try {
        register?.();
      } catch {
        note({
          code: "UNAVAILABLE",
          message:
            "The Board operation was saved, but this project could not be registered on this device. The next Board write tries again.",
        });
      }
      const candidates: readonly LocalState[] = [
        options.projectState,
        options.deviceState,
      ];
      for (const candidate of candidates) {
        if (
          candidate.current !== undefined ||
          candidate.currentReader !== undefined
        )
          await candidate.open(false);
      }
      return result;
    } catch (error) {
      await Promise.allSettled([
        options.projectState.unpin(),
        options.deviceState.unpin(),
      ]);
      throw error;
    } finally {
      await scope.close();
    }
  };
}

const namespace = "~builtin/board";
const sequenceKey = "sequence";
const pathPattern = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
const maxChannelPath = 2048;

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

const threadActivityPrefix = (key: string) => `thread-activity:${key}:`;
const threadActivityKey = (key: string, activity: string) =>
  `${threadActivityPrefix(key)}${activity.padStart(128, "0")}`;

function readChannel(key: string, value: unknown): Channel {
  const path = record(value)?.path;
  if (!isChannelPath(path) || channelKey(path) !== key)
    throw new Error("Invalid Board channel record.");
  return { path };
}

function findChannel(owner: ExtendedStateClient, key: string, path: string) {
  const row = owner.get(key);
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
  owner: ExtendedStateClient,
  path: string,
): boolean {
  const key = channelKey(path);
  if (findChannel(owner, key, path)) return false;
  const sequence = owner.get(sequenceKey);
  const current = sequence ? counter(sequence.value) : "0";
  const next = (BigInt(current) + 1n).toString();
  try {
    owner.putMany([
      { key, value: { path }, expectRevision: 0 },
      {
        key: sequenceKey,
        value: counter(next),
        expectRevision: sequence?.revision ?? 0,
      },
    ]);
  } catch (error) {
    if (
      error instanceof ForgeFailure &&
      error.error.code === "REVISION_CONFLICT"
    ) {
      if (findChannel(owner, key, path)) return false;
    }
    throw error;
  }
  return true;
}

export function listChannels(
  owner: ExtendedStateClient | undefined,
  query: { prefix: string; after: string; limit: number },
  readable: (path: string) => boolean,
): { channels: Channel[]; cursor: string; next: string | null } {
  const channels: Channel[] = [];
  const sequence = owner?.get(sequenceKey);
  for (let from = "chan:"; owner;) {
    const rows = owner.listRange({ from, to: "chan;", limit: 1000 });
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

export {
  channelKey,
  counter,
  readChannel,
  sequenceKey,
  threadActivityKey,
  threadActivityPrefix,
};
