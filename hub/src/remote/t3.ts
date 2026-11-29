import { createHash } from "node:crypto";
import type { T3Change, T3Reader } from "../contract/t3.ts";

type Socket = Pick<WebSocket, "addEventListener" | "send" | "close">;
export interface T3Transport {
  fetch(url: URL, init: RequestInit): Promise<Response>;
  open(url: URL): Socket;
}

function object(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
  throw new Error("Invalid T3 object");
}

function urlFor(address: string): URL | undefined {
  const url = URL.parse(address);
  if (!url || url.username || url.password || /[?#]/.test(url.href)) return;
  if (url.pathname !== "/") return;
  const loopback = /^(localhost|\[::1\]|127\.(\d+\.){2}\d+)$/.test(
    url.hostname,
  );
  if (url.protocol === "wss:" || (url.protocol === "ws:" && loopback))
    return url;
}

function decode(
  value: unknown,
  thread: string,
  sensitive: (v: unknown) => boolean,
): T3Change {
  const row = object(value);
  if (row.kind === "synchronized") return { kind: "synchronized" };
  const snapshot = row.kind === "snapshot";
  const sequence = snapshot ? row.snapshotSequence : row.sequence;
  if (
    typeof sequence !== "number" ||
    !Number.isSafeInteger(sequence) ||
    sequence < 0
  )
    throw new Error("Invalid T3 sequence");
  if (snapshot) return { kind: "snapshot", sequence };
  const event = object(row.event);
  const { threadId, type, occurredAt } = event;
  const payload = object(event.payload);
  const at = typeof occurredAt === "string" ? Date.parse(occurredAt) : NaN;
  if (
    row.kind !== "event" ||
    threadId !== thread ||
    typeof type !== "string" ||
    !Number.isFinite(at)
  )
    throw new Error("Invalid T3 event");
  if (sensitive(payload.id) || sensitive(payload.runId))
    throw new Error("Invalid T3 identifiers");
  if (sensitive(payload.text)) {
    payload.text = "";
    payload.held = true;
  }
  return { kind: "event", sequence, event: { threadId, type, payload, at } };
}

type Receive = Parameters<T3Reader["subscribe"]>[3];
async function readSocket(
  socket: Socket,
  signal: AbortSignal,
  payload: object,
  decodeEvent: (value: unknown) => T3Change,
  receive: Receive,
): Promise<void> {
  const closed = Promise.withResolvers<void>();
  let stopped = false;
  let processing = Promise.resolve();
  const send = (frame: object) => socket.send(JSON.stringify(frame));
  const stop = () => {
    stopped = true;
    closed.resolve();
  };
  const deadline = setTimeout(stop, 10_000);
  signal.addEventListener("abort", stop, { once: true });
  socket.addEventListener("close", stop);
  socket.addEventListener("error", stop);
  socket.addEventListener("open", () => {
    if (stopped) return;
    clearTimeout(deadline);
    try {
      send({
        _tag: "Request",
        id: "0",
        tag: "orchestration.subscribeThread",
        headers: [],
        payload,
      });
    } catch {
      stop();
    }
  });
  socket.addEventListener("message", ({ data }) => {
    processing = processing
      .then(async () => {
        if (stopped) return;
        if (typeof data !== "string") throw new Error("Invalid T3 frame");
        const { _tag, requestId, values } = object(JSON.parse(data) as unknown);
        if (_tag === "Pong") return;
        if (_tag !== "Chunk" || requestId !== "0" || !Array.isArray(values))
          throw new Error("Invalid T3 chunk");
        const chunk: unknown[] = values;
        for (const change of chunk.map(decodeEvent)) {
          if (stopped) return;
          await receive(change);
        }
        if (!stopped) send({ _tag: "Ack", requestId: "0" });
      })
      .catch(stop);
  });
  if (signal.aborted) stop();
  await closed.promise;
  clearTimeout(deadline);
  signal.removeEventListener("abort", stop);
  socket.close();
  await processing;
}

export function createT3Reader(
  address: string,
  token: string,
  transport: T3Transport = { fetch, open: (url) => new WebSocket(url) },
): T3Reader | undefined {
  const origin = urlFor(address);
  if (!origin || !token.trim()) return;
  const wsUrl = new URL("/ws?orchestrationProtocol=2", origin);
  origin.protocol = origin.protocol === "wss:" ? "https:" : "http:";
  const ticketUrl = new URL("/api/auth/websocket-ticket", origin);
  return {
    source: createHash("sha256").update(origin.origin).digest("hex"),
    async subscribe(threadId, afterSequence, signal, receive) {
      try {
        const timeout = () =>
          AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
        const response = await transport.fetch(ticketUrl, {
          method: "POST",
          redirect: "error",
          signal: timeout(),
          headers: { authorization: "Bearer " + token },
        });
        if (!response.ok) return;
        const body: unknown = await response.json();
        const { ticket } = object(body);
        if (typeof ticket !== "string" || !ticket || signal.aborted) return;
        const url = new URL(wsUrl);
        url.searchParams.set("wsTicket", ticket);
        const payload = {
          threadId,
          afterSequence,
          requestCompletionMarker: true,
        };
        const encodedTicket = url.search.split("wsTicket=")[1] ?? ticket;
        const credentials = [
          token,
          ticket,
          encodeURIComponent(ticket),
          encodedTicket,
        ];
        const secret = (value: unknown) =>
          typeof value === "string" &&
          credentials.some((entry) => value.includes(entry));
        const read = (value: unknown) => decode(value, threadId, secret);
        await readSocket(transport.open(url), signal, payload, read, receive);
      } catch {
        return;
      }
    },
  };
}
