import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  resolvePreflightProject,
  runProjectPreflight,
} from "../../src/assembly/project-preflight.ts";
import { approvalReply } from "../fixtures/owner-approval.mjs";

setDefaultTimeout(30_000);

const found = Bun.which("node");
if (!found) throw new Error("Node runtime required");
const node: string = found;
const bin = resolve("dist/bin/forge.js");

type PreflightEnvelope = {
  ok: boolean;
  op: string;
  result?: {
    project: string;
    incarnation: string;
    visibility: string;
    snapshot_rev: string;
    decisions: readonly {
      id: string;
      revision: number;
      title: { kind: "untrusted"; source: string; text: string };
      summary: { kind: "untrusted"; source: string; text: string };
    }[];
    notes: readonly {
      id: string;
      text: { kind: "untrusted"; source: string; text: string };
      updatedAt: string;
    }[];
    priorities: readonly {
      id: string;
      priority: number;
      title: { kind: "untrusted"; source: string; text: string };
      updatedAt: string;
    }[];
    doc_drift: readonly {
      id: string;
      path: string;
      reason: { kind: "untrusted"; source: string; text: string };
    }[];
    mandatoryRules: readonly string[];
    reorient: boolean;
    omissions: readonly unknown[];
    pack: string;
  };
  error?: { code: string; message?: string };
};

type MemoryMode = "enabled" | "disabled" | "omitted";
const configText = (
  memory: MemoryMode = "enabled",
  expose: readonly string[] = ["issue.preflight"],
) => {
  const memoryLines =
    memory === "omitted"
      ? []
      : [
          "  memory:",
          "    source:",
          "      builtin: forge/memory",
          ...(memory === "disabled" ? ["    enabled: false"] : []),
          "    config:",
          "      decisions:",
          "        idPattern: D-NNN",
        ];
  return [
    "schemaVersion: forge.config/1",
    "blocks:",
    "  work:",
    "    source:",
    "      builtin: forge/work",
    "    config:",
    "      idPrefix: pf",
    ...memoryLines,
    "mcp:",
    "  expose:",
    ...expose.map((op) => `    - ${op}`),
    "",
  ].join("\n");
};

function makeWorkspace(options: {
  name?: string;
  id?: string;
  withManifest?: boolean;
  deviceRoot?: string;
  memory?: MemoryMode;
}) {
  const root = mkdtempSync(join(tmpdir(), "forge-pf-"));
  const device =
    options.deviceRoot ?? mkdtempSync(join(tmpdir(), "forge-pf-dev-"));
  const ownsDevice = options.deviceRoot === undefined;
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(
    join(root, ".forge", "config.yaml"),
    configText(options.memory),
  );
  writeFileSync(join(root, "gitconfig"), "");
  const projectId = options.id ?? randomUUID();
  const projectName = options.name ?? "demo-proj";
  if (options.withManifest !== false) {
    writeFileSync(
      join(root, ".forge", "project.json"),
      JSON.stringify({ schema: 1, id: projectId, name: projectName }),
    );
  }
  const inherited: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)),
  );
  const env = {
    ...inherited,
    FORGE_DEVICE_ROOT: device,
    FORGE_DEVICE_ID: "pf-test",
    FORGE_SESSION: "pf-test",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  };
  const cli = (argv: readonly string[]) => {
    const result = spawnSync(node, [bin, ...argv], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    return {
      exitCode: result.status ?? 1,
      stdout: result.stdout,
      stderr: result.stderr,
      envelope: JSON.parse(result.stdout) as PreflightEnvelope,
    };
  };
  const mcpCall = (name: string, args: object = {}) => {
    const result = spawnSync(node, [bin, "--mcp"], {
      cwd: root,
      env,
      input:
        [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "pf-test", version: "1" },
            },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        ].join("\n") + "\n",
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const line = result.stdout
      .split(/\r?\n/)
      .find((text) => text.includes('"id":2'));
    expect(line).toBeDefined();
    const reply = JSON.parse(line!) as {
      result?: { structuredContent?: PreflightEnvelope };
    };
    return reply.result?.structuredContent;
  };
  const cleanup = () => {
    rmSync(root, { recursive: true, force: true });
    if (ownsDevice) rmSync(device, { recursive: true, force: true });
  };
  return { root, device, projectId, projectName, cli, mcpCall, cleanup };
}

test("happy path is deterministic and performs no writes or claims", () => {
  const ws = makeWorkspace({ name: "alpha-app" });
  try {
    const first = ws.cli(["preflight", "--json"]);
    const second = ws.cli(["preflight", "--json"]);
    expect(first.exitCode, first.stdout + first.stderr).toBe(0);
    expect(second.exitCode, second.stdout + second.stderr).toBe(0);
    expect(first.envelope.ok).toBe(true);
    expect(first.envelope.result?.project).toBe("alpha-app");
    expect(first.envelope.result?.incarnation).toBe(ws.projectId);
    expect(first.envelope.result?.visibility).toBe("local");
    expect(first.envelope.result?.snapshot_rev).toMatch(
      /^sha256:[0-9a-f]{64}$/,
    );
    expect(first.envelope.result?.pack).toBe(second.envelope.result?.pack);
    expect(first.envelope.result?.snapshot_rev).toBe(
      second.envelope.result?.snapshot_rev,
    );
  } finally {
    ws.cleanup();
  }
});

test("explicit matching project returns the same packet as omitted", () => {
  const ws = makeWorkspace({ name: "beta-app" });
  try {
    const omitted = ws.cli(["preflight", "--json"]);
    const explicit = ws.cli([
      "preflight",
      "--input",
      JSON.stringify({ project: "beta-app" }),
      "--json",
    ]);
    expect(omitted.exitCode, omitted.stdout).toBe(0);
    expect(explicit.exitCode, explicit.stdout).toBe(0);
    expect(explicit.envelope.result).toEqual(omitted.envelope.result);
  } finally {
    ws.cleanup();
  }
});

test("wrong explicit project is refused with WRONG_SCOPE", () => {
  const ws = makeWorkspace({ name: "gamma-app" });
  try {
    const res = ws.cli([
      "preflight",
      "--input",
      JSON.stringify({ project: "other-project" }),
      "--json",
    ]);
    expect(res.exitCode).not.toBe(0);
    expect(res.envelope.ok).toBe(false);
    expect(res.envelope.error?.code, res.stdout).toBe("WRONG_SCOPE");
  } finally {
    ws.cleanup();
  }
});

test("missing project manifest is refused with CONTEXT_MISSING", () => {
  const ws = makeWorkspace({ withManifest: false });
  try {
    const res = ws.cli(["preflight", "--json"]);
    expect(res.exitCode).not.toBe(0);
    expect(res.envelope.ok).toBe(false);
    expect(res.envelope.error?.code, res.stdout).toBe("CONTEXT_MISSING");
  } finally {
    ws.cleanup();
  }
});

test("conflicting project manifests across two roots refuse with INPUT_CONFLICT", () => {
  const main = makeWorkspace({ name: "root-a", id: randomUUID() });
  const nested = mkdtempSync(join(tmpdir(), "forge-pf-nested-"));
  try {
    mkdirSync(join(nested, ".forge"), { recursive: true });
    writeFileSync(
      join(nested, ".forge", "project.json"),
      JSON.stringify({ schema: 1, id: randomUUID(), name: "root-b" }),
    );
    expect(() =>
      resolvePreflightProject({
        root: nested,
        manifestRoot: main.root,
        requestedProject: undefined,
      }),
    ).toThrow(/conflict/i);
  } finally {
    rmSync(nested, { recursive: true, force: true });
    main.cleanup();
  }
});

test("notes from another project root or device are excluded", () => {
  const sharedDevice = mkdtempSync(join(tmpdir(), "forge-pf-shared-dev-"));
  const wsA = makeWorkspace({ name: "proj-a", deviceRoot: sharedDevice });
  const wsB = makeWorkspace({ name: "proj-b", deviceRoot: sharedDevice });
  try {
    const addNote = (
      ws: ReturnType<typeof makeWorkspace>,
      text: string,
      level: string,
    ) => {
      const res = ws.cli([
        "memory",
        "add",
        "--input",
        JSON.stringify({ text, level }),
        "--json",
      ]);
      expect(res.exitCode, res.stdout).toBe(0);
    };
    addNote(wsA, "alpha-only-project-note", "project");
    addNote(wsA, "device-wide-secret-note", "device");
    addNote(wsB, "beta-only-project-note", "project");

    const preflightA = wsA.cli(["preflight", "--json"]);
    expect(preflightA.exitCode, preflightA.stdout).toBe(0);
    const texts = preflightA.envelope.result?.notes.map((n) => n.text.text);
    expect(texts).toContain("alpha-only-project-note");
    expect(texts).not.toContain("device-wide-secret-note");
    expect(texts).not.toContain("beta-only-project-note");
  } finally {
    wsA.cleanup();
    wsB.cleanup();
    rmSync(sharedDevice, { recursive: true, force: true });
  }
});

test("fresh read after adopting a decision includes it and updates snapshot_rev", () => {
  const ws = makeWorkspace({ name: "delta-app" });
  try {
    const before = ws.cli(["preflight", "--json"]);
    expect(before.exitCode, before.stdout).toBe(0);
    const beforeRev = before.envelope.result?.snapshot_rev;

    const proposed = ws.cli([
      "decision",
      "propose",
      "--input",
      JSON.stringify({
        title: "Use local preflight",
        text: "Read bound project state in one shot.",
      }),
      "--json",
    ]);
    expect(proposed.exitCode, proposed.stdout).toBe(0);
    const id = (proposed.envelope.result as unknown as { id: string }).id;
    const rev = (proposed.envelope.result as unknown as { revision: number })
      .revision;
    const claim = { by: "owner", quote: "yes" };
    const firstAdopt = ws.cli([
      "decision",
      "adopt",
      "--input",
      JSON.stringify({ id, expectRevision: rev, approval: claim }),
      "--json",
    ]);
    const approval = approvalReply(
      firstAdopt.envelope,
      {
        harness: "fixture",
        thread: "fixture",
      },
      claim.quote,
    );
    const adopted = ws.cli([
      "decision",
      "adopt",
      "--input",
      JSON.stringify({ id, expectRevision: rev, approval }),
      "--json",
    ]);
    expect(adopted.exitCode, adopted.stdout).toBe(0);

    const after = ws.cli(["preflight", "--json"]);
    expect(after.exitCode, after.stdout).toBe(0);
    expect(after.envelope.result?.snapshot_rev).not.toBe(beforeRev);
    expect(after.envelope.result?.decisions.map((d) => d.id)).toContain(id);
  } finally {
    ws.cleanup();
  }
});

test("preflight issues bounded store calls regardless of record count", async () => {
  const ws = makeWorkspace({ name: "bound-app" });
  try {
    const calls: string[] = [];
    const packet = await runProjectPreflight({
      root: ws.root,
      manifestRoot: ws.root,
      decisionListOp: "decision.list",
      memoryListOp: "memory.list",
      issueListOp: "issue.list",
      invoke: (opName) => {
        calls.push(opName);
        if (opName === "decision.list") {
          return Promise.resolve({
            truncated: false,
            decisions: Array.from({ length: 25 }, (_, i) => ({
              id: `d-${i + 1}`,
              revision: 1,
              status: "adopted",
              title: {
                kind: "untrusted",
                source: `decision/d-${i + 1}`,
                text: `Decision ${i + 1}`,
              },
              updatedAt: "2026-12-21T00:00:00Z",
              pendingDocTargets: i === 0 ? ["docs/arch.md"] : [],
            })),
          });
        }
        if (opName === "memory.list") {
          return Promise.resolve({
            truncated: false,
            notes: Array.from({ length: 15 }, (_, i) => ({
              id: `n:${i + 1}`,
              text: {
                kind: "untrusted",
                source: `memory:n:${i + 1}`,
                text: `Note ${i + 1}`,
              },
              updatedAt: `2026-12-21T00:00:${String(i).padStart(2, "0")}Z`,
            })),
          });
        }
        return Promise.resolve({
          truncated: false,
          items: Array.from({ length: 30 }, (_, i) => ({
            id: `pf-${i + 1}`,
            title: `Issue ${i + 1}`,
            status: "open",
            labels: i === 0 ? ["p0"] : ["p2"],
            updatedAt: "2026-12-21T00:00:00Z",
          })),
        });
      },
    });
    expect(calls).toEqual(["decision.list", "memory.list", "issue.list"]);
    expect(packet.decisions.length).toBe(25);
    expect(packet.notes.length).toBe(3);
    expect(packet.priorities.length).toBe(3);
    expect(packet.priorities[0]?.id).toBe("pf-1");
    expect(packet.doc_drift.length).toBe(1);
    expect(packet.doc_drift[0]?.path).toBe("docs/arch.md");
  } finally {
    ws.cleanup();
  }
});

test("CLI and MCP stdio surfaces return the same preflight packet", () => {
  const ws = makeWorkspace({ name: "parity-app" });
  try {
    const cli = ws.cli(["preflight", "--json"]);
    expect(cli.exitCode, cli.stdout).toBe(0);
    const mcp = ws.mcpCall("issue_preflight", {});
    expect(mcp?.ok).toBe(true);
    expect(mcp?.result).toEqual(cli.envelope.result);
  } finally {
    ws.cleanup();
  }
});

test("multi-page decision list includes every page in snapshot_rev and refuses past page bound", async () => {
  const ws = makeWorkspace({ name: "paged-decisions" });
  try {
    let page2Title = "Decision page 2 v1";
    let page2Rev = 1;
    const calls: unknown[] = [];
    const invoke = (opName: string, payload: unknown) => {
      calls.push([opName, payload]);
      if (opName === "decision.list") {
        const after = (payload as { after?: number }).after;
        if (after === undefined) {
          return Promise.resolve({
            truncated: true,
            next: 1,
            decisions: [
              {
                id: "d-1",
                revision: 1,
                status: "adopted",
                title: { kind: "untrusted", source: "d-1", text: "Page 1" },
                updatedAt: "2026-12-21T00:00:00Z",
              },
            ],
          });
        }
        return Promise.resolve({
          truncated: false,
          decisions: [
            {
              id: "d-2",
              revision: page2Rev,
              status: "adopted",
              title: { kind: "untrusted", source: "d-2", text: page2Title },
              updatedAt: "2026-12-21T00:01:00Z",
            },
          ],
        });
      }
      if (opName === "memory.list")
        return Promise.resolve({ truncated: false, notes: [] });
      return Promise.resolve({ truncated: false, items: [] });
    };
    const first = await runProjectPreflight({
      root: ws.root,
      manifestRoot: ws.root,
      decisionListOp: "decision.list",
      memoryListOp: "memory.list",
      issueListOp: "issue.list",
      invoke,
    });
    expect(first.decisions.map((d) => d.id)).toEqual(["d-1", "d-2"]);
    page2Title = "Decision page 2 v2";
    page2Rev = 2;
    const second = await runProjectPreflight({
      root: ws.root,
      manifestRoot: ws.root,
      decisionListOp: "decision.list",
      memoryListOp: "memory.list",
      issueListOp: "issue.list",
      invoke,
    });
    expect(second.snapshot_rev).not.toBe(first.snapshot_rev);
    let page = 0;
    await expect(
      runProjectPreflight({
        root: ws.root,
        manifestRoot: ws.root,
        decisionListOp: "decision.list",
        memoryListOp: "memory.list",
        issueListOp: "issue.list",
        invoke: (opName) => {
          if (opName === "decision.list") {
            page += 1;
            return Promise.resolve({
              truncated: true,
              next: page,
              decisions: [],
            });
          }
          return Promise.resolve(
            opName === "memory.list"
              ? { truncated: false, notes: [] }
              : { truncated: false, items: [] },
          );
        },
      }),
    ).rejects.toThrow(/bound|limit/i);
  } finally {
    ws.cleanup();
  }
});

async function decisionReads(
  name: string,
  pages: number,
  revisionAt: (read: number, page: number) => number,
) {
  const ws = makeWorkspace({ name });
  let calls = 0;
  let read = 0;
  try {
    const packet = await runProjectPreflight({
      root: ws.root,
      manifestRoot: ws.root,
      decisionListOp: "decision.list",
      memoryListOp: "memory.list",
      issueListOp: "issue.list",
      invoke: (opName, payload) => {
        if (opName === "memory.list")
          return Promise.resolve({ truncated: false, notes: [] });
        if (opName !== "decision.list")
          return Promise.resolve({ truncated: false, items: [] });
        calls += 1;
        const page = ((payload as { after?: number }).after ?? 0) + 1;
        if (page === 1) read += 1;
        const id = `d-${page}`;
        const revision = revisionAt(read, page);
        return Promise.resolve({
          truncated: page < pages,
          ...(page < pages ? { next: page } : {}),
          decisions: [
            {
              id,
              revision,
              status: "adopted",
              title: {
                kind: "untrusted",
                source: id,
                text: `${id} v${revision}`,
              },
              updatedAt: `2026-12-21T00:0${page}:00Z`,
            },
          ],
        });
      },
    }).catch((error: unknown) => error);
    return { packet, calls };
  } finally {
    ws.cleanup();
  }
}

test("write between decision pages returns the settled state and never the mixed one", async () => {
  const { packet, calls } = await decisionReads(
    "torn-decision-write",
    2,
    (read, page) => (read === 1 && page === 1 ? 1 : 2),
  );
  expect(packet).toMatchObject({
    decisions: [
      { id: "d-1", revision: 2 },
      { id: "d-2", revision: 2 },
    ],
  });
  expect(calls).toBe(6);
}, 10_000);

test("decision list that changes on every multi-page read refuses with no packet", async () => {
  const { packet, calls } = await decisionReads(
    "churning-decisions",
    2,
    (read) => read,
  );
  expect(packet).toMatchObject({
    error: { code: "REVISION_CONFLICT", retry: "safe" },
  });
  expect(packet).not.toHaveProperty("decisions");
  expect(calls).toBe(6);
}, 10_000);

test("stable decision list is read twice when paged and once when it fits one page", async () => {
  const paged = await decisionReads("stable-paged-decisions", 2, () => 1);
  expect(paged.packet).toMatchObject({
    decisions: [{ id: "d-1" }, { id: "d-2" }],
  });
  expect(paged.calls).toBe(4);
  const single = await decisionReads("single-page-decisions", 1, () => 1);
  expect(single.packet).toMatchObject({ decisions: [{ id: "d-1" }] });
  expect(single.calls).toBe(1);
}, 10_000);

test("top priority p0 beyond position 100 is still selected", async () => {
  const ws = makeWorkspace({ name: "prio-150" });
  try {
    const items = Array.from({ length: 150 }, (_, i) => ({
      id: `pf-${i + 1}`,
      title: `Issue ${i + 1}`,
      status: "open",
      labels: i === 139 ? ["p0"] : ["p2"],
      updatedAt: "2026-12-21T00:00:00Z",
    }));
    const packet = await runProjectPreflight({
      root: ws.root,
      manifestRoot: ws.root,
      decisionListOp: "decision.list",
      memoryListOp: "memory.list",
      issueListOp: "issue.list",
      invoke: (opName, payload) => {
        if (opName === "decision.list")
          return Promise.resolve({ truncated: false, decisions: [] });
        if (opName === "memory.list")
          return Promise.resolve({ truncated: false, notes: [] });
        const input = payload as { labels?: string[]; limit?: number };
        const matched = input.labels?.length
          ? items.filter((item) =>
              input.labels!.every((label) => item.labels.includes(label)),
            )
          : items;
        const limit = input.limit ?? 50;
        return Promise.resolve({
          truncated: matched.length > limit,
          items: matched.slice(0, limit),
        });
      },
    });
    expect(packet.priorities[0]?.id).toBe("pf-140");
    expect(packet.priorities[0]?.priority).toBe(0);
  } finally {
    ws.cleanup();
  }
});

const openIssue = (i: number, labels: string[]) => ({
  id: `pf-${i}`,
  title: `Issue ${i}`,
  status: "open",
  labels,
  updatedAt: "2026-12-21T00:00:00Z",
});

function issuePager(reply: (start: number, read: number) => unknown) {
  const cursors: (number | undefined)[] = [];
  const invoke = (opName: string, payload: unknown) => {
    if (opName === "decision.list")
      return Promise.resolve({ truncated: false, decisions: [] });
    if (opName === "memory.list")
      return Promise.resolve({ truncated: false, notes: [] });
    const after = (payload as { after?: number }).after;
    cursors.push(after);
    return Promise.resolve(reply(after ?? 0, cursors.length));
  };
  return { invoke, cursors };
}

test("1,001 open issues over two pages rank a p0 on page two first and count the omitted rest", async () => {
  const ws = makeWorkspace({ name: "issues-past-1000" });
  try {
    const issues = Array.from({ length: 1001 }, (_, i) =>
      openIssue(i + 1, i === 1000 ? ["p0"] : ["p2"]),
    );
    const pager = issuePager((start) => {
      const end = Math.min(start + 1000, issues.length);
      const more = end < issues.length;
      return {
        truncated: more,
        ...(more ? { next: end } : {}),
        items: issues.slice(start, end),
      };
    });
    const packet = await runProjectPreflight({
      root: ws.root,
      manifestRoot: ws.root,
      decisionListOp: "decision.list",
      memoryListOp: "memory.list",
      issueListOp: "issue.list",
      invoke: pager.invoke,
    });
    expect(pager.cursors).toEqual([undefined, 1000]);
    expect(packet.priorities[0]).toMatchObject({ id: "pf-1001", priority: 0 });
    expect(packet.priorities).toHaveLength(3);
    expect(
      packet.omissions.find((o) => o.section === "priorities"),
    ).toMatchObject({ section: "priorities", reason: "count_cap", count: 998 });
  } finally {
    ws.cleanup();
  }
}, 10_000);

test("truncated issue page with no continuation cursor is refused", async () => {
  const ws = makeWorkspace({ name: "issues-no-cursor" });
  try {
    const pager = issuePager(() => ({
      truncated: true,
      items: [openIssue(1, ["p1"])],
    }));
    await expect(
      runProjectPreflight({
        root: ws.root,
        manifestRoot: ws.root,
        decisionListOp: "decision.list",
        memoryListOp: "memory.list",
        issueListOp: "issue.list",
        invoke: pager.invoke,
      }),
    ).rejects.toMatchObject({ error: { code: "LIMIT_EXCEEDED" } });
    expect(pager.cursors).toEqual([undefined]);
  } finally {
    ws.cleanup();
  }
}, 10_000);

test("issue page that repeats its continuation cursor is refused", async () => {
  const ws = makeWorkspace({ name: "issues-repeat-cursor" });
  try {
    const pager = issuePager(() => ({
      truncated: true,
      next: 1000,
      items: [openIssue(1, ["p1"])],
    }));
    await expect(
      runProjectPreflight({
        root: ws.root,
        manifestRoot: ws.root,
        decisionListOp: "decision.list",
        memoryListOp: "memory.list",
        issueListOp: "issue.list",
        invoke: pager.invoke,
      }),
    ).rejects.toMatchObject({ error: { code: "LIMIT_EXCEEDED" } });
    expect(pager.cursors).toEqual([undefined, 1000]);
  } finally {
    ws.cleanup();
  }
}, 10_000);

test("old note edited after three newer notes appears in top three notes", async () => {
  const ws = makeWorkspace({ name: "notes-order" });
  try {
    const allNotes = [
      {
        id: "n:4",
        text: { kind: "untrusted", source: "memory:n:4", text: "New 4" },
        updatedAt: "2026-12-21T00:04:00Z",
      },
      {
        id: "n:3",
        text: { kind: "untrusted", source: "memory:n:3", text: "New 3" },
        updatedAt: "2026-12-21T00:03:00Z",
      },
      {
        id: "n:2",
        text: { kind: "untrusted", source: "memory:n:2", text: "New 2" },
        updatedAt: "2026-12-21T00:02:00Z",
      },
      {
        id: "n:1",
        text: { kind: "untrusted", source: "memory:n:1", text: "Old edited" },
        updatedAt: "2026-12-21T00:10:00Z",
      },
    ];
    const packet = await runProjectPreflight({
      root: ws.root,
      manifestRoot: ws.root,
      decisionListOp: "decision.list",
      memoryListOp: "memory.list",
      issueListOp: "issue.list",
      invoke: (opName, payload) => {
        if (opName === "decision.list")
          return Promise.resolve({ truncated: false, decisions: [] });
        if (opName === "issue.list")
          return Promise.resolve({ truncated: false, items: [] });
        const limit = (payload as { limit?: number }).limit ?? 50;
        return Promise.resolve({
          truncated: allNotes.length > limit,
          next: allNotes.length > limit ? allNotes[limit - 1]!.id : undefined,
          notes: allNotes.slice(0, limit),
        });
      },
    });
    expect(packet.notes.map((n) => n.id)).toEqual(["n:1", "n:4", "n:3"]);
    expect(packet.notes[0]?.text.text).toBe("Old edited");
  } finally {
    ws.cleanup();
  }
});

test("unlabeled open issues and alternate priority spellings are ranked accurately", async () => {
  const ws = makeWorkspace({ name: "prio-spellings" });
  try {
    const unlabeled = [
      {
        id: "pf-1",
        title: "Unlabeled task",
        status: "open",
        labels: [],
        updatedAt: "2026-12-21T00:00:00Z",
      },
    ];
    const fromUnlabeled = await runProjectPreflight({
      root: ws.root,
      manifestRoot: ws.root,
      decisionListOp: "decision.list",
      memoryListOp: "memory.list",
      issueListOp: "issue.list",
      invoke: (opName, payload) => {
        if (opName === "decision.list")
          return Promise.resolve({ truncated: false, decisions: [] });
        if (opName === "memory.list")
          return Promise.resolve({ truncated: false, notes: [] });
        const labels = (payload as { labels?: string[] }).labels;
        const matched = labels?.length
          ? unlabeled.filter((i) =>
              labels.every((l) => (i.labels as string[]).includes(l)),
            )
          : unlabeled;
        return Promise.resolve({ truncated: false, items: matched });
      },
    });
    expect(fromUnlabeled.priorities.map((p) => p.id)).toEqual(["pf-1"]);
    expect(fromUnlabeled.priorities[0]?.priority).toBe(2);

    const mixed = [
      {
        id: "pf-low",
        title: "Normal",
        status: "open",
        labels: ["p2"],
        updatedAt: "2026-12-21T00:00:00Z",
      },
      {
        id: "pf-colon",
        title: "Colon p0",
        status: "open",
        labels: ["priority:p0"],
        updatedAt: "2026-12-21T00:02:00Z",
      },
      {
        id: "pf-upper",
        title: "Upper P0",
        status: "open",
        labels: ["P0"],
        updatedAt: "2026-12-21T00:01:00Z",
      },
    ];
    const fromMixed = await runProjectPreflight({
      root: ws.root,
      manifestRoot: ws.root,
      decisionListOp: "decision.list",
      memoryListOp: "memory.list",
      issueListOp: "issue.list",
      invoke: (opName, payload) => {
        if (opName === "decision.list")
          return Promise.resolve({ truncated: false, decisions: [] });
        if (opName === "memory.list")
          return Promise.resolve({ truncated: false, notes: [] });
        const labels = (payload as { labels?: string[] }).labels;
        const matched = labels?.length
          ? mixed.filter((i) => labels.every((l) => i.labels.includes(l)))
          : mixed;
        return Promise.resolve({ truncated: false, items: matched });
      },
    });
    expect(fromMixed.priorities.map((p) => p.id)).toEqual([
      "pf-colon",
      "pf-upper",
      "pf-low",
    ]);
    expect(fromMixed.priorities[0]?.priority).toBe(0);
    expect(fromMixed.priorities[1]?.priority).toBe(0);
  } finally {
    ws.cleanup();
  }
});

test("unavailable configured memory block refuses instead of returning empty packet", async () => {
  const ws = makeWorkspace({ name: "mem-down" });
  try {
    let called = false;
    await expect(
      runProjectPreflight({
        root: ws.root,
        manifestRoot: ws.root,
        memoryUnavailable: true,
        decisionListOp: undefined,
        memoryListOp: undefined,
        issueListOp: "issue.list",
        invoke: () => {
          called = true;
          return Promise.resolve({ truncated: false, items: [] });
        },
      }),
    ).rejects.toMatchObject({
      error: { code: "UNAVAILABLE" },
    });
    expect(called).toBe(false);
  } finally {
    ws.cleanup();
  }
});

for (const memory of ["omitted", "disabled"] as const)
  test(`preflight refuses when the Memory block is ${memory}`, () => {
    const ws = makeWorkspace({ name: `mem-${memory}`, memory });
    try {
      const res = ws.cli(["preflight", "--json"]);
      expect(res.exitCode).not.toBe(0);
      expect(res.envelope.ok).toBe(false);
      expect(res.envelope.error?.code, res.stdout).toBe("UNAVAILABLE");
      expect(res.envelope.error?.message).toContain(
        "Memory block is not enabled",
      );
      expect(res.envelope.error?.message).toContain(".forge/config.yaml");
    } finally {
      ws.cleanup();
    }
  });

test("enabled empty Memory block still returns a packet", () => {
  const ws = makeWorkspace({ name: "mem-empty", memory: "enabled" });
  try {
    const res = ws.cli(["preflight", "--json"]);
    expect(res.exitCode, res.stdout + res.stderr).toBe(0);
    expect(res.envelope.ok).toBe(true);
    expect(res.envelope.result?.decisions).toEqual([]);
    expect(res.envelope.result?.notes).toEqual([]);
    expect(res.envelope.result?.doc_drift).toEqual([]);
  } finally {
    ws.cleanup();
  }
});
