import { expect, test } from "bun:test";
import {
  checkIngressFormat,
  MIN_FORMAT_VAR,
  WORKER_FORMAT_VERSION,
} from "../../cloud/src/format-guard.ts";

const path = "../../cloud/scripts/smoke.mjs";
const { smoke } = (await import(path)) as {
  smoke: (
    origin: string,
    project: string,
    bearer: string,
    request: (url: string, init: RequestInit) => Promise<Response>,
  ) => Promise<string>;
};
const origin = "https://worker.test";

function probe(project: string, accepted = true) {
  const methods: string[] = [];
  const result = smoke(origin, "demo", "fixture", async (url, init) => {
    expect(init.redirect).toBe("error");
    const path = new URL(url).pathname;
    const auth = new Headers(init.headers).has("authorization");
    if (auth) expect(path).toBe("/mcp");
    if (path === "/")
      return new Response("Forge", {
        headers: { "Content-Type": "text/html" },
      });
    const prefix = "/.well-known/oauth-protected-resource";
    if (path.startsWith(prefix))
      return Response.json({
        resource: origin + path.slice(prefix.length),
        authorization_servers: ["https://issuer.test"],
      });
    if (!auth)
      return new Response(null, {
        status: accepted ? 401 : 200,
        headers: {
          "WWW-Authenticate": `Bearer resource_metadata="${origin + prefix + path}"`,
        },
      });
    const { method, id, params } = (await new Request(url, init).json()) as {
      method: string;
      id: number;
      params: unknown;
    };
    methods.push(method);
    if (method === "tools/call")
      expect(params).toEqual({ name: "list_projects", arguments: {} });
    return Response.json({
      jsonrpc: "2.0",
      id,
      result:
        method === "initialize"
          ? { serverInfo: { name: "forge" }, capabilities: { tools: {} } }
          : method === "tools/list"
            ? { tools: [{ name: "list_projects" }] }
            : { structuredContent: { projects: [project] } },
    });
  });
  return { result, methods };
}

test("the linked-create floor refuses a format-one Worker", () => {
  expect(WORKER_FORMAT_VERSION).toBeGreaterThanOrEqual(2);
  expect(checkIngressFormat({ [MIN_FORMAT_VAR]: "2" }, 1).ok).toBe(false);
  expect(checkIngressFormat({ [MIN_FORMAT_VAR]: "2" }).ok).toBe(true);
}, 1000);

test("deployment smoke checks membership through authenticated MCP and rejects anonymous access", async () => {
  const { result, methods } = probe("demo");
  expect(await result).toContain("list_projects passed");
  expect(methods).toEqual(["initialize", "tools/list", "tools/call"]);
  await expect(probe("other").result).rejects.toThrow("project not visible");
  await expect(probe("demo", false).result).rejects.toThrow("expected 401");
}, 3000);
