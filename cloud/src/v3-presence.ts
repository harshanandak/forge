export const PRESENCE_TTL_MS = 120_000;
export const PRESENCE_MAX_ENTRIES = 1024;

type StoredPresence = {
  device: string;
  session: string;
  lastSeen: number;
};

export interface PresenceOptions {
  ttlMs: number;
  maxEntries: number;
}

const keyOf = (device: string, session: string) =>
  JSON.stringify([device, session]);

const ordered = (left: StoredPresence, right: StoredPresence) =>
  left.device < right.device
    ? -1
    : left.device > right.device
      ? 1
      : left.session < right.session
        ? -1
        : left.session > right.session
          ? 1
          : 0;

export function createPresence({ ttlMs, maxEntries }: PresenceOptions) {
  const entries = new Map<string, StoredPresence>();
  const expired = (entry: StoredPresence, now: number) =>
    now - entry.lastSeen > ttlMs;
  const sweep = (now: number) => {
    let removed = 0;
    for (const [key, entry] of entries)
      if (expired(entry, now)) {
        entries.delete(key);
        removed++;
      }
    return removed;
  };
  const evictOldest = () => {
    let oldestKey: string | undefined;
    let oldestSeen = Infinity;
    for (const [key, entry] of entries)
      if (
        oldestKey === undefined ||
        entry.lastSeen < oldestSeen ||
        (entry.lastSeen === oldestSeen && key < oldestKey)
      ) {
        oldestKey = key;
        oldestSeen = entry.lastSeen;
      }
    if (oldestKey !== undefined) entries.delete(oldestKey);
  };
  return {
    touch(device: string, session: string, now: number): void {
      sweep(now);
      const key = keyOf(device, session);
      const existing = entries.get(key);
      if (existing !== undefined) {
        existing.lastSeen = now;
        return;
      }
      if (maxEntries <= 0) return;
      if (entries.size >= maxEntries) evictOldest();
      entries.set(key, { device, session, lastSeen: now });
    },
    list(now: number) {
      sweep(now);
      return [...entries.values()].sort(ordered).map((entry) => ({
        device: entry.device,
        session: entry.session,
        lastSeen: new Date(entry.lastSeen).toISOString(),
      }));
    },
    drop(device: string, session: string): void {
      entries.delete(keyOf(device, session));
    },
    clear(): void {
      entries.clear();
    },
    sweep,
  };
}
