import { expect, setDefaultTimeout, test } from "bun:test";
import { yamlConfigCodec } from "../../../src/adapters/config-yaml/index.ts";
import {
  compileBundle,
  type CompiledSystemBundle,
} from "../../../src/blocks/agent-config/index.ts";
import type { ConfigProblem } from "../../../src/blocks/agent-config/secrets.ts";

setDefaultTimeout(30_000);

type Files = Record<string, string | Uint8Array>;

const MANIFEST = `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude, codex]
  instructions: [instructions/shared/behavior.md]
  routing: routing/policy.json
  skills: [skills/*]
  mcp: mcp/servers.json
  workflows: [workflows/dispatch.ts]
  hooks: [hooks/guard.js]
  delivery: [fs]
  secretBlock:
    provider: doppler
    project: personal-agents
budgets:
  codexAgentsMaxBytes: 32768
harnessHygiene:
  disableBuiltinMemory: true
  overrides:
    gemini: { enableToolSearch: true }
`;
const ROUTING = {
  schemaVersion: "forge.routing-policy/2",
  roles: { build: { provider: "opencode", model: "opencode/fast" } },
  providers: { default: "claude", disabled: ["pi"] },
};
const SERVERS = {
  mcpServers: {
    docs: {
      url: "https://docs.example.test/mcp",
      headers: { Authorization: "Bearer secret://personal/docs" },
    },
    local: {
      command: "local-server",
      args: ["--api-key", "secret://personal/local", "--verbose"],
      env: { LOCAL_TOKEN: "secret://personal/local", LOG_LEVEL: "info" },
    },
  },
};
const BASE: Files = {
  "agent-config.yaml": MANIFEST,
  "instructions/shared/behavior.md": "Be direct.\n",
  "instructions/harnesses/codex.md": "Codex notes.\n",
  "instructions/harnesses/pi.md": "Not selected.\n",
  "routing/policy.json": JSON.stringify(ROUTING),
  "routing/objective.json": '{"objective":"value"}',
  "skills/review/SKILL.md":
    "---\nname: review\ndescription: Reviews a change.\n---\nSteps.\n",
  "skills/review/logo.png": new Uint8Array([0x89, 0x50, 0xff, 0x00, 0x1a]),
  "skills/external.json": '{"skills":[]}',
  "mcp/servers.json": JSON.stringify(SERVERS),
  "workflows/dispatch.ts": "export {};\n",
  "hooks/guard.js": "process.exit(0);\n",
  "secrets/schema.json": '{"variables":{"DOCS":"secret://personal/docs"}}',
};

function run(changes: Files = {}) {
  const encoder = new TextEncoder();
  return compileBundle(
    new Map(
      Object.entries({ ...BASE, ...changes }).map(([path, value]) => [
        path,
        typeof value === "string" ? encoder.encode(value) : value,
      ]),
    ),
    yamlConfigCodec,
  );
}

function compiled(changes: Files = {}): CompiledSystemBundle {
  const result = run(changes);
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result.bundle;
}

function refused(changes: Files): readonly ConfigProblem[] {
  const result = run(changes);
  if (result.ok) throw new Error("the bundle compiled");
  return result.problems;
}

const codes = (changes: Files) => [
  ...new Set(refused(changes).map(({ code }) => code)),
];
const servers = (server: unknown) => ({
  "mcp/servers.json": JSON.stringify({ mcpServers: { one: server } }),
});
const manifest = (from: string, to: string) => {
  expect(MANIFEST).toContain(from);
  return { "agent-config.yaml": MANIFEST.replace(from, to) };
};

test("a complete config compiles with its selected files and references", () => {
  const bundle = compiled();
  expect(bundle.instructions.map(({ path }) => path)).toEqual([
    "instructions/shared/behavior.md",
    "instructions/harnesses/codex.md",
  ]);
  expect(
    bundle.skills.map(({ name, description, files }) => [
      name,
      description,
      files.map(({ path }) => path),
    ]),
  ).toEqual([
    [
      "review",
      "Reviews a change.",
      ["skills/review/SKILL.md", "skills/review/logo.png"],
    ],
  ]);
  expect(bundle.secretRefs).toEqual([
    "secret://personal/docs",
    "secret://personal/local",
  ]);
  expect(bundle.bundleDigest).toMatch(/^sha256:[\da-f]{64}$/);
});

test("changing any section changes the bundle digest", () => {
  const { bundleDigest } = compiled();
  const changes: Files[] = [
    { "instructions/shared/behavior.md": "Be brief.\n" },
    { "instructions/harnesses/codex.md": "Other notes.\n" },
    {
      "routing/policy.json": JSON.stringify({ ...ROUTING, roles: {} }),
    },
    { "routing/objective.json": '{"objective":"fastest"}' },
    { "skills/review/logo.png": new Uint8Array([0x89, 0x50, 0xff, 0x00, 1]) },
    { "skills/review/extra.md": "More.\n" },
    { "skills/external.json": '{"skills":["one"]}' },
    servers({ command: "other" }),
    { "workflows/dispatch.ts": "export default 1;\n" },
    { "hooks/guard.js": "process.exit(1);\n" },
    { "secrets/schema.json": '{"variables":{}}' },
    manifest("disableBuiltinMemory: true", "disableBuiltinMemory: false"),
    manifest("32768", "32000"),
  ];
  const digests = changes.map((change) => compiled(change).bundleDigest);
  expect(new Set([bundleDigest, ...digests]).size).toBe(changes.length + 1);
});

test("the pin, unselected files, line endings and YAML comments keep the digest", () => {
  const { bundleDigest } = compiled();
  for (const change of [
    { "bundle.pin.json": '{"digest":"sha256:00","revision":4}' },
    { "instructions/harnesses/pi.md": "Changed.\n" },
    { "README.md": "Notes.\n" },
    { "instructions/shared/behavior.md": "Be direct.\r\n" },
    { "agent-config.yaml": `# mine\n${MANIFEST}` },
  ])
    expect(compiled(change).bundleDigest).toBe(bundleDigest);
});

test("the pin file cannot be part of the bundle it signs", () => {
  expect(
    codes({
      ...manifest("hooks/guard.js", "bundle.pin.json"),
      "bundle.pin.json": "{}",
    }),
  ).toEqual(["FILE_INVALID"]);
});

test("a zero-retention profile refuses every use of a denied provider", () => {
  const zdr = manifest(
    "dataRule: discount",
    "dataRule: zdr\n  deniedProviders: [OpenCode, pi]",
  );
  expect(refused(zdr).map(({ code, at }) => [code, at])).toEqual([
    ["PROVIDER_DENIED", "/roles/build/provider"],
    ["PROVIDER_DENIED", "/roles/build/model"],
  ]);
  compiled({
    ...zdr,
    "routing/policy.json": JSON.stringify({ ...ROUTING, roles: {} }),
  });
  expect(codes(manifest("dataRule: discount", "dataRule: zdr"))).toEqual([
    "FILE_INVALID",
  ]);
});

test.each([
  ["an unknown field", manifest("delivery: [fs]", "deliver: [fs]")],
  ["a path outside the folder", manifest("hooks/guard.js", "../guard.js")],
  ["an absolute path", manifest("hooks/guard.js", "/etc/guard.js")],
  ["experimental secrets by default", manifest("doppler", "deadbolt")],
  [
    "a server with both transports",
    servers({ command: "a", url: "https://a" }),
  ],
  ["an old routing schema", { "routing/policy.json": '{"schemaVersion":"1"}' }],
  ["text that is not YAML", { "agent-config.yaml": "a: [" }],
])("%s is refused", (_name, change) => {
  expect(codes(change)).toEqual(["FILE_INVALID"]);
});

test("missing files and unusable skills are named", () => {
  expect(codes(manifest("workflows/dispatch.ts", "workflows/gone.ts"))).toEqual(
    ["FILE_MISSING"],
  );
  for (const text of [
    "No header.\n",
    "---\nname: other\ndescription: Text.\n---\n",
    "---\nname: review\n---\n",
  ])
    expect(codes({ "skills/review/SKILL.md": text })).toEqual(["FILE_INVALID"]);
});

test("literals in a declared file and secrets in any file stop the bundle", () => {
  expect(codes(servers({ command: "a", env: { API_KEY: "short" } }))).toEqual([
    "SECRET_REFERENCE",
  ]);
  expect(
    codes({ "notes/unselected.md": ["-----BEGIN", "PRIVATE KEY"].join(" ") }),
  ).toEqual(["SECRET_FOUND"]);
});

test("a token written with YAML escapes in a skill header is refused", () => {
  const token = "\\x67hp_" + "a1B2".repeat(9);
  const text = `---\nname: review\ndescription: "Uses ${token}"\n---\n`;
  expect(codes({ "skills/review/SKILL.md": text })).toEqual(["SECRET_FOUND"]);
});
