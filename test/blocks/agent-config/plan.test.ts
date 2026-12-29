import { expect, setDefaultTimeout, test } from "bun:test";
import { yamlConfigCodec } from "../../../src/adapters/config-yaml/index.ts";
import { compileBundle } from "../../../src/blocks/agent-config/index.ts";
import { renderInstructions } from "../../../src/blocks/agent-config/instructions.ts";
import { renderMcp } from "../../../src/blocks/agent-config/mcp.ts";
import {
  APPLIED_SCHEMA_VERSION,
  buildApplyJournal,
  parseAppliedState,
  parseApplyJournal,
  hygieneOwnershipKey,
  planApply,
  planKeyStates,
  planTargetPaths,
  sectionDigests,
  type AppliedStateRecord,
} from "../../../src/blocks/agent-config/plan.ts";

setDefaultTimeout(15_000);

const encode = (text: string) => new TextEncoder().encode(text);

function buildFixture(
  overrides: Readonly<Record<string, string | Uint8Array>> = {},
) {
  const base: Record<string, string | Uint8Array> = {
    "agent-config.yaml": `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude, codex, opencode, hermes]
  instructions: [instructions/shared/behavior.md]
  routing: routing/policy.json
  skills: [skills/*]
  mcp: mcp/servers.json
  workflows: [workflows/dispatch.ts]
  hooks: [hooks/guard.js]
`,
    "instructions/shared/behavior.md": "Be direct.\n",
    "routing/policy.json": JSON.stringify({
      schemaVersion: "forge.routing-policy/2",
      roles: { edit: { provider: "opencode" } },
      providers: { opencode: { enabled: true } },
    }),
    "skills/review/SKILL.md":
      "---\nname: review\ndescription: Reviews changes.\n---\nSteps.\n",
    "skills/review/icon.bin": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    "mcp/servers.json": JSON.stringify({
      mcpServers: {
        docs: {
          url: "https://docs.example.test/mcp",
          headers: { Authorization: "Bearer secret://personal/docs" },
        },
      },
    }),
    "secrets/schema.json": JSON.stringify({
      variables: { DOCS_TOKEN: "secret://personal/docs" },
    }),
    "workflows/dispatch.ts": "export const run = true;\n",
    "hooks/guard.js": "export const guard = true;\n",
    ...overrides,
  };
  const files = new Map<string, Uint8Array>(
    Object.entries(base).map(([k, v]) => [
      k,
      typeof v === "string" ? encode(v) : v,
    ]),
  );
  const compiled = compileBundle(files, yamlConfigCodec);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.problems));
  const instructions = renderInstructions(compiled.bundle);
  const mcp = renderMcp(compiled.bundle, "linux");
  if (!instructions.ok || !mcp.ok) throw new Error("Render failed");
  return { bundle: compiled.bundle, instructions: instructions.files, mcp };
}

test("planApply projects all targets, preserves user settings, and computes changedSections and journal", () => {
  const { bundle, instructions, mcp } = buildFixture();
  const paths = planTargetPaths(bundle, instructions, mcp.rendered);
  expect(paths).toContain(".claude/AGENTS.md");
  expect(paths).toContain(".claude.json");
  expect(paths).toContain(".codex/config.toml");
  expect(paths).toContain(".config/opencode/opencode.json");
  expect(paths).toContain(".hermes/config.yaml");
  expect(paths).toContain(".hermes/SOUL.md");
  expect(paths).toContain(".agents/skills/review/SKILL.md");
  expect(paths).toContain(".agents/skills/review/icon.bin");
  expect(paths).toContain(".agent-state/forge-routing-policy.json");
  expect(paths).not.toContain(".agent-state/routing-policy.json");
  expect(paths).toContain(".t3/workflows/dispatch.ts");
  expect(paths).toContain(".agents/hooks/guard.js");

  const existing = new Map<string, Uint8Array | "unreadable">([
    [".claude.json", encode('{"theme":"dark","custom":42}\n')],
    [".hermes/SOUL.md", encode("Personal notes.\n")],
    [".codex/config.toml", encode('model = "gpt-6"\n')],
    [".hermes/config.yaml", encode("theme: dark\n")],
  ]);
  const plan = planApply({
    bundle,
    instructions,
    mcp: mcp.rendered,
    requiredVariables: mcp.variables,
    envPresent: new Set(["DOCS_TOKEN"]),
    existing,
    previous: undefined,
    codec: yamlConfigCodec,
  });
  expect(plan.ok).toBe(true);
  if (!plan.ok) return;
  expect(plan.changedSections).toEqual([
    "routing",
    "instructions",
    "skills",
    "mcp",
    "workflows",
    "hooks",
  ]);

  const claudeJson = plan.writes.find((w) => w.path === ".claude.json")!;
  expect(
    JSON.parse(new TextDecoder().decode(claudeJson.content)),
  ).toMatchObject({
    theme: "dark",
    custom: 42,
    mcpServers: {
      docs: { type: "http", url: "https://docs.example.test/mcp" },
    },
  });
  const soul = plan.writes.find((w) => w.path === ".hermes/SOUL.md")!;
  const soulText = new TextDecoder().decode(soul.content);
  expect(soulText).toContain("Personal notes.");
  expect(soulText).toContain("<!-- BEGIN forge agent-config -->");
  const codexToml = plan.writes.find((w) => w.path === ".codex/config.toml")!;
  expect(new TextDecoder().decode(codexToml.content)).toContain(
    'model = "gpt-6"',
  );

  const journal = buildApplyJournal({
    profile: "personal",
    revision: 1,
    bundleDigest: bundle.bundleDigest,
    backupId: "00000000-0000-4000-8000-000000000000",
    backupFiles: new Map(),
    previousApplied: undefined,
    keyStates: planKeyStates({
      bundle,
      mcp: mcp.rendered,
      previous: undefined,
      writes: plan.writes,
      codec: yamlConfigCodec,
    }),
    writes: plan.writes,
    startedAt: "2026-12-18T00:00:00.000Z",
  });
  expect(parseApplyJournal(JSON.stringify(journal))).toEqual(journal);

  const applied: AppliedStateRecord = {
    schemaVersion: APPLIED_SCHEMA_VERSION,
    profile: "personal",
    revision: 1,
    bundleDigest: bundle.bundleDigest,
    sections: plan.sections,
    files: plan.ownership,
    updatedAt: "2026-12-18T00:00:00.000Z",
  };
  expect(parseAppliedState(JSON.stringify(applied))).toEqual(applied);

  const nextExisting = new Map<string, Uint8Array | "unreadable">(
    plan.writes.map((w) => [w.path, w.content]),
  );
  const rerun = planApply({
    bundle,
    instructions,
    mcp: mcp.rendered,
    requiredVariables: mcp.variables,
    envPresent: new Set(["DOCS_TOKEN"]),
    existing: nextExisting,
    previous: applied,
    codec: yamlConfigCodec,
  });
  expect(rerun.ok).toBe(true);
  if (!rerun.ok) return;
  expect(rerun.changedSections).toEqual([]);
  expect(rerun.writes.every((w) => !w.changed)).toBe(true);
});

test("planApply refuses missing HTTP MCP env vars, unreadable links, and unowned local edits", () => {
  const { bundle, instructions, mcp } = buildFixture();
  const existing = new Map<string, Uint8Array | "unreadable">([
    [".claude/AGENTS.md", encode("Hand-edited instructions.\n")],
    [".agents/hooks/guard.js", "unreadable"],
    [
      ".hermes/SOUL.md",
      encode("<!-- BEGIN forge agent-config -->\nunclosed\n"),
    ],
    [
      ".claude.json",
      encode('{"mcpServers":{"other":{"url":"https://x.test"}}}\n'),
    ],
  ]);
  const result = planApply({
    bundle,
    instructions,
    mcp: mcp.rendered,
    requiredVariables: mcp.variables,
    envPresent: new Set(),
    existing,
    previous: undefined,
    codec: yamlConfigCodec,
  });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.refusals.map(({ code, path }) => ({ code, path }))).toEqual([
    { code: "ENV_MISSING", path: "DOCS_TOKEN" },
    { code: "DRIFT_LOCAL_EDIT", path: ".claude/AGENTS.md" },
    { code: "FILE_INVALID", path: ".hermes/SOUL.md" },
    { code: "TARGET_UNREADABLE", path: ".agents/hooks/guard.js" },
    { code: "DRIFT_LOCAL_EDIT", path: ".claude.json" },
  ]);
});

test("planApply allows updating Forge-owned files and preserves user edits outside managed blocks", () => {
  const v1 = buildFixture();
  const initial = planApply({
    bundle: v1.bundle,
    instructions: v1.instructions,
    mcp: v1.mcp.rendered,
    requiredVariables: v1.mcp.variables,
    envPresent: new Set(["DOCS_TOKEN"]),
    existing: new Map([[".hermes/SOUL.md", encode("User note v1.\n")]]),
    previous: undefined,
    codec: yamlConfigCodec,
  });
  expect(initial.ok).toBe(true);
  if (!initial.ok) return;

  const applied: AppliedStateRecord = {
    schemaVersion: APPLIED_SCHEMA_VERSION,
    profile: "personal",
    revision: 1,
    bundleDigest: v1.bundle.bundleDigest,
    sections: initial.sections,
    files: initial.ownership,
    updatedAt: "2026-12-18T00:00:00.000Z",
  };
  const disk = new Map<string, Uint8Array | "unreadable">(
    initial.writes.map((w) => [w.path, w.content]),
  );
  const updatedSoul = new TextDecoder()
    .decode(disk.get(".hermes/SOUL.md") as Uint8Array)
    .replace("User note v1.", "User note v2.");
  disk.set(".hermes/SOUL.md", encode(updatedSoul));

  const v2 = buildFixture({
    "instructions/shared/behavior.md": "Be concise.\n",
  });
  const upgraded = planApply({
    bundle: v2.bundle,
    instructions: v2.instructions,
    mcp: v2.mcp.rendered,
    requiredVariables: v2.mcp.variables,
    envPresent: new Set(["DOCS_TOKEN"]),
    existing: disk,
    previous: applied,
    codec: yamlConfigCodec,
  });
  expect(upgraded.ok).toBe(true);
  if (!upgraded.ok) return;
  expect(upgraded.changedSections).toEqual(["instructions"]);
  const nextSoul = new TextDecoder().decode(
    upgraded.writes.find((w) => w.path === ".hermes/SOUL.md")!.content,
  );
  expect(nextSoul).toContain("User note v2.");
  expect(nextSoul).toContain("Be concise.");
  expect(sectionDigests(v2.bundle).instructions).not.toBe(
    sectionDigests(v1.bundle).instructions,
  );
});

test("parseAppliedState and parseApplyJournal reject corrupt or duplicate-key payloads", () => {
  expect(parseAppliedState("{")).toBeUndefined();
  expect(parseApplyJournal("{")).toBeUndefined();
  expect(
    parseAppliedState(
      `{"schemaVersion":"${APPLIED_SCHEMA_VERSION}","profile":"personal","profile":"work"}`,
    ),
  ).toBeUndefined();
});

test("planApply refuses unowned TOML mcp_servers tables outside the managed block", () => {
  const { bundle, instructions, mcp } = buildFixture();
  const result = planApply({
    bundle,
    instructions,
    mcp: mcp.rendered,
    requiredVariables: mcp.variables,
    envPresent: new Set(["DOCS_TOKEN"]),
    existing: new Map([
      [
        ".codex/config.toml",
        encode(
          'model = "gpt-6"\n\n[mcp_servers.docs]\nurl = "https://other.test"\n',
        ),
      ],
    ]),
    previous: undefined,
    codec: yamlConfigCodec,
  });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.refusals).toEqual([
    expect.objectContaining({
      code: "DRIFT_LOCAL_EDIT",
      path: ".codex/config.toml",
    }),
  ]);
});

test("planApply clears previously owned MCP targets when mcpServers becomes empty and refuses unowned edits", () => {
  checkRemoval({});
});

test("planApply clears previously owned MCP targets when the last server is excluded and refuses drift", () => {
  checkRemoval({ docs: { command: "run", harnesses: ["pi"] } });
}, 30_000);

function checkRemoval(mcpServers: Record<string, unknown>) {
  const v1 = buildFixture();
  const initial = planApply({
    bundle: v1.bundle,
    instructions: v1.instructions,
    mcp: v1.mcp.rendered,
    requiredVariables: v1.mcp.variables,
    envPresent: new Set(["DOCS_TOKEN"]),
    existing: new Map([
      [".claude.json", encode('{"theme":"dark"}\n')],
      [".codex/config.toml", encode('model = "gpt-6"\n')],
      [".hermes/config.yaml", encode("theme: dark\n")],
    ]),
    previous: undefined,
    codec: yamlConfigCodec,
  });
  expect(initial.ok).toBe(true);
  if (!initial.ok) return;

  const applied: AppliedStateRecord = {
    schemaVersion: APPLIED_SCHEMA_VERSION,
    profile: "personal",
    revision: 1,
    bundleDigest: v1.bundle.bundleDigest,
    sections: initial.sections,
    files: initial.ownership,
    updatedAt: "2026-12-18T00:00:00.000Z",
  };
  const disk = new Map<string, Uint8Array | "unreadable">(
    initial.writes.map((w) => [w.path, w.content]),
  );

  const v2 = buildFixture({
    "mcp/servers.json": JSON.stringify({ mcpServers }),
  });
  const v2Paths = planTargetPaths(
    v2.bundle,
    v2.instructions,
    v2.mcp.rendered,
    applied,
  );
  for (const expected of [
    ".claude.json",
    ".codex/config.toml",
    ".config/opencode/opencode.json",
    ".hermes/config.yaml",
  ])
    expect(v2Paths).toContain(expected);

  const cleared = planApply({
    bundle: v2.bundle,
    instructions: v2.instructions,
    mcp: v2.mcp.rendered,
    requiredVariables: v2.mcp.variables,
    envPresent: new Set(),
    existing: disk,
    previous: applied,
    codec: yamlConfigCodec,
  });
  expect(cleared.ok).toBe(true);
  if (!cleared.ok) return;
  expect(cleared.changedSections).toEqual(["mcp"]);
  expect(cleared.ownership[".claude.json"]).toBeUndefined();
  expect(cleared.ownership[".codex/config.toml"]).toBeUndefined();

  const claudeCleared = cleared.writes.find((w) => w.path === ".claude.json")!;
  expect(claudeCleared.changed).toBe(true);
  expect(JSON.parse(new TextDecoder().decode(claudeCleared.content))).toEqual({
    theme: "dark",
  });
  const codexCleared = cleared.writes.find(
    (w) => w.path === ".codex/config.toml",
  )!;
  expect(new TextDecoder().decode(codexCleared.content)).toBe(
    'model = "gpt-6"\n',
  );
  const hermesCleared = cleared.writes.find(
    (w) => w.path === ".hermes/config.yaml",
  )!;
  expect(new TextDecoder().decode(hermesCleared.content)).toContain(
    "theme: dark",
  );
  expect(new TextDecoder().decode(hermesCleared.content)).not.toContain("docs");

  const editedDisk = new Map(disk);
  editedDisk.set(
    ".claude.json",
    encode(
      '{"theme":"dark","mcpServers":{"custom":{"url":"https://x.test"}}}\n',
    ),
  );
  const refused = planApply({
    bundle: v2.bundle,
    instructions: v2.instructions,
    mcp: v2.mcp.rendered,
    requiredVariables: v2.mcp.variables,
    envPresent: new Set(),
    existing: editedDisk,
    previous: applied,
    codec: yamlConfigCodec,
  });
  expect(refused.ok).toBe(false);
  if (refused.ok) return;
  expect(refused.refusals).toEqual([
    expect.objectContaining({
      code: "DRIFT_LOCAL_EDIT",
      path: ".claude.json",
    }),
  ]);
}

test("hygiene ownership admits new flags independently and refuses owned local edits", () => {
  const manifest = (hygiene: string) => `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude]
  instructions: [instructions/shared/behavior.md]
  routing: routing/policy.json
  skills: [skills/*]
  mcp: mcp/servers.json
  workflows: [workflows/dispatch.ts]
  hooks: [hooks/guard.js]
harnessHygiene:
${hygiene}`;
  const v1 = buildFixture({
    "agent-config.yaml": manifest("  enableToolSearch: true"),
  });
  const initial = planApply({
    bundle: v1.bundle,
    instructions: v1.instructions,
    mcp: v1.mcp.rendered,
    requiredVariables: v1.mcp.variables,
    envPresent: new Set(["DOCS_TOKEN"]),
    existing: new Map(),
    previous: undefined,
    codec: yamlConfigCodec,
  });
  expect(initial.ok).toBe(true);
  if (!initial.ok) return;
  const id = "claude.enableToolSearch.env.ENABLE_TOOL_SEARCH";
  expect(
    initial.ownership[hygieneOwnershipKey(".claude/settings.json", id)],
  ).toMatch(/^sha256:/);

  const applied: AppliedStateRecord = {
    schemaVersion: APPLIED_SCHEMA_VERSION,
    profile: "personal",
    revision: 1,
    bundleDigest: v1.bundle.bundleDigest,
    sections: initial.sections,
    files: initial.ownership,
    updatedAt: "2026-12-18T00:00:00.000Z",
  };
  const disk = new Map<string, Uint8Array | "unreadable">(
    initial.writes.map((write) => [write.path, write.content]),
  );
  const v2 = buildFixture({
    "agent-config.yaml": manifest(
      "  enableToolSearch: true\n  enableCodeMode: true",
    ),
  });
  const expanded = planApply({
    bundle: v2.bundle,
    instructions: v2.instructions,
    mcp: v2.mcp.rendered,
    requiredVariables: v2.mcp.variables,
    envPresent: new Set(["DOCS_TOKEN"]),
    existing: disk,
    previous: applied,
    codec: yamlConfigCodec,
  });
  expect(expanded.ok).toBe(true);
  if (!expanded.ok) return;
  const settings = expanded.writes.find(
    (write) => write.path === ".claude/settings.json",
  );
  expect(settings).toBeDefined();
  expect(JSON.parse(new TextDecoder().decode(settings!.content))).toMatchObject(
    {
      env: {
        ENABLE_TOOL_SEARCH: "true",
        CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1",
      },
    },
  );

  const appliedV2: AppliedStateRecord = {
    ...applied,
    bundleDigest: v2.bundle.bundleDigest,
    sections: expanded.sections,
    files: expanded.ownership,
  };
  const deleted = new Map(disk);
  deleted.set(
    ".claude/settings.json",
    encode('{"env":{"CLAUDE_CODE_EXPERIMENTAL_CODE_MODE":"1"}}\n'),
  );
  const deletion = planApply({
    bundle: v2.bundle,
    instructions: v2.instructions,
    mcp: v2.mcp.rendered,
    requiredVariables: v2.mcp.variables,
    envPresent: new Set(["DOCS_TOKEN"]),
    existing: deleted,
    previous: appliedV2,
    codec: yamlConfigCodec,
  });
  expect(deletion.ok).toBe(false);
  if (!deletion.ok)
    expect(deletion.refusals).toEqual([
      expect.objectContaining({
        code: "DRIFT_LOCAL_EDIT",
        path: ".claude/settings.json",
      }),
    ]);

  const edited = new Map(disk);
  edited.set(
    ".claude/settings.json",
    encode(
      '{"env":{"ENABLE_TOOL_SEARCH":"false","CLAUDE_CODE_EXPERIMENTAL_CODE_MODE":"1"}}\n',
    ),
  );
  const drift = planApply({
    bundle: v2.bundle,
    instructions: v2.instructions,
    mcp: v2.mcp.rendered,
    requiredVariables: v2.mcp.variables,
    envPresent: new Set(["DOCS_TOKEN"]),
    existing: edited,
    previous: appliedV2,
    codec: yamlConfigCodec,
  });
  expect(drift.ok).toBe(false);
  if (drift.ok) return;
  expect(drift.refusals).toEqual([
    expect.objectContaining({
      code: "DRIFT_LOCAL_EDIT",
      path: ".claude/settings.json",
    }),
  ]);
});

test("planApply accepts an explicit negative Pi modifier that already satisfies false", () => {
  const fixture = buildFixture({
    "agent-config.yaml": `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [pi]
  instructions: [instructions/shared/behavior.md]
  routing: routing/policy.json
  skills: [skills/*]
  mcp: mcp/servers.json
  workflows: [workflows/dispatch.ts]
  hooks: [hooks/guard.js]
harnessHygiene:
  enableCodeMode: false
`,
  });
  const existing = new Map<string, Uint8Array | "unreadable">([
    [
      ".pi/agent/settings.json",
      encode('{"defaultTools":["read","-codemode"]}\n'),
    ],
  ]);
  const result = planApply({
    bundle: fixture.bundle,
    instructions: fixture.instructions,
    mcp: fixture.mcp.rendered,
    requiredVariables: fixture.mcp.variables,
    envPresent: new Set(["DOCS_TOKEN"]),
    existing,
    previous: undefined,
    codec: yamlConfigCodec,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  const settings = result.writes.find(
    (write) => write.path === ".pi/agent/settings.json",
  );
  expect(settings).toBeDefined();
  expect(JSON.parse(new TextDecoder().decode(settings!.content))).toEqual({
    defaultTools: ["read", "-codemode"],
  });
  const id = "pi.enableCodeMode.defaultTools";
  expect(
    result.ownership[hygieneOwnershipKey(".pi/agent/settings.json", id)],
  ).toMatch(/^sha256:/);
});

test("claude in profile.harnesses projects skills to .claude/skills alongside .agents/skills and drops them when removed", () => {
  const v1 = buildFixture();
  const paths = planTargetPaths(v1.bundle, v1.instructions, v1.mcp.rendered);
  expect(paths).toContain(".agents/skills/review/SKILL.md");
  expect(paths).toContain(".agents/skills/review/icon.bin");
  expect(paths).toContain(".claude/skills/review/SKILL.md");
  expect(paths).toContain(".claude/skills/review/icon.bin");

  const initial = planApply({
    bundle: v1.bundle,
    instructions: v1.instructions,
    mcp: v1.mcp.rendered,
    requiredVariables: v1.mcp.variables,
    envPresent: new Set(["DOCS_TOKEN"]),
    existing: new Map(),
    previous: undefined,
    codec: yamlConfigCodec,
  });
  expect(initial.ok).toBe(true);
  if (!initial.ok) return;
  expect(initial.ownership[".claude/skills/review/SKILL.md"]).toMatch(
    /^sha256:/,
  );
  const applied: AppliedStateRecord = {
    schemaVersion: APPLIED_SCHEMA_VERSION,
    profile: "personal",
    revision: 1,
    bundleDigest: v1.bundle.bundleDigest,
    sections: initial.sections,
    files: initial.ownership,
    updatedAt: "2026-12-18T00:00:00.000Z",
  };
  const disk = new Map<string, Uint8Array | "unreadable">(
    initial.writes.map((write) => [write.path, write.content]),
  );

  const v2 = buildFixture({
    "agent-config.yaml": `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [hermes]
  instructions: [instructions/shared/behavior.md]
  routing: routing/policy.json
  skills: [skills/*]
  mcp: mcp/servers.json
  workflows: [workflows/dispatch.ts]
  hooks: [hooks/guard.js]
`,
  });
  const updatedPaths = planTargetPaths(
    v2.bundle,
    v2.instructions,
    v2.mcp.rendered,
    applied,
  );
  expect(updatedPaths).toContain(".claude/skills/review/SKILL.md");
  const removed = planApply({
    bundle: v2.bundle,
    instructions: v2.instructions,
    mcp: v2.mcp.rendered,
    requiredVariables: v2.mcp.variables,
    envPresent: new Set(["DOCS_TOKEN"]),
    existing: disk,
    previous: applied,
    codec: yamlConfigCodec,
  });
  expect(removed.ok).toBe(true);
  if (!removed.ok) return;
  const deletes = removed.writes
    .filter((write) => write.action === "delete")
    .map((write) => write.path)
    .sort();
  expect(deletes).toEqual([
    ".claude/skills/review/SKILL.md",
    ".claude/skills/review/icon.bin",
  ]);
  expect(removed.ownership[".claude/skills/review/SKILL.md"]).toBeUndefined();
  expect(removed.ownership[".agents/skills/review/SKILL.md"]).toMatch(
    /^sha256:/,
  );
}, 15_000);

test("planApply deletes removed standalone skills, hooks and workflows, refuses local edits, and never deletes unowned or shared files", () => {
  const v1 = buildFixture({
    "agent-config.yaml": `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude, hermes]
  instructions: [instructions/shared/behavior.md]
  skills: [skills/*]
  workflows: [workflows/dispatch.ts]
  hooks: [hooks/guard.js]
`,
    "skills/keep/SKILL.md":
      "---\nname: keep\ndescription: Kept skill.\n---\nKeep.\n",
  });
  const initial = planApply({
    bundle: v1.bundle,
    instructions: v1.instructions,
    mcp: v1.mcp.rendered,
    requiredVariables: v1.mcp.variables,
    envPresent: new Set(),
    existing: new Map([
      [".agents/skills/unowned/SKILL.md", encode("Unowned.\n")],
    ]),
    previous: undefined,
    codec: yamlConfigCodec,
  });
  expect(initial.ok).toBe(true);
  if (!initial.ok) return;
  const applied: AppliedStateRecord = {
    schemaVersion: APPLIED_SCHEMA_VERSION,
    profile: "personal",
    revision: 1,
    bundleDigest: v1.bundle.bundleDigest,
    sections: initial.sections,
    files: {
      ...initial.ownership,
      ".claude/CLAUDE.md": "sha256:" + "0".repeat(64),
    },
    updatedAt: "2026-12-18T00:00:00.000Z",
  };
  const disk = new Map<string, Uint8Array | "unreadable">(
    initial.writes.map((write) => [write.path, write.content]),
  );
  disk.set(".agents/skills/unowned/SKILL.md", encode("Unowned.\n"));
  disk.set(".claude/CLAUDE.md", encode("Owner shared notes.\n"));

  const v2 = buildFixture({
    "agent-config.yaml": `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [hermes]
  instructions: [instructions/shared/behavior.md]
  skills: [skills/keep]
`,
    "skills/keep/SKILL.md":
      "---\nname: keep\ndescription: Kept skill.\n---\nKeep.\n",
  });
  const removed = planApply({
    bundle: v2.bundle,
    instructions: v2.instructions,
    mcp: v2.mcp.rendered,
    requiredVariables: v2.mcp.variables,
    envPresent: new Set(),
    existing: disk,
    previous: applied,
    codec: yamlConfigCodec,
  });
  expect(removed.ok).toBe(true);
  if (!removed.ok) return;
  const deletes = removed.writes
    .filter((write) => write.action === "delete")
    .map((write) => write.path)
    .sort();
  expect(deletes).toEqual([
    ".agents/hooks/guard.js",
    ".agents/skills/review/SKILL.md",
    ".agents/skills/review/icon.bin",
    ".claude/skills/keep/SKILL.md",
    ".claude/skills/review/SKILL.md",
    ".claude/skills/review/icon.bin",
    ".t3/workflows/dispatch.ts",
  ]);
  expect(
    removed.writes.some((write) => write.path === ".claude/CLAUDE.md"),
  ).toBe(false);
  expect(
    removed.writes.some(
      (write) => write.path === ".agents/skills/unowned/SKILL.md",
    ),
  ).toBe(false);

  const editedDisk = new Map(disk);
  editedDisk.set(".agents/hooks/guard.js", encode("edited locally\n"));
  const drifted = planApply({
    bundle: v2.bundle,
    instructions: v2.instructions,
    mcp: v2.mcp.rendered,
    requiredVariables: v2.mcp.variables,
    envPresent: new Set(),
    existing: editedDisk,
    previous: applied,
    codec: yamlConfigCodec,
  });
  expect(drifted.ok).toBe(false);
  if (drifted.ok) return;
  expect(drifted.refusals).toEqual([
    expect.objectContaining({
      code: "DRIFT_LOCAL_EDIT",
      path: ".agents/hooks/guard.js",
    }),
  ]);
}, 15_000);

test("planApply emits MANUAL_STEP notices for external skills and none for empty external.json", () => {
  const empty = buildFixture({
    "skills/external.json": '{"skills":[]}',
  });
  const emptyPlan = planApply({
    bundle: empty.bundle,
    instructions: empty.instructions,
    mcp: empty.mcp.rendered,
    requiredVariables: empty.mcp.variables,
    envPresent: new Set(["DOCS_TOKEN"]),
    existing: new Map(),
    previous: undefined,
    codec: yamlConfigCodec,
  });
  expect(emptyPlan.ok).toBe(true);
  if (!emptyPlan.ok) return;
  expect(emptyPlan.notices).toEqual([]);

  const listed = buildFixture({
    "skills/external.json": JSON.stringify({
      skills: ["alpha-skill", { name: "beta-skill" }],
    }),
  });
  const listedPlan = planApply({
    bundle: listed.bundle,
    instructions: listed.instructions,
    mcp: listed.mcp.rendered,
    requiredVariables: listed.mcp.variables,
    envPresent: new Set(["DOCS_TOKEN"]),
    existing: new Map(),
    previous: undefined,
    codec: yamlConfigCodec,
  });
  expect(listedPlan.ok).toBe(true);
  if (!listedPlan.ok) return;
  expect(listedPlan.notices).toHaveLength(1);
  expect(listedPlan.notices[0]).toMatchObject({
    code: "MANUAL_STEP",
    flag: "externalSkills",
  });
  expect(listedPlan.notices[0]?.instruction).toContain("alpha-skill");
  expect(listedPlan.notices[0]?.instruction).toContain("beta-skill");
}, 15_000);

test("parseAppliedState and parseApplyJournal accept old records without an action", () => {
  const oldApplied = JSON.stringify({
    schemaVersion: APPLIED_SCHEMA_VERSION,
    profile: "personal",
    revision: 1,
    bundleDigest: "sha256:" + "a".repeat(64),
    sections: {
      routing: "sha256:" + "b".repeat(64),
      instructions: "sha256:" + "b".repeat(64),
      skills: "sha256:" + "b".repeat(64),
      mcp: "sha256:" + "b".repeat(64),
      workflows: "sha256:" + "b".repeat(64),
      hooks: "sha256:" + "b".repeat(64),
      hygiene: "sha256:" + "b".repeat(64),
    },
    files: { ".agents/skills/review/SKILL.md": "sha256:" + "c".repeat(64) },
    updatedAt: "2026-12-18T00:00:00.000Z",
  });
  expect(parseAppliedState(oldApplied)).toBeDefined();

  const oldJournal = JSON.stringify({
    schemaVersion: "forge.agent-config-journal/1",
    status: "committed",
    profile: "personal",
    revision: 1,
    bundleDigest: "sha256:" + "a".repeat(64),
    entries: [
      {
        path: ".agents/skills/review/SKILL.md",
        kind: "standalone",
        expectedAfterSha256: "sha256:" + "c".repeat(64),
      },
    ],
    startedAt: "2026-12-18T00:00:00.000Z",
  });
  expect(parseApplyJournal(oldJournal)).toBeDefined();
}, 15_000);
