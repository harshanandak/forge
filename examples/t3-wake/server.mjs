import { execFile } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const run = promisify(execFile);
const issueId = {
  type: "string",
  pattern: "^[a-z][a-z0-9-]{0,31}-[1-9][0-9]{0,9}$",
};
const checkName = { type: "string", pattern: "^[a-z][a-z0-9._-]{0,63}$" };
const projectId = {
  type: "string",
  pattern: "^[A-Za-z0-9:][A-Za-z0-9:-]{0,127}$",
};
const threadId = {
  type: "string",
  pattern: "^[A-Za-z0-9][A-Za-z0-9:-]{0,127}$",
};
const inputSchema = {
  type: "object",
  properties: { issueId, checkName, projectId },
  required: ["issueId", "checkName", "projectId"],
  additionalProperties: false,
};
const tool = {
  name: "start_thread",
  description: "Start a fresh T3 thread for an issue.",
  inputSchema,
};
const matches = (schema, value) =>
  typeof value === "string" && new RegExp(schema.pattern).test(value);

async function start({ issueId, checkName, projectId }) {
  const result = (status, reason, threadId) => ({
    schemaVersion: "t3.handover/1",
    issueId,
    checkName,
    status,
    reason,
    threadId,
    recordedAt: new Date().toISOString(),
  });
  const cli = process.env.T3_CLI;
  if (!cli || !isAbsolute(cli)) return result("failed", "invalid_cli");
  let file;
  try {
    file = realpathSync(cli);
    if (/\.(?:cmd|bat)$/i.test(cli) || /\.(?:cmd|bat)$/i.test(file))
      return result("failed", "cmd_unsupported");
    if (!statSync(file).isFile()) return result("failed", "invalid_cli");
  } catch {
    return result("failed", "invalid_cli");
  }
  const message = `Forge issue ${issueId} is ready for work. Run check "${checkName}" after reading it in your tracker.`;
  const script = /\.m?js$/i.test(file);
  const args = ["thread", "start", "--json", projectId, message];
  let reply;
  let started = false;
  try {
    const request = run(
      script ? process.execPath : file,
      script ? [file, ...args] : args,
      { timeout: 12000, killSignal: "SIGKILL", maxBuffer: 65536, shell: false },
    );
    started = request.child.pid !== undefined;
    const { stdout } = await request;
    reply = JSON.parse(stdout);
  } catch (error) {
    if (error.killed) return result("unknown", "timeout");
    if (
      error instanceof SyntaxError ||
      error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
      error.signal
    )
      return result("unknown", "unreadable_reply");
    return result(started ? "unknown" : "failed", "cli_failed");
  }
  return matches(threadId, reply?.threadId)
    ? result("started", "started", reply.threadId)
    : result("unknown", "unreadable_reply");
}

async function answer(method, params) {
  if (method === "initialize")
    return {
      result: {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "t3-wake", version: "1.0.0" },
      },
    };
  if (method === "tools/list") return { result: { tools: [tool] } };
  if (method !== "tools/call")
    return { error: { code: -32601, message: "Unknown method" } };
  const input = params?.arguments;
  if (
    params?.name !== tool.name ||
    !input ||
    Object.keys(input).length !== inputSchema.required.length ||
    !Object.entries(inputSchema.properties).every(([key, schema]) =>
      matches(schema, input[key]),
    )
  )
    return { error: { code: -32602, message: "Invalid handover" } };
  const structuredContent = await start(input);
  return {
    result: {
      structuredContent,
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    },
  };
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = await answer(method, params);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...reply }) + "\n");
}
