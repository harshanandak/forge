import { type PrivateLocation } from "../adapters/fs/private-location.ts";
import {
  openReplyCache,
  type ReplyCacheSecurity,
} from "../adapters/store-sqlite/reply-cache.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { privateFileGuard } from "../adapters/store-sqlite/private-files.ts";
import type { ReplyCache, ReplyCacheKey } from "../ports/reply-cache.ts";

let guard: ReplyCacheSecurity | undefined;
export function cloudReplyCacheSecurity(): ReplyCacheSecurity | undefined {
  if (process.platform !== "win32") return undefined;
  guard ??= privateFileGuard(windowsPrivateFiles(), {
    requireOwner: true,
  });
  return guard;
}

export interface ReplyCacheSession {
  hit(
    op: string,
    inputKey: string,
    valid: (value: unknown) => boolean,
    readAt: number,
  ): { result: unknown; fetchedAt: number } | undefined;
  store(
    op: string,
    inputKey: string,
    result: unknown,
    fetchedAt: number,
    readAt: number,
    invalidations: number,
  ): void;
  revoke(): void;
  invalidate(): void;
  invalidations(): number;
  readMeta(name: string): number | undefined;
  writeMeta(name: string, value: number): boolean;
  close(): void;
}

const LIST_READS: readonly string[] = [
  "issue.list",
  "issue.ready",
  "issue.blocked",
];
const SHOW_READ = "issue.show";
const INVALIDATED_READS: readonly string[] = [...LIST_READS, SHOW_READ];

export async function replyCacheSession(
  home: PrivateLocation | undefined,
  key: ReplyCacheKey,
  security: ReplyCacheSecurity | undefined,
  create: boolean,
  unavailable: () => void,
): Promise<ReplyCacheSession> {
  let cache: ReplyCache | undefined;
  if (home !== undefined) {
    try {
      cache = await openReplyCache(
        home,
        key,
        security ?? cloudReplyCacheSecurity(),
        create,
      );
    } catch {
      unavailable();
    }
  } else if (create) {
    unavailable();
  }
  return {
    hit(op, inputKey, valid, readAt) {
      if (cache === undefined) return undefined;
      try {
        const entry = cache.read(op, inputKey, readAt);
        if (entry === undefined) return undefined;
        const result: unknown = JSON.parse(entry.result);
        return valid(result)
          ? { result, fetchedAt: entry.fetchedAt }
          : undefined;
      } catch {
        unavailable();
        return undefined;
      }
    },
    store(op, inputKey, result, fetchedAt, readAt, invalidations) {
      if (cache === undefined) return;
      try {
        cache.write(
          op,
          inputKey,
          JSON.stringify(result),
          fetchedAt,
          readAt,
          invalidations,
        );
      } catch {
        unavailable();
      }
    },
    revoke() {
      try {
        cache?.clear("revoked");
      } catch {
        unavailable();
      }
    },
    invalidate() {
      if (cache === undefined) return;
      let failed = false;
      for (const op of INVALIDATED_READS) {
        try {
          cache.invalidate([op]);
        } catch {
          failed = true;
        }
      }
      if (!failed) return;
      try {
        cache.clear();
      } catch (cleared) {
        void cleared;
      }
      unavailable();
    },
    invalidations() {
      if (cache === undefined) return -1;
      try {
        return cache.invalidations();
      } catch {
        unavailable();
        return -1;
      }
    },
    readMeta(name) {
      if (cache === undefined) return undefined;
      try {
        return cache.readMeta(name);
      } catch {
        unavailable();
        return undefined;
      }
    },
    writeMeta(name, value) {
      if (cache === undefined) return false;
      try {
        cache.writeMeta(name, value);
        return true;
      } catch {
        unavailable();
        return false;
      }
    },
    close() {
      if (cache === undefined) return;
      try {
        cache.close();
      } catch (closed) {
        void closed;
      }
      cache = undefined;
    },
  };
}
