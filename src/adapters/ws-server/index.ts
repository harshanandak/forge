import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type {
  WsServerPort,
  WsServerSocket,
  WsServerOptions,
} from "../../ports/ws-server.ts";

function socketPort(socket: WebSocket): WsServerSocket {
  return {
    get readyState() {
      return socket.readyState;
    },
    send(data) {
      socket.send(data);
    },
    close(code, reason) {
      socket.close(code, reason);
    },
    terminate() {
      socket.terminate();
    },
    ping() {
      socket.ping();
    },
    onMessage(listener) {
      socket.on("message", (data, isBinary) => listener(data, isBinary));
    },
    onPong(listener) {
      socket.on("pong", () => listener());
    },
    onClose(listener) {
      socket.on("close", (code, reason) => listener(code, reason.toString()));
    },
    onError(listener) {
      socket.on("error", () => listener());
    },
  };
}

export function createWsServerPort(
  options: WsServerOptions = {},
): WsServerPort {
  const server = new WebSocketServer({
    noServer: true,
    ...(options.maxPayload === undefined
      ? {}
      : { maxPayload: options.maxPayload }),
  });
  return {
    handleUpgrade(upgrade, onSocket) {
      server.handleUpgrade(
        upgrade.request as IncomingMessage,
        upgrade.socket as Duplex,
        upgrade.head as Buffer,
        (socket) => onSocket(socketPort(socket)),
      );
    },
    close() {
      for (const client of server.clients) {
        try {
          client.terminate();
        } catch {
          continue;
        }
      }
      return new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}
