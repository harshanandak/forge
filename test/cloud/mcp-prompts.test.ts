import { expect, test } from "bun:test";
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";
import type { MemberRole } from "../../cloud/src/auth/directory.ts";
import { BLOCK_TOOLS } from "../../cloud/src/hosted-registration.ts";
import { FEEDBACK_TOOL } from "../../cloud/src/hosted-registration.ts";
import { MEMORY_TOOLS } from "../../cloud/src/hosted-registration.ts";
import {
  MCP_TOOLS,
  PROJECT_PROPERTY,
  type McpTool,
} from "../../cloud/src/mcp-project.ts";
import { mcpRpc, type McpToolPolicy } from "../../cloud/src/mcp-rpc.ts";
import { hostedSkill, SKILL_URI } from "../../cloud/src/mcp-skills.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { rsaFixture } from "./clerk-mcp.fixture.ts";

const ORIGIN = "https://w.example";
const FRONTEND = "https://clerk.example.com";
const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;
const ALL_PINNED: readonly McpTool[] = [
  ...MCP_TOOLS,
  ...MEMORY_TOOLS,
  ...BLOCK_TOOLS,
  FEEDBACK_TOOL,
];
const ORIENT_ARGS = { issue: "forge-2981" };
const ORIENT_INPUT = { id: "forge-2981" };
const ISSUE_SENTINEL = "Sentinel issue title 7f3a";
const TOOL_SENTINEL = "Sentinel tool description 9c2d";
const ORIENT_PACKET = `# forge-2981: ${ISSUE_SENTINEL}`;
const HOSTED_PROMPT_LIST_BUDGET_BYTES = 560;
const PROMPT_BODY_BUDGET_BYTES = 3_500;

type Forwarded = { project: string; op: string; input: unknown };

const orientInputIsValid = (input: unknown): boolean =>
  typeof input === "object" &&
  input !== null &&
  Object.keys(input).every((key) => key === "id" || key === "cursor") &&
  typeof (input as { id?: unknown }).id === "string";

interface Rpc {
  readonly result?: {
    readonly capabilities?: { readonly prompts?: unknown };
    readonly prompts?: readonly {
      readonly name: string;
      readonly arguments?: readonly {
        readonly name: string;
        readonly description?: string;
        readonly required?: boolean;
      }[];
    }[];
    readonly messages?: readonly {
      readonly role: string;
      readonly content: {
        readonly type: string;
        readonly text?: string;
        readonly resource?: {
          readonly uri: string;
          readonly mimeType: string;
          readonly text: string;
        };
      };
    }[];
    readonly content?: readonly { readonly text: string }[];
    readonly contents?: readonly { readonly text: string }[];
  };
  readonly error?: { readonly code: number; readonly message: string };
}

const rpc = (method: string, params?: unknown, id = 1) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method,
    ...(params === undefined ? {} : { params }),
  });

const body = async (response: Response): Promise<Rpc> =>
  (await response.json()) as Rpc;

const wireBytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;
const promptsOf = (rpc: Rpc) => rpc.result?.prompts ?? [];
const names = (rpc: Rpc): string[] =>
  promptsOf(rpc).map((prompt) => prompt.name);
const textOf = (rpc: Rpc): string => rpc.result?.content?.[0]?.text ?? "";
const promptText = (rpc: Rpc): string =>
  rpc.result?.messages?.[0]?.content.text ?? "";
const promptResource = (rpc: Rpc) =>
  rpc.result?.messages?.[1]?.content.resource;

const direct = (
  method: string,
  params?: unknown,
  policy?: McpToolPolicy,
  tools: readonly McpTool[] = ALL_PINNED,
): Promise<Response> =>
  mcpRpc(
    new Request(`${ORIGIN}/p/a/mcp`, {
      method: "POST",
      body: rpc(method, params),
    }),
    () =>
      Promise.resolve(Response.json({ ok: true, result: { text: "orient" } })),
    policy,
    { tools },
  );

async function setup(options: {
  members?: Readonly<Record<string, readonly string[]>>;
  roles?: Readonly<Record<string, Readonly<Record<string, MemberRole>>>>;
}) {
  const { pem, sign } = await rsaFixture();
  const members = new Map(
    Object.entries(
      options.members ?? { a: ["user_member"], b: ["user_member"] },
    ).map(([project, subjects]) => [project, new Set(subjects)] as const),
  );
  const forwarded: Forwarded[] = [];
  const env = {
    FORGE_CLOUD_PROJECT: "a",
    FORGE_V3_PROJECTS: "a,b",
    CLERK_PUBLISHABLE_KEY: publishableKey,
    CLERK_SECRET_KEY: "fixture-secret",
    CLERK_ISSUER: FRONTEND,
    CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
    FORGE_OWNER_SUBJECT: "user_owner",
    PROJECTS: {
      idFromName: (name: string) => name,
      get: (project: string) => ({
        fetch: async (request: Request) => {
          const sent = (await request.json()) as { op: string; input: unknown };
          forwarded.push({ project, op: sent.op, input: sent.input });
          if (sent.op === "issue.orient" && !orientInputIsValid(sent.input))
            return Response.json({
              ok: false,
              op: sent.op,
              status: "FAIL",
              error: {
                code: "INPUT_INVALID",
                message: "input must be { id, cursor? }",
                retry: "never",
              },
              warnings: [],
            });
          return Response.json({
            ok: true,
            op: sent.op,
            status: "OK",
            result: { text: ORIENT_PACKET },
            warnings: [],
          });
        },
      }),
    },
    DIRECTORY: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (request: Request) => {
          const url = new URL(request.url);
          const project = url.searchParams.get("project") ?? "";
          const subject = url.searchParams.get("subject") ?? "";
          const active = members.get(project)?.has(subject) ?? false;
          const role = options.roles?.[project]?.[subject];
          return Promise.resolve(
            Response.json({
              ok: true,
              value: {
                active,
                ...(active && role !== undefined ? { role } : {}),
              },
            }),
          );
        },
      }),
    },
  };
  const port = createClerkMcpPort(publishableKey, "sk_test_x", { jwtKey: pem });
  const worker = createWorker(undefined, undefined, false, () => port);
  const send = (
    path: string,
    token: string,
    method: string,
    params?: unknown,
    headers: Record<string, string> = {},
  ) =>
    worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, ...headers },
        body: rpc(method, params),
      }),
      env,
    );
  const token = (path: string, sub = "user_member") =>
    sign({ aud: `${ORIGIN}${path}`, sub });
  return { send, token, forwarded };
}

const orientCalls = (forwarded: readonly Forwarded[]) =>
  forwarded.filter((call) => call.op === "issue.orient");

test("prompts/list is stable, carries ETag and advertises the prompts capability", async () => {
  const f = await setup({});
  const token = await f.token("/mcp");
  const init = await body(await f.send("/mcp", token, "initialize"));
  expect(init.result?.capabilities?.prompts).toEqual({});
  const first = await f.send("/mcp", token, "prompts/list");
  const second = await f.send("/mcp", token, "prompts/list");
  expect(first.status).toBe(200);
  expect(first.headers.get("Cache-Control")).toBe("no-store");
  const firstBody = await body(first);
  expect(await body(second)).toEqual(firstBody);
  expect(names(firstBody)).toEqual(["orient", "forge"]);
  const etag = first.headers.get("ETag");
  expect(etag).toBeTruthy();
  const notModified = await f.send("/mcp", token, "prompts/list", undefined, {
    "If-None-Match": etag!,
  });
  expect(notModified.status).toBe(304);
  expect(notModified.headers.get("Cache-Control")).toBe("no-store");
}, 30_000);

test("orient declares issue, and project only on unified where several projects are authorized", async () => {
  const f = await setup({});
  const unified = await body(
    await f.send("/mcp", await f.token("/mcp"), "prompts/list"),
  );
  expect(promptsOf(unified)[0]?.arguments).toEqual([
    {
      name: "issue",
      description: "Issue id, for example forge-2981.",
      required: true,
    },
    {
      name: "project",
      description: PROJECT_PROPERTY.description,
      required: true,
    },
  ]);
  const pinned = await body(
    await f.send("/p/a/mcp", await f.token("/p/a/mcp"), "prompts/list"),
  );
  expect(
    promptsOf(pinned)[0]?.arguments?.map((argument) => argument.name),
  ).toEqual(["issue"]);
}, 30_000);

test("viewer gets orient, and the prompt carries the same text issue_orient returns", async () => {
  const f = await setup({
    members: { a: ["user_viewer"] },
    roles: { a: { user_viewer: "viewer" } },
  });
  for (const path of ["/mcp", "/p/a/mcp"]) {
    const token = await f.token(path, "user_viewer");
    const got = await body(
      await f.send(path, token, "prompts/get", {
        name: "orient",
        arguments: ORIENT_ARGS,
      }),
    );
    const called = await body(
      await f.send(path, token, "tools/call", {
        name: "issue_orient",
        arguments: ORIENT_INPUT,
      }),
    );
    expect(textOf(called)).toContain(ISSUE_SENTINEL);
    expect(promptText(got)).not.toContain(ISSUE_SENTINEL);
    expect(promptResource(got)).toEqual({
      uri: "forge-context://orient/forge-2981",
      mimeType: "text/markdown",
      text: textOf(called),
    });
  }
  expect(
    orientCalls(f.forwarded).map((call) => [call.project, call.input]),
  ).toEqual(Array.from({ length: 4 }, () => ["a", ORIENT_INPUT]));
}, 30_000);

test("orient is listed and served only while the orient tool is visible to the caller", async () => {
  const hideOrient: McpToolPolicy = {
    allows: (name) => name !== "issue_orient",
    called: () => undefined,
  };
  const hidden = await body(
    await direct("prompts/list", undefined, hideOrient),
  );
  expect(names(hidden)).toEqual(["forge"]);
  const refused = await body(
    await direct(
      "prompts/get",
      { name: "orient", arguments: ORIENT_ARGS },
      hideOrient,
    ),
  );
  expect(refused.error?.code).toBe(-32602);
  const shown = await body(await direct("prompts/list"));
  expect(names(shown)).toEqual(["orient", "forge"]);
}, 30_000);

test("unified orient refuses a project the caller is not authorized for with the tools/call error", async () => {
  const f = await setup({ members: { a: ["user_member"], b: [] } });
  const token = await f.token("/mcp");
  const got = await body(
    await f.send("/mcp", token, "prompts/get", {
      name: "orient",
      arguments: { issue: "forge-2981", project: "b" },
    }),
  );
  const called = await body(
    await f.send("/mcp", token, "tools/call", {
      name: "issue_orient",
      arguments: { ...ORIENT_INPUT, project: "b" },
    }),
  );
  expect(textOf(called)).toContain("PROJECT_FORBIDDEN");
  expect(got.error?.code).toBe(-32000);
  expect(got.error?.message).toBe(textOf(called));
  expect(orientCalls(f.forwarded)).toEqual([]);
}, 30_000);

test("unified orient needs a project when several are authorized and serves the named one", async () => {
  const f = await setup({});
  const token = await f.token("/mcp");
  const missing = await body(
    await f.send("/mcp", token, "prompts/get", {
      name: "orient",
      arguments: ORIENT_ARGS,
    }),
  );
  expect(missing.error?.code).toBe(-32602);
  const named = await body(
    await f.send("/mcp", token, "prompts/get", {
      name: "orient",
      arguments: { ...ORIENT_ARGS, project: "b" },
    }),
  );
  expect(named.result?.messages?.[0]?.content.type).toBe("text");
  const called = await body(
    await f.send("/mcp", token, "tools/call", {
      name: "issue_orient",
      arguments: { ...ORIENT_INPUT, project: "b" },
    }),
  );
  expect(promptResource(named)?.text).toBe(textOf(called));
  expect(
    orientCalls(f.forwarded).map((call) => [call.project, call.input]),
  ).toEqual([
    ["b", ORIENT_INPUT],
    ["b", ORIENT_INPUT],
  ]);
}, 30_000);

test("unknown prompts and missing issue return -32602 on both routes", async () => {
  const f = await setup({});
  for (const path of ["/mcp", "/p/a/mcp"]) {
    const token = await f.token(path);
    const unknown = await body(
      await f.send(path, token, "prompts/get", { name: "nope" }),
    );
    expect(unknown.error?.code).toBe(-32602);
    const noIssue = await body(
      await f.send(path, token, "prompts/get", {
        name: "orient",
        arguments: {},
      }),
    );
    expect(noIssue.error?.code).toBe(-32602);
    const emptyIssue = await body(
      await f.send(path, token, "prompts/get", {
        name: "orient",
        arguments: { issue: "" },
      }),
    );
    expect(emptyIssue.error?.code).toBe(-32602);
  }
}, 30_000);

test("forge prompt returns the hosted SKILL.md, the same text the skill resource serves", async () => {
  const f = await setup({});
  for (const path of ["/mcp", "/p/a/mcp"]) {
    const token = await f.token(path);
    const got = await body(
      await f.send(path, token, "prompts/get", { name: "forge" }),
    );
    const read = await body(
      await f.send(path, token, "resources/read", { uri: SKILL_URI }),
    );
    expect(promptResource(got)).toEqual({
      uri: SKILL_URI,
      mimeType: "text/markdown",
      text: read.result?.contents?.[0]?.text ?? "unreadable",
    });
  }
}, 30_000);

test("forge prompt text equals hostedSkill SKILL.md for the same tool set", async () => {
  const expected = hostedSkill(ALL_PINNED).byUri.get(SKILL_URI)?.text;
  const got = await body(await direct("prompts/get", { name: "forge" }));
  expect(expected).toBeDefined();
  expect(promptResource(got)?.text).toBe(expected ?? "");
}, 30_000);

test("project-published tool descriptions appear only in the forge resource, never its text", async () => {
  const tools = ALL_PINNED.map((tool) =>
    tool.name === FEEDBACK_TOOL.name
      ? { ...tool, description: TOOL_SENTINEL }
      : tool,
  );
  const got = await body(
    await direct("prompts/get", { name: "forge" }, undefined, tools),
  );
  expect(promptText(got)).not.toContain(TOOL_SENTINEL);
  expect(promptResource(got)?.text).toContain(TOOL_SENTINEL);
}, 30_000);

test("the hosted MCP prompt list stays inside its recorded budget", async () => {
  const f = await setup({});
  const listed = await body(
    await f.send("/mcp", await f.token("/mcp"), "prompts/list"),
  );
  expect(listed.error).toBeUndefined();
  expect(wireBytes(listed.result)).toBeLessThanOrEqual(
    HOSTED_PROMPT_LIST_BUDGET_BYTES,
  );
}, 30_000);

test("every hosted MCP prompt body stays inside the prompt body budget", async () => {
  const f = await setup({});
  for (const path of ["/mcp", "/p/a/mcp"]) {
    const token = await f.token(path);
    const calls = [
      { name: "forge" },
      {
        name: "orient",
        arguments:
          path === "/mcp" ? { ...ORIENT_ARGS, project: "a" } : ORIENT_ARGS,
      },
    ];
    for (const params of calls) {
      const got = await body(await f.send(path, token, "prompts/get", params));
      expect(got.error).toBeUndefined();
      expect(wireBytes(got.result)).toBeLessThanOrEqual(
        PROMPT_BODY_BUDGET_BYTES,
      );
    }
  }
}, 30_000);
