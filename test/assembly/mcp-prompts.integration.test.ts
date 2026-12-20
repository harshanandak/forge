import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough, Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { blockCapture } from "../../src/assembly/capture.ts";
import { firstPartyBlocks } from "../../src/assembly/first-party.ts";
import {
  createAssembly,
  localContext,
  type Assembly,
} from "../../src/assembly/index.ts";
import { assemblyMcp } from "../../src/assembly/mcp.ts";

setDefaultTimeout(60_000);

const SKILL_SOURCE =
  '---\nname: review\ndescription: "Review changes."\n---\nReview body.\n';
const PROMPT_NAMES = ["orient", "review"];
const GUIDE_LINE = "Prompts: prompts/list, then prompts/get orient {issue}.";

type Reply = {
  readonly id: number;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
};

type Rpc = (method: string, params?: object) => Promise<Reply>;

function prepare(root: string): () => void {
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(
    join(root, ".forge", "config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        work: { source: { builtin: "forge/work" }, config: { idPrefix: "p" } },
      },
      templates: [
        {
          template: "acme/review@1.0.0",
          digest: `sha256:${"0".repeat(64)}`,
          source: "template/forge.template.json",
        },
      ],
    }),
  );
  const folder = join(root, "template", "skills", "review");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), SKILL_SOURCE);
  const source = fileURLToPath(firstPartyBlocks["forge/work"]!);
  const built = fileURLToPath(
    new URL("../../dist/src/blocks/work/", import.meta.url),
  );
  const open = blockCapture.open.bind(blockCapture);
  const capture = spyOn(blockCapture, "open").mockImplementation((path) =>
    open(path === source ? built : path),
  );
  return () => capture.mockRestore();
}

function boot(root: string): Promise<Assembly> {
  return createAssembly({
    root,
    deviceRoot: join(root, "device"),
    providers: { env: {} },
  });
}

async function createIssue(assembly: Assembly, title: string): Promise<string> {
  const answer = await assembly.catalog.invoke({
    schemaVersion: "forge.invocation/1",
    requestId: randomUUID(),
    op: "issue.create",
    input: { title },
    caller: "human",
    context: localContext(
      assembly,
      { kind: "human", id: "fixture" },
      "fixture",
    ),
  });
  if (!answer.ok) throw new Error(JSON.stringify(answer));
  return (answer.result as { id: string }).id;
}

async function withWire(
  assembly: Assembly,
  run: (rpc: Rpc, discovery: Reply) => Promise<void>,
): Promise<void> {
  const input = new PassThrough();
  const output = new PassThrough();
  const priorSession = process.env.FORGE_SESSION;
  process.env.FORGE_SESSION = "prompts-wire";
  const opened = await assemblyMcp(assembly)
    .open({
      serverName: "prompts-wire",
      serverVersion: "1.0.0",
      handlers: {
        listTools: () => [],
        callTool: () => Promise.resolve(undefined),
      },
      input: Readable.toWeb(input),
      output: Writable.toWeb(output),
    })
    .finally(() => {
      if (priorSession === undefined) delete process.env.FORGE_SESSION;
      else process.env.FORGE_SESSION = priorSession;
    });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const lines = createInterface({ input: output });
  const replies = lines[Symbol.asyncIterator]();
  let id = 0;
  const rpc: Rpc = async (method, params = {}) => {
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`,
    );
    const reply = await replies.next();
    if (reply.done) throw new Error(`MCP closed before answering ${method}`);
    return JSON.parse(reply.value) as Reply;
  };
  try {
    const discovery = await rpc("initialize", {
      protocolVersion: "2025-11-25",
      clientInfo: { name: "prompts-wire", version: "1.0.0" },
      capabilities: {},
    });
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    await run(rpc, discovery);
  } finally {
    lines.close();
    await opened.handle.close();
    input.end();
    output.end();
  }
}

test("MCP prompts list orient and the template skill, never generated noun skills, identically on every connection", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-prompts-wire-"));
  const restore = prepare(root);
  try {
    const running = await boot(root);
    try {
      const listed: Reply[] = [];
      for (let connection = 0; connection < 2; connection++) {
        await withWire(running, async (rpc, discovery) => {
          expect(discovery.result?.instructions).toContain(GUIDE_LINE);
          const first = await rpc("prompts/list");
          const again = await rpc("prompts/list");
          const prompts = first.result?.prompts as { name: string }[];
          expect(prompts.map((prompt) => prompt.name)).toEqual(PROMPT_NAMES);
          expect(again.result).toEqual(first.result);
          listed.push(first);
          const skills = (await rpc("skills/list")).result?.skills as {
            uri: string;
          }[];
          expect(skills.map((skill) => skill.uri)).toContain(
            "skill://issue/SKILL.md",
          );
          const review = await rpc("prompts/get", { name: "review" });
          const reviewMessages = review.result?.messages as {
            role: string;
            content: { type: string; text: string };
          }[];
          expect(reviewMessages).toHaveLength(1);
          expect(reviewMessages[0]).toMatchObject({
            role: "user",
            content: { type: "text" },
          });
          expect(reviewMessages[0]?.content.text).toContain("Review body.");
          expect(
            (await rpc("prompts/get", { name: "orient" })).error?.code,
          ).toBe(-32602);
          expect(
            (await rpc("prompts/get", { name: "issue" })).error?.code,
          ).toBe(-32602);
        });
      }
      expect(listed[1]?.result).toEqual(listed[0]?.result);
    } finally {
      await running.close();
    }
  } finally {
    restore();
    rmSync(root, { recursive: true, force: true });
  }
});

test("MCP orient prompt returns the issue pack, with the context doc as an embedded resource", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-prompts-orient-"));
  const restore = prepare(root);
  try {
    mkdirSync(join(root, "docs", "context"), { recursive: true });
    const seeded = await boot(root);
    const issue = await createIssue(seeded, "Prompt wiring");
    await seeded.close();
    writeFileSync(
      join(root, "docs", "context", "guide.md"),
      `---\nid: guide-a\nkind: doc\ntitle: Guide A\nstatus: active\nlinks: [${issue}]\nupdated: 2026-12-20\n---\nGuide body.\n`,
    );
    const running = await boot(root);
    try {
      await withWire(running, async (rpc) => {
        const orient = await rpc("prompts/get", {
          name: "orient",
          arguments: { issue },
        });
        const messages = orient.result?.messages as {
          content: { type: string; text?: string; resource?: unknown };
        }[];
        expect(messages).toHaveLength(2);
        expect(messages[0]?.content.type).toBe("text");
        expect(messages[0]?.content.text).toContain(`# ${issue}:`);
        expect(messages[1]?.content).toMatchObject({
          type: "resource",
          resource: {
            uri: `forge-context://orient/${issue}`,
            mimeType: "text/markdown",
          },
        });
        expect(
          (messages[1]?.content.resource as { text: string }).text,
        ).toContain("forge-context://doc/guide-a");
      });
    } finally {
      await running.close();
    }
  } finally {
    restore();
    rmSync(root, { recursive: true, force: true });
  }
});
