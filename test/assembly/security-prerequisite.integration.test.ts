import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough, Readable, Writable } from "node:stream";
import { createMcpTransport } from "../../src/adapters/mcp-transport/index.ts";
import {
  ApprovalRequired,
  ownerApproval,
} from "../../src/assembly/approval.ts";
import { LocalState } from "../../src/assembly/state.ts";
import reportManifest from "../../src/blocks/report/forge.block.json" with { type: "json" };
import type { McpHandlers } from "../../src/ports/mcp-transport.ts";
import { record } from "../../src/surface/dispatch.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { approvalReply } from "../fixtures/owner-approval.mjs";
import { reportFixture, stageFeedback } from "../blocks/report/fixtures.ts";
import { ok, stageProbe } from "../blocks/report/probes.ts";

setDefaultTimeout(30_000);

test("credential-bearing approval references leave rows and events unchanged", async () => {
  using f = reportFixture();
  const trust = new LocalState(join(f.root, "trust.sqlite"));
  const namespace = "forge/core-approvals";
  const marker = "planted-source-userinfo";
  const link = "t3-thread://device/approval";
  try {
    const owner = (await trust.open(true))!;
    const options = {
      state: owner.client(namespace, { kind: "human", id: "owner" }),
      deviceRoot: f.device,
      projectRoot: f.root,
      op: "block.admit",
      input: { digest: "fixture" },
      ask: "Admit the fixture block?",
      relay: { harness: "fixture", id: "test", pid: 1 },
    };
    expect(() => ownerApproval(options)).toThrow(ApprovalRequired);
    const pending = owner.list(namespace);
    const events = owner.events(namespace);
    expect(pending).toHaveLength(1);
    const retry = (reference: string, extra: object = {}) =>
      ownerApproval({
        ...options,
        input: {
          ...options.input,
          approval: {
            request: pending[0]!.key,
            quote: "yes",
            source: {
              harness: "fixture",
              thread: "test",
              link: reference,
              ...extra,
            },
          },
        },
      });
    for (const reference of [
      `https://owner:${marker}@example.test/path`,
      `https:owner:${marker}@example.test/path`,
      "https:own%65r:planted%2Dsource%2Duserinfo@example.test/path",
      `HTTPS:owner:${marker}@example.test/path`,
      `blob:https://owner:${marker}@example.test/path`,
    ]) {
      expect(() => retry(reference)).toThrow("contain no URL user information");
      expect(owner.list(namespace)).toEqual(pending);
      expect(owner.events(namespace)).toEqual(events);
    }
    expect(() =>
      retry(link, {
        metadata: [{ url: `https://owner:${marker}@example.test` }],
      }),
    ).toThrow(ApprovalRequired);
    expect(owner.list(namespace)).toEqual(pending);
    expect(owner.events(namespace)).toEqual(events);
    retry(link);
    for (const audit of [owner.list(namespace), owner.events(namespace)]) {
      expect(JSON.stringify(audit)).toContain(link);
      expect(JSON.stringify(audit)).not.toContain(marker);
    }
  } finally {
    await trust.close();
  }
});

test("block.add refuses an already configured source if every matching instance is disabled", async () => {
  using f = reportFixture();
  stageFeedback(f.root, false, "sample");
  for (const [name, path] of [
    ["parked", "./sample"],
    ["parked", "sample"],
    ["sample", "sample"],
    ["sample", "./other"],
  ] as const) {
    f.configure({ [name]: { source: { path }, enabled: false } });
    const before = readFileSync(f.config);
    await f.withAssembly(async ({ call }) => {
      expect(await call("block.add", { path: "./sample" })).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          repair:
            "Enable an existing instance with config.apply before attaching this source.",
        },
      });
    });
    expect(readFileSync(f.config)).toEqual(before);
  }
});

test("block.add refuses colliding aliases and returns usable admission for an available match", async () => {
  using f = reportFixture();
  stageFeedback(f.root, false, "sample");
  stageFeedback(f.root, false, "other");
  const parked = { source: { path: "sample" }, rename: { sample: "shared" } };
  f.configure({
    parked,
    competing: { source: { path: "./other" }, rename: { other: "shared" } },
  });
  const before = readFileSync(f.config);
  await f.withAssembly(async ({ call }) => {
    const reply = await call("block.add", { path: "./sample" });
    if (reply.ok) throw new Error("Unavailable alias was reused");
    expect(reply.error.code).toBe("INPUT_INVALID");
    expect(reply.error.message).toContain("collide between blocks");
    expect(reply.error.repair).toContain("parked");
  });
  expect(readFileSync(f.config)).toEqual(before);
  f.configure({ parked });
  const enabled = readFileSync(f.config);
  await f.withAssembly(async ({ call }) => {
    const result = ok(await call("block.add", { path: "./sample" }));
    expect(result.admitted).toBe(false);
    expect(String(result.next)).toContain(String(result.digest));
    expect(ok(await call("block.admit", { digest: result.digest }))).toEqual({
      digest: result.digest,
      admitted: true,
    });
  });
  expect(readFileSync(f.config)).toEqual(enabled);
});

test("block.add refuses a path copy at an occupied built-in instance name", async () => {
  using f = reportFixture();
  stageProbe(f.root, "probe", "local copy");
  f.configure({
    report: {
      source: { builtin: "forge/report" },
      rename: { report: "feedback" },
    },
    "acme-report": { source: { builtin: "forge/work" }, enabled: false },
  });
  const before = readFileSync(f.config);
  await f.withAssembly(async ({ call }) => {
    const reply = await call("block.add", { path: "./probe" });
    expect({ reply, config: readFileSync(f.config) }).toMatchObject({
      reply: { ok: false, error: { code: "NOUN_COLLISION" } },
      config: before,
    });
  });
});

for (const [platform, title, expected] of [
  ["win32", "reuses the same Windows path", "example.org/sample"],
  ["linux", "keeps distinct case-sensitive paths separate", "example.org/echo"],
] as const)
  test.skipIf(process.platform !== platform)(
    `CONTROL: block.add ${title}`,
    async () => {
      using f = reportFixture();
      renameSync(stageFeedback(f.root, false, "sample"), join(f.root, "Echo"));
      if (platform === "linux") stageFeedback(f.root, false, "echo");
      f.configure({ parked: { source: { path: "./Echo" } } });
      const before = readFileSync(f.config, "utf8");
      await f.withAssembly(async ({ call }) => {
        expect(ok(await call("block.add", { path: "./echo" })).blockId).toBe(
          expected,
        );
      });
      const after = readFileSync(f.config, "utf8");
      if (platform === "win32") expect(after).toBe(before);
      else expect(after).toContain("./echo");
    },
  );

test("CLI block.add validates reuse from one config snapshot", async () => {
  using f = reportFixture();
  stageFeedback(f.root, false, "sample");
  const parked = { source: { path: "./sample" } };
  const replacement = f.config + ".replacement";
  f.configure({ parked });
  const replacementBytes = JSON.stringify({
    schemaVersion: "forge.config/1",
    blocks: { parked: { ...parked, enabled: false } },
  });
  writeFileSync(replacement, replacementBytes);

  const adapter = (await import(
    new URL("../../dist/src/adapters/fs/index.js", import.meta.url).href
  )) as typeof import("../../src/adapters/fs/index.ts");
  const nodeConfigFiles = adapter.nodeConfigFiles;
  await f.withAssembly(async ({ cli }) => {
    let replaced = false;
    const spy = spyOn(adapter, "nodeConfigFiles").mockImplementation(
      (root, options) => {
        const files = nodeConfigFiles(root, options);
        let reads = 0;
        return {
          ...files,
          read(path, maxBytes) {
            const bytes = files.read(path, maxBytes);
            if (
              !replaced &&
              root === f.root &&
              path === ".forge/config.yaml" &&
              ++reads === 2
            ) {
              renameSync(replacement, f.config);
              replaced = true;
            }
            return bytes;
          },
        };
      },
    );
    try {
      const { envelope } = await cli(["block", "add", "./sample"]);
      expect(replaced).toBe(true);
      expect(readFileSync(f.config, "utf8")).toBe(replacementBytes);
      expect(ok(envelope).blockId).toBe("example.org/sample");
    } finally {
      spy.mockRestore();
    }
  });
});

async function mcpSession(handlers: McpHandlers) {
  const input = new PassThrough();
  const output = new PassThrough();
  const opened = await createMcpTransport().open({
    handlers,
    serverName: "privacy",
    serverVersion: "0.0.0",
    input: Readable.toWeb(input),
    output: Writable.toWeb(output),
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const lines = createInterface({ input: output });
  const replies = lines[Symbol.asyncIterator]();
  let id = 0;
  const rpc = async (method: string, params: object) => {
    input.write(
      JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n",
    );
    const response = await replies.next();
    if (response.done) throw new Error("MCP closed before replying");
    const envelope = record(JSON.parse(String(response.value)));
    expect(envelope?.id).toBe(id);
    return envelope;
  };
  const close = async () => {
    lines.close();
    await opened.handle.close();
  };
  try {
    const hello = await rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "privacy", version: "0.0.0" },
    });
    expect(hello?.error).toBeUndefined();
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    return {
      call: (op: string, args: object) =>
        rpc("tools/call", {
          name: op.replace(".", "_"),
          arguments: args,
        }),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

test("assembly redacts approval diagnostics at the CLI and writable MCP boundaries", async () => {
  using f = reportFixture();
  const marker = "planted-private-approval";
  const configure = Object.hasOwn(
    reportManifest.operations,
    "report.configure",
  );
  writeFileSync(
    f.config,
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        memory: { source: { builtin: "forge/memory" } },
        report: { source: { builtin: "forge/report" } },
      },
      mcp: { expose: ["memory.reject", "report.configure"] },
    }),
  );
  await f.withAssembly(async ({ assembly, cli, options }) => {
    const mcp = await mcpSession(
      createMcpHandlers(assembly.mcpCatalog, assembly.exposure, options),
    );
    const run = (op: string, args: object) =>
      cli([...op.split("."), "--input", JSON.stringify(args)]);
    try {
      const core = await run("block.admit", {
        digest: { marker },
        approval: {},
      });
      expect(core.envelope).toMatchObject({
        ok: false,
        error: {
          code: "INPUT_INVALID",
          observed: {
            problems: [
              { keyword: "type", pointer: "/digest", received: "[redacted]" },
            ],
          },
        },
      });
      expect(core.stdout).not.toContain(marker);
      stageFeedback(f.root, false, "sample");
      const added = await run("block.add", { path: "./sample" });
      const { digest } = ok(added.envelope);
      const pending = approvalReply(
        (await run("block.admit", { digest })).envelope,
      );
      const text = "Keep a pending rule for the approval privacy fixture.";
      const { id } = ok(
        (await run("memory.add", { text, level: "device", tags: ["rule"] }))
          .envelope,
      );
      const { note } = ok((await run("memory.show", { id })).envelope);
      expect(note).toMatchObject({ status: "proposed" });
      const reject = {
        items: [{ id, revision: record(note)?.revision, text }],
      };
      const memoryPending = approvalReply(
        (
          await run("memory.reject", {
            ...reject,
            approval: { by: "owner", quote: "Reject this pending rule." },
          })
        ).envelope,
      );
      const trust = new LocalState(join(f.device, "trust.sqlite"));
      try {
        const audit = (await trust.open(false))!;
        const namespace = "forge/core-approvals";
        const rows = audit.list(namespace);
        const events = audit.events(namespace);
        for (const extra of [
          { metadata: [{ url: `https://owner:${marker}@example.test` }] },
          { link: `blob:https://owner:${marker}@example.test/id` },
        ]) {
          const approval = {
            ...pending,
            source: { ...pending.source, ...extra },
          };
          const cliReply = await run("block.admit", { digest, approval });
          expect(cliReply.envelope).toMatchObject({
            ok: false,
            error: { code: "APPROVAL_REQUIRED" },
          });
          const wire = record(
            (
              await mcp.call("memory.reject", {
                ...reject,
                approval: {
                  ...memoryPending,
                  source: { ...memoryPending.source, ...extra },
                },
              })
            )?.result,
          );
          expect(wire).toMatchObject({
            isError: true,
            structuredContent: {
              error: {
                code:
                  "metadata" in extra ? "INPUT_INVALID" : "APPROVAL_REQUIRED",
              },
            },
            content: [{ type: "text" }],
          });
          expect(cliReply.stdout).not.toContain(marker);
          expect(JSON.stringify(wire)).not.toContain(marker);
          expect(audit.list(namespace)).toEqual(rows);
          expect(audit.events(namespace)).toEqual(events);
        }
        expect(
          ok(
            (
              await run("block.admit", {
                digest,
                approval: {
                  ...pending,
                  source: {
                    ...pending.source,
                    link: "blob:https://example.test/id",
                  },
                },
              })
            ).envelope,
          ),
        ).toEqual({ digest, admitted: true });
      } finally {
        await trust.close();
      }
      const request = "unused";
      const base = { harness: "fixture", thread: "owner" };
      for (const [op, input] of [
        ["memory.reject", reject],
        ["report.configure", { level: "debug" }],
      ] as const) {
        if (op === "report.configure" && !configure) {
          expect((await run(op, input)).envelope).toMatchObject({
            ok: false,
            error: { code: "UNKNOWN_COMMAND" },
          });
          expect(await mcp.call(op, input)).toMatchObject({
            error: { code: -32602 },
          });
          continue;
        }
        for (const [keyword, field, extra] of [
          ["type", "/approval/source/link", { link: { marker } }],
          ["maxLength", "/approval/source/link", { link: marker.repeat(100) }],
          [
            "additionalProperties",
            "/approval/source",
            { [marker]: { marker } },
          ],
        ] as const) {
          const args = {
            ...input,
            approval: { request, quote: "yes", source: { ...base, ...extra } },
          };
          const cliReply = await run(op, args);
          const wire = record((await mcp.call(op, args))?.result);
          expect(wire).toMatchObject({
            isError: true,
            content: [{ type: "text" }],
          });
          const content = wire?.content as readonly { text: string }[];
          expect(JSON.parse(content[0]!.text) as unknown).toEqual(
            wire?.structuredContent,
          );
          for (const result of [cliReply.envelope, wire?.structuredContent]) {
            expect(result).toMatchObject({
              ok: false,
              error: { code: "INPUT_INVALID" },
            });
            const problems = record(
              record(record(result)?.error)?.observed,
            )?.problems;
            expect(
              Array.isArray(problems) &&
                problems.some((p: unknown) => {
                  const problem = record(p);
                  return (
                    problem?.keyword === keyword &&
                    problem.pointer === field &&
                    problem.received === "[redacted]" &&
                    (keyword !== "maxLength" ||
                      String(problem.expected).includes("2000"))
                  );
                }),
            ).toBe(true);
          }
          expect(cliReply.stdout).not.toContain(marker);
          expect(JSON.stringify(wire)).not.toContain(marker);
        }
      }
      expect(
        await mcp.call("memory.reject", {
          ...reject,
          approval: {
            ...memoryPending,
            source: {
              ...memoryPending.source,
              link: "t3-thread://device/approval",
            },
          },
        }),
      ).toMatchObject({
        result: {
          isError: false,
          structuredContent: {
            ok: true,
            result: { results: [{ id, status: "rejected" }] },
          },
        },
      });
    } finally {
      await mcp.close();
    }
  });
});
