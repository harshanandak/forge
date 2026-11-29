import type { DoorbellConfig } from "../contract/runtime.ts";
import type { T3Change, T3Reader } from "../contract/t3.ts";
import type { CoreContext } from "./core.ts";

export function createT3Delivery(
  _ctx: CoreContext,
  _bell: DoorbellConfig,
  _source: string,
) {
  return {
    cursor: () => 0,
    accept(_change: T3Change): void {},
    recover(): void {},
    postPending: () => Promise.resolve(),
  };
}

export function startT3Readers(
  _ctx: CoreContext,
  _reader: T3Reader,
  _sleep?: (ms: number, signal: AbortSignal) => Promise<void>,
): () => Promise<void> {
  return () => Promise.resolve();
}
