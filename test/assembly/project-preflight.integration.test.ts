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

const configText = (expose: readonly string[] = ["project.preflight"]) =>
  [
    "schemaVersion: forge.config/1",
    "blocks:",
    "  work:",
    "    source:",
    "      builtin: forge/work",
    "    config:",
    "      idPrefix: pf",
    "  memory:",
    "    source:",
    "      builtin: forge/memory",
    "mcp:",
    "  expose:",
    ...expose.map((op) => `    - ${op}`),
    "",
  ].join("\n");

function makeWorkspace(options: {
  name?: string;
  id?: string;
  withManifest?: boolean;
  deviceRoot?: string;
}) {
  const root = mkdtempSync(join(tmpdir(), "forge-pf-"));
  const device =
    options.deviceRoot ?? mkdtempSync(join(tmpdir(), "forge-pf-dev-"));
  const ownsDevice = options.deviceRoot === undefined;
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(join(root, ".forge", "config.yaml"), configText());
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
    const first = ws.cli(["project", "preflight", "--json"]);
    const second = ws.cli(["project", "preflight", "--json"]);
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
    const omitted = ws.cli(["project", "preflight", "--json"]);
    const explicit = ws.cli([
      "project",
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
      "project",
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
    const res = ws.cli(["project", "preflight", "--json"]);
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

    const preflightA = wsA.cli(["project", "preflight", "--json"]);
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
    const before = ws.cli(["project", "preflight", "--json"]);
    expect(before.exitCode, before.stdout).toBe(0);
    const beforeRev = before.envelope.result?.snapshot_rev;

    const proposed = ws.cli([
      "decision",
      "propose",
      "--input",
      JSON.stringify({
        title: "Use local preflight",
        summary: "Read bound project state in one shot.",
      }),
      "--json",
    ]);
    expect(proposed.exitCode, proposed.stdout).toBe(0);
    const id = (proposed.envelope.result as unknown as { id: string }).id;
    const rev = (proposed.envelope.result as unknown as { revision: number })
      .revision;
    const firstAdopt = ws.cli([
      "decision",
      "adopt",
      "--input",
      JSON.stringify({ id, expectRevision: rev }),
      "--json",
    ]);
    const approval = approvalReply(firstAdopt.envelope, {
      harness: "fixture",
      thread: "fixture",
    });
    const adopted = ws.cli([
      "decision",
      "adopt",
      "--input",
      JSON.stringify({ id, expectRevision: rev, approval }),
      "--json",
    ]);
    expect(adopted.exitCode, adopted.stdout).toBe(0);

    const after = ws.cli(["project", "preflight", "--json"]);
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
      invoke: async (opName) => {
        calls.push(opName);
        if (opName === "decision.list") {
          return {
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
          };
        }
        if (opName === "memory.list") {
          return {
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
          };
        }
        return {
          truncated: false,
          items: Array.from({ length: 30 }, (_, i) => ({
            id: `pf-${i + 1}`,
            title: `Issue ${i + 1}`,
            status: "open",
            labels: i === 0 ? ["p0"] : ["p2"],
            updatedAt: "2026-12-21T00:00:00Z",
          })),
        };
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
    const cli = ws.cli(["project", "preflight", "--json"]);
    expect(cli.exitCode, cli.stdout).toBe(0);
    const mcp = ws.mcpCall("project_preflight", {});
    expect(mcp?.ok).toBe(true);
    expect(mcp?.result).toEqual(cli.envelope.result);
  } finally {
    ws.cleanup();
  }
});
