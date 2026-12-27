import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProcessPort } from "../../src/adapters/process/index.ts";
import { localIdentityResolver } from "../../src/assembly/identity.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { hash } from "../../src/blocks/check/receipt.ts";
import type { ProcessPort, ProcessResult } from "../../src/ports/process.ts";

const { createAssembly, localCall } = (await import(
  new URL("../../dist/src/assembly/index.js", import.meta.url).href
)) as typeof import("../../src/assembly/index.ts");
const { runCli } = (await import(
  new URL("../../dist/src/surface/cli.js", import.meta.url).href
)) as typeof import("../../src/surface/cli.ts");

setDefaultTimeout(30_000);

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const readsFiles = (argv: readonly string[]) =>
  argv[0] === "api" && /\/pulls\/\d+\/files/.test(argv.at(-1) ?? "");
const BASE_SHA = "c".repeat(40);
const MERGE_SHA = "d".repeat(40);
const REPO_URL = "https://github.com/acme/widget";
const PR_NUM = 42;
const PR_URL = `${REPO_URL}/pull/${PR_NUM}`;
const REVIEW_LINE = `<!-- codex-review-state:v1 ${JSON.stringify({
  code_review: {
    commit_sha: HEAD_A,
    has_any_findings: false,
    has_unresolved_findings: false,
    status: "completed",
  },
})} -->`;

function ok(stdout: string): ProcessResult {
  return {
    exitCode: 0,
    signal: null,
    stdout,
    stderr: "",
    timedOut: false,
    truncated: false,
    durationMs: 1,
    outputEvidence: {
      stdout: {
        complete: true,
        head: stdout.slice(0, 64),
        tail: "",
        encoding: "base64",
        totalBytes: stdout.length,
        digest: "0".repeat(64),
      },
      stderr: {
        complete: true,
        head: "",
        tail: "",
        encoding: "base64",
        totalBytes: 0,
        digest: "0".repeat(64),
      },
    },
  };
}

function fakePort(opts: {
  files: readonly {
    filename: string;
    status: string;
    previous_filename?: string;
  }[];
  changedFiles?: number;
  afterHead?: string;
  origin?: string;
}) {
  const calls: string[][] = [];
  let prViewCalls = 0;
  const real = createProcessPort({
    supervision: {
      cleanupTimeoutMs: 1_000,
      pollIntervalMs: 25,
      drainTimeoutMs: 1_000,
      maxConcurrent: 1,
    },
  });
  const processPort: ProcessPort = {
    capability: "forge.process/v1",
    resolve: (executable, env) =>
      executable === "gh"
        ? { kind: "resolved", path: "/usr/bin/gh" }
        : real.resolve(executable, env),
    run: (executable, argv, options) => {
      if (executable.path !== "/usr/bin/gh" && argv[0] !== "config")
        return real.run(executable, argv, options);
      calls.push([...argv]);
      const joined = argv.join(" ");
      if (argv[0] === "config")
        return Promise.resolve(ok(`${opts.origin ?? REPO_URL}.git\n`));
      if (argv[0] === "pr" && argv[1] === "merge") {
        return Promise.resolve(ok(""));
      }
      if (argv[0] === "pr" && argv[1] === "view") {
        prViewCalls += 1;
        const head =
          opts.afterHead && prViewCalls > 2 ? opts.afterHead : HEAD_A;
        if (joined.includes("mergeCommit")) {
          return Promise.resolve(
            ok(
              JSON.stringify({
                state: "MERGED",
                headRefOid: head,
                mergeCommit: { oid: MERGE_SHA },
              }),
            ),
          );
        }
        return Promise.resolve(
          ok(
            JSON.stringify({
              state: "OPEN",
              headRefOid: head,
              baseRefOid: BASE_SHA,
              headRefName: "feat/x",
              mergeStateStatus: "CLEAN",
              changedFiles: opts.changedFiles ?? opts.files.length,
              url: PR_URL,
            }),
          ),
        );
      }
      if (argv[0] === "api" && argv[1] === "graphql") {
        if (joined.includes("statusCheckRollup")) {
          return Promise.resolve(
            ok(
              JSON.stringify([
                {
                  data: {
                    repository: {
                      object: {
                        oid: HEAD_A,
                        statusCheckRollup: {
                          contexts: {
                            totalCount: 1,
                            nodes: [
                              {
                                __typename: "CheckRun",
                                databaseId: 1,
                                checkSuite: {
                                  workflowRun: { workflow: { databaseId: 10 } },
                                },
                                name: "CI",
                                status: "COMPLETED",
                                conclusion: "SUCCESS",
                                isRequired: true,
                              },
                            ],
                            pageInfo: { hasNextPage: false, endCursor: null },
                          },
                        },
                      },
                    },
                  },
                },
              ]),
            ),
          );
        }
        return Promise.resolve(
          ok(
            JSON.stringify([
              {
                data: {
                  repository: {
                    pullRequest: {
                      reviewThreads: {
                        nodes: [],
                        pageInfo: { hasNextPage: false, endCursor: null },
                      },
                    },
                  },
                },
              },
            ]),
          ),
        );
      }
      if (argv[0] === "api" && argv[1]?.includes("/compare/")) {
        return Promise.resolve(
          ok(
            JSON.stringify({
              base_commit: { sha: BASE_SHA },
              status: "ahead",
              files: opts.files.map((f) => ({
                filename: f.filename,
                status: f.status,
                ...(f.previous_filename
                  ? { previous_filename: f.previous_filename }
                  : {}),
              })),
            }),
          ),
        );
      }
      if (
        argv[0] === "api" &&
        argv[1]?.includes("/issues/") &&
        argv[1]?.endsWith("/comments")
      ) {
        return Promise.resolve(ok(`${REVIEW_LINE}\n`));
      }
      if (readsFiles(argv)) {
        const lines = opts.files.map((f) => JSON.stringify(f)).join("\n");
        return Promise.resolve(ok(lines ? `${lines}\n` : ""));
      }
      return Promise.resolve(ok(""));
    },
  };
  return { processPort, calls };
}

async function setup(opts: {
  omitPrefix?: boolean;
  files: readonly {
    filename: string;
    status: string;
    previous_filename?: string;
  }[];
  changedFiles?: number;
  afterHead?: string;
  origin?: string;
  decision?: {
    id?: string;
    revision?: number;
    status?: string;
    evidence?: string[];
    pendingDocTargets?: string[];
  };
  predecessorEvidence?: string[];
  decisionsCount?: number;
  secondPageLinked?: boolean;
  breakMemory?: boolean;
  linkIssueToPr?: boolean;
  renamedFrom?: string;
}) {
  const root = mkdtempSync(join(tmpdir(), "forge-doc-cov-"));
  const deviceRoot = mkdtempSync(join(tmpdir(), "forge-doc-cov-device-"));
  const init = Bun.spawnSync(["git", "init", "--quiet", root]);
  if (init.exitCode !== 0) throw new Error(init.stderr.toString());
  mkdirSync(join(root, ".forge"), { recursive: true });
  const configure = (idPrefix: string) =>
    writeFileSync(
      join(root, ".forge/config.yaml"),
      [
        "schemaVersion: forge.config/1",
        "blocks:",
        "  work:",
        "    source:",
        "      builtin: forge/work",
        ...(opts.omitPrefix
          ? []
          : ["    config:", `      idPrefix: ${idPrefix}`]),
        "  memory:",
        "    source:",
        "      builtin: forge/memory",
        "    config:",
        "      decisions:",
        `        idPattern: ${opts.breakMemory ? "ADR-{number}" : "ADR-N"}`,
        "  check:",
        "    source:",
        "      builtin: forge/check",
        "    config:",
        "      commands:",
        "        probe: git --version",
        "",
      ].join("\n"),
    );
  configure(opts.renamedFrom ?? "widget");
  const { processPort, calls } = fakePort(opts);
  const assembly = await createAssembly({
    root,
    deviceRoot,
    providers: { env: { PATH: process.env.PATH ?? "" }, processPort },
  });
  const receiptId = "11111111-1111-4111-8111-111111111111";
  const checkedAt = "2026-12-20T00:00:00.000Z";
  const stream = {
    head: "",
    tail: "",
    encoding: "base64",
    totalBytes: 0,
    digest: hash(""),
    complete: true,
  };
  const receipt = {
    version: 1,
    id: receiptId,
    status: "PASS",
    subject: HEAD_A,
    checkedAt,
    checked: [{ name: "probe", status: "PASS" }],
    reason: "All checks passed",
    inputsDigest: hash("inputs"),
    runs: [
      {
        name: "probe",
        argv: ["git", "--version"],
        executable: "git",
        status: "PASS",
        testCount: null,
        exitCode: 0,
        signal: null,
        timedOut: false,
        truncated: false,
        stdout: "",
        stderr: "",
        stdoutEvidence: stream,
        stderrEvidence: stream,
        durationMs: 1,
        reason: "",
      },
    ],
  };
  const state = new LocalState(join(root, ".forge", "state.sqlite"));
  const lease = await state.acquire(true);
  try {
    const owner = lease.value!;
    const actor = { kind: "human" as const, id: "test" };
    owner.put(
      "forge/check",
      `runs/${receiptId}`,
      { ...receipt, digest: hash(receipt) },
      actor,
      { expectRevision: 0 },
    );
    if (opts.decision && !opts.breakMemory) {
      const id = opts.decision.id ?? "ADR-1";
      owner.put("forge/memory", "decision-id/" + id, { number: 1 }, actor, {
        expectRevision: 0,
      });
      owner.put(
        "forge/memory",
        "decision/000000001",
        {
          id,
          number: 1,
          title: `Decision ${id}`,
          text: "text",
          status: opts.decision.status ?? "adopted",
          evidence: opts.decision.evidence ?? [],
          pendingDocTargets: opts.decision.pendingDocTargets ?? [
            "docs/guide.md",
          ],
          ...(opts.predecessorEvidence ? { supersedes: "ADR-2" } : {}),
        },
        actor,
        { expectRevision: 0 },
      );
      if (opts.predecessorEvidence) {
        owner.put("forge/memory", "decision-id/ADR-2", { number: 2 }, actor, {
          expectRevision: 0,
        });
        owner.put(
          "forge/memory",
          "decision/000000002",
          {
            id: "ADR-2",
            number: 2,
            title: "Decision ADR-2",
            text: "text",
            status: "superseded",
            supersededBy: id,
            evidence: opts.predecessorEvidence,
          },
          actor,
          { expectRevision: 0 },
        );
      }
    }
    if (opts.decisionsCount && !opts.breakMemory) {
      const entries = Array.from(
        { length: opts.decisionsCount },
        (_, index) => {
          const number = index + 1;
          const id = `ADR-${number}`;
          const isTarget =
            opts.secondPageLinked && number === opts.decisionsCount;
          return [
            { key: `decision-id/${id}`, value: { number }, expectRevision: 0 },
            {
              key: `decision/${String(number).padStart(9, "0")}`,
              value: {
                id,
                number,
                title: `Decision ${id}`,
                text: "text",
                status: "adopted",
                evidence: isTarget ? [PR_URL] : [],
                pendingDocTargets: isTarget ? ["docs/guide.md"] : [],
              },
              expectRevision: 0,
            },
          ];
        },
      ).flat();
      owner.putMany("forge/memory", entries, actor);
    }
  } finally {
    await lease.close();
  }
  await state.close();
  const callOp = async (op: string, input: Record<string, unknown>) => {
    const [noun, verb] = op.split(".");
    const res = await runCli(
      assembly.catalog,
      [noun!, verb!, "--input", JSON.stringify(input)],
      {
        ...localCall(assembly),
        resolveContext: localIdentityResolver(
          assembly.deviceRoot,
          { FORGE_SESSION: "doc-coverage-test" },
          false,
        ),
      },
    );
    return res.envelope;
  };
  const must = async (op: string, input: Record<string, unknown>) => {
    const answer = await callOp(op, input);
    if (!answer.ok) throw new Error(`${op} failed: ${JSON.stringify(answer)}`);
    return answer.result as Record<string, unknown>;
  };
  if (opts.linkIssueToPr) {
    const created = await must("issue.create", { title: "Issue 1" });
    if (opts.renamedFrom) configure("widget");
    const id = String(created.id).replace(/^.*-/, "widget-");
    await must("issue.claim", { id });
    await must("issue.link", { id, relation: "delivers", url: PR_URL });
  }
  return {
    root,
    calls,
    assembly,
    callOp,
    cleanup: async () => {
      await assembly.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(deviceRoot, { recursive: true, force: true });
    },
  };
}

test("check.gate refuses missing target linked through delivers link", async () => {
  const ctx = await setup({
    files: [{ filename: "src/app.ts", status: "modified" }],
    decision: {
      id: "ADR-1",
      evidence: ["widget-1"],
      pendingDocTargets: ["docs/guide.md"],
    },
    linkIssueToPr: true,
  });
  try {
    const res = await ctx.callOp("check.gate", { pr: PR_NUM });
    expect(res.ok).toBe(false);
    const gate = (
      res as { result: { reasons: { code: string; detail: string }[] } }
    ).result;
    expect(gate.reasons[0]?.detail).toContain("ADR-1");
    expect(gate.reasons[0]?.detail).toContain("docs/guide.md");
  } finally {
    await ctx.cleanup();
  }
});

test("check.gate passes when matching document is changed in same PR", async () => {
  const ctx = await setup({
    files: [{ filename: "docs/guide.md", status: "modified" }],
    decision: {
      id: "ADR-1",
      evidence: [PR_URL],
      pendingDocTargets: ["docs/guide.md"],
    },
  });
  try {
    const res = await ctx.callOp("check.gate", { pr: PR_NUM });
    expect(res.ok, JSON.stringify(res)).toBe(true);
  } finally {
    await ctx.cleanup();
  }
});

test("unrelated PR passes with no pulls/files call", async () => {
  const ctx = await setup({
    files: [{ filename: "src/app.ts", status: "modified" }],
    decision: {
      id: "ADR-1",
      evidence: ["https://github.com/acme/widget/pull/999"],
      pendingDocTargets: ["docs/guide.md"],
    },
  });
  try {
    const res = await ctx.callOp("check.gate", { pr: PR_NUM });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(ctx.calls.some(readsFiles)).toBe(false);
  } finally {
    await ctx.cleanup();
  }
});

test("pr.merge refuses without running gh pr merge when target is missing", async () => {
  const ctx = await setup({
    files: [{ filename: "src/app.ts", status: "modified" }],
    decision: {
      id: "ADR-1",
      evidence: [PR_URL],
      pendingDocTargets: ["docs/guide.md"],
    },
  });
  try {
    const res = await ctx.callOp("pr.merge", { pr: PR_NUM, head: HEAD_A });
    expect(res.ok).toBe(false);
    expect(
      ctx.calls.some((argv) => argv[0] === "pr" && argv[1] === "merge"),
    ).toBe(false);
  } finally {
    await ctx.cleanup();
  }
});

test("a decision linked only through the one it replaced still refuses check.gate", async () => {
  const ctx = await setup({
    files: [{ filename: "src/app.ts", status: "modified" }],
    decision: { id: "ADR-1", pendingDocTargets: ["docs/guide.md"] },
    predecessorEvidence: [PR_URL],
  });
  try {
    const res = await ctx.callOp("check.gate", { pr: PR_NUM });
    expect(res.ok).toBe(false);
    const detail =
      (res as { result: { reasons: { detail: string }[] } }).result.reasons[0]
        ?.detail ?? "";
    expect(detail).toContain("ADR-1");
    expect(detail).toContain("docs/guide.md");
  } finally {
    await ctx.cleanup();
  }
});

test("pr.merge without a head never merges a push made after doc coverage", async () => {
  const ctx = await setup({
    files: [{ filename: "docs/guide.md", status: "modified" }],
    afterHead: HEAD_B,
    decision: {
      id: "ADR-1",
      evidence: [PR_URL],
      pendingDocTargets: ["docs/guide.md"],
    },
  });
  try {
    const res = await ctx.callOp("pr.merge", { pr: PR_NUM });
    expect(ctx.calls.some(readsFiles)).toBe(true);
    expect((res as { result: { outcome: string } }).result.outcome).toBe(
      "HEAD_MOVED",
    );
    expect(
      ctx.calls.some((argv) => argv[0] === "pr" && argv[1] === "merge"),
    ).toBe(false);
  } finally {
    await ctx.cleanup();
  }
});

test("free-text #42 and other-repo PR URL do not link a decision", async () => {
  const ctx = await setup({
    files: [{ filename: "src/app.ts", status: "modified" }],
    decision: {
      id: "ADR-1",
      evidence: ["#42", "PR #42", "https://github.com/other/repo/pull/42"],
      pendingDocTargets: ["docs/guide.md"],
    },
  });
  try {
    const res = await ctx.callOp("check.gate", { pr: PR_NUM });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(ctx.calls.some(readsFiles)).toBe(false);
  } finally {
    await ctx.cleanup();
  }
});

test("deleted file does not cover target and rename covers only new path", async () => {
  const ctx = await setup({
    files: [
      { filename: "docs/deleted.md", status: "removed" },
      {
        filename: "docs/new.md",
        previous_filename: "docs/old.md",
        status: "renamed",
      },
    ],
    decision: {
      id: "ADR-1",
      evidence: [PR_URL],
      pendingDocTargets: ["docs/deleted.md", "docs/old.md", "docs/new.md"],
    },
  });
  try {
    const res = await ctx.callOp("check.gate", { pr: PR_NUM });
    expect(res.ok).toBe(false);
    const detail =
      (res as { result: { reasons: { detail: string }[] } }).result.reasons[0]
        ?.detail ?? "";
    expect(detail).toContain("docs/deleted.md");
    expect(detail).toContain("docs/old.md");
    expect(detail).not.toContain("docs/new.md");
  } finally {
    await ctx.cleanup();
  }
});

test("incomplete file list from provider refuses with UNAVAILABLE", async () => {
  const ctx = await setup({
    files: [{ filename: "docs/guide.md", status: "modified" }],
    changedFiles: 2,
    decision: {
      id: "ADR-1",
      evidence: [PR_URL],
      pendingDocTargets: ["docs/guide.md"],
    },
  });
  try {
    const res = await ctx.callOp("check.gate", { pr: PR_NUM });
    expect(res.ok).toBe(false);
  } finally {
    await ctx.cleanup();
  }
});

test("linked decision on second page refuses check.gate", async () => {
  const ctx = await setup({
    files: [{ filename: "src/app.ts", status: "modified" }],
    decisionsCount: 205,
    secondPageLinked: true,
  });
  try {
    const res = await ctx.callOp("check.gate", { pr: PR_NUM });
    expect(res.ok).toBe(false);
    const detail =
      (res as { result: { reasons: { detail: string }[] } }).result.reasons[0]
        ?.detail ?? "";
    expect(detail).toContain("ADR-205");
    expect(detail).toContain("docs/guide.md");
  } finally {
    await ctx.cleanup();
  }
});

test("multiple decision pages with nothing linked pass with no pulls/files call", async () => {
  const ctx = await setup({
    files: [{ filename: "src/app.ts", status: "modified" }],
    decisionsCount: 205,
    secondPageLinked: false,
  });
  try {
    const res = await ctx.callOp("check.gate", { pr: PR_NUM });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(ctx.calls.some(readsFiles)).toBe(false);
  } finally {
    await ctx.cleanup();
  }
});

test.each([true, false])(
  "invalid pr.merge input reads only the origin when the issue prefix is missing (omitPrefix: %s)",
  async (omitPrefix) => {
    const ctx = await setup({
      omitPrefix,
      files: [{ filename: "src/app.ts", status: "modified" }],
      decision: {
        id: "ADR-1",
        evidence: [PR_URL],
        pendingDocTargets: ["docs/guide.md"],
      },
    });
    try {
      const res = await ctx.callOp("pr.merge", { pr: 0 });
      expect(res.ok).toBe(false);
      expect(ctx.calls).toEqual(
        omitPrefix ? [["config", "--get", "remote.origin.url"]] : [],
      );
    } finally {
      await ctx.cleanup();
    }
  },
);

test("older issue id alias in decision evidence refuses check.gate", async () => {
  const ctx = await setup({
    files: [{ filename: "src/app.ts", status: "modified" }],
    decision: {
      id: "ADR-1",
      evidence: ["forge-1"],
      pendingDocTargets: ["docs/guide.md"],
    },
    linkIssueToPr: true,
    renamedFrom: "forge",
  });
  try {
    const res = await ctx.callOp("check.gate", { pr: PR_NUM });
    expect(res.ok).toBe(false);
    const detail =
      (res as { result: { reasons: { detail: string }[] } }).result.reasons[0]
        ?.detail ?? "";
    expect(detail).toContain("ADR-1");
  } finally {
    await ctx.cleanup();
  }
});

test("unavailable memory block refuses check.gate with UNAVAILABLE", async () => {
  const ctx = await setup({
    files: [{ filename: "src/app.ts", status: "modified" }],
    breakMemory: true,
  });
  try {
    const res = await ctx.callOp("check.gate", { pr: PR_NUM });
    expect(res.ok).toBe(false);
    const detail =
      (res as { result?: { reasons?: { code: string }[] } }).result
        ?.reasons?.[0]?.code ?? "";
    expect(detail).toBe("UNAVAILABLE");
  } finally {
    await ctx.cleanup();
  }
});
