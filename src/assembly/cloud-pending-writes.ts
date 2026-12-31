import { setTimeout as wait } from "node:timers/promises";
import { ForgeFailure } from "../contract/failure.ts";
import { REPLAY_WINDOW_MS } from "../contract/retry-key.ts";
import { digestValue as hash } from "../core/config/pointer.ts";
import type { Warning } from "../generated/types.ts";
import type { DeviceFiles } from "../ports/device-files.ts";
import type { DeviceCredential } from "./cloud-profile.ts";

const file = "pending-writes.json";
type Entry = {
  key: string;
  requestId: string;
  tokenId: string;
  context: string;
  created: number;
  expires: number;
  shared?: boolean;
  retainUnknown?: boolean;
};

async function locked<T>(
  files: DeviceFiles,
  signal: AbortSignal | undefined,
  immediate: boolean,
  run: (entries: Entry[]) => T,
) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    let held;
    try {
      held = files.lock();
    } catch (error) {
      if (
        !(error instanceof ForgeFailure) ||
        error.error.code !== "INPUT_CONFLICT"
      )
        throw error;
      if (immediate || attempt >= 100)
        throw new Error("Device lock unavailable", { cause: error });
      await wait(25, undefined, { signal });
      continue;
    }
    try {
      const entries = JSON.parse(files.read(file) ?? "[]") as Entry[];
      return await run(entries);
    } finally {
      held.release();
    }
  }
}

export async function pendingWrite(
  files: DeviceFiles,
  scope: unknown,
  actor: unknown,
  credential: DeviceCredential,
  requestId: string,
  now: number,
  warnings: Warning[],
  signal?: AbortSignal,
  retainUnknown = false,
  enqueue?: () => void,
  immediate = false,
  check?: () => Promise<unknown>,
): Promise<
  | {
      requestId: string;
      recovered: boolean;
      clear(outcome?: "unconfirmed" | "delivered"): Promise<void>;
    }
  | undefined
  | null
> {
  const key = hash(scope);
  const context = hash(actor);
  const unavailable = () =>
    warnings.push({
      code: "WRITE_RECOVERY_OFF",
      message:
        "Automatic write recovery is unavailable. Check the shared list before repeating this command.",
    });
  const remove = (entries: Entry[], id: string) => {
    const kept = entries.filter((e) => e.key !== key || e.requestId !== id);
    if (kept.length !== entries.length) files.write(file, JSON.stringify(kept));
  };
  try {
    return await locked(files, signal, immediate, async (entries) => {
      if (check) {
        await check();
        signal?.throwIfAborted();
      }
      const old = entries.find((e) => e.key === key);
      if (
        old &&
        (old.expires <= now ||
          old.created > now ||
          old.tokenId !== credential.id ||
          old.context !== context)
      ) {
        if (!retainUnknown) remove(entries, old.requestId);
        throw new ForgeFailure({
          code: "INPUT_CONFLICT",
          retry: "reconcile_first",
          message: retainUnknown
            ? "The earlier write outcome is unknown because recovery expired or the login changed. Check forge issue list or forge issue comments --id <id> before using a new intent_id."
            : "An unconfirmed write expired or the login or actor changed. Check the shared list before running this command again.",
        });
      }
      if (old && !old.shared) {
        old.shared = true;
        files.write(file, JSON.stringify(entries));
      }
      if (!old && enqueue) {
        enqueue();
        return null;
      }
      if (!old) {
        if (entries.length >= 128) {
          const oldest = entries
            .filter((e) => e.expires <= now && e.retainUnknown === false)
            .sort((a, b) => a.created - b.created)[0];
          if (!oldest) {
            unavailable();
            return undefined;
          }
          entries.splice(entries.indexOf(oldest), 1);
        }
        entries.push({
          key,
          requestId,
          context,
          tokenId: credential.id,
          created: now,
          retainUnknown,
          expires: Math.min(
            now + REPLAY_WINDOW_MS,
            credential.expiresAt === undefined
              ? Infinity
              : Date.parse(credential.expiresAt),
          ),
        });
        files.write(file, JSON.stringify(entries));
      }
      const id = old?.requestId ?? requestId;
      return {
        requestId: id,
        recovered: !!old,
        async clear(outcome) {
          try {
            await locked(
              files,
              outcome === "delivered" ? undefined : signal,
              false,
              (rows) => {
                if (
                  outcome === "unconfirmed" &&
                  rows.some(
                    (e) => e.key === key && e.requestId === id && e.shared,
                  )
                )
                  return;
                remove(rows, id);
              },
            );
          } catch {
            if (outcome === "delivered")
              process.stderr.write(
                "WRITE_RECOVERY_OFF: The write succeeded, but Forge couldn't clear its recovery record. Repeating the same command may return this result instead of writing again. Use a new intent_id to make a deliberate second copy.\n",
              );
            else unavailable();
          }
        },
      };
    });
  } catch (error) {
    if (
      error instanceof ForgeFailure &&
      (error.error.code === "INPUT_CONFLICT" ||
        error.error.retry === "reconcile_first")
    )
      throw error;
    unavailable();
    return undefined;
  }
}
