import { expect, setDefaultTimeout, test } from "bun:test";
import { yamlConfigCodec } from "../../src/adapters/config-yaml/index.ts";
import { formatProblem, inputError } from "../../src/contract/input-error.ts";
import { validateWithSchema } from "../../src/contract/schema.ts";
import { shownName, shownValue } from "../../src/contract/shown-input.ts";
import {
  DEFAULT_PARSE_LIMITS,
  parseUntrustedJson,
} from "../../src/contract/untrusted.ts";
import { runCli } from "../../src/surface/cli.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { candidate, fakeCatalog } from "../surface/fixtures/catalog.ts";

setDefaultTimeout(30_000);

const pass = ["hunter", "2pw"].join("");
const github = ["ghp", "A1b2C3d4E5".repeat(4)].join("_");
const bearer = ["Bearer", pass].join(" ");
const login = `https://user:${pass}@host.test/repo`;

const shownRows: readonly (readonly [string, unknown, string])[] = [
  ["a URL password", login, '"https://[redacted]@host.test/repo"'],
  [
    "a URL token user",
    `https://${pass}@host.test/repo`,
    '"https://[redacted]@host.test/repo"',
  ],
  [
    "a URL query and fragment",
    `https://host.test:8443/a/b?token=${pass}#${pass}`,
    '"https://host.test:8443/a/b?[redacted]#[redacted]"',
  ],
  [
    "a token in a URL path",
    `https://host.test/hook/${github}`,
    '"https://host.test/hook/[redacted]"',
  ],
  [
    "a password holding a slash",
    `https://u:${pass}/x@host.test/`,
    "[redacted]",
  ],
  [
    "a password holding a question",
    `https://u:1?${pass}@h.test/`,
    "[redacted]",
  ],
  ["a password holding a space", `https://u:a ${pass}@h.test/`, "[redacted]"],
  ["a login without a scheme", `user:${pass}@host.test/x`, "[redacted]"],
  ["an encoded URL", encodeURIComponent(login), "[redacted]"],
  ["a bearer value", bearer, "[redacted]"],
  ["a known token", github, "[redacted]"],
  [
    "a token split by a hidden character",
    `gh\u200b${github.slice(2)}`,
    "[redacted]",
  ],
  ["an assignment", `password=${pass}`, "[redacted]"],
  ["a flag", `run --password ${pass}`, "[redacted]"],
  ["a flag in a list", ["--token", pass], '["--token","[redacted]"]'],
  ["a long opaque word", "a1".repeat(16), "[redacted]"],
  [
    "a nested secret",
    { a: [{ password: pass, note: "ok" }], b: { url: login } },
    '{"a":[{"password":"[redacted]","note":"ok"}],"b":{"url":"https://[redacted]@host.test/repo"}}',
  ],
  ["a secret key", { [github]: 1 }, '{"[redacted]":1}'],
  ["a typo", "opne", '"opne"'],
  ["a number as text", "10000", '"10000"'],
  ["a number", 42, "42"],
  ["a secret reference", "secret://team/name", '"secret://team/name"'],
  ["nothing", undefined, "missing"],
];

for (const [name, value, shown] of shownRows)
  test(`${name} is shown safely`, () => {
    expect(shownValue(value)).toBe(shown);
  });

test("a value is redacted before it is cut, at every offset", () => {
  for (const edge of [200, 4_096])
    for (let before = edge - 50; before <= edge + 2; before++) {
      const text = "a ".repeat(before).slice(0, before - 1);
      const shown = shownValue(`${text} ${github}`);
      expect(shown).not.toContain(github.slice(0, 6));
      expect(shown.length).toBeLessThanOrEqual(201);
    }
  expect(shownValue("ab ".repeat(2_000))).toEndWith("…");
});

test("a field named for a credential never shows its value", () => {
  expect(shownValue(pass, ["config", "apiKey"])).toBe("[redacted]");
  expect(shownName(login)).toBe("https://[redacted]@host.test/repo");
  expect(shownName("report-sharing-configure.change")).toBe(
    "report-sharing-configure.change",
  );
});

const inputSchema = {
  type: "object",
  properties: {
    count: { type: "integer" },
    mode: { type: "string", enum: ["open", "closed"] },
    nested: { type: "string" },
  },
  additionalProperties: false,
};

for (const [name, input, shown] of [
  ["URL password", { count: login }, "count must be integer; received text"],
  [
    "URL query token",
    { count: `https://host.test/a?token=${pass}` },
    "count must be integer; received text",
  ],
  ["bearer value", { count: bearer }, "count must be integer; received text"],
  [
    "nested secret",
    { nested: { password: pass } },
    "nested must be text; received object",
  ],
  ["list", { count: [pass] }, "count must be integer; received array"],
  ["secret field name", { [`token=${pass}`]: 1 }, "[redacted]"],
  ["ordinary typo", { count: 1.5 }, "count must be integer; received 1.5"],
  [
    "typo in a choice",
    { mode: "opne" },
    'mode expected one of ["open","closed"]',
  ],
] as const)
  test(`CLI and MCP refuse a ${name} without repeating a secret`, async () => {
    const entry = { ...candidate("sample.run", { args: [] }), inputSchema };
    const problems = validateWithSchema(inputSchema, input, true);
    const reply = {
      ok: false,
      status: "FAIL",
      error: inputError("sample.run", problems),
      warnings: [],
    } as const;
    const catalog = fakeCatalog([entry], reply);
    const text = JSON.stringify(input);
    const args = ["sample", "run", "--input", text];
    const cli = await runCli(catalog, args);
    const plain = await runCli(catalog, [...args, "--text"]);
    const mcp = await createMcpHandlers(catalog).callTool("sample_run", input);
    for (const output of [cli.stdout, JSON.stringify(mcp)]) {
      expect(JSON.stringify(JSON.parse(output))).toContain(
        JSON.stringify(shown).slice(1, -1),
      );
      expect(output).not.toContain(pass);
    }
    expect(plain.stdout).not.toContain(pass);
  });

test("config problems, broken YAML, broken JSON and unknown names hide secrets", async () => {
  const value = { count: login, mode: "opne", [github]: 1 };
  const config = validateWithSchema(inputSchema, value)
    .map((problem) => formatProblem(problem, value, "blocks.x.config"))
    .join("\n");
  expect(config).toContain('got "https://[redacted]@host.test/repo"');
  expect(config).toContain('got "opne"');
  const yaml = yamlConfigCodec.decode(
    `a: [\ntoken: ${pass}: x`,
    DEFAULT_PARSE_LIMITS,
  );
  expect(JSON.stringify(yaml)).toContain("line 2");
  const json = parseUntrustedJson(`{"a": ${pass}}`);
  expect(json.ok).toBe(false);
  const unknown = await runCli(fakeCatalog([]), [`token=${pass}`, "x"]);
  expect(unknown.stdout).toContain("Unknown operation: [redacted]");
  for (const output of [config, JSON.stringify([yaml, json]), unknown.stdout]) {
    expect(output).not.toContain(pass);
    expect(output).not.toContain(github);
  }
});
