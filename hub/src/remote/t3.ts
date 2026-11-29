import type { T3Reader } from "../contract/t3.ts";

export interface T3Transport {
  readonly fetch: (url: URL, init: RequestInit) => Promise<Response>;
  readonly open: (
    url: URL,
  ) => Pick<WebSocket, "addEventListener" | "send" | "close">;
  readonly probe: (
    url: URL,
    signal: AbortSignal,
  ) => Promise<number | undefined>;
}

export function createT3Reader(
  _url: string,
  _token: string,
  _transport?: T3Transport,
): T3Reader | undefined {
  return undefined;
}
