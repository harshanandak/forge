import type { WsServerSocket } from "../ports/ws-server.ts";

export const SYNC_FRAME_BYTES: number = 4096;
export const SYNC_SOCKET_CAP: number = 64;
export const SYNC_WS_MAX_PAYLOAD: number = 64 * 1024;

export const SYNC_CLOSE: {
  readonly badFrame: readonly [number, string];
  readonly approvalRequired: readonly [number, string];
  readonly revoked: readonly [number, string];
  readonly expired: readonly [number, string];
  readonly replaced: readonly [number, string];
  readonly restored: readonly [number, string];
  readonly internalError: readonly [number, string];
  readonly shuttingDown: readonly [number, string];
} = {
  badFrame: [4400, "bad frame"],
  approvalRequired: [
    4401,
    "The server owner must run forge serve device approve on the server.",
  ],
  revoked: [4401, "token revoked"],
  expired: [4403, "token expired"],
  replaced: [4409, "replaced"],
  restored: [4410, "project restored"],
  internalError: [4411, "internal error"],
  shuttingDown: [1001, "server shutting down"],
};

export type SyncCloseReason = keyof typeof SYNC_CLOSE;

export type SyncFrame =
  | { readonly kind: "ping" }
  | { readonly kind: "hello"; readonly epoch: string; readonly head: number }
  | { readonly kind: "bad" };

const MAX_EPOCH_CHARS = 256;

function frameBytes(data: unknown): Uint8Array | undefined {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) {
    const parts: Uint8Array[] = [];
    let size = 0;
    for (const part of data) {
      if (!(part instanceof Uint8Array)) return undefined;
      parts.push(part);
      size += part.byteLength;
      if (size > SYNC_FRAME_BYTES) return new Uint8Array(size);
    }
    const joined = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
      joined.set(part, offset);
      offset += part.byteLength;
    }
    return joined;
  }
  return undefined;
}

export function parseSyncFrame(data: unknown): SyncFrame {
  const bytes = frameBytes(data);
  if (bytes === undefined || bytes.byteLength > SYNC_FRAME_BYTES)
    return { kind: "bad" };
  const text = new TextDecoder().decode(bytes);
  if (text === "ping") return { kind: "ping" };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "bad" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { kind: "bad" };
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "epoch,head,type")
    return { kind: "bad" };
  const { epoch, head, type } = record;
  if (
    type !== "hello" ||
    typeof epoch !== "string" ||
    epoch.length > MAX_EPOCH_CHARS ||
    typeof head !== "number" ||
    !Number.isSafeInteger(head) ||
    head < 0
  )
    return { kind: "bad" };
  return { kind: "hello", epoch, head };
}

const CHANGED_MAX_ISSUES_PER_FRAME = 251;

export function changedFrames(
  epoch: string,
  head: number,
  issues: readonly string[],
  reply = false,
): readonly string[] {
  const frames: string[] = [];
  let batch: string[] = [];
  const text = (values: readonly string[], last = true): string =>
    JSON.stringify({
      type: "changed",
      epoch,
      head,
      issues: values,
      reply: reply ? "hello" : undefined,
      last: reply && last ? true : undefined,
    });
  const flush = (): void => {
    if (batch.length === 0) return;
    frames.push(text(batch, false));
    batch = [];
  };
  const byteLength = (value: string): number =>
    new TextEncoder().encode(value).byteLength;
  if (byteLength(text([])) > SYNC_FRAME_BYTES)
    throw new Error("changed frame envelope exceeds the frame byte bound");
  for (const issue of issues) {
    const candidate = [...batch, issue];
    if (
      batch.length > 0 &&
      (batch.length + (reply ? 2 : 0) >= CHANGED_MAX_ISSUES_PER_FRAME ||
        new TextEncoder().encode(text(candidate)).byteLength > SYNC_FRAME_BYTES)
    )
      flush();
    if (batch.length === 0 && byteLength(text([issue])) > SYNC_FRAME_BYTES)
      throw new Error("changed issue exceeds the frame byte bound");
    batch.push(issue);
  }
  frames.push(text(batch));
  return frames;
}

export function closeSyncSocket(
  socket: WsServerSocket,
  reason: SyncCloseReason,
): void {
  const [code, text] = SYNC_CLOSE[reason];
  try {
    socket.close(code, text);
  } catch {
    return;
  }
}
