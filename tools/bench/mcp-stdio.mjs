import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";

const [roundsArgument = "40", parent] = process.argv.slice(2);
const rounds = Number(roundsArgument);
if (!Number.isInteger(rounds) || rounds < 1)
  throw new Error("rounds needs a positive integer");
const forge = join(import.meta.dirname, "../../dist/bin/forge.js");
const temporary = mkdtempSync(join(parent ?? tmpdir(), "forge-mcp-stdio-"));
const project = join(temporary, "project");
const device = join(temporary, "device");
mkdirSync(join(project, ".forge"), { recursive: true });
writeFileSync(
  join(project, ".forge/config.yaml"),
  "schemaVersion: forge.config/1\nblocks:\n  work:\n    source:\n      builtin: forge/work\n    enabled: true\nmcp:\n  expose:\n    - issue\n",
);
const child = spawn(process.execPath, [forge, "--mcp"], {
  cwd: project,
  env: { ...process.env, FORGE_DEVICE_ROOT: device, FORGE_SESSION: "bench" },
  stdio: ["pipe", "pipe", "pipe"],
});
const lines = createInterface({ input: child.stdout });
const replies = lines[Symbol.asyncIterator]();
const held = new Map();
let nextId = 0;
async function reply(id) {
  const found = held.get(id);
  if (found !== undefined) {
    held.delete(id);
    return found;
  }
  while (true) {
    const line = await replies.next();
    if (line.done) throw new Error("MCP output closed");
    const message = JSON.parse(line.value);
    if (message.id === id) return message;
    held.set(message.id, message);
  }
}
async function rpc(method, params = {}) {
  const id = ++nextId;
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
  );
  const message = await reply(id);
  if (message.error) throw new Error(`${method}: ${message.error.message}`);
  return message.result;
}
async function callTool(name, args) {
  const result = await rpc("tools/call", { name, arguments: args });
  const content = result.structuredContent;
  if (content?.ok !== true)
    throw new Error(`${name}: ${JSON.stringify(content)}`);
  return content.result;
}
try {
  await rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "mcp-bench", version: "1.0.0" },
  });
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const ids = [];
  for (let index = 1; index <= 20; index += 1) {
    const created = await callTool("issue_create", {
      title: `bench ${index}`,
    });
    ids.push(created.id);
  }
  await new Promise((resolve) => setTimeout(resolve, 2100));
  const operations = [
    ["issue_show", { id: ids[0] }],
    ["issue_list", {}],
    ["issue_ready", {}],
  ];
  for (const [name, args] of operations) {
    for (let warm = 0; warm < 10; warm += 1) await callTool(name, args);
    const samples = [];
    for (let round = 0; round < rounds; round += 1) {
      const started = performance.now();
      await callTool(name, args);
      samples.push(performance.now() - started);
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)];
    const p95Ms =
      samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))];
    process.stdout.write(
      `${JSON.stringify({ op: name, medianMs, minMs: samples[0], p95Ms, rounds })}\n`,
    );
  }
} finally {
  child.stdin.end();
  lines.close();
  await Promise.race([
    once(child, "exit"),
    new Promise((resolve) => setTimeout(resolve, 2000)),
  ]);
  if (child.exitCode === null) child.kill();
  rmSync(temporary, { recursive: true, force: true });
}
