import { storeRoot } from "../adapters/store-sqlite/caller.ts";
import {
  createSqliteStore as createStore,
  type RestoreHooks,
} from "../adapters/store-sqlite/index.ts";
import type { StorePort } from "../ports/store.ts";
import { defaultGuard } from "./sqlite-guard.ts";

export {
  StoreRestoringError,
  sqliteIdentityError,
  type RestoreHooks,
} from "../adapters/store-sqlite/index.ts";

/** Public hosts protect files without changing borrowed directory permissions. */
export function createSqliteStore(
  basePath: string,
  hooks: RestoreHooks = {},
): StorePort {
  if (process.platform !== "win32" || hooks.security || hooks.fs?.security)
    return createStore(basePath, hooks);
  return createStore(basePath, { ...hooks, security: defaultGuard });
}

export const sqliteStore: StorePort = {
  open(options) {
    return createSqliteStore(storeRoot()).open(options);
  },
};
