import { CLOUD_REPLY_REFRESH_RESPAWN_MS } from "./cloud-refresher-launch.ts";
import { directoryMarker, privateNames } from "../adapters/fs/durable-io.ts";
import { digestValue } from "../core/config/pointer.ts";

type Destination = { origin: string; project: string };
const markerName = (key: Destination) =>
  "command-pending-" + digestValue([key.origin, key.project]).slice(7);
export function pendingMarker(
  root: string,
  key: Destination,
): ReturnType<typeof directoryMarker> {
  return directoryMarker(root, markerName(key));
}
export const sendable = ({ state }: { state: string }): boolean =>
  state === "waiting" || state === "attempting";
export const uncertainCreation = ({
  op,
  state,
}: {
  op: string;
  state: string;
}): boolean => op === "issue.create" && state === "attempting";
export async function restore(root: string): Promise<void> {
  const db = directoryMarker(root, "command-outbox.sqlite");
  const changed = db.stamp();
  if (changed === undefined) return;
  const names = privateNames(root);
  const snapshot = (files: string[]) =>
    "command-markers-v2-" +
    digestValue([
      changed,
      files.filter((name) => name.startsWith("command-pending-")).sort(),
    ]).slice(7);
  if (names.includes(snapshot(names))) return;
  const { inspectCommands } = await import("./command-outbox.ts");
  const expected = new Set(
    (await inspectCommands(root)).filter(sendable).map(markerName),
  );
  for (const name of expected)
    if (!names.includes(name)) directoryMarker(root, name).mark();
  if (db.stamp() === changed) {
    for (const name of names)
      if (/^command-markers-v2-[a-f0-9]{64}$/.test(name))
        directoryMarker(root, name).clear();
    directoryMarker(
      root,
      snapshot([...new Set([...names, ...expected])]),
    ).mark();
  }
}
export function commandsPending(root: string, key: Destination): boolean {
  return pendingMarker(root, key).exists();
}

export function reserveWake(
  root: string,
  key: Destination,
  now: number,
): boolean {
  const id = digestValue(key.origin).slice(7);
  const marker = directoryMarker(root, "command-wake-" + id);
  return marker.reserve(now, CLOUD_REPLY_REFRESH_RESPAWN_MS);
}
