import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { ForgeFailure } from "./contract/failure.ts";
import type * as Check from "./blocks/check/host.ts";

const load = createRequire(import.meta.url);

function registration<T>(id: string, entry: URL): () => T {
  let registered: T | undefined;
  return () => {
    if (registered !== undefined) return registered;
    const path = fileURLToPath(entry);
    let resolved: string;
    try {
      resolved = load.resolve(
        import.meta.url.endsWith(".ts") ? path : path.replace(/\.ts$/, ".js"),
      );
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        (error.code !== "MODULE_NOT_FOUND" &&
          error.code !== "ERR_MODULE_NOT_FOUND")
      )
        throw error;
      throw new ForgeFailure({
        code: "UNAVAILABLE",
        message: `The ${id} block is unavailable.`,
        retry: "never",
      });
    }
    registered = load(resolved) as T;
    return registered;
  };
}

export const requireCheck: () => typeof Check = registration(
  "forge/check",
  new URL("./blocks/check/host.ts", import.meta.url),
);
export type MergeResult = Check.MergeResult;
export type CheckConfig = Check.CheckConfig;
export type RunInput = Check.RunInput;
export type CatalogServices = Check.CatalogServices;
export type ReceiptSummary = Check.ReceiptSummary;
