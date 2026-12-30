import { directory } from "../../tools/workflows/help-fingerprints.ts";
import { evaluateStopFindings } from "../../src/assembly/agent-config/orientation.ts";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeQuietly } from "../spawn-budget.ts";

// One project with the three blocks the Speed job enables, run through the built package.
const found = Bun.which("node");
if (!found) throw new Error("Node runtime required");
const node: string = found;
const bin = resolve("dist/bin/forge.js");
const config = [
  "schemaVersion: forge.config/1",
  "blocks:",
  ...["work", "memory", "check"].flatMap((name) => [
    `  ${name}:`,
    "    source:",
    `      builtin: forge/${name}`,
  ]),
  "    config:",
  "      commands:",
  "        probe: node --version",
  "",
].join("\n");

const boardConfig = `${config}  board:\n    source:\n      builtin: forge/board\n`;

function project(document = config) {
  const root = mkdtempSync(join(tmpdir(), "forge-command-graph-"));
  mkdirSync(join(root, ".forge"));
  writeFileSync(join(root, ".forge/config.yaml"), document);
  writeFileSync(join(root, "gitconfig"), "");
  const inherited: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)),
  );
  const env = {
    ...inherited,
    FORGE_DEVICE_ROOT: join(root, "device"),
    FORGE_DEVICE_ID: "graph",
    FORGE_SESSION: "graph",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  };
  const run = (args: string[], preload: string[] = []) => {
    const result = spawnSync(node, [...preload, bin, ...args], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    return result;
  };
  const cli = (args: string[], preload?: string[]) => {
    const result = run(args, preload);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    return result.stdout;
  };
  return { root, env, cli, run };
}

const PROMPT_SKILL_SOURCE =
  '---\nname: review\ndescription: "Review changes."\n---\nReview body.\n';

function promptDocument(expose?: readonly string[]) {
  return JSON.stringify({
    schemaVersion: "forge.config/1",
    blocks: {
      work: {
        source: { builtin: "forge/work" },
        config: { idPrefix: "p" },
      },
    },
    ...(expose === undefined ? {} : { mcp: { expose } }),
    templates: [
      {
        template: "acme/review@1.0.0",
        digest: `sha256:${"0".repeat(64)}`,
        source: "template/forge.template.json",
      },
    ],
  });
}

function promptProject(expose?: readonly string[]) {
  const fixture = project(promptDocument(expose));
  const folder = join(fixture.root, "template", "skills", "review");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), PROMPT_SKILL_SOURCE);
  return fixture;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const wireBytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;

function compile(schema: object | undefined) {
  if (schema === undefined) throw new Error("Missing tool schema");
  return new AjvJsonSchemaValidator().getValidator(schema);
}

// Modules `issue show` never calls. Loading them is memory spent on nothing, so each
// is imported only by the operation that uses it.
const unrelated = [
  "/src/adapters/http/index.js",
  "/src/adapters/http/command-refusal.js",
  "/src/assembly/cloud-login.js",
  "/src/assembly/cloud-state-client.js",
  "/src/assembly/git-scope.js",
  "/src/assembly/saved-git-scope.js",
  "/src/assembly/cloud-lane-coordinator.js",
  "/src/blocks/work/bound-lane.js",
  "/src/blocks/work/bound-lane-state.js",
  "/src/blocks/work/entry.cjs",
  "/src/assembly/skills.js",
  "/src/surface/skills.js",
  "/src/assembly/mcp.js",
  "/src/surface/mcp.js",
  "/src/surface/hook.js",
  "/src/assembly/cloud-authority.js",
  "/src/assembly/cloud-binding.js",
  "/src/assembly/report-tracker.js",
  "/src/assembly/report-sharing.js",
  "/src/assembly/report-sharing-preview.js",
  "/src/assembly/report-sharing-migration.js",
  "/src/assembly/check-budget.js",
  "/src/assembly/check-result.js",
  "/src/assembly/merge-outcome.js",
  "/src/assembly/work-map.js",
  "/src/assembly/work-map-read.js",
  "@modelcontextprotocol/server",
  "/src/adapters/ws-server/",
  "/node_modules/ws/",
  "node:https",
];

test("issue show loads none of the modules it never calls", () => {
  const { root, cli } = project();
  try {
    const created = JSON.parse(
      cli(["issue", "create", "--input", '{"title":"graph"}']),
    ) as { result: { id: string } };
    const trace = join(root, "modules.json");
    const hook = `import { registerHooks } from 'node:module';
      import { writeFileSync } from 'node:fs';
      const loaded = [];
      registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context); } });
      process.once('exit', () => writeFileSync(${JSON.stringify(trace)}, JSON.stringify(loaded)));`;
    const shown = JSON.parse(
      cli(
        ["issue", "show", created.result.id],
        ["--import", `data:text/javascript,${encodeURIComponent(hook)}`],
      ),
    ) as { ok: boolean };
    expect(shown.ok).toBe(true);
    const loaded = JSON.parse(readFileSync(trace, "utf8")) as string[];
    expect(loaded.some((url) => url.includes("/src/assembly/index.js"))).toBe(
      true,
    );
    const stray = loaded.filter((url) =>
      unrelated.some((name) => url.includes(name)),
    );
    expect(stray, "modules loaded by issue show but never called").toEqual([]);
  } finally {
    removeQuietly(root);
  }
}, 60_000);

const coreNouns = ["issue", "check", "pr", "memory"];

test("root text help lists the four core nouns before Experimental", () => {
  const { root, cli } = project(boardConfig);
  try {
    const help = cli(["--help"]);
    const identity =
      "Local-first work ledger and deep memory layer for coding agents (claims, check receipts, merge gates, and a self-hostable Vercel Board-compatible backend).\n\n";
    expect(help).toStartWith(identity);
    const [commands = "", experimental] = help
      .split("\nFlags:")[0]!
      .split("\nExperimental:\n");
    const nouns = (section: string) =>
      [...section.matchAll(/^ {2}(\w[\w-]*) +\S/gm)].map((match) => match[1]);
    expect(nouns(commands)).toEqual(coreNouns);
    const experimentalNouns = nouns(experimental ?? "");
    for (const noun of ["board", "catalog", "lane"])
      expect(experimentalNouns).toContain(noun);
    const originalLayout = help
      .slice(identity.length)
      .replace(/(?<=\nCommands:\n)[\s\S]*?(?=\n\nRun forge)/, (rows) =>
        rows.replace("\n\nExperimental:\n", "\n").split("\n").sort().join("\n"),
      );
    expect(sha(originalLayout), "Full text help contract").toBe(
      "def6c13f371285894c6292f5bc4b7c18546c2df0ba4e2a1a029f27ce291e4b2f",
    );
  } finally {
    removeQuietly(root);
  }
}, 30_000);

function fingerprints(contracts: Record<string, string>) {
  const files = new Map<string, string>();
  const order: string[] = [];
  const shells: string[] = [];
  for (const [contract, raw] of Object.entries(contracts)) {
    type Items = { op?: string; name?: string }[];
    const doc = JSON.parse(raw) as {
      result?: { operations?: Items; tools: Items };
      tools: Items;
    };
    const end = raw.slice(raw.trimEnd().length);
    expect(JSON.stringify(doc) + end, contract).toBe(raw);
    const items = doc.result?.operations ?? doc.result?.tools ?? doc.tools;
    order.push("[" + contract + "]");
    for (const item of items.splice(0)) {
      const key = contract === "help" ? "op" : "name";
      const name = item[key]!;
      expect(name).toMatch(/^[a-z0-9_.-]+$/);
      order.push(name);
      const file = "tool-" + name.replaceAll(".", "_") + ".txt";
      item[key] = "";
      files.set(
        file,
        (files.get(file) ?? "") +
          contract +
          " " +
          sha(JSON.stringify(item)) +
          "\n",
      );
    }
    shells.push(JSON.stringify(doc) + end);
  }
  files.set(
    "order.txt",
    ["envelopes " + sha(JSON.stringify(shells)), ...order, ""].join("\n"),
  );
  return files;
}

function differences(files: Map<string, string>, path: string) {
  const recorded = new Set(readdirSync(path));
  const errors: string[] = [];
  for (const [name, content] of files) {
    const old = recorded.delete(name)
      ? readFileSync(join(path, name), "utf8")
      : "";
    if (old !== content) {
      const lines = content.split("\n");
      const previous = old.split("\n");
      const changed =
        name === "order.txt"
          ? "order/envelopes"
          : [
              ...lines.filter((line) => !previous.includes(line)),
              ...previous.filter((line) => !lines.includes(line)),
            ]
              .map((line) => line.split(" ")[0])
              .filter((label, index, labels) => labels.indexOf(label) === index)
              .join(", ");
      errors.push(`${name} changed ${changed} received:\n${content}`);
    }
  }
  for (const name of recorded)
    errors.push(name + " received: absent (remove file)");
  return errors;
}

test("help fingerprints", async () => {
  const { root, cli, env } = project(boardConfig);
  const contracts: Record<string, string> = {};
  try {
    const digest = /"sha256:[0-9a-f]{64}"/g;
    const help = cli(["--help", "--json"]);
    expect(help).toMatch(digest);
    contracts.help = help.replace(digest, '"sha256:block"');
    contracts.default = await mcpTools(root, env);
  } finally {
    removeQuietly(root);
  }
  for (const profile of ["legacy", "compact"])
    contracts[profile] = await inlined(profile);
  const files = fingerprints(contracts);
  if (process.env.FORGE_PRINT_FINGERPRINTS === "1")
    console.log(JSON.stringify(Object.fromEntries(files)));
  else {
    const errors = differences(files, directory);
    if (errors.length) throw new Error(errors.join("\n"));
  }
}, 90_000);

test("a byte changes only its tool and independent edits merge", () => {
  const { root, env } = project();
  const git = (...args: string[]) =>
    expect(spawnSync("git", args, { cwd: root, env }).status).toBe(0);
  const sample = (a: string, b: string) =>
    fingerprints({
      legacy: JSON.stringify({
        tools: [
          { name: "alpha", a },
          { name: "beta", b },
        ],
      }),
    });
  const commit = (files: Map<string, string>) => {
    for (const [name, value] of files) writeFileSync(join(root, name), value);
    git("add", "--", "*.txt");
    git("commit", "-m", "record");
  };
  try {
    const path = join(root, "records");
    mkdirSync(path);
    const base = sample("a", "b");
    for (const [name, value] of base) writeFileSync(join(path, name), value);
    const left = sample("A", "b");
    expect(differences(left, path)).toEqual([
      "tool-alpha.txt changed legacy received:\n" + left.get("tool-alpha.txt"),
    ]);
    const removed = new Map(base);
    removed.delete("tool-beta.txt");
    expect(differences(removed, path)).toEqual([
      "tool-beta.txt received: absent (remove file)",
    ]);
    const extra = new Map(base).set("tool-new.txt", "legacy 123\n");
    expect(differences(extra, path)).toEqual([
      "tool-new.txt changed legacy received:\nlegacy 123\n",
    ]);
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    commit(base);
    git("switch", "-c", "left");
    commit(left);
    git("switch", "main");
    commit(sample("a", "B"));
    git("merge", "--no-edit", "left");
    for (const [name, value] of sample("A", "B"))
      expect(readFileSync(join(root, name), "utf8")).toBe(value);
  } finally {
    removeQuietly(root);
  }
}, 30_000);

async function mcpTools(
  root: string,
  env: NodeJS.ProcessEnv,
  request: McpRequest = { method: "tools/list", params: {} },
): Promise<string> {
  const child = spawn(node, [bin, "--mcp"], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = new Promise<void>((done) => child.once("close", () => done()));
  const answer = new Promise<string>((done, fail) => {
    timer = setTimeout(
      () => fail(new Error(`MCP tools/list timed out: ${buffer}`)),
      20_000,
    );
    child.once("error", fail);
    // The server may exit before the requests are written.
    child.stdin.on("error", () => {});
    void exited.then(() =>
      fail(new Error(`MCP server exited before tools/list: ${buffer}`)),
    );
    child.stdout.on("data", (data: Buffer) => {
      buffer += data.toString();
      // The last piece may be half a line, so only whole lines count.
      const line = buffer
        .split("\n")
        .slice(0, -1)
        .find((text) => text.includes('"id":2'));
      if (line !== undefined) done(line);
    });
    for (const message of [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "graph", version: "1" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, ...request },
    ])
      child.stdin.write(`${JSON.stringify(message)}\n`);
  });
  try {
    return await answer;
  } finally {
    clearTimeout(timer);
    child.kill();
    // Windows keeps the project folder locked until the server has exited.
    if (child.pid !== undefined) await exited;
  }
}

type McpRequest = {
  readonly method: string;
  readonly params?: object;
};

type McpReply = {
  readonly id?: number;
  readonly result?: unknown;
  readonly error?: unknown;
};

function mcpReplies(
  root: string,
  env: NodeJS.ProcessEnv,
  requests: readonly McpRequest[],
): McpReply[] {
  const messages = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "graph", version: "1" },
      },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    ...requests.map((request, index) => ({
      jsonrpc: "2.0",
      id: index + 2,
      ...request,
    })),
  ];
  const result = spawnSync(node, [bin, "--mcp"], {
    cwd: root,
    env,
    input: `${messages.map((message) => JSON.stringify(message)).join("\n")}\n`,
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr + result.stdout).toBe(0);
  const replies = result.stdout
    .replace(/\r?\n$/, "")
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as McpReply);
  expect(replies.map(({ id }) => id ?? -1).sort((a, b) => a - b)).toEqual([
    1,
    ...requests.map((_, index) => index + 2),
  ]);
  return replies
    .filter(({ id }) => id !== 1)
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
}

test("lane evidence help explains and illustrates both transitions", () => {
  const { root, cli } = project();
  try {
    const text = cli(["lane", "evidence", "--help"]);
    expect(text).toContain("Reserve forbids reservation and result.");
    expect(text).toContain("Settle requires both and a result matching kind.");
    const help: unknown = JSON.parse(
      cli(["lane", "evidence", "--help", "--json"]),
    );
    expect(help).toMatchObject({
      ok: true,
      op: "catalog.list",
      result: {
        operations: [
          {
            op: "lane.evidence",
            docs: {
              examples: [
                {
                  input: {
                    transition: "settle",
                    reservation: 1,
                    kind: "gate",
                    result: "PASS",
                  },
                },
                { input: { transition: "reserve", kind: "gate" } },
              ],
            },
          },
        ],
      },
    });
  } finally {
    removeQuietly(root);
  }
}, 30_000);

test("the default command list fits in 12 KB and names every command", () => {
  const { root, cli } = project(boardConfig);
  try {
    const compact = cli(["catalog", "list"]);
    expect(Buffer.byteLength(compact)).toBeLessThan(12 * 1024);
    const ops = (json: string) =>
      (JSON.parse(json) as { result: { op: string }[] }).result.map(
        (entry) => entry.op,
      );
    expect(ops(compact)).toEqual(ops(cli(["catalog", "list", "--full"])));
  } finally {
    removeQuietly(root);
  }
}, 30_000);

const SHIPPED_MCP_PROMPT_NAMES = ["review"];
const SHIPPED_MCP_PROMPT_LIST_BUDGET_BYTES = 149;
const SHIPPED_MCP_PROMPT_BODY_BUDGET_BYTES = 543;
const SHIPPED_MCP_ORIENT_BODY_BUDGET_BYTES = 563;

function listedPromptNames(reply: McpReply): string[] {
  expect(reply.error).toBeUndefined();
  return (reply.result as { prompts: { name: string }[] }).prompts.map(
    (prompt) => prompt.name,
  );
}

test("the shipped MCP prompt list names its inventory and stays inside its recorded budget", () => {
  const { root, env } = promptProject();
  try {
    const listed = mcpReplies(root, env, [
      { method: "prompts/list", params: {} },
    ])[0]!;
    expect(listedPromptNames(listed)).toEqual(SHIPPED_MCP_PROMPT_NAMES);
    expect(wireBytes(listed.result)).toBeLessThanOrEqual(
      SHIPPED_MCP_PROMPT_LIST_BUDGET_BYTES,
    );
  } finally {
    removeQuietly(root);
  }
}, 30_000);

test("every shipped MCP prompt body stays inside its recorded budget", () => {
  const { root, env } = promptProject();
  try {
    const replies = mcpReplies(root, env, [
      { method: "prompts/list", params: {} },
      ...SHIPPED_MCP_PROMPT_NAMES.map((name) => ({
        method: "prompts/get",
        params: { name, arguments: {} },
      })),
    ]);
    expect(listedPromptNames(replies[0]!)).toEqual(SHIPPED_MCP_PROMPT_NAMES);
    const sizes = SHIPPED_MCP_PROMPT_NAMES.map((_, index) => {
      const got = replies[index + 1]!;
      expect(got.error).toBeUndefined();
      return wireBytes(got.result);
    });
    expect(Math.max(...sizes)).toBeLessThanOrEqual(
      SHIPPED_MCP_PROMPT_BODY_BUDGET_BYTES,
    );
  } finally {
    removeQuietly(root);
  }
}, 30_000);

test("the shipped orient prompt body stays inside its recorded budget", () => {
  const { root, env, cli } = promptProject(["issue.orient"]);
  try {
    const created = JSON.parse(
      cli(["issue", "create", "--input", '{"title":"Prompt budget"}']),
    ) as { result: { id: string } };
    const issue = created.result.id;
    const replies = mcpReplies(root, env, [
      { method: "prompts/list", params: {} },
      {
        method: "prompts/get",
        params: { name: "orient", arguments: { issue } },
      },
    ]);
    expect(listedPromptNames(replies[0]!)).toEqual(["orient", "review"]);
    const orient = replies[1]!;
    expect(orient.error).toBeUndefined();
    expect(JSON.stringify(orient.result)).toContain(`# ${issue}:`);
    expect(wireBytes(orient.result)).toBeLessThanOrEqual(
      SHIPPED_MCP_ORIENT_BODY_BUDGET_BYTES,
    );
  } finally {
    removeQuietly(root);
  }
}, 30_000);

function expandedSchema(schema: Record<string, unknown>) {
  const { $defs, ...root } = schema;
  const definitions = new Map(Object.entries($defs ?? {}));
  function expand(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(expand);
    if (!value || typeof value !== "object") return value;
    if ("$ref" in value && typeof value.$ref === "string") {
      const name = value.$ref.slice("#/$defs/".length);
      expect(definitions.has(name)).toBe(true);
      const target = expand(definitions.get(name));
      return Object.keys(value).length === 1
        ? target
        : { ...value, $ref: target };
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, expand(child)]),
    );
  }
  return expand(root);
}

async function inlined(profile: string) {
  const { root, env } = project(
    profile === "legacy" ? config : `${config}mcp:\n  profile: compact\n`,
  );
  try {
    const { result } = JSON.parse(await mcpTools(root, env)) as {
      result: { tools: Record<string, unknown>[] };
    };
    for (const tool of result.tools) {
      for (const key of ["inputSchema", "outputSchema"]) {
        const schema = tool[key];
        if (schema)
          tool[key] = expandedSchema(schema as Record<string, unknown>);
      }
    }
    return JSON.stringify(result);
  } finally {
    removeQuietly(root);
  }
}

const SHIPPED_MCP_TOOL_NAMES = [
  "block_add",
  "block_check",
  "block_new",
  "catalog_call",
  "catalog_describe",
  "catalog_list",
  "catalog_search",
  "decision_adopt",
  "decision_list",
  "decision_propose",
  "decision_show",
  "memory_accept",
  "memory_add",
  "memory_attach",
  "memory_blame",
  "memory_convert",
  "memory_diff",
  "memory_export",
  "memory_forget",
  "memory_list",
  "memory_move",
  "memory_projects",
  "memory_proposals",
  "memory_propose-forget",
  "memory_reject",
  "memory_restore",
  "memory_rules",
  "memory_scope",
  "memory_search",
  "memory_show",
  "memory_withdraw",
  "report_create",
  "skills_sync",
];
const SHIPPED_MCP_TOOL_LIST_BUDGET_BYTES = 143_970;

test("the shipped MCP tool list names its inventory and stays inside its recorded budget", async () => {
  const { root, env } = project();
  try {
    const { result } = JSON.parse(await mcpTools(root, env)) as {
      result: { tools: { name: string }[] };
    };
    expect(result.tools.map(({ name }) => name).sort()).toEqual(
      SHIPPED_MCP_TOOL_NAMES,
    );
    expect(
      new TextEncoder().encode(JSON.stringify(result)).length,
    ).toBeLessThanOrEqual(SHIPPED_MCP_TOOL_LIST_BUDGET_BYTES);
    const { result: enabled } = JSON.parse(
      await mcpTools(root, { ...env, FORGE_MCP_BATCH: "1" }),
    ) as { result: typeof result };
    expect(Buffer.byteLength(JSON.stringify(enabled))).toBeLessThanOrEqual(
      SHIPPED_MCP_TOOL_LIST_BUDGET_BYTES,
    );
    expect(enabled.tools.pop()?.name).toBe("catalog_batch");
    expect(enabled.tools).toEqual(
      result.tools.map((item) => {
        const { title: _title, ...rest } = item as {
          name: string;
          title: string;
        };
        return rest;
      }),
    );
  } finally {
    removeQuietly(root);
  }
}, 30_000);

test("MCP output schemas validate real success and failure envelopes", () => {
  const { root, env } = project();
  try {
    const replies = mcpReplies(root, env, [
      { method: "tools/list", params: {} },
      {
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "nothing" },
        },
      },
      {
        method: "tools/call",
        params: { name: "memory_search", arguments: {} },
      },
      {
        method: "tools/call",
        params: {
          name: "memory_forget",
          arguments: {
            id: "note-1",
            approval: { by: "owner", quote: "asking" },
          },
        },
      },
    ]);
    expect(replies[0]!.error).toBeUndefined();
    const tools = (
      replies[0]!.result as {
        tools: { name: string; outputSchema?: object }[];
      }
    ).tools;
    const envelopes = replies.slice(1).map((reply) => {
      expect(reply.error).toBeUndefined();
      return (reply.result as { structuredContent: unknown }).structuredContent;
    });
    const [success, plainFailure, approvalFailure] = envelopes;
    expect(success).toMatchObject({
      ok: true,
      op: "memory.search",
      status: "OK",
    });
    expect(plainFailure).toMatchObject({
      ok: false,
      op: "memory.search",
      status: "FAIL",
      error: { code: "INPUT_INVALID" },
    });
    expect(approvalFailure).toMatchObject({
      ok: false,
      op: "memory.forget",
      status: "FAIL",
      error: { code: "APPROVAL_REQUIRED" },
    });
    const request = (
      approvalFailure as {
        result?: {
          request?: { id?: unknown; ask?: unknown; binding?: unknown };
        };
      }
    ).result?.request;
    expect(typeof request?.id).toBe("string");
    expect(typeof request?.ask).toBe("string");
    expect(typeof request?.binding).toBe("string");
    for (const [name, envelope] of [
      ["memory_search", success],
      ["memory_search", plainFailure],
      ["memory_forget", approvalFailure],
    ] as const) {
      const tool = tools.find((entry) => entry.name === name);
      expect(tool).toBeDefined();
      expect(compile(tool?.outputSchema)(envelope), name).toMatchObject({
        valid: true,
      });
    }
  } finally {
    removeQuietly(root);
  }
}, 30_000);

test("the MCP tool listing keeps its default contract and respects explicit exposure", async () => {
  const { root, env } = project(boardConfig);
  try {
    const defaultListing = await mcpTools(root, env);
    const listed = (json: string) =>
      (JSON.parse(json) as { result: { tools: { name: string }[] } }).result
        .tools;
    const defaults = listed(defaultListing);
    const added = [
      "lane_dispatch",
      "report_preview",
      "report_share",
      "report_sharing",
    ];
    const expose = [
      ...defaults.map(({ name }) => name.replace("_", ".")),
      ...added.map((name) => name.replace("_", ".")),
    ];
    writeFileSync(
      join(root, ".forge/config.yaml"),
      `${boardConfig}mcp:\n  expose: ${JSON.stringify([...expose, "board.serve"])}\n`,
    );
    const explicit = listed(await mcpTools(root, env));
    expect({
      added: explicit
        .filter(({ name }) => added.includes(name))
        .map(({ name }) => name),
      rest: explicit.filter(({ name }) => !added.includes(name)),
    }).toEqual({ added, rest: defaults });
    for (const name of ["report_preview", "report_sharing"])
      expect(explicit.find((entry) => entry.name === name)).toMatchObject({
        annotations: { readOnlyHint: true },
      });
    expect(explicit.find(({ name }) => name === "report_share")).toMatchObject({
      annotations: { readOnlyHint: false, destructiveHint: true },
    });
  } finally {
    removeQuietly(root);
  }
}, 60_000);

test("MCP marks report configure destructive and report create non-destructive", async () => {
  const { root, env } = project();
  try {
    writeFileSync(
      join(root, ".forge/config.yaml"),
      `${config}  report:\n    source:\n      builtin: forge/report\nmcp:\n  expose: [report.create, report.configure]\n`,
    );
    const { result } = JSON.parse(await mcpTools(root, env)) as {
      result: { tools: { name: string; annotations?: unknown }[] };
    };
    expect(
      result.tools.find(({ name }) => name === "report_configure"),
    ).toMatchObject({
      annotations: { destructiveHint: true },
    });
    expect(
      result.tools.find(({ name }) => name === "report_create"),
    ).toMatchObject({
      annotations: { destructiveHint: false },
    });
  } finally {
    removeQuietly(root);
  }
}, 30_000);

test("explicit report configure help and description include the approval contract", () => {
  const { root, cli } = project();
  try {
    const contract = {
      op: "report.configure",
      inputSchema: {
        required: ["level"],
        properties: { approval: { required: ["request", "quote", "source"] } },
      },
    };
    const help = cli(["report", "configure", "--help", "--json"]);
    expect(JSON.parse(help) as unknown).toMatchObject({
      ok: true,
      result: { operations: [contract] },
    });
    const describe = cli(["catalog", "describe", "report.configure"]);
    expect(JSON.parse(describe) as unknown).toMatchObject({
      ok: true,
      result: contract,
    });
  } finally {
    removeQuietly(root);
  }
}, 30_000);

test.each([{}, { id: "work-7" }])(
  "unbound local lane.control reports unavailable for %j",
  (input) => {
    const { root, env } = project();
    try {
      const result = spawnSync(
        node,
        [bin, "lane", "control", "--input", JSON.stringify(input)],
        {
          cwd: root,
          env,
          encoding: "utf8",
          timeout: 20_000,
          windowsHide: true,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr + result.stdout).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        status: "FAIL",
        error: { code: "UNAVAILABLE" },
      });
    } finally {
      removeQuietly(root);
    }
  },
  30_000,
);

test("Board is opt-in and its enabled operation is foreground-only", () => {
  const { root, cli, run } = project();
  try {
    const missing = run(["board", "serve"]);
    expect(missing.status).not.toBe(0);
    expect(JSON.parse(missing.stdout)).toMatchObject({
      error: {
        code: "UNAVAILABLE",
        message:
          "Enable the forge/board block in .forge/config.yaml to use board serve.",
      },
    });
    const serveInHelp = /^ {2}board[ \t]+(?:[^,\n]+, )*serve(?:, [^,\n]+)*$/m;
    expect(cli(["--help"])).not.toMatch(serveInHelp);

    writeFileSync(join(root, ".forge/config.yaml"), boardConfig);
    expect(cli(["--help"])).toMatch(serveInHelp);
    expect(cli(["board", "--help"])).toMatch(/^ {2}board serve$/gm);
    const usage = cli(["board", "serve", "--help"]);
    expect(usage).toContain("--token-env");
    expect(usage).toContain("terminate TLS at the proxy");
    const help = JSON.parse(cli(["board", "serve", "--help", "--json"])) as {
      result: { operations: unknown[] };
    };
    expect(help.result.operations).toMatchObject([
      {
        op: "board.serve",
        declaration: { foregroundOnly: true, timeoutMs: 15_000 },
        inputSchema: { properties: { tokenEnv: { type: "string" } } },
      },
    ]);
    const nested = run([
      "catalog",
      "call",
      "--input",
      '{"op":"board.serve","input":{}}',
    ]);
    expect(nested.status).not.toBe(0);
    expect(JSON.parse(nested.stdout)).toMatchObject({
      error: {
        code: "UNAVAILABLE",
        message:
          "This operation requires a direct foreground Forge CLI invocation.",
      },
    });
  } finally {
    removeQuietly(root);
  }
}, 30_000);

test("forge why finds the issue that links a PR when the commit names none", () => {
  const { root, env, cli } = project();
  const device = mkdtempSync(join(tmpdir(), "forge-why-device-"));
  env.FORGE_DEVICE_ROOT = device;
  const git = (...args: string[]) =>
    expect(spawnSync("git", args, { cwd: root, env }).status).toBe(0);
  try {
    git("init", "--quiet");
    git("remote", "add", "origin", "git@github.com:acme/demo.git");
    const created = JSON.parse(
      cli(["issue", "create", "--title", "Linked"]),
    ) as { result: { id: string } };
    const { id } = created.result;
    cli(["issue", "claim", id]);
    for (const number of [3, 30])
      cli([
        "issue",
        "link",
        "--input",
        JSON.stringify({
          id,
          relation: "pr",
          url: `https://github.com/acme/demo/pull/${number}`,
        }),
      ]);
    git("config", "user.email", "why@example.test");
    git("config", "user.name", "Why Test");
    writeFileSync(join(root, "traced.txt"), "traced\n");
    git("add", "--", "traced.txt");
    git("commit", "--quiet", "-m", "feat: trace (#3)");
    expect(JSON.parse(cli(["why", "traced.txt:1"]))).toMatchObject({
      ok: true,
      result: { issues: { status: "found", items: [{ id }] } },
    });
  } finally {
    removeQuietly(root);
    removeQuietly(device);
  }
}, 60_000);

test("forge why traces a file when the checkout is reached through a link", () => {
  const { root, env } = project();
  const links = mkdtempSync(join(tmpdir(), "forge-why-link-"));
  const link = join(links, "checkout");
  env.FORGE_DEVICE_ROOT = join(links, "device");
  const git = (...args: string[]) =>
    expect(spawnSync("git", args, { cwd: root, env }).status).toBe(0);
  try {
    git("init", "--quiet");
    git("config", "user.email", "why@example.test");
    git("config", "user.name", "Why Test");
    writeFileSync(join(root, "traced.txt"), "traced\n");
    git("add", "--", "traced.txt");
    git("commit", "--quiet", "-m", "feat: trace (#3)");
    symlinkSync(root, link, "junction");
    const linked = join(link, "traced.txt");
    for (const [cwd, file] of [
      [link, "traced.txt"],
      [link, linked],
      [root, linked],
    ] as const) {
      const traced = spawnSync(node, [bin, "why", `${file}:1`], {
        cwd,
        env,
        encoding: "utf8",
      });
      expect(JSON.parse(traced.stdout)).toMatchObject({
        ok: true,
        result: {
          target: { file: "traced.txt", line: 1 },
          commit: { status: "found" },
        },
      });
    }
  } finally {
    removeQuietly(link);
    removeQuietly(links);
    removeQuietly(root);
  }
}, 60_000);

test("forge why reads decisions when the memory block renames its nouns", () => {
  const renamed = config.replace(
    "      builtin: forge/memory\n",
    "      builtin: forge/memory\n    rename:\n      memory: note\n      decision: ruling\n",
  );
  const { root, env, cli } = project(renamed);
  const device = mkdtempSync(join(tmpdir(), "forge-why-device-"));
  env.FORGE_DEVICE_ROOT = device;
  const git = (...args: string[]) =>
    expect(spawnSync("git", args, { cwd: root, env }).status).toBe(0);
  const idOf = (output: string) =>
    (JSON.parse(output) as { result: { id: string } }).result.id;
  try {
    const issue = idOf(cli(["issue", "create", "--title", "Trace"]));
    git("init", "--quiet");
    git("config", "user.email", "why@example.test");
    git("config", "user.name", "Why Test");
    writeFileSync(join(root, "traced.txt"), "traced\n");
    git("add", "--", "traced.txt");
    git("commit", "--quiet", "-m", `feat: trace ${issue} (#3)`);
    expect(JSON.parse(cli(["why", "traced.txt:1"]))).toMatchObject({
      ok: true,
      result: {
        issues: { status: "found", items: [{ id: issue }] },
        decisions: {
          status: "missing",
          reason: "no adopted decision names it",
        },
      },
    });
  } finally {
    removeQuietly(root);
    removeQuietly(device);
  }
}, 60_000);

test("unfinished scope moves suggest the configured memory noun", () => {
  const { root, env, cli } = project(
    config.replace(
      "forge/memory",
      "forge/memory\n    rename:\n      memory: notes",
    ),
  );
  const device = mkdtempSync(join(tmpdir(), "forge-move-device-"));
  env.FORGE_DEVICE_ROOT = device;
  try {
    expect(
      spawnSync("git", ["init", "--quiet"], { cwd: root, env }).status,
    ).toBe(0);
    for (const text of ["first", "second"])
      cli([
        "notes",
        "add",
        "--input",
        JSON.stringify({ text, scope: "alpha", level: "device" }),
      ]);
    expect(
      JSON.parse(
        cli([
          "notes",
          "move",
          "--input",
          '{"scope":"alpha","to":"project","limit":1}',
        ]),
      ),
    ).toMatchObject({
      ok: true,
      result: {
        complete: false,
        next: "forge notes move --scope alpha --to project --limit 1",
      },
    });
  } finally {
    removeQuietly(root);
    removeQuietly(device);
  }
}, 30_000);

test("issue list documents local and hosted cursor continuation", () => {
  const docs = readFileSync("src/blocks/work/docs.json", "utf8");
  expect(docs.match(/local and hosted: next as after/g)).toHaveLength(2);
}, 30_000);

test("renamed groups supply startup, moved note, guard and help commands", () => {
  const { root, env, cli } = project(
    config.replace(
      "forge/memory",
      "forge/memory\n    rename:\n      memory: notes\n      decision: ruling",
    ) +
      `  agent:
    source:
      builtin: forge/agent
    rename:
      agent: assistant
    config:
      adapters:
        - id: plain
          detect: [PLAIN]
          guard:
            kind: none
`,
  );
  const device = mkdtempSync(join(tmpdir(), "forge-hints-device-"));
  env.FORGE_DEVICE_ROOT = device;
  try {
    expect(
      spawnSync("git", ["init", "--quiet"], { cwd: root, env }).status,
    ).toBe(0);
    const {
      result: { id },
    } = JSON.parse(
      cli(["notes", "add", "--input", '{"text":"example","level":"project"}']),
    ) as { result: { id: string } };
    const rules = cli(["notes", "rules"]);
    cli([
      "notes",
      "move",
      "--input",
      JSON.stringify({ id, to: "device", expectRevision: 1 }),
    ]);
    const shown = cli(["notes", "show", id]);
    const guard = cli(["assistant", "guard", "plain"]);
    expect(cli(["notes", "show", "--help"])).toContain(
      "forge notes search --input -",
    );
    const help = cli(["--help"]);
    const {
      result: { operations },
    } = JSON.parse(cli(["--help", "--json"])) as {
      result: {
        operations: NonNullable<Parameters<typeof evaluateStopFindings>[2]>;
      };
    };
    expect(
      evaluateStopFindings(
        [{ id: "D", revision: 1, pendingDocTargets: ["a"] }],
        undefined,
        operations,
      )[0],
    ).toContain("forge ruling doc-sync D");
    expect(rules).toContain("forge notes search");
    expect(rules).toContain("forge notes show");
    expect(shown).toContain("Run forge notes show");
    expect(guard).toContain("forge assistant guard");
    expect(guard).toContain("forge notes rules");
    expect(help).toContain("forge notes search --input -");
  } finally {
    removeQuietly(root);
    removeQuietly(device);
  }
}, 30_000);

test("the shipped MCP tool list opt-in runs ordinary calls and stops at invalid input", async () => {
  const { root, env } = project();
  try {
    const good = {
      name: "catalog_describe",
      arguments: { op: "catalog.list" },
    };
    const bad = { name: "catalog_describe", arguments: { op: 42 } };
    const batch = {
      method: "tools/call",
      params: {
        name: "catalog_batch",
        arguments: { calls: [good, bad, good] },
      },
    } as const;
    const off = JSON.parse(await mcpTools(root, env, batch)) as McpReply;
    expect(off.error).toBeDefined();
    const on = JSON.parse(
      await mcpTools(root, { ...env, FORGE_MCP_BATCH: "1" }, batch),
    ) as McpReply;
    expect(on.result).toMatchObject({
      isError: true,
      structuredContent: {
        result: {
          results: [{ ok: true }, { ok: false }, { status: "not_run" }],
        },
      },
    });
  } finally {
    removeQuietly(root);
  }
}, 45000);
