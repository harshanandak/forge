import { request as plainRequest } from "node:http";
import { request as secureRequest } from "node:https";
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
  binding?: string,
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

const defaultCreateSocket: NodeSyncSocketCreate = (url, bearer, binding) => {
  const socket = new WebSocket(url, {
    headers: {
      authorization: `Bearer ${bearer}`,
      ...(binding ? { "X-Forge-Binding": binding } : {}),
    },
  });
  socket.binaryType = "arraybuffer";
  return socket;
};

type ProbeRequest = typeof secureRequest;

export function probeSyncRefusal(
  input: SyncSocketProbeInput,
  timeoutMs = 2000,
  probeRequest?: ProbeRequest,
): Promise<SyncSocketRefusal | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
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
        finish(undefined);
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
          finish(
            status === 403 && res.headers?.["x-forge-sign-in"] === "required"
              ? { status, code: "SIGN_IN_REQUIRED" }
              : { status },
          );
          res.destroy();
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
    req.on("error", () => finish(undefined));
    req.on("close", () => finish(undefined));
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
      let disposed = false;
      let probeController: AbortController | undefined;
      let closed = false;
      let socket = createSocket(input.url, input.bearer);
      const attach = (current: NodeSyncSocketLike, retry: boolean) => {
        let opened = false;
        closed = false;
        let notified = false;

        const notify = (close: SyncSocketClose) => {
          if (notified || disposed) return;
          notified = true;
          input.events.close(close);
        };
        current.addEventListener("open", () => {
          if (disposed || current !== socket || closed) return;
          opened = true;
          input.events.open();
        });
        current.addEventListener("message", (event) => {
          if (disposed || current !== socket || closed || !opened) return;
          input.events.frame(event.data);
        });
        current.addEventListener("error", () => undefined);
        current.addEventListener("close", (event) => {
          if (disposed || current !== socket || closed) return;
          closed = true;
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
              async (refusal) => {
                if (
                  !disposed &&
                  retry &&
                  refusal?.status === 403 &&
                  refusal.code === "SIGN_IN_REQUIRED" &&
                  input.binding
                ) {
                  try {
                    const binding = await input.binding(
                      AbortSignal.any([
                        controller.signal,
                        AbortSignal.timeout(10000),
                      ]),
                    );
                    if (disposed) return;
                    socket = createSocket(input.url, input.bearer, binding);
                    attach(socket, false);
                    return;
                  } catch {
                    notify({ ...close, refusal });
                    return;
                  }
                }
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
      };
      attach(socket, true);
      return {
        get readyState() {
          return socket.readyState;
        },
        send(data) {
          if (disposed || closed) return;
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
