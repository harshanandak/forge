import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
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
    afterDeploy?: boolean,
  ) => Promise<string>;
};
const origin = "https://worker.test";

interface FakeFlags {
  bearer?: string;
  challenge?: boolean;
  dropCatalogTool?: string;
  inflateCompact?: boolean;
  searchIsError?: boolean;
  searchItems?: readonly { readonly name: string }[];
  allowUnknownProfile?: boolean;
}

interface JsonRpc {
  method: string;
  id: number;
  params?: { name?: string; arguments?: unknown };
}

function fakeWorker(visibleProject: string, flags: FakeFlags = {}) {
  const requested: string[] = [];
  const methods: string[] = [];
  const request = async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    const parsed = new URL(url);
    const pathname = parsed.pathname;
    requested.push(pathname + parsed.search);
    if (pathname === "/")
      return new Response("Forge", {
        headers: { "Content-Type": "text/html" },
      });
    const prefix = "/.well-known/oauth-protected-resource";
    if (pathname.startsWith(prefix))
      return Response.json({
        resource: origin + pathname.slice(prefix.length),
        authorization_servers: ["https://issuer.test"],
      });
    const auth = new Headers(init.headers).has("authorization");
    if (!auth)
      return new Response(null, {
        status: (flags.challenge ?? true) ? 401 : 200,
        headers: {
          "WWW-Authenticate": `Bearer resource_metadata="${origin + prefix + pathname}"`,
        },
      });
    expect(pathname === "/mcp" || pathname === "/p/demo/mcp").toBe(true);
    const profile = parsed.searchParams.get("profile");
    if (profile !== null && profile !== "compact" && !flags.allowUnknownProfile)
      return new Response(null, { status: 400 });
    const { method, id, params } = (await new Request(
      url,
      init,
    ).json()) as JsonRpc;
    methods.push(method);
    const reply = (result: unknown) =>
      Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize")
      return reply({
        serverInfo: { name: "forge" },
        capabilities: { tools: {} },
      });
    if (method === "tools/list" && profile === "compact") {
      const tools = ["catalog_search", "catalog_describe", "catalog_call"]
        .filter((name) => name !== flags.dropCatalogTool)
        .map((name) => ({ name, description: name }));
      if (flags.inflateCompact)
        tools.push({ name: "padding", description: "x".repeat(13 * 1024) });
      return reply({ tools });
    }
    if (method === "tools/list")
      return reply({ tools: [{ name: "list_projects" }] });
    if (method === "tools/call" && params?.name === "catalog_search") {
      if (flags.searchIsError)
        return reply({
          isError: true,
          content: [{ text: "catalog failed" }],
        });
      return reply({
        structuredContent: {
          items: flags.searchItems ?? [
            { name: "list_projects", op: "project.list", mode: "read" },
          ],
          total: 1,
        },
      });
    }
    expect(params).toEqual({ name: "list_projects", arguments: {} });
    return reply({ structuredContent: { projects: [visibleProject] } });
  };
  return { request, requested, methods };
}

function probe(
  visibleProject = "demo",
  flags: FakeFlags = {},
  afterDeploy = true,
) {
  const fake = fakeWorker(visibleProject, flags);
  const result = smoke(
    origin,
    "demo",
    flags.bearer ?? "fixture",
    fake.request,
    afterDeploy,
  );
  return { result, requested: fake.requested, methods: fake.methods };
}

test("the linked-create floor refuses a format-one Worker", () => {
  expect(WORKER_FORMAT_VERSION).toBeGreaterThanOrEqual(2);
  expect(checkIngressFormat({ [MIN_FORMAT_VAR]: "2" }, 1).ok).toBe(false);
  expect(checkIngressFormat({ [MIN_FORMAT_VAR]: "2" }).ok).toBe(true);
}, 1000);

test("deployment smoke checks membership through authenticated MCP and rejects anonymous access", async () => {
  const { result, requested, methods } = probe();
  expect(await result).toContain("compact profile");
  expect(methods).toEqual([
    "initialize",
    "tools/list",
    "tools/call",
    "tools/list",
    "tools/list",
    "tools/call",
  ]);
  expect(requested).toContain("/mcp?profile=compact");
  expect(requested).toContain("/p/demo/mcp?profile=compact");
  await expect(probe("other").result).rejects.toThrow("project not visible");
  await expect(probe("demo", { challenge: false }).result).rejects.toThrow(
    "expected 401",
  );
}, 3000);

test("smoke fails when a compact check breaks and the message leaks no bearer", async () => {
  const cases: [FakeFlags, RegExp][] = [
    [
      { dropCatalogTool: "catalog_describe" },
      /Missing catalog_describe on \/mcp\?profile=compact/,
    ],
    [{ inflateCompact: true }, /exceeds 12288 bytes/],
    [{ searchIsError: true }, /tools\/call failed on \/mcp\?profile=compact/],
    [{ searchItems: [] }, /did not find list_projects/],
    [{ allowUnknownProfile: true }, /expected 400, received 200/],
  ];
  for (const [flags, pattern] of cases) {
    const error = await probe("demo", flags).result.then(
      () => "no failure",
      (e: unknown) => String(e),
    );
    expect(error).toMatch(pattern);
    expect(error).not.toContain("fixture");
  }
}, 3000);

test("the check before a deploy passes on a Worker without the compact list and only the check after it asks for one", async () => {
  const { result, requested, methods } = probe(
    "demo",
    { allowUnknownProfile: true, dropCatalogTool: "catalog_search" },
    false,
  );
  expect(await result).toContain("list_projects passed");
  expect(methods).toEqual(["initialize", "tools/list", "tools/call"]);
  expect(requested.filter((entry) => entry.includes("profile="))).toEqual([]);
  const workflow = readFileSync(
    new URL("../../.github/workflows/deploy-cloud.yml", import.meta.url),
    "utf8",
  );
  const [before = "", after = ""] = workflow.split(
    "- name: Deploy the reviewed Worker",
  );
  expect(before).toMatch(/run: node cloud\/scripts\/smoke\.mjs$/m);
  expect(before).not.toContain("--after-deploy");
  expect(after).toMatch(
    /run: node cloud\/scripts\/smoke\.mjs --after-deploy$/m,
  );
}, 3000);

test("without a bearer the smoke stops after anonymous checks", async () => {
  const { result, requested, methods } = probe("demo", { bearer: "" });
  expect(await result).toContain("unverified");
  expect(methods).toEqual([]);
  expect(requested.filter((entry) => entry.includes("profile="))).toEqual([]);
}, 3000);
