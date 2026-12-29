import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import {
  bunFreeNodeExecutable,
  environmentWithoutBun,
} from "../../../tools/pack-smoke/environment.ts";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import { packedConsumer } from "../../integration/packed-consumer.ts";
import { readDeviceReport, reportFixture } from "./fixtures.ts";
import { removePackedRoot } from "./shared-node.ts";

const envelope = (text: string) => JSON.parse(text) as ResultEnvelope;
const maxBuffer = 1_000_000;

export function packedReportFixture() {
  const installed = join(
    packedConsumer(),
    "node_modules",
    "@southbrick",
    "forge",
  );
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
    [Symbol.dispose]: () => removePackedRoot(dirname(f.root)),
    node,
    env,
    installed,
    bin,
    envelope,
    mcpEnvelope(value: unknown) {
      const result = value as {
        content: { text: string }[];
        structuredContent: ResultEnvelope;
      };
      const structured = result.structuredContent;
      if (
        JSON.stringify(structured) !==
        JSON.stringify(envelope(result.content[0]!.text))
      )
        throw Error("MCP text and structured content differ");
      return structured;
    },
    configureMcp(mcp: object, blocks: object = {}) {
      writeFileSync(
        f.config,
        JSON.stringify({ schemaVersion: "forge.config/1", blocks, mcp }),
      );
    },
    cli(args: readonly string[], entry = bin) {
      const started = performance.now();
      const result = spawnSync(node, [entry, ...args], {
        ...options,
        maxBuffer,
        encoding: "utf8",
      });
      if (process.platform === "win32")
        console.log(
          `PACKED_REPORT_STEP cli ${args.slice(0, 2).join(" ")} ${Math.round(performance.now() - started)} ms (exit ${result.status})`,
        );
      if (result.error) throw result.error;
      return result;
    },
    async mcp(calls: readonly { method: string; params: object }[]) {
      const started = performance.now();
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
          if (next.done) {
            const [code, signal] = (await closed) as [
              number | null,
              string | null,
            ];
            throw new Error(
              `Packed MCP exited ${code} during ${request.method} (signal ${signal ?? "none"})`,
            );
          }
          const reply = JSON.parse(next.value) as {
            method?: string;
            id?: number;
            error?: unknown;
            result?: unknown;
          };
          if (reply.method === "roots/list") {
            send({
              id: reply.id,
              result: { roots: [{ uri: pathToFileURL(f.root).href }] },
            });
            continue;
          }
          if (reply.id !== requestId) continue;
          if (
            reply.error !== undefined &&
            ["tools/call", "resources/read"].includes(request.method)
          )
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
            capabilities: { roots: {} },
            clientInfo: { name: "packed-report", version: "1" },
          },
        });
        send({ method: "notifications/initialized" });
        for (const call of calls) results.push(await rpc(call));
      } finally {
        const closing = performance.now();
        child.stdin.end();
        await closed;
        lines.close();
        if (process.platform === "win32")
          console.log(
            `PACKED_REPORT_STEP mcp ${calls.map(({ method }) => method).join(",")} ${Math.round(performance.now() - started)} ms (close ${Math.round(performance.now() - closing)} ms)`,
          );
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
