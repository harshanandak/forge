import { createHash } from "node:crypto";
import type { BatchEntry, ExtendedStateClient } from "../../ports/state.ts";
import type { BoardCaller } from "./routes.ts";

type Identity = { id: string; handle: string; name: string };
type VisibleActor = Identity & { channels: string[] };
export type Mention = {
  written: string;
  actor: Identity | null;
  candidates: Identity[];
};
const pattern =
  /^ {0,3}(?<fence>(?<mark>[`~])\k<mark>{2,})[^\r\n]*(?:\r?\n|$)[\s\S]*?(?:^ {0,3}\k<fence>\k<mark>*[ \t]*\r?$|(?![\s\S]))|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\3(?!`)|@\[[^\]\s]+\]|(?<![\w@.-])@[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)?(?!:\S|[a-z0-9_/-]|\.(?=[a-z0-9]))/gim;
const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const handleKey = (handle: string) =>
  `by-handle:${digest(handle.toLowerCase())}`;
const shown = ({ id, handle, name }: Identity) => ({ id, handle, name });

export function prepareMentions(
  owner: ExtendedStateClient,
  caller: BoardCaller,
  channel: string,
  text: string,
): { text: string; mentions: Mention[]; entries: BatchEntry[] } {
  const { actor: id, handle, name } = caller.me;
  const key = `board-actor:${digest(id)}`;
  const row = owner.get(key);
  const previous = row?.value as VisibleActor | undefined;
  const channels = previous?.channels ?? [];
  const visibleIn = channels.includes(channel)
    ? channels
    : [...channels, channel];
  const current = { id, handle, name, channels: visibleIn };
  const members = (key: string) =>
    (owner.get(key)?.value as string[] | undefined) ?? [];
  const ownHandle = current.handle.toLowerCase();
  const mentions = new Map<string, Mention>();
  const settled = text.replace(pattern, (written: string) => {
    if (!written.startsWith("@") || written.startsWith("@[")) return written;
    const wanted = written.slice(1).toLowerCase();
    let match = mentions.get(wanted);
    if (!match) {
      const actors = members(handleKey(wanted)).flatMap((key) => {
        const other = owner.get(key)?.value as VisibleActor | undefined;
        return other &&
          other.id !== id &&
          other.handle.toLowerCase() === wanted &&
          other.channels.some((path) => caller.allows("read", path))
          ? [shown(other)]
          : [];
      });
      if (wanted === ownHandle) actors.push(shown(current));
      match = {
        written,
        actor: actors.length === 1 ? actors[0]! : null,
        candidates: actors.length === 1 ? [] : actors,
      };
      mentions.set(wanted, match);
    }
    return match.actor ? `@[${match.actor.id}]` : written;
  });
  const entries = [];
  if (
    previous?.handle !== current.handle ||
    previous.name !== name ||
    visibleIn !== channels
  ) {
    entries.push({ key, value: current, expectRevision: row?.revision ?? 0 });
  }
  const index = handleKey(handle);
  const indexed = members(index);
  if (!indexed.includes(key))
    entries.push({
      key: index,
      value: [...indexed, key],
      expectRevision: owner.get(index)?.revision ?? 0,
    });
  return { text: settled, mentions: [...mentions.values()], entries };
}
