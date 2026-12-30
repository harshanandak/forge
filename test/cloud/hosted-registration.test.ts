import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  hostedMcpTools,
  reservedToolNames,
} from "../../cloud/src/clerk-mcp.ts";
import { registerHosted } from "../../cloud/src/hosted-registration.ts";
import { PINNED_MCP_TOOLS } from "../../cloud/src/mcp-pinned-tools.ts";
import { customBlockTools } from "../../cloud/src/mcp-blocks.ts";
import {
  LIST_PROJECTS_TOOL,
  withProjectParameter,
} from "../../cloud/src/mcp-read.ts";
import { mcpRpc } from "../../cloud/src/mcp-rpc.ts";

test("shipped pinned and unified descriptors match the pre-registration bytes", () => {
  const hash = (surface: "pinned" | "unified") =>
    createHash("sha256")
      .update(JSON.stringify(hostedMcpTools(surface)))
      .digest("hex");
  expect(hash("pinned")).toBe(
    "89ddf40e0d59abf97ec8ab741a6e6e9e131a86cad5f191d40cce0432f52335a8",
  );
  expect(hash("unified")).toBe(
    "90bc771e4ef383eade6015be9e94d444ab15de46cfbdecfa585bc0097065eb1a",
  );
}, 5000);

for (const surface of ["pinned", "unified"] as const) {
  test(
    surface + " keeps omitted feedback unavailable to custom blocks",
    async () => {
      const registration = registerHosted({ routing: true, feedback: false });
      const builtins = [...PINNED_MCP_TOOLS, ...registration.tools];
      const reserved = reservedToolNames(registration);
      expect(reserved.has("feedback.submit")).toBe(true);
      const custom = customBlockTools(
        [
          {
            id: "submit",
            version: "1.0.0",
            digest: "test",
            registeredAt: "",
            updatedAt: "",
            operations: ["feedback", "other"].map((name) => ({
              name,
              description: name,
              inputSchema: { type: "object" },
              readOnly: true,
            })),
          },
        ],
        reserved,
      );
      const tools =
        surface === "pinned"
          ? [...builtins, ...custom.tools]
          : [LIST_PROJECTS_TOOL, ...builtins.map(withProjectParameter)];
      const rpc = async (method: string, name?: string) =>
        (
          await mcpRpc(
            new Request("https://forge.test/mcp", {
              method: "POST",
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method,
                params: { name, arguments: {} },
              }),
            }),
            () => {
              throw new Error("unexpected dispatch");
            },
            undefined,
            { tools },
          )
        ).text();
      expect([...custom.targets.keys()]).toEqual(["submit_other"]);
      expect(await rpc("tools/list")).not.toContain("submit_feedback");
      const unknown = await rpc("tools/call", "unknown");
      expect(unknown).toContain("Unknown tool");
      expect(await rpc("tools/call", "submit_feedback")).toBe(unknown);
    },
    5000,
  );
}

for (const omitted of ["routing", "feedback"] as const) {
  test(
    "server without " + omitted + " rejects absent tools before dispatch",
    async () => {
      const registration = registerHosted({
        routing: omitted !== "routing",
        feedback: omitted !== "feedback",
      });
      const tools = [...PINNED_MCP_TOOLS, ...registration.tools];
      expect(registration.routing === undefined).toBe(omitted === "routing");
      expect(tools.some((t) => t.name === "submit_feedback")).toBe(
        omitted !== "feedback",
      );
      const call = async (name: string) =>
        (
          await mcpRpc(
            new Request("https://forge.test/mcp", {
              method: "POST",
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: {} },
              }),
            }),
            () => {
              throw new Error("unexpected dispatch");
            },
            undefined,
            { tools },
          )
        ).text();
      const unknown = await call("unknown");
      expect(unknown).toContain("Unknown tool");
      expect(
        await call(omitted === "feedback" ? "submit_feedback" : "route_get"),
      ).toBe(unknown);
    },
    5000,
  );
}

test("registered feedback preserves success and refusal response bytes", async () => {
  const submission = registerHosted({
    routing: false,
    feedback: true,
  }).submission!;
  const request = {
    secretKey: "test",
    labels: [],
    takeBucket: () => Promise.resolve(true),
    fetchFn: ((..._args: Parameters<typeof fetch>) =>
      Promise.resolve(Response.json({ id: "fbk_test" }))) as typeof fetch,
  };
  const valid = { kind: "idea", task: "task", description: "example" };
  expect(await (await submission.run(valid, request)).text()).toBe(
    '{"ok":true,"result":{"feedback_id":"fbk_test"}}',
  );
  expect(
    await (
      await submission.run(valid, {
        ...request,
        takeBucket: () => Promise.resolve(false),
      })
    ).text(),
  ).toBe(
    '{"ok":false,"error":{"code":"rate_limited","message":"rate_limited"},"result":{"status":"rate_limited","reason":"local_rate_limit"}}',
  );
}, 5000);
