import type { ServerWebSocket } from "bun";

type Link = { upstream: WebSocket; pending: string[] };
type Change = { type: string; head: number; issues: string[]; reply?: string };

export function syncProxy(origin: string, beforeChange: () => void) {
  const events: string[] = [];
  const changes: Change[] = [];
  let paused: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let current: ServerWebSocket<Link> | undefined;
  const server = Bun.serve<Link>({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(req, server) {
      const url = new URL(req.url);
      const target = origin + url.pathname + url.search;
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        await paused?.promise;
        const upstream = new WebSocket(target.replace(/^http:/, "ws:"), {
          headers: { authorization: req.headers.get("authorization")! },
        });
        const data: Link = { upstream, pending: [] };
        upstream.onopen = () => {
          for (const message of data.pending) upstream.send(message);
        };
        if (server.upgrade(req, { data })) return;
        upstream.close();
        return new Response(null, { status: 400 });
      }
      if (paused) return new Response(null, { status: 503 });
      events.push("fetch");
      const headers = new Headers(req.headers);
      headers.delete("host");
      return fetch(target, {
        method: req.method,
        headers,
        body: req.body,
        redirect: "error",
      });
    },
    websocket: {
      open(ws) {
        current = ws;
        const { upstream } = ws.data;
        upstream.onmessage = ({ data }) => {
          const text = String(data);
          if (text !== "pong") {
            const frame = JSON.parse(text) as Change;
            if (frame.type === "changed") {
              changes.push(frame);
              events.push(frame.reply === "hello" ? "replay" : "push");
              beforeChange();
            } else events.push(frame.type);
          }
          ws.send(text);
        };
        upstream.onclose = ({ code }) => ws.close(code === 1006 ? 1011 : code);
      },
      message(ws, message) {
        const { upstream, pending } = ws.data;
        if (upstream.readyState === WebSocket.OPEN)
          upstream.send(String(message));
        else pending.push(String(message));
      },
      close(ws, code) {
        events.push("close " + code);
        ws.data.upstream.close();
        if (current === ws) current = undefined;
      },
    },
  });
  return {
    origin: "http://127.0.0.1:" + server.port,
    events,
    changes,
    cut() {
      paused = Promise.withResolvers<void>();
      current!.terminate();
    },
    resume() {
      paused?.resolve();
      paused = undefined;
    },
    stop() {
      paused?.resolve();
      current?.data.upstream.close();
      return server.stop(true);
    },
  };
}
