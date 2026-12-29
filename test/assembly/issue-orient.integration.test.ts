import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAssembly,
  localCall,
  localContext,
  type Assembly,
} from "../../src/assembly/index.ts";
import { localIdentityResolver } from "../../src/assembly/identity.ts";
import { createProjectContextResources } from "../../src/assembly/context-resources.ts";
import { runCli } from "../../src/surface/cli.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { createProcessPort } from "../../src/adapters/process/index.ts";
import { serveShipped } from "../support/shipped-blocks.ts";
import { stageWork } from "../support/stage-work.ts";

let assembly: Assembly;
let root: string;
let device: string;
let release: (() => void) | undefined;

type Envelope = {
  ok: boolean;
  result?: {
    id?: string;
    digest?: string;
    pack?: string;
    inconsistent?: true;
    lease?: { expiresAt?: string };
    status?: string;
  };
  error?: { code?: string };
};

function docText(id: string, kind: string, links: string, extra = ""): string {
  return `---\nid: ${id}\nkind: ${kind}\ntitle: ${id} title\nstatus: active\n${extra}links: [${links}]\nupdated: 2026-12-11\n---\nBody of ${id}.\n`;
}

async function forge(
  argv: readonly string[],
  session = "orient-one",
): Promise<Envelope> {
  const previous = process.env.FORGE_SESSION;
  process.env.FORGE_SESSION = session;
  const options = localCall(assembly);
  if (previous === undefined) delete process.env.FORGE_SESSION;
  else process.env.FORGE_SESSION = previous;
  const response = await runCli(assembly.catalog, argv, options);
  return JSON.parse(response.stdout) as Envelope;
}

async function created(input: object): Promise<string> {
  const issue = await forge([
    "issue",
    "create",
    "--input",
    JSON.stringify(input),
  ]);
  expect(issue.ok).toBe(true);
  return issue.result?.id as string;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "forge-issue-orient-"));
  device = mkdtempSync(join(tmpdir(), "forge-issue-orient-device-"));
  release = serveShipped({
    "forge/work": await stageWork(join(root, "builtins", "work")),
  });
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(
    join(root, ".forge", "config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        work: {
          source: { builtin: "forge/work" },
          bind: { state: "core" },
        },
        alpha: {
          source: { builtin: "forge/work" },
          bind: { state: "core" },
          rename: {
            issue: "alpha",
            lane: "road",
            attempt: "try",
          },
          config: { idPrefix: "alpha" },
        },
        beta: {
          source: { builtin: "forge/work" },
          bind: { state: "core" },
          rename: {
            issue: "beta",
            lane: "path",
            attempt: "shot",
          },
          config: { idPrefix: "beta" },
        },
      },
      mcp: { expose: ["issue.orient"] },
    }),
  );
  assembly = await createAssembly({
    root,
    deviceRoot: device,
  });
}, 60_000);

afterAll(async () => {
  await assembly.close();
  release?.();
  rmSync(root, { recursive: true, force: true });
  rmSync(device, { recursive: true, force: true });
}, 30_000);

test("issue orient returns title, status, kind, labels, dependsOn, links, claim and linked docs", async () => {
  const depId = await created({ title: "Dependency" });
  const id = await created({
    title: "Orient me",
    kind: "task",
    labels: ["p1", "area:work"],
    dependsOn: [depId],
  });
  expect(
    (
      await forge([
        "issue",
        "claim",
        "--input",
        JSON.stringify({ id, reason: "Orient while its dependency is open" }),
      ])
    ).ok,
  ).toBe(true);
  const linked = await forge([
    "issue",
    "link",
    "--input",
    JSON.stringify({
      id,
      relation: "relates",
      url: "https://example.test/1",
    }),
  ]);
  expect(linked.ok).toBe(true);
  const shown = await forge(["issue", "show", id]);
  const expiresAt = shown.result?.lease?.expiresAt;
  expect(expiresAt).toBeDefined();
  mkdirSync(join(root, "docs", "context"), { recursive: true });
  writeFileSync(
    join(root, "docs", "context", "guide.md"),
    docText("guide-a", "doc", id),
  );
  writeFileSync(
    join(root, "docs", "context", "closed.md"),
    docText("closed-a", "decision", id, "classification: secret-denied\n"),
  );
  const orient = await forge(["issue", "orient", id]);
  expect(orient.ok).toBe(true);
  expect(orient.result?.id).toBe(id);
  const pack = orient.result?.pack as string;
  expect(pack).toContain(`# ${id}: Orient me`);
  expect(pack).toContain("- Status: open");
  expect(pack).toContain("- Kind: task");
  expect(pack).toContain("- Labels: p1, area:work");
  expect(pack).toContain(`- Depends on: ${depId}`);
  expect(pack).toContain("- Links:\n  - relates: https://example.test/1");
  expect(pack).toContain(`expires ${expiresAt}`);
  const resource = await createProjectContextResources(root).read(
    `forge-context://orient/${id}`,
  );
  expect(resource).toBeDefined();
  expect(pack).toContain(resource as string);
  expect(pack).not.toContain("closed-a");
  expect(pack).not.toContain("secret-denied");
}, 60_000);

test("issue orient omits the docs section and the claim line when none apply", async () => {
  const id = await created({ title: "Bare orient" });
  const orient = await forge(["issue", "orient", id]);
  expect(orient.ok).toBe(true);
  const pack = orient.result?.pack as string;
  expect(pack).toContain(`# ${id}: Bare orient`);
  expect(pack).toContain("- Status: open");
  expect(pack).not.toContain("Claim:");
  expect(pack).not.toContain("Orient packet for");
  expect(pack).not.toContain("No linked context docs");
  expect(pack).not.toContain("## Recheck");
}, 60_000);

test("issue orient refuses an unknown issue with NOT_FOUND", async () => {
  const id = await created({ title: "Prefix source" });
  const prefix = id.slice(0, id.lastIndexOf("-") + 1);
  const refused = await forge(["issue", "orient", `${prefix}9999`]);
  expect(refused.ok).toBe(false);
  expect(refused.error?.code).toBe("NOT_FOUND");
}, 60_000);

test("issue orient refuses a malformed id with INPUT_INVALID", async () => {
  const refused = await forge([
    "issue",
    "orient",
    "--input",
    JSON.stringify({ id: 123 }),
  ]);
  expect(refused.ok).toBe(false);
  expect(refused.error?.code).toBe("INPUT_INVALID");
}, 60_000);

test("local issue orient refuses since instead of returning a misleading full packet", async () => {
  const id = await created({ title: "Local packet" });
  const reply = await forge([
    "issue",
    "orient",
    "--input",
    JSON.stringify({ id, since: {} }),
  ]);
  expect(reply.error?.code).toBe("UNSUPPORTED");
}, 60_000);

test("issue orient accepts an optional minTrust and refuses a tier it does not know", async () => {
  const id = await created({ title: "Trust filter" });
  const filtered = await forge([
    "issue",
    "orient",
    "--input",
    JSON.stringify({ id, minTrust: "member" }),
  ]);
  expect(filtered.ok).toBe(true);
  const plain = await forge([
    "issue",
    "orient",
    "--input",
    JSON.stringify({ id }),
  ]);
  expect(filtered.result?.pack).toBe(plain.result?.pack);
  const refused = await forge([
    "issue",
    "orient",
    "--input",
    JSON.stringify({ id, minTrust: "owner" }),
  ]);
  expect(refused.ok).toBe(false);
  expect(refused.error?.code).toBe("INPUT_INVALID");
}, 60_000);

test("issue orient is exposed as an MCP tool like other issue ops", async () => {
  const id = await created({ title: "MCP orient" });
  const handlers = (expose: readonly string[], readOnly = false) =>
    createMcpHandlers(
      assembly.catalog,
      { expose: [...expose], readOnly },
      {
        context: localContext(
          assembly,
          { kind: "agent", id: "mcp" },
          "orient-mcp",
        ),
        resolveContext: localIdentityResolver(
          assembly.deviceRoot,
          { FORGE_SESSION: "orient-mcp" },
          false,
        ),
      },
    );
  const exposed = handlers(["issue.orient"]);
  expect(exposed.listTools().map((tool) => tool.name)).toContain(
    "issue_orient",
  );
  const called = await exposed.callTool("issue_orient", { id });
  expect(called).toMatchObject({
    ok: true,
    result: { id },
  });
  const calledPack = (called?.result as { pack?: string } | undefined)?.pack;
  expect(calledPack).toContain(`# ${id}: MCP orient`);
  const readOnly = handlers(["issue.orient", "issue.why"], true);
  const readOnlyNames = readOnly.listTools().map((tool) => tool.name);
  for (const name of ["issue_orient", "issue_why"])
    expect(readOnlyNames).toContain(name);
  const hidden = handlers([]);
  expect(hidden.listTools().map((tool) => tool.name)).not.toContain(
    "issue_orient",
  );
}, 60_000);

test("issue orient reads from the same work instance it was invoked on", async () => {
  const createdBeta = await forge(["beta", "create", "--title", "Beta only"]);
  expect(createdBeta.ok).toBe(true);
  const id = createdBeta.result?.id as string;
  expect(id).toMatch(/^beta-\d+$/);
  mkdirSync(join(root, "docs", "context"), { recursive: true });
  writeFileSync(
    join(root, "docs", "context", "beta-guide.md"),
    docText("beta-guide", "doc", id),
  );
  const orient = await forge(["beta", "orient", id]);
  expect(orient.ok).toBe(true);
  expect(orient.result?.id).toBe(id);
  expect(orient.result?.pack).toContain(`# ${id}: Beta only`);
  expect(orient.result?.pack).toContain("beta-guide");
}, 60_000);

test("issue orient looks docs up by the requested id and returns the current id", async () => {
  const id = await created({ title: "Alias orient" });
  mkdirSync(join(root, "docs", "context"), { recursive: true });
  writeFileSync(
    join(root, "docs", "context", "alias-guide.md"),
    docText("alias-guide", "doc", id),
  );
  const configPath = join(root, ".forge", "config.yaml");
  const original = readFileSync(configPath, "utf8");
  try {
    const config = JSON.parse(original) as {
      blocks: { work: { config?: object } };
    };
    config.blocks.work.config = { idPrefix: "renamed" };
    writeFileSync(configPath, JSON.stringify(config));
    const orient = await forge(["issue", "orient", id]);
    expect(orient.ok).toBe(true);
    expect(orient.result?.id).not.toBe(id);
    expect(orient.result?.id).toMatch(/^renamed-\d+$/);
    expect(orient.result?.pack).toContain(
      `# ${orient.result?.id}: Alias orient`,
    );
    expect(orient.result?.pack).toContain("alias-guide");
  } finally {
    writeFileSync(configPath, original);
  }
}, 60_000);

test("issue orient enforces its configured timeout across both reads", async () => {
  const id = await created({ title: "Slow orient" });
  const configPath = join(root, ".forge", "config.yaml");
  const original = readFileSync(configPath, "utf8");
  try {
    const config = JSON.parse(original) as {
      blocks: { work: { operationTimeouts?: object } };
    };
    config.blocks.work.operationTimeouts = { "issue.orient": 1 };
    writeFileSync(configPath, JSON.stringify(config));
    const orient = await forge(["issue", "orient", id]);
    expect(orient.ok).toBe(false);
    expect(orient.error?.code).toBe("INVOCATION_TIMEOUT");
  } finally {
    writeFileSync(configPath, original);
  }
}, 60_000);

test("issue orient appends a recheck hint for a cited tracked file changed after the doc date", async () => {
  const git = (
    args: readonly string[],
    extraEnv: Record<string, string> = {},
  ) => {
    const result = spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([name]) => !name.startsWith("GIT_"),
          ),
        ),
        ...extraEnv,
      },
    });
    expect(result.status).toBe(0);
    return result;
  };
  git(["init", "--quiet"]);
  git(["config", "user.email", "orient@example.test"]);
  git(["config", "user.name", "Orient Test"]);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "cited.ts"), "export const cited = 1;\n");
  git(["add", "--", "src/cited.ts"]);
  git(["commit", "--quiet", "-m", "cite"], {
    GIT_AUTHOR_DATE: "2026-12-12T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-12T00:00:00Z",
  });
  const id = await created({ title: "Recheck orient" });
  mkdirSync(join(root, "docs", "context"), { recursive: true });
  writeFileSync(
    join(root, "docs", "context", "recheck-guide.md"),
    `${docText("recheck-guide", "doc", id)}\nSee \`src/cited.ts\`.\n`,
  );
  const orient = await forge(["issue", "orient", id]);
  expect(orient.ok).toBe(true);
  const pack = orient.result?.pack as string;
  expect(pack).toContain("## Recheck");
  expect(pack).toMatch(
    /recheck-guide — src\/cited\.ts — changed 2026-12-12T00:00:00(?:Z|\+00:00) — record 2026-12-11/,
  );
}, 60_000);

test("forge why traces a committed line without running programs named in git config", async () => {
  const id = await created({ title: "Why trace" });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const git = (...args: string[]) =>
    expect(spawnSync("git", ["-C", root, ...args], { env }).status).toBe(0);
  const marker = join(root, "program-ran");
  writeFileSync(
    join(root, "program.sh"),
    '#!/bin/sh\ntouch program-ran\ncat "$1"\n',
    {
      mode: 0o755,
    },
  );
  git("init", "--quiet");
  git("config", "user.email", "orient@example.test");
  git("config", "user.name", "Orient Test");
  writeFileSync(join(root, ".gitattributes"), "why.txt diff=why\n");
  writeFileSync(join(root, "why.txt"), "traced\n");
  git("add", "--", ".gitattributes", "why.txt");
  git("commit", "--quiet", "-m", `feat: trace ${id} in utf-8 (#34)`);
  writeFileSync(join(root, "filtered.txt"), "kept\n");
  writeFileSync(
    join(root, ".git", "info", "attributes"),
    "filtered.txt filter=why\n",
  );
  git("add", "--", "filtered.txt");
  git("commit", "--quiet", "-m", "feat: add filtered");
  git("config", "diff.why.textconv", "./program.sh");
  git("config", "core.fsmonitor", "./program.sh");
  git("config", "filter.why.clean", "./program.sh");
  writeFileSync(join(root, "filtered.txt"), "kept\n");
  try {
    expect((await forge(["why", "filtered.txt:1"])).result).toMatchObject({
      commit: {
        status: "unavailable",
        reason: "file uses a git content filter",
      },
    });
    const answer = await forge(["why", "why.txt:1"]);
    expect(answer.ok).toBe(true);
    expect(answer.result).toMatchObject({
      commit: { status: "found" },
      pullRequest: { status: "found", number: 34 },
      issues: { status: "found", items: [{ id, status: "found" }] },
    });
    expect(existsSync(marker)).toBe(false);
    git("blame", "--", "why.txt");
    expect(existsSync(marker)).toBe(true);
  } finally {
    git("config", "--unset", "core.fsmonitor");
  }
}, 60_000);

test("issue orient says recheck is unavailable when the memory block cannot load", async () => {
  const id = await created({ title: "Broken memory orient" });
  const configPath = join(root, ".forge", "config.yaml");
  const original = readFileSync(configPath, "utf8");
  const config = JSON.parse(original) as { blocks: Record<string, unknown> };
  config.blocks.memory = {
    source: { builtin: "forge/memory" },
    config: { decisions: { highest: -1 } },
  };
  writeFileSync(configPath, JSON.stringify(config));
  try {
    const orient = await forge(["issue", "orient", id]);
    expect(orient.ok).toBe(true);
    expect(orient.result?.pack).toContain(
      "Recheck unavailable: project decisions are unavailable",
    );
  } finally {
    writeFileSync(configPath, original);
  }
}, 60_000);

test("issue orient still returns its packet when git log uses up the recheck budget", async () => {
  const id = await created({ title: "Slow git orient" });
  mkdirSync(join(root, "docs", "context"), { recursive: true });
  writeFileSync(
    join(root, "docs", "context", "slow-guide.md"),
    `${docText("slow-guide", "doc", id)}\nSee \`src/cited.ts\`.\n`,
  );
  const real = createProcessPort({
    supervision: {
      cleanupTimeoutMs: 1_000,
      pollIntervalMs: 25,
      drainTimeoutMs: 1_000,
      maxConcurrent: 1,
    },
  });
  const slow = await createAssembly({
    root,
    deviceRoot: device,
    providers: {
      processPort: {
        ...real,
        run: async (executable, args, options) => {
          const slowLog = args[0] === "log";
          const shallowRead = args.includes("--is-shallow-repository");
          if (
            !slowLog &&
            !shallowRead &&
            args[0] !== "check-attr" &&
            args[0] !== "diff-index"
          )
            return real.run(executable, args, options);
          if (slowLog) await Bun.sleep(options.timeoutMs);
          return {
            exitCode: slowLog ? null : 0,
            signal: null,
            stdout: shallowRead ? "false\n" : "",
            stderr: "",
            timedOut: slowLog,
            truncated: false,
            durationMs: slowLog ? options.timeoutMs : 0,
          };
        },
      },
    },
  });
  const response = await runCli(
    slow.catalog,
    ["issue", "orient", id],
    localCall(slow),
  );
  await slow.close();
  const orient = JSON.parse(response.stdout) as Envelope;
  expect(orient.ok).toBe(true);
  expect(orient.result?.pack).toContain(`# ${id}: Slow git orient`);
  expect(orient.result?.pack).toContain(
    "Recheck unavailable: git log timed out",
  );
}, 60_000);

for (const writes of [0, 1, 2]) {
  test(`local orient reads each section once per pass with ${writes} intervening writes`, async () => {
    const id = await created({ title: "Generation check" });
    const invoke = assembly.catalog.invoke.bind(assembly.catalog);
    const reads: string[] = [];
    let writing = false;
    let shows = 0;
    const spy = spyOn(assembly.catalog, "invoke").mockImplementation(
      async (...args) => {
        if (writing) return invoke(...args);
        const answer = await invoke(...args);
        const op = args[0].op;
        if (op === "issue.show" || op === "issue.links") reads.push(op);
        if (op === "issue.show" && ++shows <= writes) {
          writing = true;
          const linked =
            shows === 1
              ? await forge(["issue", "claim", id])
              : await forge([
                  "issue",
                  "link",
                  "--input",
                  JSON.stringify({
                    id,
                    relation: "relates",
                    url: "https://example.test/" + shows,
                  }),
                ]);
          writing = false;
          expect(linked.ok).toBe(true);
        }
        return answer;
      },
    );
    try {
      const result = await forge(["issue", "orient", id]);
      expect(result.ok).toBe(true);
      const pass = ["issue.show", "issue.links"];
      expect(reads).toEqual(writes ? [...pass, ...pass] : pass);
      expect(result.result?.inconsistent).toBe(writes === 2 ? true : undefined);
      if (writes) expect(result.result?.pack).toContain("- Claim:");
    } finally {
      spy.mockRestore();
    }
  }, 60_000);
}
