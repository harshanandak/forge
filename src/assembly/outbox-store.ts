import { resolve } from "node:path";
import {
  acquireSqliteLock,
  openDeviceRecordStore,
} from "../adapters/store-sqlite/index.ts";
import { deviceStoreSecurity } from "./state.ts";
import type { SqlRow } from "../ports/store.ts";
export function checkCapacity(usage: SqlRow | undefined, text: string): void {
  if (
    Number(usage?.n) >= 1000 ||
    Number(usage?.bytes) + Buffer.byteLength(text) > 8 * 1024 * 1024
  )
    throw new Error("Offline outbox full; sync or reconcile waiting edits");
}
export async function openOutbox(
  root: string,
  kind: "stream" | "command",
): Promise<{
  handle: {
    value: import("../ports/store.ts").SqlDatabase;
    close(): Promise<void>;
  };
  lock: () => ReturnType<typeof acquireSqliteLock>;
}> {
  const path = resolve(root, kind + "-outbox.sqlite");
  const opened = await openDeviceRecordStore(path, false, (verify) =>
    deviceStoreSecurity(!!verify),
  );
  if (!opened?.ok) throw new Error("Private " + kind + " outbox unavailable");

  return {
    handle: opened.handle,
    lock: () => acquireSqliteLock(path + ".lock", "exclusive"),
  };
}
