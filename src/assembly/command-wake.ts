import { CLOUD_REPLY_REFRESH_RESPAWN_MS } from "./cloud-refresher-launch.ts";
import { directoryMarker } from "../adapters/fs/durable-io.ts";
import { digestValue } from "../core/config/pointer.ts";

type Destination = { origin: string; project: string };
export function pendingMarker(
  root: string,
  key: Destination,
): ReturnType<typeof directoryMarker> {
  return directoryMarker(
    root,
    "command-pending-" + digestValue([key.origin, key.project]).slice(7),
  );
}
export const sendable = ({ state }: { state: string }): boolean =>
  state === "waiting" || state === "attempting";
export async function restore(root: string): Promise<void> {
  const done = directoryMarker(root, "command-markers-v1");
  if (done.exists() || !directoryMarker(root, "command-outbox.sqlite").exists())
    return;
  const { inspectCommands } = await import("./command-outbox.ts");
  for (const row of await inspectCommands(root))
    if (sendable(row)) pendingMarker(root, row).mark();
  done.mark();
}
export function commandsPending(root: string, key: Destination): boolean {
  return pendingMarker(root, key).exists();
}

export function reserveWake(
  root: string,
  key: Destination,
  now: number,
  saved: boolean,
): boolean {
  const id = digestValue(key.origin).slice(7);
  const marker = directoryMarker(root, "command-wake-" + id);
  if (saved) marker.clear();
  return saved || marker.reserve(now, CLOUD_REPLY_REFRESH_RESPAWN_MS);
}
