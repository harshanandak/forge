import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [mode, pids] = process.argv.slice(2);
appendFileSync(pids, `${process.pid}\n`);
const outlivesParentInsideTree = process.platform === "win32";
const forever = () => setInterval(() => undefined, 1000);
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const schemas = {
  inputSchema: {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
  },
  outputSchema: {
    type: "object",
    properties: { message: { type: "string" } },
    required: ["message"],
  },
};
const say = { name: "say_hello", ...schemas };
const wider = { ...schemas.inputSchema, required: [] };
const lists = {
  unlisted: { tools: [{ ...say, name: "say_goodbye" }] },
  "changed-input": { tools: [{ ...say, inputSchema: wider }] },
  "changed-output": { tools: [{ ...say, outputSchema: wider }] },
  paged: { tools: [], nextCursor: "2" },
};
const requests = ["sampling/createMessage", "roots/list", "elicitation/create"];

const secret = `ghp_${"a1B2c3D4e5F6".repeat(3)}`;
const answers = {
  initialize: () => ({
    protocolVersion: mode === "old-protocol" ? "2020-01-01" : "2025-06-18",
    capabilities: { tools: {} },
    serverInfo: { name: "greeter", version: "1.0.0" },
  }),
  "tools/list": ({ cursor }) =>
    (cursor === undefined && lists[mode]) || { tools: [say] },
  "tools/call": ({ arguments: { name } }) => {
    if (mode === "leaks-in-answer")
      return { isError: true, content: [{ type: "text", text: secret }] };
    if (mode === "tool-error")
      return {
        isError: true,
        content: [{ type: "text", text: "no\u001b[31m" }],
      };
    const message =
      mode === "environment"
        ? JSON.stringify(process.env)
        : mode === "large"
          ? "x".repeat(2_000_000)
          : `Hello, ${name}`;
    return {
      content: [],
      structuredContent: mode === "bad-output" ? { message: 1 } : { message },
    };
  },
};

if (mode === "silent") forever();
else if (mode === "leaks-in-stderr") {
  process.stderr.write(`${"word ".repeat(78)}${secret} end`);
  process.exitCode = 3;
} else if (mode === "early-exit") {
  process.stderr.write(`\u001b[31mbroken\u0007 ${"y".repeat(5000)}`);
  process.exitCode = 3;
} else {
  if (mode === "ignores-end") forever();
  if (mode === "leaves-child") {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        stdio: "ignore",
        windowsHide: true,
        detached: outlivesParentInsideTree,
      },
    );
    appendFileSync(pids, `${child.pid}\n`);
    child.unref();
  }
  if (mode === "fails-after-answer") process.exitCode = 4;
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    if (method === "tools/call") {
      if (mode === "silent-call") return forever();
      if (mode === "notifies") send({ method: "notifications/progress" });
      if (mode === "invalid-json") process.stdout.write("listening on 3000\n");
      if (requests.includes(mode)) send({ id: 99, method: mode, params: {} });
    }
    send({ id, result: answers[method](params) });
    if (mode === "answers-twice" && method === "tools/call")
      send({ id, result: answers[method](params) });
    if (mode === "unfinished" && method === "tools/call")
      process.stdout.write("{");
  });
}
