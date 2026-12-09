import { request } from "node:https";
import { parseUntrustedJson } from "../../contract/untrusted.ts";
import type {
  SyncSocketClose,
  SyncSocketFactoryPort,
  SyncSocketRefusal,
} from "../../ports/sync-socket.ts";

export interface NodeSyncSocketEvent {
  readonly data?: unknown;
  readonly code?: number;
  readonly reason?: string;
}

export interface NodeSyncSocketLike {
  binaryType: string;
  readonly readyState: number;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: NodeSyncSocketEvent) => void,
  ): void;
}

export type NodeSyncSocketCreate = (
  url: string,
  bearer: string,
) => NodeSyncSocketLike;

export interface SyncSocketProbeInput {
  readonly url: string;
  readonly bearer: string;
  readonly signal: AbortSignal;
}

export type SyncSocketProbe = (
  input: SyncSocketProbeInput,
) => Promise<SyncSocketRefusal | undefined>;

export interface NodeSyncSocketFactoryOptions {
  readonly createSocket?: NodeSyncSocketCreate;
  readonly probe?: SyncSocketProbe;
  readonly probeTimeoutMs?: number;
}

const REFUSAL_BYTES = 4096;
const REFUSAL_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

const defaultCreateSocket: NodeSyncSocketCreate = (url, bearer) => {
  const socket = new WebSocket(url, {
    headers: { authorization: `Bearer ${bearer}` },
  });
  socket.binaryType = "arraybuffer";
  return socket;
};

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function refusalCode(text: string): string | undefined {
  const parsed = parseUntrustedJson(text, {
    maxBytes: REFUSAL_BYTES,
    maxDepth: 8,
    maxNodes: 64,
    maxStringLength: 256,
  });
  if (!parsed.ok) return undefined;
  const body = object(parsed.value);
  const error = body?.error;
  const code = typeof error === "string" ? error : object(error)?.code;
  return typeof code === "string" && REFUSAL_CODE.test(code) ? code : undefined;
}

export function probeSyncRefusal(
  input: SyncSocketProbeInput,
  timeoutMs = 2000,
): Promise<SyncSocketRefusal | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: SyncSocketRefusal | undefined) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let target: URL;
    try {
      target = new URL(input.url);
    } catch {
      finish(undefined);
      return;
    }
    if (target.protocol === "wss:") target.protocol = "https:";
    if (target.protocol !== "https:") {
      finish(undefined);
      return;
    }
    const req = request(
      target,
      {
        method: "GET",
        agent: false,
        signal: input.signal,
        headers: {
          authorization: `Bearer ${input.bearer}`,
          connection: "upgrade",
          upgrade: "websocket",
          "sec-websocket-key": "AAAAAAAAAAAAAAAAAAAAAA==",
          "sec-websocket-version": "13",
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const chunks: Uint8Array[] = [];
        let total = 0;
        let oversized = false;
        res.on("data", (chunk: Uint8Array) => {
          if (oversized) return;
          total += chunk.byteLength;
          if (total > REFUSAL_BYTES) {
            oversized = true;
            res.destroy();
            finish({ status });
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (oversized) return;
          const bytes = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
          const code = refusalCode(new TextDecoder().decode(bytes));
          finish({ status, ...(code === undefined ? {} : { code }) });
        });
        res.on("error", () => finish(undefined));
      },
    );
    req.on("upgrade", (_response, socket) => {
      socket.destroy();
      finish(undefined);
    });
    req.on("error", () => finish(undefined));
    if (Number.isFinite(timeoutMs) && timeoutMs > 0)
      req.setTimeout(timeoutMs, () => req.destroy());
    req.end();
  });
}

export function createNodeSyncSocketFactory(
  options: NodeSyncSocketFactoryOptions = {},
): SyncSocketFactoryPort {
  const createSocket = options.createSocket ?? defaultCreateSocket;
  const timeoutMs = options.probeTimeoutMs ?? 2000;
  const probe =
    options.probe ??
    ((input: SyncSocketProbeInput) => probeSyncRefusal(input, timeoutMs));
  return {
    open(input) {
      const socket = createSocket(input.url, input.bearer);
      let opened = false;
      let nativeClosed = false;
      let notified = false;
      let disposed = false;
      let probeController: AbortController | undefined;
      const notify = (close: SyncSocketClose) => {
        if (notified || disposed) return;
        notified = true;
        input.events.close(close);
      };
      socket.addEventListener("open", () => {
        if (disposed || nativeClosed) return;
        opened = true;
        input.events.open();
      });
      socket.addEventListener("message", (event) => {
        if (disposed || nativeClosed || !opened) return;
        input.events.frame(event.data);
      });
      socket.addEventListener("error", () => undefined);
      socket.addEventListener("close", (event) => {
        if (disposed || nativeClosed) return;
        nativeClosed = true;
        const close = {
          code: event.code ?? 1006,
          reason: event.reason ?? "",
        };
        if (opened || close.code !== 1006) {
          notify(close);
          return;
        }
        const controller = new AbortController();
        probeController = controller;
        void probe({
          url: input.url,
          bearer: input.bearer,
          signal: controller.signal,
        }).then(
          (refusal) => {
            probeController = undefined;
            notify({
              ...close,
              ...(refusal === undefined ? {} : { refusal }),
            });
          },
          () => {
            probeController = undefined;
            notify(close);
          },
        );
      });
      return {
        get readyState() {
          return socket.readyState;
        },
        close() {
          disposed = true;
          probeController?.abort();
          try {
            socket.close();
          } catch {
            return;
          }
        },
      };
    },
  };
}
