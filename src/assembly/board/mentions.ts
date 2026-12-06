import { createHash } from "node:crypto";
import type { BatchEntry, ExtendedStateClient } from "../../ports/state.ts";
import { replaceOutsideCodeBlocks } from "./markdown.ts";
import type { BoardCaller } from "./routes.ts";

type Identity = { id: string; handle: string; name: string };
type VisibleActor = Identity & { channels: string[] };
export type Mention = {
  written: string;
  actor: Identity | null;
  candidates: Identity[];
};
const escape = String.raw`(?<!\\)(?:\\\\)*\\`;
const codeOpener = String.raw`(?:(?<!\x60)(?<!${escape})|(?<=${escape}\x60))`;
const codeSpan = String.raw`${codeOpener}(\x60+)(?!\x60)[\s\S]*?(?<!\x60)\1(?!\x60)`;
const handlePattern =
  /@\[[^\]\s]+\]|(?<![\w@.-])@[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)?(?!:\S|[a-z0-9_/-]|\.(?=[a-z0-9]))/;
const pattern = new RegExp(`${codeSpan}|${handlePattern.source}`, "gim");
const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
export const actorKey = (id: string): string => `board-actor:${digest(id)}`;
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
  const key = actorKey(id);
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
  const settled = replaceOutsideCodeBlocks(text, (prose) =>
    prose.replace(pattern, (written: string) => {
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
    }),
  );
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
  if (previous && handleKey(previous.handle) !== index) {
    const oldKey = handleKey(previous.handle);
    const old = owner.get(oldKey);
    if (old)
      entries.push({
        key: oldKey,
        value: (old.value as string[]).filter((member) => member !== key),
        expectRevision: old.revision,
      });
  }
  return { text: settled, mentions: [...mentions.values()], entries };
}
