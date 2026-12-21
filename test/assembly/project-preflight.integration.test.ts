import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  createAssembly,
  localCall,
  localContext,
} from "../../src/assembly/index.ts";
import { localIdentityResolver } from "../../src/assembly/identity.ts";
import { resolvePreflightProject } from "../../src/assembly/project-preflight.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { runCli } from "../../src/surface/cli.ts";
import { relay } from "../fixtures/owner-approval.ts";

setDefaultTimeout(30_000);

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
  error?: { code?: string; message?: string };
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
  const device = options.deviceRoot ?? mkdtempSync(join(tmpdir(), "forge-pf-dev-"));
  const ownsDevice = options.deviceRoot === undefined;
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(join(root, ".forge", "config.yaml"), configText());
  const projectId = options.id ?? randomUUID();
  const projectName = options.name ?? "demo-proj";
  if (options.withManifest !== false) {
    writeFileSync(
      join(root, ".forge", "project.json"),
      JSON.stringify({ schema: 1, id: projectId, name: projectName }),
    );
  }
  const previous = process.env.FORGE_DEVICE_ROOT;
  process.env.FORGE_DEVICE_ROOT = device;
  const cleanup = () => {
    if (previous === undefined) delete process.env.FORGE_DEVICE_ROOT;
    else process.env.FORGE_DEVICE_ROOT = previous;
    rmSync(root, { recursive: true, force: true });
    if (ownsDevice) rmSync(device, { recursive: true, force: true });
  };
  return { root, device, projectId, projectName, cleanup };
}

async function runForge(
  root: string,
  argv: readonly string[],
  session = "pf-test",
  options?: { human?: boolean },
) {
  const previous = process.env.FORGE_SESSION;
  process.env.FORGE_SESSION = session;
  const assembly = createAssembly(root);
  try {
    const base = localCall(assembly);
    const callOptions = options?.human
      ? { ...base, caller: "human" as const }
      : base;
    const response = await runCli(assembly.catalog, argv, callOptions);
    return {
      exitCode: response.exitCode,
      envelope: JSON.parse(response.stdout) as PreflightEnvelope,
    };
  } finally {
    if (previous === undefined) delete process.env.FORGE_SESSION;
    else process.env.FORGE_SESSION = previous;
    assembly.close?.();
  }
}

async function proposeAndAdoptDecision(
  root: string,
  title: string,
  session = "pf-test",
) {
  const assembly = createAssembly(root);
  const previous = process.env.FORGE_SESSION;
  process.env.FORGE_SESSION = session;
  try {
    const proposeRes = await runCli(
      assembly.catalog,
      [
        "decision",
        "propose",
        "--input",
        JSON.stringify({ title, summary: `Summary for ${title}` }),
      ],
      localCall(assembly),
    );
    const proposed = JSON.parse(proposeRes.stdout) as {
      ok: boolean;
      result?: { id: string; revision: number };
    };
    expect(proposed.ok, proposeRes.stdout).toBe(true);
    const id = proposed.result!.id;
    const adoptInput = { id, expectRevision: proposed.result!.revision };
    const approval = relay(
      assembly,
      "decision.adopt",
      adoptInput,
      "approve",
    );
    const adoptRes = await runCli(
      assembly.catalog,
      [
        "decision",
        "adopt",
        "--input",
        JSON.stringify({ ...adoptInput, approval }),
      ],
      localCall(assembly),
    );
    const adopted = JSON.parse(adoptRes.stdout) as { ok: boolean };
    expect(adopted.ok, adoptRes.stdout).toBe(true);
    return id;
  } finally {
    if (previous === undefined) delete process.env.FORGE_SESSION;
    else process.env.FORGE_SESSION = previous;
    assembly.close?.();
  }
}

test("happy path is deterministic and performs no writes or claims", async () => {
  const ws = makeWorkspace({ name: "alpha-app" });
  try {
    const first = await runForge(ws.root, ["project", "preflight", "--json"]);
    const second = await runForge(ws.root, ["project", "preflight", "--json"]);
    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(0);
    expect(first.envelope.ok).toBe(true);
    expect(second.envelope.ok).toBe(true);
    expect(first.envelope.result?.project).toBe("alpha-app");
    expect(first.envelope.result?.incarnation).toBe(ws.projectId);
    expect(first.envelope.result?.visibility).toBe("local");
    expect(first.envelope.result?.snapshot_rev).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(first.envelope.result?.pack).toBe(second.envelope.result?.pack);
    expect(first.envelope.result?.snapshot_rev).toBe(
      second.envelope.result?.snapshot_rev,
    );
  } finally {
    ws.cleanup();
  }
});

test("explicit matching project returns the same packet as omitted", async () => {
  const ws = makeWorkspace({ name: "beta-app" });
  try {
    const omitted = await runForge(ws.root, ["project", "preflight", "--json"]);
    const explicit = await runForge(ws.root, [
      "project",
      "preflight",
      "--input",
      JSON.stringify({ project: "beta-app" }),
      "--json",
    ]);
    expect(omitted.exitCode).toBe(0);
    expect(explicit.exitCode).toBe(0);
    expect(explicit.envelope.result).toEqual(omitted.envelope.result);
  } finally {
    ws.cleanup();
  }
});

test("wrong explicit project is refused with WRONG_SCOPE", async () => {
  const ws = makeWorkspace({ name: "gamma-app" });
  try {
    const res = await runForge(ws.root, [
      "project",
      "preflight",
      "--input",
      JSON.stringify({ project: "other-project" }),
      "--json",
    ]);
    expect(res.exitCode).not.toBe(0);
    expect(res.envelope.ok).toBe(false);
    expect(res.envelope.error?.code).toBe("WRONG_SCOPE");
  } finally {
    ws.cleanup();
  }
});

test("missing project manifest is refused with CONTEXT_MISSING", async () => {
  const ws = makeWorkspace({ withManifest: false });
  try {
    const res = await runForge(ws.root, ["project", "preflight", "--json"]);
    expect(res.exitCode).not.toBe(0);
    expect(res.envelope.ok).toBe(false);
    expect(res.envelope.error?.code).toBe("CONTEXT_MISSING");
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

test("notes from another project root or device are excluded", async () => {
  const sharedDevice = mkdtempSync(join(tmpdir(), "forge-pf-shared-dev-"));
  const wsA = makeWorkspace({ name: "proj-a", deviceRoot: sharedDevice });
  const wsB = makeWorkspace({ name: "proj-b", deviceRoot: sharedDevice });
  try {
    const addNote = async (root: string, text: string, level: string) => {
      const res = await runForge(root, [
        "memory",
        "add",
        "--input",
        JSON.stringify({ text, level }),
        "--json",
      ]);
      expect(res.exitCode).toBe(0);
    };
    await addNote(wsA.root, "alpha-only-project-note", "project");
    await addNote(wsA.root, "device-wide-secret-note", "device");
    await addNote(wsB.root, "beta-only-project-note", "project");

    const preflightA = await runForge(wsA.root, [
      "project",
      "preflight",
      "--json",
    ]);
    expect(preflightA.exitCode).toBe(0);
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

test("fresh read after adopting a decision includes it and updates snapshot_rev", async () => {
  const ws = makeWorkspace({ name: "delta-app" });
  try {
    const before = await runForge(ws.root, ["project", "preflight", "--json"]);
    expect(before.exitCode).toBe(0);
    const beforeRev = before.envelope.result?.snapshot_rev;

    const id = await proposeAndAdoptDecision(ws.root, "Use local preflight");

    const after = await runForge(ws.root, ["project", "preflight", "--json"]);
    expect(after.exitCode).toBe(0);
    expect(after.envelope.result?.snapshot_rev).not.toBe(beforeRev);
    expect(after.envelope.result?.decisions.map((d) => d.id)).toContain(id);
  } finally {
    ws.cleanup();
  }
});

test("preflight issues bounded store calls regardless of record count", async () => {
  const ws = makeWorkspace({ name: "bound-app" });
  try {
    for (let i = 0; i < 6; i += 1) {
      await runForge(ws.root, [
        "memory",
        "add",
        "--input",
        JSON.stringify({ text: `note-${i}`, level: "project" }),
        "--json",
      ]);
      await runForge(ws.root, [
        "issue",
        "create",
        "--input",
        JSON.stringify({ title: `issue-${i}` }),
        "--json",
      ]);
    }
    const assembly = createAssembly(ws.root);
    const invoked: string[] = [];
    const originalInvoke = assembly.catalog.invoke.bind(assembly.catalog);
    assembly.catalog.invoke = (req, signal) => {
      invoked.push(req.op);
      return originalInvoke(req, signal);
    };
    try {
      const response = await runCli(
        assembly.catalog,
        ["project", "preflight", "--json"],
        localCall(assembly),
      );
      expect(response.exitCode).toBe(0);
      const nestedReads = invoked.filter((op) => op !== "project.preflight");
      expect(nestedReads.length).toBeLessThanOrEqual(4);
    } finally {
      assembly.close?.();
    }
  } finally {
    ws.cleanup();
  }
});

test("CLI and MCP stdio surfaces return the same preflight packet", async () => {
  const ws = makeWorkspace({ name: "parity-app" });
  const bin = resolve("dist/bin/forge.js");
  const node = Bun.which("node")!;
  try {
    const cli = await runForge(ws.root, ["project", "preflight", "--json"]);
    expect(cli.exitCode).toBe(0);
    const assembly = createAssembly(ws.root);
    try {
      const handlers = createMcpHandlers(assembly.mcpCatalog, assembly.exposure, {
        context: localContext(assembly, { kind: "agent", id: "mcp" }),
        resolveContext: localIdentityResolver(ws.device, { ...process.env }, false),
      });
      const mcp = await handlers.callTool("project_preflight", {});
      const parsed = JSON.parse(
        (mcp.content[0] as { text: string }).text,
      ) as PreflightEnvelope;
      expect(parsed.ok).toBe(true);
      expect(parsed.result).toEqual(cli.envelope.result);
    } finally {
      assembly.close?.();
    }
    const stdio = spawnSync(node, [bin, "--mcp"], {
      cwd: ws.root,
      env: {
        ...process.env,
        FORGE_DEVICE_ROOT: ws.device,
        FORGE_DEVICE_ID: "pf-stdio",
        FORGE_SESSION: "pf-stdio",
      },
      input: [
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
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "project_preflight", arguments: {} },
        }),
      ].join("\n") + "\n",
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    });
    expect(stdio.status, stdio.stderr + stdio.stdout).toBe(0);
    const line = stdio.stdout
      .split(/\r?\n/)
      .find((text) => text.includes('"id":2'));
    expect(line).toBeDefined();
    const reply = JSON.parse(line!) as {
      result?: { content?: { text: string }[] };
    };
    const stdioEnvelope = JSON.parse(
      reply.result?.content?.[0]?.text ?? "{}",
    ) as PreflightEnvelope;
    expect(stdioEnvelope.ok).toBe(true);
    expect(stdioEnvelope.result).toEqual(cli.envelope.result);
  } finally {
    ws.cleanup();
  }
});
