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
export function commandsPending(root: string, key: Destination): boolean {
  return pendingMarker(root, key).exists();
}

export function reserveWake(
  root: string,
  key: Destination,
  now: number,
  saved: boolean,
): boolean {
  const marker = directoryMarker(
    root,
    "command-wake-" + digestValue(key.origin).slice(7),
  );
  if (saved) {
    marker.clear();
    return true;
  }
  return marker.reserve(now, CLOUD_REPLY_REFRESH_RESPAWN_MS);
}
