import {
  openReplyCache,
  type ReplyCacheSecurity,
} from "../adapters/store-sqlite/reply-cache.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { privateFileGuard } from "../adapters/store-sqlite/private-files.ts";
import { canonicalJson } from "../core/config/pointer.ts";
import type { ReplyCache, ReplyCacheKey } from "../ports/reply-cache.ts";

let guard: ReplyCacheSecurity | undefined;
function windowsGuard(): ReplyCacheSecurity | undefined {
  if (process.platform !== "win32") return undefined;
  guard ??= privateFileGuard(windowsPrivateFiles(), {
    protectDirectories: false,
    requireOwner: true,
  });
  return guard;
}

export interface ReplyCacheSession {
  hit(
    op: string,
    inputKey: string,
    valid: (value: unknown) => boolean,
  ): { result: unknown; fetchedAt: number } | undefined;
  store(op: string, inputKey: string, result: unknown, fetchedAt: number): void;
  invalidate(input: unknown): void;
  close(): void;
}

const LIST_READS: readonly string[] = [
  "issue.list",
  "issue.ready",
  "issue.blocked",
];

export async function replyCacheSession(
  home: string | undefined,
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
        security ?? windowsGuard(),
        create,
      );
    } catch {
      unavailable();
    }
  }
  return {
    hit(op, inputKey, valid) {
      if (cache === undefined) return undefined;
      try {
        const entry = cache.read(op, inputKey);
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
    store(op, inputKey, result, fetchedAt) {
      if (cache === undefined) return;
      try {
        cache.write(op, inputKey, JSON.stringify(result), fetchedAt);
      } catch {
        unavailable();
      }
    },
    invalidate(input) {
      if (cache === undefined) return;
      try {
        for (const op of LIST_READS) cache.drop(op);
        const id = (input as { id?: unknown } | undefined)?.id;
        if (typeof id === "string")
          cache.drop("issue.show", canonicalJson({ id }));
      } catch (dropped) {
        void dropped;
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
