import { hosted } from "../../cloud/src/hosted-registration.ts";
import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";
import type { MemberRole } from "../../cloud/src/auth/directory.ts";
import { AGENT_MCP_TOOLS } from "../../cloud/src/clerk-mcp.ts";
import { BLOCK_TOOLS } from "../../cloud/src/hosted-registration.ts";
import { FEEDBACK_TOOL } from "../../cloud/src/hosted-registration.ts";
import { MEMORY_TOOLS } from "../../cloud/src/hosted-registration.ts";
import {
  LIST_PROJECTS_TOOL,
  MCP_TOOLS,
  type McpTool,
} from "../../cloud/src/mcp-project.ts";
import {
  HOSTED_SKILL_DESCRIPTION_MAX,
  HOSTED_SKILL_MAX_BYTES,
  REFERENCE_URI,
  SKILL_URI,
  hostedSkill,
} from "../../cloud/src/mcp-skills.ts";
import { mcpRpc } from "../../cloud/src/mcp-rpc.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import {
  SKILL_DESCRIPTION_MAX,
  SKILL_MAX_BYTES,
  lintReference,
} from "../../src/surface/skills.ts";
import { rsaFixture } from "./clerk-mcp.fixture.ts";

const ORIGIN = "https://w.example";
const FRONTEND = "https://clerk.example.com";
const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;
const ALL_PINNED: readonly McpTool[] = [
  ...MCP_TOOLS,
  ...MEMORY_TOOLS,
  ...BLOCK_TOOLS,
  ...hosted.preflightTools,
  FEEDBACK_TOOL,
];
const ALL_UNIFIED: readonly McpTool[] = [LIST_PROJECTS_TOOL, ...ALL_PINNED];

const rpcBody = (method: string, params?: unknown, id: number | null = 1) =>
  JSON.stringify({
    jsonrpc: "2.0",
    ...(id === null ? {} : { id }),
    method,
    ...(params === undefined ? {} : { params }),
  });

const sha256Digest = (text: string): string =>
  `sha256:${createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex")}`;

function toolNamesInSkill(markdown: string): string[] {
  return [...markdown.matchAll(/^- `([^`]+)`:/gm)].map((match) => match[1]!);
}

async function setupWorker(options: {
  roles?: Readonly<Record<string, MemberRole>>;
  members?: readonly string[];
  blocks?: readonly Record<string, unknown>[];
}) {
  const { pem, sign } = await rsaFixture();
  const members = new Set(options.members ?? ["user_member", "user_viewer"]);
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
      get: () => ({
        fetch: async (request: Request) => {
          const body = (await request.json().catch(() => undefined)) as
            { op?: string } | undefined;
          if (body?.op === "cloud.block-list") {
            return Response.json({
              ok: true,
              op: "cloud.block-list",
              status: "OK",
              result: { blocks: options.blocks ?? [], truncated: false },
              warnings: [],
            });
          }
          return Response.json({
            ok: true,
            op: "x",
            status: "OK",
            result: { items: [], truncated: false },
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
          const subject = url.searchParams.get("subject") ?? "";
          const active = members.has(subject);
          const role = options.roles?.[subject];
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
        body: rpcBody(method, params),
      }),
      env,
    );
  const token = (
    path: string,
    sub = "user_member",
    extra: Record<string, unknown> = {},
  ) => sign({ aud: `${ORIGIN}${path}`, sub, ...extra });
  return { send, token };
}

test("mirrored skill limits match src/surface/skills.ts constants", () => {
  expect(HOSTED_SKILL_MAX_BYTES).toBe(SKILL_MAX_BYTES);
  expect(HOSTED_SKILL_DESCRIPTION_MAX).toBe(SKILL_DESCRIPTION_MAX);
}, 30_000);

test("hostedSkill renders SKILL.md and reference.md with matching digests, sizes and cache", () => {
  const first = hostedSkill(ALL_UNIFIED);
  const second = hostedSkill(ALL_UNIFIED);
  expect(second).toBe(first);
  expect(first.manifest.uri).toBe(SKILL_URI);
  expect(first.manifest.frontmatter.name).toBe("forge");
  expect(
    String(first.manifest.frontmatter.description).length,
  ).toBeLessThanOrEqual(HOSTED_SKILL_DESCRIPTION_MAX);
  expect(first.files.map((file) => file.uri)).toEqual([
    SKILL_URI,
    REFERENCE_URI,
  ]);
  for (const file of first.files) {
    const bytes = Buffer.from(file.text, "utf8");
    expect(bytes.byteLength).toBeLessThanOrEqual(HOSTED_SKILL_MAX_BYTES);
    expect(file.size).toBe(bytes.byteLength);
    expect(file.digest).toBe(sha256Digest(file.text));
    const entry = first.manifest.resources.find(
      (item) => item.uri === file.uri,
    );
    expect(entry).toEqual({
      uri: file.uri,
      digest: file.digest,
      size: file.size,
    });
  }
  const skillText = first.byUri.get(SKILL_URI)!.text;
  const refText = first.byUri.get(REFERENCE_URI)!.text;
  expect(skillText).toContain("intent_id");
  const expectedReads = ALL_UNIFIED.filter(
    (tool) => tool.annotations.readOnlyHint,
  ).map((tool) => tool.name);
  const expectedWrites = ALL_UNIFIED.filter(
    (tool) => !tool.annotations.readOnlyHint,
  ).map((tool) => tool.name);
  expect(toolNamesInSkill(skillText)).toEqual([
    ...expectedReads,
    ...expectedWrites,
  ]);
  expect(skillText.indexOf("## Read tools")).toBeLessThan(
    skillText.indexOf("## Write tools"),
  );
  for (const tool of ALL_UNIFIED) {
    expect(refText).toContain(`## \`${tool.name}\``);
  }
  expect(skillText).not.toContain(
    "more tools: call tools/list for the full catalog.",
  );
  expect(refText).not.toContain(
    "more tools: call tools/list for the full catalog.",
  );
  for (const file of first.files) {
    const problems = lintReference(file.text, [], undefined, SKILL_MAX_BYTES);
    const modelProblems = problems.filter((problem) =>
      problem.startsWith("literal model or effort"),
    );
    expect(modelProblems).toEqual([]);
  }
}, 30_000);

test("hostedSkill bounds oversized catalogs to SKILL_MAX_BYTES with footer", () => {
  const hugeTools: McpTool[] = Array.from({ length: 80 }, (_, index) => ({
    name: `tool_${index}`,
    op: `tool.op${index}`,
    description: "x".repeat(120) + ".",
    inputSchema: { type: "object", properties: {} },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  }));
  const skill = hostedSkill(hugeTools);
  for (const file of skill.files) {
    expect(Buffer.byteLength(file.text, "utf8")).toBeLessThanOrEqual(
      SKILL_MAX_BYTES,
    );
  }
  const skillText = skill.byUri.get(SKILL_URI)!.text;
  const shown = toolNamesInSkill(skillText).length;
  expect(shown).toBeGreaterThan(0);
  expect(shown).toBeLessThan(80);
  expect(skillText).toContain(
    `${80 - shown} more tools: call tools/list for the full catalog.`,
  );
}, 30_000);

test("pinned catalog with 64 custom ops of 500-char descriptions stays bounded", async () => {
  const ops = Array.from({ length: 64 }, (_, index) => ({
    name: `pack.op${String(index).padStart(2, "0")}`,
    description: `${"a".repeat(499)}.`,
    inputSchema: {
      type: "object",
      properties: {
        alpha_field: { type: "string" },
        beta_field: { type: "string" },
        gamma_field: { type: "string" },
        delta_field: { type: "string" },
      },
    },
    readOnly: index % 2 === 0,
  }));
  const f = await setupWorker({
    blocks: [
      {
        id: "example.org/pack",
        version: "1.0.0",
        latest: true,
        operations: ops,
      },
    ],
  });
  const path = "/p/a/mcp";
  const token = await f.token(path);
  const toolsList = (await (
    await f.send(path, token, "tools/list")
  ).json()) as { result: { tools: { name: string }[] } };
  const totalTools = toolsList.result.tools.length;
  expect(totalTools).toBe(ALL_PINNED.length + 64);

  const getRes = await f.send(path, token, "skills/get", { uri: SKILL_URI });
  expect(getRes.status).toBe(200);
  const getBody = (await getRes.json()) as {
    result: {
      skill: { resources: { uri: string; size: number; digest: string }[] };
    };
  };
  expect(getBody.result.skill.resources).toHaveLength(2);

  for (const resource of getBody.result.skill.resources) {
    const readRes = await f.send(path, token, "resources/read", {
      uri: resource.uri,
    });
    expect(readRes.status).toBe(200);
    const readBody = (await readRes.json()) as {
      result: { contents: { text: string }[] };
    };
    const text = readBody.result.contents[0]!.text;
    const bytes = Buffer.byteLength(text, "utf8");
    expect(bytes).toBeLessThanOrEqual(SKILL_MAX_BYTES);
    expect(resource.size).toBe(bytes);
    expect(resource.digest).toBe(sha256Digest(text));
    const shown =
      resource.uri === SKILL_URI
        ? toolNamesInSkill(text).length
        : [...text.matchAll(/^## `([^`]+)`$/gm)].length;
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(totalTools);
    expect(text).toContain(
      `${totalTools - shown} more tools: call tools/list for the full catalog.`,
    );
  }
}, 30_000);

test("initialize advertises resources and skills extension without subscribe or listen", async () => {
  const f = await setupWorker({});
  for (const path of ["/mcp", "/p/a/mcp"] as const) {
    const token = await f.token(path);
    const init = (await (await f.send(path, token, "initialize")).json()) as {
      result: { capabilities: Record<string, unknown>; instructions: string };
    };
    expect(init.result.instructions).toContain("skills/list");
    expect(init.result.capabilities).toEqual({
      tools: {},
      resources: {},
      prompts: {},
      extensions: { "io.modelcontextprotocol/skills": {} },
    });
    expect(init.result.capabilities.resources).not.toHaveProperty("subscribe");
    expect(
      (await (await f.send(path, token, "resources/subscribe", {})).json()) as {
        error: { code: number };
      },
    ).toMatchObject({ error: { code: -32601 } });
    expect(
      (await (
        await f.send(path, token, "subscriptions/listen", {})
      ).json()) as {
        error: { code: number };
      },
    ).toMatchObject({ error: { code: -32601 } });
  }
}, 30_000);

test("unified and pinned routes serve skills and resources with ETag and no-store", async () => {
  const f = await setupWorker({});
  for (const [path, expectedTools] of [
    ["/mcp", ALL_UNIFIED],
    ["/p/a/mcp", ALL_PINNED],
  ] as const) {
    const token = await f.token(path);
    const listRes = await f.send(path, token, "resources/list");
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("Cache-Control")).toBe("no-store");
    const listEtag = listRes.headers.get("ETag");
    expect(listEtag).toBeTruthy();
    const list304 = await f.send(path, token, "resources/list", undefined, {
      "If-None-Match": listEtag!,
    });
    expect(list304.status).toBe(304);
    expect(list304.headers.get("Cache-Control")).toBe("no-store");

    const listed = (await listRes.json()) as {
      result: { resources: { uri: string; size: number; mimeType: string }[] };
    };
    expect(listed.result.resources.map((entry) => entry.uri)).toEqual([
      SKILL_URI,
      REFERENCE_URI,
    ]);

    const templates = (await (
      await f.send(path, token, "resources/templates/list")
    ).json()) as { result: { resourceTemplates: unknown[] } };
    expect(templates.result.resourceTemplates).toEqual([]);

    const skillsRes = await f.send(path, token, "skills/list");
    expect(skillsRes.headers.get("Cache-Control")).toBe("no-store");
    const skillsBody = (await skillsRes.json()) as {
      result: {
        skills: {
          uri: string;
          resources: { uri: string; digest: string; size: number }[];
        }[];
      };
    };
    expect(skillsBody.result.skills).toHaveLength(1);
    const manifest = skillsBody.result.skills[0]!;
    expect(manifest.uri).toBe(SKILL_URI);

    const getRes = await f.send(path, token, "skills/get", { uri: SKILL_URI });
    expect(getRes.headers.get("Cache-Control")).toBe("no-store");
    expect(await getRes.json()).toMatchObject({
      result: { skill: manifest },
    });

    for (const resource of manifest.resources) {
      const readRes = await f.send(path, token, "resources/read", {
        uri: resource.uri,
      });
      expect(readRes.headers.get("Cache-Control")).toBe("no-store");
      const readBody = (await readRes.json()) as {
        result: { contents: { uri: string; text: string; mimeType: string }[] };
      };
      const content = readBody.result.contents[0]!;
      expect(content.uri).toBe(resource.uri);
      expect(content.mimeType).toBe("text/markdown");
      expect(resource.size).toBe(Buffer.byteLength(content.text, "utf8"));
      expect(resource.digest).toBe(sha256Digest(content.text));
    }

    const skillText = (
      (await (
        await f.send(path, token, "resources/read", { uri: SKILL_URI })
      ).json()) as { result: { contents: { text: string }[] } }
    ).result.contents[0]!.text;
    expect(new Set(toolNamesInSkill(skillText))).toEqual(
      new Set(expectedTools.map((tool) => tool.name)),
    );
  }
}, 30_000);

test("viewer sees no write tools in hosted skill and no intent_id note", async () => {
  const f = await setupWorker({
    roles: { user_viewer: "viewer" },
  });
  for (const path of ["/mcp", "/p/a/mcp"]) {
    const token = await f.token(path, "user_viewer");
    const read = (await (
      await f.send(path, token, "resources/read", { uri: SKILL_URI })
    ).json()) as { result: { contents: { text: string }[] } };
    const text = read.result.contents[0]!.text;
    expect(text).not.toContain("## Write tools");
    expect(text).not.toContain("intent_id");
    expect(text).not.toContain("issue_create");
    expect(text).toContain("issue_list");
  }
}, 30_000);

test("agent identity policy filters visible tools in skill and reference", async () => {
  const f = await setupWorker({});
  const path = "/p/a/mcp";
  const token = await f.token(path, "user_member", {
    agt: { id: "agt_1", tsk: "task_1" },
  });
  const read = (await (
    await f.send(path, token, "resources/read", { uri: SKILL_URI })
  ).json()) as { result: { contents: { text: string }[] } };
  const names = toolNamesInSkill(read.result.contents[0]!.text);
  for (const name of names) {
    expect(AGENT_MCP_TOOLS.has(name)).toBe(true);
  }

  const subset = new Set(["issue_list", "issue_show"]);
  const filteredRes = await mcpRpc(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      body: rpcBody("resources/read", { uri: SKILL_URI }),
    }),
    () => Promise.resolve(Response.json({ ok: true, result: {} })),
    { allows: (name) => subset.has(name), called: () => undefined },
    { tools: ALL_PINNED, visibleTools: ALL_PINNED },
  );
  const filtered = (await filteredRes.json()) as {
    result: { contents: { text: string }[] };
  };
  expect(toolNamesInSkill(filtered.result.contents[0]!.text)).toEqual([
    "issue_list",
    "issue_show",
  ]);
}, 30_000);

test("unknown cursor and unknown URI return -32602 with error.data.uri", async () => {
  const f = await setupWorker({});
  const path = "/p/a/mcp";
  const token = await f.token(path);
  for (const method of [
    "resources/list",
    "resources/templates/list",
    "skills/list",
  ]) {
    const res = (await (
      await f.send(path, token, method, { cursor: "bad" })
    ).json()) as { error: { code: number } };
    expect(res.error.code).toBe(-32602);
  }
  const missing = "skill://missing/SKILL.md";
  for (const method of ["resources/read", "skills/get"]) {
    const res = (await (
      await f.send(path, token, method, { uri: missing })
    ).json()) as { error: { code: number; data?: { uri?: string } } };
    expect(res.error.code).toBe(-32602);
    expect(res.error.data).toEqual({ uri: missing });
  }
  const refViaSkillsGet = (await (
    await f.send(path, token, "skills/get", { uri: REFERENCE_URI })
  ).json()) as { error: { code: number; data?: { uri?: string } } };
  expect(refViaSkillsGet.error.code).toBe(-32602);
  expect(refViaSkillsGet.error.data).toEqual({ uri: REFERENCE_URI });
}, 30_000);

test("pinned route with a registered custom block lists that tool in reference.md", async () => {
  const f = await setupWorker({
    blocks: [
      {
        id: "example.org/hello",
        version: "1.0.0",
        latest: true,
        operations: [
          {
            name: "hello.inspect",
            description: "Inspect hello.",
            inputSchema: { type: "object", properties: {} },
            readOnly: true,
          },
          {
            name: "hello.say",
            description: "Say hello.",
            inputSchema: {
              type: "object",
              properties: { name: { type: "string" } },
              required: ["name"],
            },
            readOnly: false,
          },
        ],
      },
    ],
  });
  const path = "/p/a/mcp";
  const token = await f.token(path);
  const toolsList = (await (
    await f.send(path, token, "tools/list")
  ).json()) as { result: { tools: { name: string }[] } };
  const customNames = toolsList.result.tools
    .map((tool) => tool.name)
    .filter((name) => name.includes("hello"));
  expect(customNames.length).toBe(2);

  const readRef = (await (
    await f.send(path, token, "resources/read", { uri: REFERENCE_URI })
  ).json()) as { result: { contents: { text: string }[] } };
  const refText = readRef.result.contents[0]!.text;
  const readSkill = (await (
    await f.send(path, token, "resources/read", { uri: SKILL_URI })
  ).json()) as { result: { contents: { text: string }[] } };
  const skillText = readSkill.result.contents[0]!.text;
  for (const name of customNames) {
    expect(refText).toContain(`## \`${name}\``);
    expect(skillText).toContain(`- \`${name}\`:`);
  }
  const writeCustom = customNames.find((name) => name.includes("say"))!;
  const noRetryLine = skillText
    .split("\n")
    .find((line) => line.startsWith("Do not retry blindly"))!;
  expect(noRetryLine).toContain(`\`${writeCustom}\``);
}, 30_000);

test("rendered skill restricts intent_id retry guidance to keyed write tools", () => {
  const full = hostedSkill(ALL_UNIFIED);
  const fullText = full.byUri.get(SKILL_URI)!.text;
  const retryLine = fullText
    .split("\n")
    .find((line) => line.includes("safe retries"))!;
  const noRetryLine = fullText
    .split("\n")
    .find((line) => line.startsWith("Do not retry blindly"))!;
  expect(retryLine).toContain("intent_id");
  expect(retryLine).not.toContain("submit_feedback");
  expect(noRetryLine).toContain("`submit_feedback`");
  expect(noRetryLine).not.toContain("`issue_create`");

  const feedbackOnly = hostedSkill([FEEDBACK_TOOL]);
  const feedbackText = feedbackOnly.byUri.get(SKILL_URI)!.text;
  expect(feedbackText).not.toContain("safe retries");
  expect(feedbackText).toContain("Do not retry blindly");
  expect(feedbackText).toContain("`submit_feedback`");
}, 30_000);
