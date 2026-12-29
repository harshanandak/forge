import { expect, setDefaultTimeout, test } from "bun:test";
import { yamlConfigCodec } from "../../../src/adapters/config-yaml/index.ts";
import {
  compileBundle,
  type CompiledSystemBundle,
} from "../../../src/blocks/agent-config/index.ts";
import { selectRoutingScope } from "../../../src/blocks/agent-config/routing-scope.ts";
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

const DIGEST = `sha256:${"0a".repeat(32)}`;
const ENTRY = {
  id: "io.github.alice/semver",
  package: "@alice/semver-block",
  version: "1.2.0",
  digest: DIGEST,
  effects: ["files:read"],
};
const listed = (blocks: readonly unknown[], extra: object = {}): Files => ({
  ...manifest("  delivery: [fs]", "  blocks: blocks/optional.json"),
  "blocks/optional.json": JSON.stringify({
    schemaVersion: "forge.agent-config-blocks/1",
    blocks,
    ...extra,
  }),
});

test("a folder without a block list keeps the digest it had before block lists existed", () => {
  const before =
    "sha256:198daa92385cca0d649829edf359a8c6b99d3f74634b19abd6a3ef8df755dbe8";
  expect(compiled().bundleDigest).toBe(before);
  expect(compiled().listedBlocks).toEqual([]);
  expect(compiled({ "blocks/optional.json": "not a list" }).bundleDigest).toBe(
    before,
  );
});

test("adding, changing or removing a listed block changes the bundle digest", () => {
  const other = { ...ENTRY, id: "io.github.alice/other" };
  const lists = [
    [],
    [ENTRY],
    [ENTRY, other],
    [{ ...ENTRY, version: "1.2.1" }],
    [{ ...ENTRY, digest: DIGEST.replace("0a", "0b") }],
    [{ ...ENTRY, effects: [] }],
  ];
  const digests = lists.map((blocks) => compiled(listed(blocks)).bundleDigest);
  expect(new Set(digests).size).toBe(lists.length);
  expect(compiled(listed([ENTRY, other])).listedBlocks).toEqual([ENTRY, other]);
});

test.each([
  ["trust", { ...ENTRY, trust: true }],
  ["admitted", { ...ENTRY, admitted: true }],
  ["grants", { ...ENTRY, grants: ["files:read"] }],
  ["path", { ...ENTRY, path: "./semver" }],
  ["token", { ...ENTRY, token: "x" }],
  ["package path", { ...ENTRY, package: "../semver" }],
  ["package with a command", { ...ENTRY, package: "a`id`" }],
  ["version range", { ...ENTRY, version: "^1.2.0" }],
  ["comparator", { ...ENTRY, version: ">=1.2.0 <2.0.0" }],
  ["short digest", { ...ENTRY, digest: "sha256:00" }],
  ["unknown effect shape", { ...ENTRY, effects: ["everything"] }],
  ["missing digest", { ...ENTRY, digest: undefined }],
])(
  "a block list entry with a bad or extra field is refused: %s",
  (_, entry) => {
    expect(refused(listed([entry]))[0]).toMatchObject({
      code: "FILE_INVALID",
      path: "blocks/optional.json",
    });
  },
);

test("a block list refuses extra top-level fields, duplicate ids and more than 64 blocks", () => {
  expect(codes(listed([], { grants: [] }))).toEqual(["FILE_INVALID"]);
  expect(refused(listed([ENTRY, { ...ENTRY, version: "2.0.0" }]))).toEqual([
    {
      code: "FILE_INVALID",
      path: "blocks/optional.json",
      at: "/blocks/1/id",
      message: "This block id is listed more than once.",
    },
  ]);
  const many = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ...ENTRY,
      id: `io.github.alice/b${index}`,
    }));
  expect(compiled(listed(many(64))).listedBlocks).toHaveLength(64);
  expect(codes(listed(many(65)))).toEqual(["FILE_INVALID"]);
});

test("the block list is one JSON file inside blocks/ and must exist", () => {
  for (const path of ["mcp/servers.json", "blocks/../x.json", "blocks/a.yaml"])
    expect(codes(manifest("  delivery: [fs]", `  blocks: ${path}`))).toEqual([
      "FILE_INVALID",
    ]);
  expect(
    codes(manifest("  delivery: [fs]", "  blocks: blocks/none.json")),
  ).toEqual(["FILE_MISSING"]);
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

const scoped = (scope: object) =>
  manifest(
    "  name: personal",
    "  name: personal\n  deniedProviders: [Pi]\n  routingScope: " +
      JSON.stringify({ user: "owner", zoneOrOrg: "personal", ...scope }),
  );

test("routing scopes accept exactly one closed form and bound the project map", () => {
  const entry = { placements: {} };
  const projects = { demo: entry };
  const many = Object.fromEntries(
    Array.from({ length: 512 }, (_, i) => ["p" + i, entry]),
  );
  compiled(scoped({ projects: many }));
  compiled(scoped({ projects: { ["a".repeat(64)]: entry } }));
  for (const scope of [
    { projects: {} },
    { projects: { ...many, extra: entry } },
    { projects, project: "demo", ...entry },
    { projects, extra: true },
    { project: "demo", ...entry, extra: true },
    { project: "demo" },
    { projects: { demo: {} } },
    { projects: { demo: { ...entry, extra: true } } },
    ...["", "-demo", "A", "a_b", "a".repeat(65)].map((name) => ({
      projects: { [name]: entry },
    })),
  ])
    expect(codes(scoped(scope))).toContain("FILE_INVALID");
}, 30_000);

test("only provider fields trigger placement denial, including in unused projects", () => {
  const target = {
    zoneOrOrg: "personal",
    provider: "codex",
    model: "pi/model",
  };
  const projects = {
    pi: { placements: { pi: target } },
    unused: { placements: { extra: { ...target } } },
  };
  compiled(scoped({ projects }));
  projects.unused.placements.extra.provider = "pi";
  expect(
    refused(scoped({ projects })).map(({ code, at }) => ({ code, at })),
  ).toEqual([
    {
      code: "PROVIDER_DENIED",
      at: "/profile/routingScope/projects/unused/placements/extra/provider",
    },
  ]);
}, 30_000);

test("selection requires an own project and preserves legacy omission", () => {
  const identity = { user: "owner", zoneOrOrg: "personal" };
  const single = { ...identity, project: "demo", placements: {} };
  expect(selectRoutingScope(single, undefined)).toEqual(single);
  expect(selectRoutingScope(single, "demo")).toEqual(single);
  const projects = { demo: { placements: {} } };
  Object.setPrototypeOf(projects, { inherited: projects.demo });
  for (const name of ["constructor", "inherited", "other", "", null, 42]) {
    expect(selectRoutingScope({ ...identity, projects }, name)).toBeUndefined();
    expect(selectRoutingScope(single, name)).toBeUndefined();
  }
}, 30_000);
