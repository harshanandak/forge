import { request as plainRequest } from "node:http";
import { request as secureRequest } from "node:https";
import {
  DEFAULT_PARSE_LIMITS,
  parseUntrustedJson,
} from "../../contract/untrusted.ts";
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
  send(data: string): void;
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

const defaultCreateSocket: NodeSyncSocketCreate = (url, bearer) => {
  const socket = new WebSocket(url, {
    headers: { authorization: `Bearer ${bearer}` },
  });
  socket.binaryType = "arraybuffer";
  return socket;
};

type ProbeRequest = typeof secureRequest;

const REFUSAL_LIMITS = { ...DEFAULT_PARSE_LIMITS, maxBytes: 4096 };

function refusalCode(body: Uint8Array): string | undefined {
  const parsed = parseUntrustedJson(body, REFUSAL_LIMITS);
  if (!parsed.ok) return undefined;
  const { error } = Object(parsed.value) as { error?: unknown };
  const { code } = Object(error) as { code?: unknown };
  return typeof code === "string" && /^[A-Z][A-Z_]{0,63}$/.test(code)
    ? code
    : undefined;
}

export function probeSyncRefusal(
  input: SyncSocketProbeInput,
  timeoutMs = 2000,
  probeRequest?: ProbeRequest,
): Promise<SyncSocketRefusal | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let answered: SyncSocketRefusal | undefined;
    const finish = (value: SyncSocketRefusal | undefined) => {
      if (settled) return;
      settled = true;
      if (deadline !== undefined) clearTimeout(deadline);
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
    else if (target.protocol === "ws:") target.protocol = "http:";
    if (target.protocol !== "https:" && target.protocol !== "http:") {
      finish(undefined);
      return;
    }
    const requester =
      probeRequest ??
      (target.protocol === "https:" ? secureRequest : plainRequest);
    let req: ReturnType<ProbeRequest> | undefined;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0)
      deadline = setTimeout(() => {
        finish(answered);
        req?.destroy();
      }, timeoutMs);
    try {
      req = requester(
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
          answered = { status };
          const stop = (code?: string) => {
            finish({ status, ...(code !== undefined && { code }) });
            res.destroy();
          };
          if (status !== 401) {
            stop();
            return;
          }
          const chunks: Uint8Array[] = [];
          let bytes = 0;
          res.on("data", (chunk: Uint8Array) => {
            chunks.push(chunk);
            bytes += chunk.byteLength;
            if (bytes > REFUSAL_LIMITS.maxBytes) stop();
          });
          res.on("end", () => stop(refusalCode(Buffer.concat(chunks))));
          res.on("error", () => stop());
        },
      );
    } catch {
      finish(undefined);
      return;
    }
    req.on("upgrade", (_response, socket) => {
      finish(undefined);
      socket.destroy();
    });
    req.on("error", () => finish(answered));
    req.on("close", () => finish(answered));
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
        void Promise.resolve()
          .then(() =>
            probe({
              url: input.url,
              bearer: input.bearer,
              signal: controller.signal,
            }),
          )
          .then(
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
        send(data) {
          if (disposed || nativeClosed) return;
          socket.send(data);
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
