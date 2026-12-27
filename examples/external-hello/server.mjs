import { createInterface } from "node:readline";

const [, greeting = "Hello"] = process.argv.slice(2);

const tool = {
  name: "say_hello",
  description: "Greet someone by name.",
  inputSchema: {
    type: "object",
    properties: { name: { type: "string", minLength: 1, maxLength: 100 } },
    required: ["name"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: { message: { type: "string" }, region: { type: "string" } },
    required: ["message", "region"],
    additionalProperties: false,
  },
};

const answers = {
  initialize: ({ protocolVersion }) => ({
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: "greeter", version: "1.0.0" },
  }),
  "tools/list": () => ({ tools: [tool] }),
  "tools/call": ({ arguments: { name } }) => {
    const greeted = {
      message: `${greeting}, ${name}!`,
      region: process.env.GREETER_REGION,
    };
    return {
      content: [{ type: "text", text: JSON.stringify(greeted) }],
      structuredContent: greeted,
    };
  },
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const answer = answers[method];
  const reply = answer
    ? { result: answer(params) }
    : { error: { code: -32601, message: "Unknown method" } };
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...reply })}\n`);
});
