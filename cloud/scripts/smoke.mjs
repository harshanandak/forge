import { isProjectName } from "../src/project-name.ts";

export async function smoke(origin, project, bearer, request = fetch) {
  const base = new URL(origin);
  if (
    base.protocol !== "https:" ||
    base.origin !== origin ||
    !isProjectName(project)
  )
    throw new Error("Invalid Worker target");
  const read = async (path, status, init) => {
    const response = await request(origin + path, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      cache: "no-store",
    });
    if (response.status !== status)
      throw new Error(
        `${path} expected ${status}, received ${response.status}`,
      );
    return response;
  };
  const landing = await read("/", 200);
  if (
    !landing.headers.get("content-type")?.includes("text/html") ||
    !/forge/i.test(await landing.text())
  )
    throw new Error("Invalid Worker landing page");
  const post = (id, method, params, auth) => ({
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(auth ? { Authorization: "Bearer " + auth } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  for (const path of ["/mcp", `/p/${project}/mcp`]) {
    const metadata = "/.well-known/oauth-protected-resource" + path;
    const resource = await (await read(metadata, 200)).json();
    if (
      resource.resource !== origin + path ||
      !resource.authorization_servers?.[0]?.startsWith("https://")
    )
      throw new Error(`Invalid OAuth metadata for ${path}`);
    const challenge = await read(path, 401, post(1, "tools/list", {}));
    if (
      !challenge.headers
        .get("www-authenticate")
        ?.includes(`Bearer resource_metadata="${origin + metadata}"`)
    )
      throw new Error(`Invalid MCP challenge for ${path}`);
  }
  if (!bearer)
    return "Landing, discovery and challenges passed. Authenticated MCP unverified.";
  const rpc = async (id, method, params) => {
    const reply = await (
      await read("/mcp", 200, post(id, method, params, bearer))
    ).json();
    if (
      reply.jsonrpc !== "2.0" ||
      reply.id !== id ||
      reply.error ||
      !reply.result ||
      reply.result.isError
    )
      throw new Error(`MCP ${method} failed`);
    return reply.result;
  };
  const init = await rpc(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "forge-smoke", version: "1" },
  });
  if (!init.serverInfo || !init.capabilities?.tools)
    throw new Error("MCP missing tool capability");
  const list = await rpc(2, "tools/list", {});
  if (!list.tools?.some((tool) => tool.name === "list_projects"))
    throw new Error("Missing list_projects");
  const projects = await rpc(3, "tools/call", {
    name: "list_projects",
    arguments: {},
  });
  if (
    !Array.isArray(projects.structuredContent?.projects) ||
    !projects.structuredContent.projects.includes(project)
  )
    throw new Error("MCP project not visible");
  return "Landing, discovery, challenges, initialize, tools/list and list_projects passed.";
}

if (import.meta.main) {
  const { CLOUD_ORIGIN, CLOUD_PROJECT, CLOUD_MCP_BEARER } = process.env;
  if (!CLOUD_MCP_BEARER)
    throw new Error("Authenticated MCP smoke requires a bearer");
  console.log(await smoke(CLOUD_ORIGIN, CLOUD_PROJECT, CLOUD_MCP_BEARER));
}
