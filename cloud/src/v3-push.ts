import { digestBytes, isObject } from "../../src/core/config/pointer.ts";
import type { DurableSocket, DurableSockets } from "./store.ts";

export type SyncSocket = DurableSocket;
export type SocketHub = DurableSockets;

export const SYNC_FRAME_BYTES = 4096;
export const SYNC_SOCKET_CAP = 64;
export const SYNC_HISTORY_CAP = 512;
export const SYNC_CHANGED_MAX_ISSUES = 251;
const SYNC_EPOCH_MAX_CHARS = 256;
export const SYNC_CLOSE = {
  badFrame: [4400, "bad frame"],
  revoked: [4401, "token revoked"],
  expired: [4403, "token expired"],
  replaced: [4409, "replaced"],
  restored: [4410, "project restored"],
} as const satisfies Record<string, readonly [number, string]>;

export interface SyncAttachment {
  readonly tokenId: string;
  readonly expiresAt: number;
  readonly epoch: string;
  helloed: boolean;
}

export function syncEpoch(root: Readonly<Record<string, unknown>>): string {
  const { incarnation, restoreEpoch } = root;
  if (typeof incarnation !== "string" || typeof restoreEpoch !== "string")
    throw new Error("Cloud v3 root is unavailable");
  return digestBytes(`${incarnation}:${restoreEpoch}`);
}

const byIssueNumber = (ids: Iterable<string>): readonly string[] =>
  [...ids].sort(
    (a, b) => Number(a.split("-").at(-1)) - Number(b.split("-").at(-1)),
  );

export function changedIds(
  keys: Iterable<string>,
  prefix: string,
): readonly string[] {
  const ids = new Set<string>();
  for (const key of keys) {
    const record = /^r([1-9]\d*)$/.exec(key)?.[1];
    const lease = /^issue:work-([1-9]\d*)$/.exec(key)?.[1];
    const comment = /^c([1-9]\d*)(?:\.\d+)?$/.exec(key)?.[1];
    const link = /^l([1-9]\d*)(?:\.\d+)?$/.exec(key)?.[1];
    const number = record ?? lease ?? comment ?? link;
    if (number !== undefined) ids.add(`${prefix}-${number}`);
  }
  return byIssueNumber(ids);
}

export function changedHeads(
  keys: Iterable<string>,
  prefix: string,
): readonly string[] {
  const ids = new Set<string>();
  for (const key of keys) {
    const head = /^h([1-9]\d*)$/.exec(key)?.[1];
    if (head !== undefined) ids.add(`${prefix}-${head}`);
  }
  return byIssueNumber(ids);
}

export type SyncInboundFrame =
  | "ping"
  | { readonly kind: "hello"; readonly epoch: string; readonly head: number };

export function parseSyncFrame(message: unknown): SyncInboundFrame | undefined {
  if (typeof message !== "string" && !(message instanceof ArrayBuffer))
    return undefined;
  if (typeof message === "string" && message.length > SYNC_FRAME_BYTES)
    return undefined;
  const text =
    typeof message === "string"
      ? message
      : message.byteLength <= SYNC_FRAME_BYTES
        ? new TextDecoder().decode(message)
        : "";
  if (new TextEncoder().encode(text).byteLength > SYNC_FRAME_BYTES)
    return undefined;
  if (text === "ping") return "ping";
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(value)) return undefined;
  if (Object.keys(value).sort().join(",") !== "epoch,head,type")
    return undefined;
  const { epoch, head, type } = value;
  if (
    type !== "hello" ||
    typeof epoch !== "string" ||
    epoch.length > SYNC_EPOCH_MAX_CHARS ||
    typeof head !== "number" ||
    !Number.isSafeInteger(head) ||
    head < 0
  )
    return undefined;
  return { kind: "hello", epoch, head };
}

export function syncFrameWithinCap(text: string): boolean {
  return new TextEncoder().encode(text).byteLength <= SYNC_FRAME_BYTES;
}

export function changedFrameText(
  epoch: string,
  head: number,
  issues: readonly string[],
  heads: readonly string[] = [],
): string | undefined {
  if (issues.length + heads.length > SYNC_CHANGED_MAX_ISSUES) return undefined;
  const text = JSON.stringify({
    type: "changed",
    epoch,
    head,
    issues,
    ...(heads.length === 0 ? {} : { heads }),
  });
  return syncFrameWithinCap(text) ? text : undefined;
}

export function syncPositionFrame(
  type: "ok" | "resync",
  epoch: string,
  head: number,
): string {
  return JSON.stringify({ type, epoch, head });
}

export function closeSync(
  socket: SyncSocket,
  reason: keyof typeof SYNC_CLOSE,
): void {
  const [code, text] = SYNC_CLOSE[reason];
  try {
    socket.close(code, text);
  } catch {
    return;
  }
}

export function readSyncAttachment(
  socket: SyncSocket,
): SyncAttachment | undefined {
  let value: unknown;
  try {
    value = socket.deserializeAttachment();
  } catch {
    return undefined;
  }
  if (!isObject(value)) return undefined;
  const { tokenId, expiresAt, epoch, helloed } = value;
  return typeof tokenId === "string" &&
    typeof expiresAt === "number" &&
    Number.isSafeInteger(expiresAt) &&
    typeof epoch === "string" &&
    typeof helloed === "boolean"
    ? { tokenId, expiresAt, epoch, helloed }
    : undefined;
}
