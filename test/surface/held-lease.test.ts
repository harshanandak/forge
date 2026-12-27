import { afterAll, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inlineWorkPrimitives } from "../../tools/bundle-work-primitives.ts";
import {
  createAssembly,
  localCall,
  localContext,
  type Assembly,
} from "../../src/assembly/index.ts";
import { runCli } from "../../src/surface/cli.ts";
import { localIdentityResolver } from "../../src/assembly/identity.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import type { SurfaceCatalog } from "../../src/surface/catalog.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { relay } from "../fixtures/owner-approval.ts";
import { dispatch } from "../../src/surface/dispatch.ts";

const repo = resolve(import.meta.dirname, "../..");
let assembly: Assembly;
const fixtures = new Map<string, { work: string; assembly: Assembly }>();

async function buildFixture(): Promise<{
  work: string;
  assembly: Assembly;
}> {
  const root = mkdtempSync(join(tmpdir(), "forge-held-"));
  const block = join(root, "blocks", "work");
  cpSync(join(repo, "src/blocks/work"), block, {
    recursive: true,
    filter: (path) => !path.endsWith(".cts"),
  });
  const source = readFileSync(join(repo, "src/blocks/work/entry.cts"), "utf8");
  writeFileSync(
    join(block, "entry.cjs"),
    await inlineWorkPrimitives(
      new Bun.Transpiler({ loader: "ts" }).transformSync(source),
      join(repo, "src/blocks/work/record-primitives.ts"),
    ),
  );
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge", "config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        work: { source: { path: "./blocks/work" }, bind: { state: "core" } },
      },
    }),
  );
  const built = await createAssembly({
    root,
    deviceRoot: join(root, "device"),
  });
  assembly = built;
  try {
    const digest = (await forge(["block", "check", "./blocks/work"])).result
      ?.digest as string;
    const approve = (op: string, input: Record<string, unknown>) =>
      relay(
        (op, input) =>
          dispatch(assembly.catalog, op, input, localCall(assembly)),
        op,
        input,
      );
    expect((await approve("block.admit", { digest })).ok).toBe(true);
    const granted = await approve("config.grant", {
      digest,
      effects: [
        "issue:write",
        "external:process",
        "external:network",
        "environment:read",
      ],
    });
    expect(granted.ok).toBe(true);
  } catch (error) {
    await built.close();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return { work: root, assembly: built };
}

async function useFixture(group: string): Promise<void> {
  const cached = fixtures.get(group);
  if (cached !== undefined) {
    assembly = cached.assembly;
    return;
  }
  const built = await buildFixture();
  fixtures.set(group, built);
  assembly = built.assembly;
}

afterAll(async () => {
  for (const built of fixtures.values()) {
    await built.assembly.close();
    rmSync(built.work, { recursive: true, force: true });
  }
}, 30_000);

type Envelope = {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message?: string; repair?: string };
};
async function forge(argv: readonly string[], session = "agent-one") {
  const previous = process.env.FORGE_SESSION;
  process.env.FORGE_SESSION = session;
  const options = localCall(assembly);
  if (previous === undefined) delete process.env.FORGE_SESSION;
  else process.env.FORGE_SESSION = previous;
  const response = await runCli(assembly.catalog, argv, options);
  return JSON.parse(response.stdout) as Envelope;
}

async function created(): Promise<string> {
  const issue = await forge([
    "issue",
    "create",
    "--input",
    JSON.stringify({ title: "Plain commands" }),
  ]);
  expect(issue.ok).toBe(true);
  return issue.result?.id as string;
}

test("claim, link and close are three plain commands in one session", async () => {
  await useFixture("main");
  const id = await created();
  const claimed = await forge(["issue", "claim", "--input", `{"id":"${id}"}`]);
  expect(claimed).toMatchObject({ ok: true, result: { id, generation: 1 } });
  const linked = await forge([
    "issue",
    "link",
    "--input",
    JSON.stringify({ id, relation: "pr", url: "https://example.com/pr/1" }),
  ]);
  expect(linked.ok).toBe(true);
  const withoutReceipt = "Lease fixture completed without delivery checks";
  const closed = await forge([
    "issue",
    "close",
    "--input",
    JSON.stringify({ id, withoutReceipt }),
  ]);
  expect(closed).toMatchObject({ ok: true, result: { id, status: "closed" } });
  const shown = await forge(["issue", "show", id]);
  expect(shown.result).toMatchObject({ id, status: "closed", withoutReceipt });
}, 30_000);

test("another session cannot link or close a claim it does not hold", async () => {
  await useFixture("main");
  const id = await created();
  expect((await forge(["issue", "claim", id])).ok).toBe(true);
  const link = JSON.stringify({ id, relation: "pr", url: "https://x.dev/1" });
  const withoutReceipt = "Lease fixture completed without delivery checks";
  const close = JSON.stringify({ id, withoutReceipt });
  for (const argv of [
    ["issue", "link", "--input", link],
    ["issue", "close", "--input", close],
  ]) {
    const refused = await forge(argv, "agent-two");
    expect(refused).toMatchObject({
      ok: false,
      error: { code: "LEASE_NOT_HELD" },
    });
  }
  const shown = await forge(["issue", "show", id]);
  expect(shown.result?.status).toBe("open");
  expect((await forge(["issue", "close", "--input", close])).ok).toBe(true);
  const closed = await forge(["issue", "show", id]);
  expect(closed.result).toMatchObject({ id, status: "closed", withoutReceipt });
}, 30_000);

test("a held command on an unclaimed item still names the missing lease", async () => {
  await useFixture("main");
  const id = await created();
  const lane = await forge([
    "lane",
    "close",
    id,
    "--no-pr",
    "--dropped",
    "unused",
  ]);
  expect(lane.error?.repair).toContain(`forge issue claim ${id}`);
  const refused = await forge(["issue", "close", id]);
  expect(refused).toMatchObject({
    ok: false,
    error: { code: "CONTEXT_MISSING" },
  });
  expect(refused.error?.message).toMatch(/expired or is not held/i);
  expect(refused.error?.repair).toContain(`issue claim ${id}`);
  expect(refused.error?.repair).not.toContain("leaseGeneration");
}, 30_000);

test("expired claim then close and renew guide the user to claim again without acting on the lease", async () => {
  await useFixture("main");
  const id = await created();
  const claimed = await forge([
    "issue",
    "claim",
    "--input",
    JSON.stringify({ id, ttlSeconds: 1 }),
  ]);
  expect(claimed.ok).toBe(true);
  await Bun.sleep(1_200);
  const withoutReceipt = "Lease fixture completed without delivery checks";
  for (const argv of [
    ["issue", "close", "--input", JSON.stringify({ id, withoutReceipt })],
    ["issue", "renew", id],
    ["lane", "close", id, "--no-pr", "--dropped", "unused"],
  ]) {
    const refused = await forge(argv);
    expect(refused).toMatchObject({
      ok: false,
      error: { code: "CONTEXT_MISSING" },
    });
    expect(refused.error?.message).toMatch(/expired or is not held/i);
    expect(refused.error?.repair).toContain(`issue claim ${id}`);
    expect(refused.error?.repair).not.toContain("leaseGeneration");
  }
  const shown = await forge(["issue", "show", id]);
  expect(shown.result?.status).toBe("open");
}, 30_000);

test("a missing lane lease never suggests a command that needs more than the id", async () => {
  await useFixture("main");
  const id = await created();
  const catalog: SurfaceCatalog = {
    list: () => assembly.catalog.list(),
    invoke: async (request) =>
      request.op === "lane.show"
        ? {
            schemaVersion: "forge.result/1",
            requestId: request.requestId,
            op: request.op,
            ok: true,
            status: "OK",
            result: { id },
            warnings: [],
          }
        : assembly.catalog.invoke(request),
  };
  const options = localCall(assembly);
  const refused = await dispatch(
    catalog,
    "lane.close",
    { id },
    {
      ...options,
      context: { ...options.context, session: { id: "agent-one" } },
      explicitContext: true,
    },
  );
  expect(refused).toMatchObject({
    ok: false,
    error: {
      code: "CONTEXT_MISSING",
      message: `The claim on ${id} expired or is not held.`,
      repair: `Run \`forge issue claim ${id}\` and try again.`,
    },
  });
}, 30_000);

for (const [label, change, repair] of [
  [
    "uses its CLI spelling",
    { cli: "issue.lease.take" },
    (id: string) => `Run \`forge issue lease take ${id}\` and try again.`,
  ],
  [
    "is not suggested without a positional id",
    { args: [] },
    () => "Take the lease again and try again.",
  ],
] as const)
  test(`the reclaim command ${label}`, async () => {
    await useFixture("main");
    const id = await created();
    const catalog: SurfaceCatalog = {
      list: () =>
        assembly.catalog
          .list()
          .map((entry) =>
            entry.op === "issue.claim"
              ? { ...entry, declaration: { ...entry.declaration, ...change } }
              : entry,
          ),
      invoke: (request) => assembly.catalog.invoke(request),
    };
    const options = localCall(assembly);
    const refused = await dispatch(
      catalog,
      "issue.release",
      { id },
      {
        ...options,
        context: { ...options.context, session: { id: "agent-one" } },
        explicitContext: true,
      },
    );
    expect(refused).toMatchObject({
      ok: false,
      error: { code: "CONTEXT_MISSING", repair: repair(id) },
    });
  }, 30_000);

test("an explicit wrong leaseGeneration keeps the existing lease error code", async () => {
  await useFixture("main");
  const id = await created();
  const claimed = await forge(["issue", "claim", id]);
  expect(claimed.ok).toBe(true);
  const previous = process.env.FORGE_SESSION;
  process.env.FORGE_SESSION = "agent-one";
  const options = localCall(assembly);
  if (previous === undefined) delete process.env.FORGE_SESSION;
  else process.env.FORGE_SESSION = previous;
  const refused = await dispatch(
    assembly.catalog,
    "issue.renew",
    { id },
    {
      ...options,
      context: {
        ...options.context,
        leaseGeneration: 99,
      },
    },
  );
  expect(refused).toMatchObject({
    ok: false,
    error: { code: "LEASE_STALE" },
  });
}, 30_000);

test("restricted MCP held writes find hidden lease reads without widening exposure or session authority", async () => {
  await useFixture("main");
  const id = await created();
  const mcp = (session: string) =>
    createMcpHandlers(
      assembly.catalog,
      { expose: ["issue.claim", "issue.link"] },
      {
        context: localContext(assembly, { kind: "agent", id: "mcp" }, session),
        resolveContext: localIdentityResolver(
          assembly.deviceRoot,
          { FORGE_SESSION: session },
          false,
        ),
      },
    );
  const holder = mcp("agent-one");
  expect(holder.listTools().map((tool) => tool.name)).not.toContain(
    "issue_show",
  );
  expect(await holder.callTool("issue_claim", { id })).toMatchObject({
    ok: true,
    result: { id, generation: 1 },
  });
  expect(
    await holder.callTool("catalog_call", { op: "issue.show", input: { id } }),
  ).toMatchObject({ ok: false, error: { code: "UNKNOWN_COMMAND" } });
  const input = { id, relation: "relates", url: "https://example.com/1" };
  expect(await holder.callTool("issue_link", input)).toMatchObject({
    ok: true,
  });
  const linked = { ...input, url: "https://example.com/2" };
  expect(
    await holder.callTool("catalog_call", { op: "issue.link", input: linked }),
  ).toMatchObject({ ok: true, result: { value: { url: linked.url } } });
  expect(
    await mcp("agent-two").callTool("catalog_call", {
      op: "issue.link",
      input: { ...input, url: "https://example.com/refused" },
    }),
  ).toMatchObject({ ok: false, error: { code: "LEASE_NOT_HELD" } });
  const stored = id.replace(/^.*-(\d+)$/, "work-$1");
  const links = await forge(["issue", "links", id]);
  expect(links).toMatchObject({
    ok: true,
    result: {
      records: [
        { value: { ...input, id: stored } },
        { value: { ...linked, id: stored } },
      ],
    },
  });
}, 30_000);

for (const [label, rejection] of [
  [
    "ForgeFailure",
    () =>
      new ForgeFailure({
        code: "INTERNAL",
        message: "hidden-show-diagnostic",
        retry: "never",
      }),
  ],
  ["Error", () => new Error("hidden-show-diagnostic")],
] as const)
  for (const thrown of [false, true])
    test(`a ${thrown ? "thrown" : "rejected"} hidden lease read (${label}) keeps the write's own result private`, async () => {
      await useFixture("main");
      const id = await created();
      const ops: string[] = [];
      const catalog: SurfaceCatalog = {
        list: () => assembly.catalog.list(),
        invoke: (request) => {
          ops.push(request.op);
          if (request.op !== "issue.show")
            return assembly.catalog.invoke(request);
          if (thrown) throw rejection();
          return Promise.reject(rejection());
        },
      };
      const handlers = createMcpHandlers(
        catalog,
        { expose: ["issue.claim", "issue.link"] },
        {
          context: localContext(assembly, { kind: "agent", id: "mcp" }, "one"),
          resolveContext: localIdentityResolver(
            assembly.deviceRoot,
            { FORGE_SESSION: "one" },
            false,
          ),
        },
      );
      expect(await handlers.callTool("issue_claim", { id })).toMatchObject({
        ok: true,
      });
      const result = await handlers.callTool("catalog_call", {
        op: "issue.link",
        input: { id, relation: "relates", url: "https://example.com/r" },
      });
      expect(result).toMatchObject({
        ok: false,
        error: { code: "CONTEXT_MISSING" },
      });
      expect(JSON.stringify(result)).not.toContain("hidden-show-diagnostic");
      // The write itself ran and produced that result.
      expect(ops.at(-1)).toBe("issue.link");
    }, 30_000);

test("a terminal claim refuses every unsourced non-TTY leased write and supports explicit script recovery", async () => {
  await useFixture("main");
  const id = await created();
  async function call(
    verb: string,
    input: object,
    tty: boolean,
    explicit = false,
  ) {
    const options = localCall(assembly);
    const response = await runCli(
      assembly.catalog,
      ["issue", verb, "--input", JSON.stringify(input)],
      {
        ...options,
        context: { ...options.context, session: { id: "local-cli" } },
        resolveContext: localIdentityResolver(
          assembly.deviceRoot,
          explicit ? { FORGE_SESSION: "local-cli" } : {},
          tty,
        ),
      },
    );
    return JSON.parse(response.stdout) as Envelope & {
      error?: { message: string };
    };
  }
  expect((await call("claim", { id }, true)).ok).toBe(true);
  const before = await forge(["issue", "show", id]);
  for (const [verb, input] of [
    ["claim", { id }],
    ["renew", { id }],
    ["close", { id, withoutReceipt: "Terminal recovery fixture" }],
    ["release", { id }],
    ["update", { id, title: "Should not change" }],
    ["link", { id, relation: "pr", url: "https://example.com/pr/2" }],
    ["dep", { id, target: "another-item", action: "add", expectRevision: 1 }],
  ] as const) {
    const refused = await call(verb, input, false);
    expect(refused, verb).toMatchObject({
      ok: false,
      error: { code: "CONTEXT_MISSING" },
    });
    expect(refused.error?.message, verb).toContain("FORGE_SESSION");
  }
  expect(await forge(["issue", "show", id])).toEqual(before);
  expect((await call("renew", { id }, false, true)).ok).toBe(true);
  expect((await call("release", { id }, false, true)).ok).toBe(true);
  expect((await call("claim", { id }, false, true)).ok).toBe(true);
  expect(
    (
      await call(
        "close",
        { id, withoutReceipt: "Terminal recovery fixture" },
        false,
        true,
      )
    ).ok,
  ).toBe(true);
}, 30_000);

test("the hidden lease lookup never runs a foreground-only show", async () => {
  const entry = (op: string, declaration: object) => ({
    op,
    declaredOp: op,
    blockId: "example.org/vault",
    admitted: true,
    docs: { title: op, summary: op },
    inputSchema: { type: "object", required: ["id"] },
    outputSchema: {},
    declaration: {
      context: "leased",
      leaseMode: "held",
      effects: [],
      callers: ["human"],
      args: ["id"],
      ...declaration,
    },
  });
  const invoked: string[] = [];
  const catalog = {
    list: () => [
      entry("vault.close", {}),
      entry("vault.claim", { leaseMode: "acquire" }),
      entry("vault.show", { context: "project", foregroundOnly: true }),
    ],
    invoke(request: { op: string }) {
      invoked.push(request.op);
      return Promise.resolve({ ok: true, op: request.op, warnings: [] });
    },
  } as unknown as SurfaceCatalog;
  await dispatch(
    catalog,
    "vault.close",
    { id: "one" },
    {
      caller: "human",
      foreground: true,
      context: { session: { id: "typed" } },
    },
  );
  expect(invoked).toEqual(["vault.close"]);
}, 30_000);
