import { dirname } from "node:path";
import {
  createPrivateEmptyFile,
  entryIdentity,
  errorCode,
  removeSameEntry,
} from "../adapters/fs/durable-io.ts";
import { ensurePrivateDirectory } from "../adapters/store-sqlite/file-ops.ts";

export const DAEMON_LAUNCH_WINDOW_MS = 10_000;
const LAUNCH_CLAIM_ATTEMPTS = 3;

export function daemonLaunchMarkerPath(keyPath: string): string {
  return `${keyPath}.launch`;
}

function trustedMarker(
  held: NonNullable<ReturnType<typeof entryIdentity>>,
): boolean {
  if (!held.isFile() || held.nlink !== 1n) return false;
  if (process.platform === "win32") return true;
  const uid = process.geteuid?.();
  return (
    uid !== undefined &&
    held.uid === BigInt(uid) &&
    (held.mode & 0o7777n) === 0o600n
  );
}

function freshMarker(
  held: NonNullable<ReturnType<typeof entryIdentity>>,
  now: number,
  windowMs: number,
): boolean {
  if (!trustedMarker(held)) return false;
  const age = now - Number(held.mtimeMs);
  return age >= 0 && age < windowMs;
}

function observeMarker(markerPath: string): ReturnType<typeof entryIdentity> {
  try {
    return entryIdentity(markerPath);
  } catch {
    return undefined;
  }
}

export function claimDaemonLaunch(
  keyPath: string,
  now: number = Date.now(),
  windowMs: number = DAEMON_LAUNCH_WINDOW_MS,
): boolean {
  const markerPath = daemonLaunchMarkerPath(keyPath);
  for (let attempt = 0; attempt < LAUNCH_CLAIM_ATTEMPTS; attempt += 1) {
    try {
      createPrivateEmptyFile(markerPath);
      return true;
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") {
        try {
          ensurePrivateDirectory(dirname(markerPath));
        } catch {
          return false;
        }
        continue;
      }
      if (code !== "EEXIST") return false;
    }
    const held = observeMarker(markerPath);
    if (held === undefined) continue;
    if (freshMarker(held, now, windowMs)) return false;
    try {
      if (!removeSameEntry(markerPath, held)) continue;
    } catch {
      return false;
    }
  }
  return false;
}

export function clearDaemonLaunchMarker(keyPath: string): void {
  const markerPath = daemonLaunchMarkerPath(keyPath);
  const held = observeMarker(markerPath);
  if (held === undefined) return;
  try {
    removeSameEntry(markerPath, held);
  } catch {
    return;
  }
}
