import { expect, setDefaultTimeout, test } from "bun:test";
import { yamlConfigCodec } from "../../../src/adapters/config-yaml/index.ts";
import { compileBundle } from "../../../src/blocks/agent-config/index.ts";
import { renderMcp } from "../../../src/blocks/agent-config/mcp.ts";
import {
  buildSecretLaunch,
  SECRET_PROVIDERS,
  type SecretProviderDescription,
} from "../../../src/blocks/agent-config/secret-providers.ts";

setDefaultTimeout(30_000);

const ALL = "[claude, codex, opencode, antigravity, pi, hermes, t3]";
const READS_HEADERS = "[claude, codex, opencode, pi, hermes]";
const DOPPLER = "{ provider: doppler, project: agents, config: dev_personal }";
const DEADBOLT = "{ provider: deadbolt, experimental: true }";
const DOCS_REF = "secret://personal/docs";
const VARIABLES: Record<string, string> = { DOCS_VALUE: DOCS_REF };

function render(
  mcpServers: Record<string, unknown>,
  {
    platform = "linux",
    harnesses = ALL,
    secretBlock = DOPPLER,
    variables = VARIABLES,
  } = {},
) {
  const files = {
    "agent-config.yaml": `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: ${harnesses}
  mcp: mcp/servers.json
${secretBlock && `  secretBlock: ${secretBlock}`}
`,
    "mcp/servers.json": JSON.stringify({ mcpServers }),
    "secrets/schema.json": JSON.stringify({ variables }),
  };
  const encoder = new TextEncoder();
  const result = compileBundle(
    new Map(
      Object.entries(files).map(([path, text]) => [path, encoder.encode(text)]),
    ),
    yamlConfigCodec,
  );
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return renderMcp(result.bundle, platform);
}

function rendered(...args: Parameters<typeof render>) {
  const result = render(...args);
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result;
}

function byHarness(...args: Parameters<typeof render>) {
  return Object.fromEntries(
    rendered(...args).rendered.map(({ harness, servers }) => [
      harness,
      servers,
    ]),
  );
}

function refusals(...args: Parameters<typeof render>) {
  const result = render(...args);
  return result.ok ? [] : result.problems.map(({ code, at }) => [code, at]);
}

test("a server without secrets is written in each agent's own format", () => {
  const local = { command: "npx", args: ["-y", "files"], env: { MODE: "ro" } };
  const hosted = {
    url: "https://docs.example/mcp",
    headers: { Accept: "text/plain" },
  };
  const result = rendered({ local, hosted });
  expect(result.rendered).toEqual([
    {
      harness: "claude",
      path: ".claude.json",
      key: ["mcpServers"],
      servers: {
        local: { type: "stdio", ...local },
        hosted: { type: "http", ...hosted },
      },
    },
    {
      harness: "codex",
      path: ".codex/config.toml",
      key: ["mcp_servers"],
      servers: {
        local,
        hosted: { url: hosted.url, http_headers: hosted.headers },
      },
    },
    {
      harness: "opencode",
      path: ".config/opencode/opencode.json",
      key: ["mcp", "servers"],
      servers: {
        local: {
          type: "local",
          command: ["npx", "-y", "files"],
          environment: local.env,
        },
        hosted: { type: "remote", ...hosted },
      },
    },
    {
      harness: "antigravity",
      path: ".gemini/config/mcp_config.json",
      key: ["mcpServers"],
      servers: {
        local,
        hosted: { serverUrl: hosted.url, headers: hosted.headers },
      },
    },
    {
      harness: "pi",
      path: ".pi/agent/mcp.json",
      key: ["mcpServers"],
      servers: { local, hosted },
    },
    {
      harness: "hermes",
      path: ".hermes/config.yaml",
      key: ["mcp_servers"],
      servers: { local, hosted },
    },
  ]);
  expect(result.unsupported).toEqual(["t3"]);
  expect(result.variables).toEqual([]);
});

test("empty settings are left out", () => {
  const bare = { command: "files", args: [], env: {} };
  expect(byHarness({ bare }, { harnesses: "[codex, opencode]" })).toEqual({
    codex: { bare: { command: "files" } },
    opencode: { bare: { type: "local", command: ["files"] } },
  });
});

test("a local server gets only its own secrets, through Doppler", () => {
  const servers = {
    docs: {
      command: "npx",
      args: ["docs", "--verbose"],
      env: { DOCS_VALUE: DOCS_REF, MODE: "ro" },
    },
    plain: { command: "files" },
  };
  const { claude, codex, hermes, opencode } = byHarness(servers);
  const args = [
    ...["run", "--project", "agents", "--config", "dev_personal"],
    ...["--only-secrets", "DOCS_VALUE", "--", "npx", "docs", "--verbose"],
  ];
  expect(claude).toEqual({
    docs: { type: "stdio", command: "doppler", args, env: { MODE: "ro" } },
    plain: { type: "stdio", command: "files" },
  });
  expect(opencode?.["docs"]).toEqual({
    type: "local",
    command: ["doppler", ...args],
    environment: { MODE: "ro" },
  });
  expect(codex).toEqual({
    docs: {
      command: "doppler",
      args,
      env: { MODE: "ro" },
      env_vars: ["DOPPLER_TOKEN"],
    },
    plain: { command: "files" },
  });
  expect(hermes).toEqual({
    docs: {
      command: "doppler",
      args,
      env: { DOPPLER_TOKEN: "${DOPPLER_TOKEN}", MODE: "ro" },
    },
    plain: { command: "files" },
  });
});

test("a local server gets only its own secrets, through Deadbolt", () => {
  const servers = {
    docs: {
      command: "npx",
      args: ["docs", "--verbose"],
      env: { DOCS_VALUE: DOCS_REF, MODE: "ro" },
    },
    plain: { command: "files" },
  };
  const { claude, codex, hermes, opencode } = byHarness(servers, {
    secretBlock: DEADBOLT,
  });
  const args = [
    ...["run", "--env", "DOCS_VALUE=deadbolt://personal/docs"],
    ...["--", "npx", "docs", "--verbose"],
  ];
  expect(claude).toEqual({
    docs: { type: "stdio", command: "deadbolt", args, env: { MODE: "ro" } },
    plain: { type: "stdio", command: "files" },
  });
  expect(opencode?.["docs"]).toEqual({
    type: "local",
    command: ["deadbolt", ...args],
    environment: { MODE: "ro" },
  });
  expect(codex).toEqual({
    docs: { command: "deadbolt", args, env: { MODE: "ro" } },
    plain: { command: "files" },
  });
  expect(hermes).toEqual({
    docs: { command: "deadbolt", args, env: { MODE: "ro" } },
    plain: { command: "files" },
  });
});

test("swapping Doppler for Deadbolt changes only the secret server's wrapper", () => {
  const hosted = {
    url: "https://docs.example/mcp",
    headers: { Accept: "text/plain" },
  };
  const servers = {
    docs: {
      command: "npx",
      args: ["docs"],
      env: { DOCS_VALUE: DOCS_REF, MODE: "ro" },
    },
    hosted,
  };
  const options = { harnesses: "[claude]" };
  const doppler = byHarness(servers, {
    ...options,
    secretBlock: DOPPLER,
  }).claude;
  const deadbolt = byHarness(servers, {
    ...options,
    secretBlock: DEADBOLT,
  }).claude;
  const remote = { type: "http", ...hosted };
  expect(doppler).toEqual({
    docs: {
      type: "stdio",
      command: "doppler",
      args: [
        ...["run", "--project", "agents", "--config", "dev_personal"],
        ...["--only-secrets", "DOCS_VALUE", "--", "npx", "docs"],
      ],
      env: { MODE: "ro" },
    },
    hosted: remote,
  });
  expect(deadbolt).toEqual({
    docs: {
      type: "stdio",
      command: "deadbolt",
      args: [
        ...["run", "--env", "DOCS_VALUE=deadbolt://personal/docs"],
        ...["--", "npx", "docs"],
      ],
      env: { MODE: "ro" },
    },
    hosted: remote,
  });
});

test("a local server's secret is refused when nothing can supply it", () => {
  const docs = { command: "docs", env: { DOCS_VALUE: DOCS_REF } };
  const refused = [["SECRET_PROVIDER", "/mcpServers/docs"]];
  for (const secretBlock of ["", "{ provider: doppler, project: agents }"])
    expect(refusals({ docs }, { secretBlock })).toEqual(refused);
});

test("a missing provider field explains each provider's requirements", () => {
  const docs = { command: "docs", env: { DOCS_VALUE: DOCS_REF } };
  const result = render(
    { docs },
    { secretBlock: "{ provider: doppler, project: agents }" },
  );
  expect(result.ok ? [] : result.problems).toEqual([
    {
      code: "SECRET_PROVIDER",
      path: "mcp/servers.json",
      at: "/mcpServers/docs",
      message:
        "Set secretBlock to doppler with a project and config, or deadbolt with experimental true, to start this server.",
    },
  ]);
});

test("a secret on a command line is refused", () => {
  const docs = { command: "docs", args: ["--key", `--token=${DOCS_REF}`] };
  expect(refusals({ docs })).toEqual([
    ["SECRET_IN_ARGUMENT", "/mcpServers/docs/args/1"],
  ]);
});

test("a secret needs a variable declared with the same reference", () => {
  const local = { command: "docs", env: { OTHER_NAME: DOCS_REF } };
  const prefixed = {
    command: "docs",
    env: { DOCS_VALUE: `Bearer ${DOCS_REF}` },
  };
  const hosted = {
    url: "https://docs.example/mcp",
    headers: { "X-Docs": "secret://personal/unknown" },
  };
  expect(
    refusals({ local, prefixed, hosted }, { harnesses: READS_HEADERS }),
  ).toEqual([
    ["SECRET_UNDECLARED", "/mcpServers/local/env/OTHER_NAME"],
    ["SECRET_UNDECLARED", "/mcpServers/prefixed/env/DOCS_VALUE"],
    ["SECRET_UNDECLARED", "/mcpServers/hosted/headers/X-Docs"],
  ]);
});

test("a secret header names the variable the agent must read", () => {
  const url = "https://docs.example/mcp";
  const headers = {
    Accept: "text/plain",
    Authorization: `Bearer ${DOCS_REF}`,
    "X-Docs": DOCS_REF,
  };
  const options = { harnesses: READS_HEADERS, secretBlock: "" };
  const inline = (value: string) => ({
    Accept: "text/plain",
    Authorization: `Bearer ${value}`,
    "X-Docs": value,
  });
  expect(byHarness({ docs: { url, headers } }, options)).toEqual({
    claude: {
      docs: { type: "http", url, headers: inline("${DOCS_VALUE}") },
    },
    codex: {
      docs: {
        url,
        http_headers: { Accept: "text/plain" },
        env_http_headers: { "X-Docs": "DOCS_VALUE" },
        bearer_token_env_var: "DOCS_VALUE",
      },
    },
    opencode: {
      docs: { type: "remote", url, headers: inline("{env:DOCS_VALUE}") },
    },
    pi: { docs: { url, headers: inline("${DOCS_VALUE}") } },
    hermes: { docs: { url, headers: inline("${DOCS_VALUE}") } },
  });
  expect(rendered({ docs: { url, headers } }, options).variables).toEqual([
    "DOCS_VALUE",
  ]);
});

test("a secret header is refused where the agent would send it unread", () => {
  const url = "https://docs.example/mcp";
  const refused = [["SECRET_HEADER_UNSUPPORTED", "/mcpServers/docs"]];
  const bearer = { url, headers: { Authorization: `Bearer ${DOCS_REF}` } };
  expect(refusals({ docs: bearer })).toEqual(refused);
  for (const headers of [
    { Authorization: `Token=${DOCS_REF}` },
    { "X-Docs": `Bearer ${DOCS_REF}` },
  ])
    expect(
      refusals({ docs: { url, headers } }, { harnesses: "[codex]" }),
    ).toEqual(refused);
});

test("a value only some agents expand or run is refused", () => {
  const local = {
    command: "${HOME}/bin/docs",
    args: ["{file:notes}"],
    env: { PLACE: "{env:HOME}", RUN: "!whoami" },
  };
  const hosted = { url: "https://docs.example/${TEAM}" };
  expect(refusals({ local, hosted })).toEqual([
    ["VALUE_EXPANDS", "/mcpServers/local/command"],
    ["VALUE_EXPANDS", "/mcpServers/local/args/0"],
    ["VALUE_EXPANDS", "/mcpServers/local/env/PLACE"],
    ["VALUE_EXPANDS", "/mcpServers/local/env/RUN"],
    ["VALUE_EXPANDS", "/mcpServers/hosted/url"],
  ]);
});

test("no servers means nothing to write", () => {
  expect(rendered({})).toEqual({
    ok: true,
    rendered: [],
    unsupported: [],
    variables: [],
  });
});

for (const [command, secretBlock, flags] of [
  [
    "doppler",
    DOPPLER,
    [
      "--project",
      "agents",
      "--config",
      "dev_personal",
      "--only-secrets",
      "DOCS_VALUE",
    ],
  ],
  ["deadbolt", DEADBOLT, ["--env", "DOCS_VALUE=deadbolt://personal/docs"]],
] as const) {
  const docs = { command: "files", env: { DOCS_VALUE: DOCS_REF } };
  test(`${command} renders exact stdio entries across harnesses`, () => {
    const args = ["run", ...flags, "--", "files"];
    const entry = { command, args };
    const login = command === "doppler";
    const result = rendered({ docs }, { secretBlock });
    expect(
      JSON.stringify(result.rendered.map(({ servers }) => servers["docs"])),
    ).toBe(
      JSON.stringify([
        { type: "stdio", ...entry },
        login ? { ...entry, env_vars: ["DOPPLER_TOKEN"] } : entry,
        { type: "local", command: [command, ...args] },
        entry,
        entry,
        login
          ? { ...entry, env: { DOPPLER_TOKEN: "${DOPPLER_TOKEN}" } }
          : entry,
      ]),
    );
    expect(result.unsupported).toEqual(["t3"]);
  });
  test(`${command} refuses secret arguments`, () => {
    expect(
      refusals({ docs: { ...docs, args: [DOCS_REF] } }, { secretBlock }),
    ).toEqual([["SECRET_IN_ARGUMENT", "/mcpServers/docs/args/0"]]);
  });
  test(`${command} refuses a mismatched reference`, () => {
    expect(
      refusals(
        { docs },
        { secretBlock, variables: { DOCS_VALUE: "secret://personal/other" } },
      ),
    ).toEqual([["SECRET_UNDECLARED", "/mcpServers/docs/env/DOCS_VALUE"]]);
  });
}
test("Deadbolt requires experimental opt-in", () => {
  expect(() =>
    render(
      { docs: { command: "files", env: VARIABLES } },
      { secretBlock: "{ provider: deadbolt }" },
    ),
  ).toThrow(/experimental/);
});

const commands = { linux: "penguin", win32: "windows.exe", darwin: "mac" };
const remoteDocs = {
  url: "https://docs.example",
  headers: { Authorization: DOCS_REF },
};

test("legacy empty, T3 only and stdio property order stay unchanged", () => {
  expect(rendered({})).toEqual({
    ok: true,
    rendered: [],
    unsupported: [],
    variables: [],
  });
  const t3 = { harnesses: "[t3]", secretBlock: "" };
  expect(rendered({ docs: remoteDocs }, t3)).toEqual({
    ok: true,
    rendered: [],
    unsupported: ["t3"],
    variables: ["DOCS_VALUE"],
  });
  expect(refusals({ local: { command: "run", env: VARIABLES } }, t3)).toEqual([
    ["SECRET_PROVIDER", "/mcpServers/local"],
  ]);
  const local = { env: { MODE: "ro" }, args: ["arg"], command: "run" };
  expect(JSON.stringify(byHarness({ local }).claude)).toBe(
    '{"local":{"type":"stdio","env":{"MODE":"ro"},"args":["arg"],"command":"run"}}',
  );
}, 30_000);

test("only intersecting pairs render and each OS command enters the shared wrapper", () => {
  for (const [platform, command] of Object.entries(commands)) {
    const result = rendered(
      {
        local: {
          command: commands,
          harnesses: ["claude"],
          args: ["arg"],
          env: { ...VARIABLES, MODE: "ro" },
        },
        docs: { ...remoteDocs, harnesses: ["pi"] },
      },
      { platform },
    );
    expect(result.unsupported).toEqual([]);
    expect(result.rendered.map((x) => x.harness)).toEqual(["claude", "pi"]);
    expect(result.rendered[0]?.servers).toEqual({
      local: {
        type: "stdio",
        command: "doppler",
        args: [
          "run",
          "--project",
          "agents",
          "--config",
          "dev_personal",
          "--only-secrets",
          "DOCS_VALUE",
          "--",
          command,
          "arg",
        ],
        env: { MODE: "ro" },
      },
    });
    expect(Object.keys(result.rendered[1]!.servers)).toEqual(["docs"]);
    expect(
      byHarness(
        { local: { args: ["arg"], harnesses: ["pi"], command: commands } },
        { platform },
      ).pi,
    ).toEqual({ local: { args: ["arg"], command } });
  }
}, 30_000);

test("excluded and T3-only selections require no mappings, variables or providers", () => {
  expect(
    rendered(
      {
        docs: { ...remoteDocs, harnesses: ["pi"] },
        local: {
          command: { darwin: "mac" },
          env: VARIABLES,
          harnesses: ["pi"],
        },
        other: { command: { darwin: "mac" }, harnesses: ["t3"] },
        t3docs: { ...remoteDocs, harnesses: ["t3"] },
      },
      { harnesses: "[claude, t3]", secretBlock: "" },
    ),
  ).toEqual({
    ok: true,
    rendered: [],
    unsupported: ["t3"],
    variables: [],
    excluded: ["docs", "local"],
  });
}, 30_000);

test("missing OS command identifies the server and platform without exposing alternatives", () => {
  const result = render({ local: { command: { darwin: "private-command" } } });
  expect(result).toMatchObject({
    ok: false,
    problems: [
      {
        code: "MCP_COMMAND_MISSING",
        path: "mcp/servers.json",
        at: "/mcpServers/local/command/linux",
        message: expect.stringMatching(/local.*linux/) as string,
      },
    ],
  });
  expect(JSON.stringify(result)).not.toContain("private-command");
}, 30_000);

test("unselected commands are checked once at their own paths even when excluded", () => {
  for (const harnesses of [["claude"], ["pi"]]) {
    expect(
      refusals(
        {
          local: {
            harnesses,
            command: { linux: "run", darwin: DOCS_REF, win32: "${BAD}" },
          },
        },
        { harnesses: "[claude]" },
      ),
    ).toEqual([
      ["SECRET_IN_ARGUMENT", "/mcpServers/local/command/darwin"],
      ["VALUE_EXPANDS", "/mcpServers/local/command/win32"],
    ]);
  }
}, 30_000);

test("multi-secret Doppler and Deadbolt launches match origin/dev output byte-for-byte", () => {
  const variables = {
    Z_TOKEN: "secret://personal/z-item",
    A_TOKEN: "secret://personal/a-item",
  };
  const servers = {
    docs: {
      command: "npx",
      args: ["docs", "--verbose"],
      env: {
        Z_TOKEN: variables.Z_TOKEN,
        MODE: "ro",
        A_TOKEN: variables.A_TOKEN,
      },
    },
  };
  const dopplerArgs = [
    "run",
    "--project",
    "agents",
    "--config",
    "dev_personal",
    "--only-secrets",
    "A_TOKEN,Z_TOKEN",
    "--",
    "npx",
    "docs",
    "--verbose",
  ];
  const dopplerEntry = {
    command: "doppler",
    args: dopplerArgs,
    env: { MODE: "ro" },
  };
  expect(
    JSON.stringify(
      rendered(servers, { secretBlock: DOPPLER, variables }).rendered.map(
        ({ servers: items }) => items["docs"],
      ),
    ),
  ).toBe(
    JSON.stringify([
      { type: "stdio", ...dopplerEntry },
      { ...dopplerEntry, env_vars: ["DOPPLER_TOKEN"] },
      {
        type: "local",
        command: ["doppler", ...dopplerArgs],
        environment: { MODE: "ro" },
      },
      dopplerEntry,
      dopplerEntry,
      {
        ...dopplerEntry,
        env: { DOPPLER_TOKEN: "${DOPPLER_TOKEN}", MODE: "ro" },
      },
    ]),
  );
  const deadboltArgs = [
    "run",
    "--env",
    "A_TOKEN=deadbolt://personal/a-item",
    "--env",
    "Z_TOKEN=deadbolt://personal/z-item",
    "--",
    "npx",
    "docs",
    "--verbose",
  ];
  const deadboltEntry = {
    command: "deadbolt",
    args: deadboltArgs,
    env: { MODE: "ro" },
  };
  expect(
    JSON.stringify(
      rendered(servers, { secretBlock: DEADBOLT, variables }).rendered.map(
        ({ servers: items }) => items["docs"],
      ),
    ),
  ).toBe(
    JSON.stringify([
      { type: "stdio", ...deadboltEntry },
      deadboltEntry,
      {
        type: "local",
        command: ["deadbolt", ...deadboltArgs],
        environment: { MODE: "ro" },
      },
      deadboltEntry,
      deadboltEntry,
      deadboltEntry,
    ]),
  );
});

test("a provider description with no limit on secret names is refused", () => {
  const secrets = [{ name: "DOCS_VALUE", reference: DOCS_REF }];
  const block = {
    provider: "doppler" as const,
    project: "agents",
    config: "dev_personal",
  };
  const missingLimit = {
    program: "unlimited",
    run: ["run"],
    experimental: false,
    fields: [],
  } as unknown as SecretProviderDescription;
  const blankFlag: SecretProviderDescription = {
    program: "blank",
    run: ["run"],
    experimental: false,
    fields: [],
    limit: { kind: "only", flag: "  ", sep: "," },
  };
  const unknownLimit = {
    program: "unknown",
    run: ["run"],
    experimental: false,
    fields: [],
    limit: { kind: "none" },
  } as unknown as SecretProviderDescription;
  for (const description of [missingLimit, blankFlag, unknownLimit]) {
    expect(() =>
      buildSecretLaunch(description, block, secrets, "npx", ["docs"]),
    ).toThrow(/limit which secret names/);
  }
  expect(
    buildSecretLaunch(
      SECRET_PROVIDERS.deadbolt,
      { provider: "deadbolt" },
      secrets,
      "npx",
      ["docs"],
    ),
  ).toBeUndefined();
});

test("missing provider config and HTTP header refusals keep today's messages", () => {
  const docs = { command: "docs", env: { DOCS_VALUE: DOCS_REF } };
  const expected =
    "Set secretBlock to doppler with a project and config, or deadbolt with experimental true, to start this server.";
  for (const secretBlock of [
    "",
    "{ provider: doppler }",
    "{ provider: doppler, config: dev_personal }",
  ]) {
    const result = render({ docs }, { secretBlock });
    expect(result.ok ? [] : result.problems).toEqual([
      {
        code: "SECRET_PROVIDER",
        path: "mcp/servers.json",
        at: "/mcpServers/docs",
        message: expected,
      },
    ]);
  }
  const url = "https://docs.example/mcp";
  const antigravity = render(
    { docs: { url, headers: { Authorization: `Bearer ${DOCS_REF}` } } },
    { harnesses: "[antigravity]", secretBlock: DOPPLER },
  );
  expect(antigravity.ok ? [] : antigravity.problems).toEqual([
    {
      code: "SECRET_HEADER_UNSUPPORTED",
      path: "mcp/servers.json",
      at: "/mcpServers/docs",
      message:
        "Antigravity does not document reading a header from the environment.",
    },
  ]);
  const codex = render(
    { docs: { url, headers: { Authorization: `Token=${DOCS_REF}` } } },
    { harnesses: "[codex]", secretBlock: DOPPLER },
  );
  expect(codex.ok ? [] : codex.problems).toEqual([
    {
      code: "SECRET_HEADER_UNSUPPORTED",
      path: "mcp/servers.json",
      at: "/mcpServers/docs",
      message:
        "Codex reads a secret header as a whole value or as Authorization: Bearer.",
    },
  ]);
});

test("command maps and selectors are closed and nonempty", () => {
  for (const command of [
    {},
    { linux: "  " },
    { linux: "run", other: "run" },
    { linux: 3 },
  ])
    expect(() => render({ local: { command } })).toThrow();
  for (const harnesses of [[], ["pi", "pi"], ["unknown"]])
    for (const server of [{ command: "run" }, remoteDocs])
      expect(() => render({ local: { ...server, harnesses } })).toThrow(
        "distinct harnesses",
      );
}, 30_000);
