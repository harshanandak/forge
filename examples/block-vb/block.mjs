import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const readConfig = () => {
  const file = process.env.VB_CONFIG_FILE;
  if (!file) throw new Error("VB_CONFIG_FILE is required");
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  if (typeof cfg?.url !== "string" || typeof cfg?.tokenFile !== "string") throw new Error("VB_CONFIG_FILE needs url and tokenFile");
  const u = new URL(cfg.url);
  if (u.protocol !== "http:" || !["127.0.0.1", "::1", "[::1]", "localhost"].includes(u.hostname)) {
    throw new Error("url must use http on loopback");
  }
  const token = readFileSync(cfg.tokenFile, "utf8").trim();
  if (!token) throw new Error("tokenFile is empty");
  return { url: cfg.url.replace(/\/+$/, ""), token };
};
const callApi = async (method, path, body, extraHeaders = {}) => {
  const { url, token } = readConfig();
  const res = await fetch(`${url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}: ${JSON.stringify(json)}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
};
const tools = [
  {
    name: "vb_create",
    description: "Create a task on the loopback board server.",
    inputSchema: { type: "object", properties: { channel: { type: "string", minLength: 1, maxLength: 64 }, text: { type: "string", minLength: 1, maxLength: 10000 } }, required: ["text"], additionalProperties: false },
    outputSchema: { type: "object", properties: { id: { type: "string" }, channel: { type: "string" }, text: { type: "string" }, state: { type: "string" } }, required: ["id", "channel", "text", "state"], additionalProperties: false },
  },
  {
    name: "vb_list",
    description: "List tasks on the loopback board server.",
    inputSchema: { type: "object", properties: { channel: { type: "string", minLength: 1, maxLength: 64 }, state: { type: "string", minLength: 1, maxLength: 32 } }, additionalProperties: false },
    outputSchema: { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { id: { type: "string" }, channel: { type: "string" }, text: { type: "string" }, state: { type: "string" } }, required: ["id", "channel", "text", "state"], additionalProperties: false } } }, required: ["items"], additionalProperties: false },
  },
  {
    name: "vb_show",
    description: "Read one task by id.",
    inputSchema: { type: "object", properties: { id: { type: "string", minLength: 1, maxLength: 128 } }, required: ["id"], additionalProperties: false },
    outputSchema: { type: "object", properties: { id: { type: "string" }, channel: { type: "string" }, text: { type: "string" }, state: { type: "string" }, claim: { anyOf: [{ type: "null" }, { type: "object", properties: { actor: { type: "string" }, until: { type: "string" } }, required: ["actor", "until"], additionalProperties: false }] }, result: { type: ["string", "null"] } }, required: ["id", "channel", "text", "state", "claim", "result"], additionalProperties: false },
  },
  {
    name: "vb_claim",
    description: "Claim a task lease.",
    inputSchema: { type: "object", properties: { id: { type: "string", minLength: 1, maxLength: 128 }, lease: { type: "integer", minimum: 30, maximum: 3600 } }, required: ["id"], additionalProperties: false },
    outputSchema: { type: "object", properties: { id: { type: "string" }, state: { type: "string" }, epoch: { type: "integer" }, token: { type: "string" }, until: { type: "string" } }, required: ["id", "state", "epoch", "token", "until"], additionalProperties: false },
  },
  {
    name: "vb_close",
    description: "Complete a claimed task with a verified Forge receipt.",
    inputSchema: { type: "object", properties: { id: { type: "string", minLength: 1, maxLength: 128 }, epoch: { type: "integer", minimum: 1 }, token: { type: "string", minLength: 1 }, receipt: { type: "string", minLength: 1, maxLength: 128 }, result: { type: "string", minLength: 1, maxLength: 2000 } }, required: ["id", "epoch", "token"], additionalProperties: false },
    outputSchema: { type: "object", properties: { id: { type: "string" }, state: { type: "string" }, result: { type: ["string", "null"] } }, required: ["id", "state", "result"], additionalProperties: false },
  },
];
const runTool = async (name, input) => {
  if (name === "vb_create") {
    const out = await callApi("POST", "/tasks", { channel: input.channel ?? "work", text: input.text });
    return { id: out.task.id, channel: out.task.channel, text: out.task.text, state: out.task.task.state };
  }
  if (name === "vb_list") {
    const qs = new URLSearchParams();
    if (input.channel) qs.set("channel", input.channel);
    if (input.state) qs.set("state", input.state);
    const out = await callApi("GET", `/tasks${qs.size > 0 ? `?${qs}` : ""}`);
    return { items: out.tasks.map(({ message }) => ({ id: message.id, channel: message.channel, text: message.text, state: message.task.state })) };
  }
  if (name === "vb_show") {
    const out = await callApi("GET", `/messages/${encodeURIComponent(input.id)}`);
    const m = out.message;
    const t = m.task;
    return { id: m.id, channel: m.channel, text: m.text, state: t.state, claim: t.claim ? { actor: t.claim.actor, until: t.claim.until } : null, result: t.result ?? null };
  }
  if (name === "vb_claim") {
    const body = input.lease !== undefined ? { lease: input.lease } : {};
    const out = await callApi("POST", `/tasks/${encodeURIComponent(input.id)}/claim`, body);
    return { id: out.task.id, state: out.task.task.state, epoch: out.claim.epoch, token: out.claim.token, until: out.claim.until };
  }
  if (name === "vb_close") {
    const body = { epoch: input.epoch, token: input.token, ...(input.result !== undefined ? { result: input.result } : {}) };
    const headers = input.receipt ? { "x-forge-receipt": input.receipt } : {};
    const out = await callApi("POST", `/tasks/${encodeURIComponent(input.id)}/complete`, body, headers);
    return { id: out.task.id, state: out.task.task.state, result: out.task.task.result ?? null };
  }
  throw new Error(`Unknown tool: ${name}`);
};
const handle = async (method, params) => {
  if (method === "initialize") {
    return { result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "vb-block", version: "0.1.0" } } };
  }
  if (method === "tools/list") return { result: { tools } };
  if (method === "tools/call") {
    try {
      const value = await runTool(params.name, params.arguments ?? {});
      return { result: { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value } };
    } catch (error) {
      return { result: { isError: true, content: [{ type: "text", text: JSON.stringify({ status: error.status ?? 0, error: error.body ?? error.message }) }] } };
    }
  }
  return { error: { code: -32601, message: "Unknown method" } };
};
const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const reply = await handle(method, params ?? {});
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...reply })}\n`);
});
