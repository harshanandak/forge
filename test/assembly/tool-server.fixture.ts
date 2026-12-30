import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const send = (message: object) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const reply = (id: number, result: object) => send({ id, result });
const mode = process.argv[2];
const delayMs = Number(process.argv[3] ?? 0);
const pidFile = process.argv[4];
if (pidFile) appendFileSync(pidFile, process.pid + "\n");
if (mode === "exit-early") process.exit(7);
if (mode === "flood" || mode === "long") {
  if (mode === "long") send({ id: "x".repeat(129), method: "roots/list" });
  else for (let id = 0; id < 10000; id++) send({ id, method: "roots/list" });
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
let count = 0;
let held = 0;
let initialized = false;
let cancellations = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, error, result } = JSON.parse(line) as {
    id: number;
    method: string;
    params: {
      name: string;
      cursor?: string;
      requestId: number;
      protocolVersion: string;
    };
    error?: { code: number };
    result?: object;
  };
  if (mode === "silent") continue;
  if (result && Object.keys(result).length === 0) {
    reply(id, { pong: true });
    continue;
  }
  if (method === "initialize") {
    if (delayMs > 0)
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    reply(id, {
      protocolVersion: params.protocolVersion,
      serverInfo: { name: mode },
    });
  } else if (method === "notifications/initialized") initialized = true;
  else if (method === "tools/list" && initialized) {
    reply(id, {
      padding: mode === "pages" ? "x".repeat(2 ** 20) : undefined,
      tools: [
        { name: params.cursor ?? "count", inputSchema: { type: "object" } },
      ],
      nextCursor: params.cursor && mode !== "repeat" ? undefined : "hold",
    });
  } else if (method === "notifications/cancelled") {
    cancellations++;
    reply(params.requestId, { late: true });
  } else if (error?.code === -32601 && id === held)
    reply(held, { answered: true });
  else if (method === "tools/call") {
    switch (params.name) {
      case "ping":
        send({ id, method: "ping" });
        break;
      case "context":
        reply(id, {
          agent: process.env.FORGE_AGENT,
          device: "FORGE_DEVICE_ROOT" in process.env,
          ssh: "SSH_AUTH_SOCK" in process.env,
          cwd: process.cwd(),
        });
        break;
      case "environment":
        reply(id, { inherited: "FORGE_TEST_PRIVATE_MARKER" in process.env });
        break;
      case "count":
        reply(id, { count: ++count, cancellations, pid: process.pid });
        break;
      case "tool-error":
        reply(id, {
          isError: true,
          content: [{ type: "text", text: "boom" }],
        });
        break;
      case "hold":
        held = id;
        break;
      case "release":
        reply(id, { second: true });
        reply(held, { first: true });
        break;
      case "request":
        held = id;
        send({ id, method: "roots/list" });
        break;
      case "noise":
        for (let i = 0; i < 1000; i++)
          send({
            method: "notifications/message",
            params: { data: "x".repeat(2500) },
          });
        reply(id, { done: true });
        break;
      case "large":
        reply(id, { data: "x".repeat(300000) });
        reply(held, { first: true });
        break;
      case "deep": {
        let data: unknown = 0;
        for (let i = 0; i < 65; i++) data = [data];
        reply(id, { data });
        break;
      }
      case "nodes":
        reply(id, { data: Array(2 ** 21).fill(0) });
        break;
      case "nodes-over":
        reply(id, { data: Array(2 ** 21 - 4).fill(0) });
        break;
      case "wide":
        reply(id, { data: Array(110000).fill(0) });
        break;
      case "unidentified":
        send({ result: { id: held, data: "x".repeat(2 ** 24) }, id });
        break;
      case "maximum":
      case "overflow": {
        const overhead = JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: { data: "" },
        }).length;
        reply(id, {
          data: "x".repeat(
            2 ** 24 - overhead + Number(params.name === "overflow"),
          ),
        });
        break;
      }

      case "stderr":
        process.stderr.write("x".repeat(8 * 1024 * 1024), () =>
          reply(id, { done: true }),
        );
        break;
      case "crash":
        process.stderr.write("Authorization: Bearer fixture-only", () =>
          process.exit(9),
        );
        break;
    }
  }
}
