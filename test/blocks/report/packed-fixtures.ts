import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  bunFreeNodeExecutable,
  environmentWithoutBun,
} from "../../../tools/pack-smoke/environment.ts";
import { packedConsumer } from "../../integration/packed-consumer.ts";
import { readDeviceReport, reportFixture } from "./fixtures.ts";

const maxBuffer = 1_000_000;

export function packedReportFixture() {
  const installed = join(packedConsumer(), "node_modules", "forge-workflow");
  const selected = Bun.which("node");
  if (!selected) throw new Error("Packed report tests need Node");
  const node = bunFreeNodeExecutable(selected);
  const bin = join(installed, "dist/bin/forge.js");
  const f = reportFixture();
  const env = environmentWithoutBun(selected, {
    ...process.env,
    FORGE_DEVICE_ROOT: f.device,
    HOME: f.home,
    USERPROFILE: f.home,
  });
  const options = { cwd: f.root, env, windowsHide: true, timeout: 20_000 };
  return {
    ...f,
    node,
    env,
    installed,
    bin,
    cli(args: readonly string[], entry = bin) {
      const result = spawnSync(node, [entry, ...args], {
        ...options,
        maxBuffer,
        encoding: "utf8",
      });
      if (result.error) throw result.error;
      return result;
    },
    async mcp(calls: readonly { method: string; params: object }[]) {
      const child = spawn(node, [bin, "--mcp"], {
        ...options,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const closed = once(child, "close");
      void closed.catch(() => {});
      child.stdin.on("error", () => child.kill());
      const lines = createInterface({ input: child.stdout });
      const iterator = lines[Symbol.asyncIterator]();
      const output = { stdout: "", stderr: "" };
      let bytes = 0;
      for (const channel of ["stdout", "stderr"] as const) {
        child[channel].setEncoding("utf8").on("data", (chunk: string) => {
          bytes += Buffer.byteLength(chunk);
          if (bytes > maxBuffer) child.kill();
          else output[channel] += chunk;
        });
      }
      const send = (message: object) =>
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n",
        );
      let id = 0;
      async function rpc(request: { method: string; params: object }) {
        const requestId = ++id;
        send({ id: requestId, ...request });
        for (;;) {
          const next = await iterator.next();
          if (next.done)
            throw new Error(`Packed MCP closed during ${request.method}`);
          const reply = JSON.parse(next.value) as {
            id?: number;
            error?: unknown;
            result?: unknown;
          };
          if (reply.id !== requestId) continue;
          if (reply.error !== undefined && request.method === "tools/call")
            return { error: reply.error };
          if (reply.error !== undefined)
            throw new Error(`Packed MCP rejected ${request.method}`);
          return reply.result;
        }
      }
      const results: unknown[] = [];
      try {
        await rpc({
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "packed-report", version: "1" },
          },
        });
        send({ method: "notifications/initialized" });
        for (const call of calls) results.push(await rpc(call));
      } finally {
        child.stdin.end();
        await closed;
        lines.close();
      }
      if (bytes > maxBuffer)
        throw new Error("Packed MCP exceeded output limit");
      return { ...output, results };
    },
    read: readDeviceReport.bind(undefined, f.device),
    stageProbe(source: string, path: string) {
      cpSync(source, join(f.root, path), { recursive: true });
    },
  };
}
