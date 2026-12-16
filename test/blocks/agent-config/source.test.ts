import { expect, setDefaultTimeout, test } from "bun:test";
import { yamlConfigCodec } from "../../../src/adapters/config-yaml/index.ts";
import { checkReferences } from "../../../src/blocks/agent-config/secrets.ts";
import {
  deniedProviderUses,
  parseSource,
  readSources,
} from "../../../src/blocks/agent-config/source.ts";

setDefaultTimeout(30_000);

const encode = (text: string) => new TextEncoder().encode(text);

function references(value: unknown) {
  const refs = new Set<string>();
  const problems = checkReferences("a.json", value, "personal", refs);
  return { refs: [...refs], at: problems.map(({ at }) => at) };
}

test("references to this profile are collected from settings, flags and headers", () => {
  expect(
    references({
      Authorization: "Bearer secret://personal/docs",
      args: ["--api-key", "secret://personal/local", "--verbose"],
      inline: ["--token=secret://personal/flag"],
      container: ["-e", "API_KEY=secret://personal/variable"],
      LOG_LEVEL: "info",
      url: "https://example.test",
      maxTokens: 10,
    }),
  ).toEqual({
    refs: [
      "secret://personal/docs",
      "secret://personal/local",
      "secret://personal/flag",
      "secret://personal/variable",
    ],
    at: [],
  });
});

test.each([
  ["another provider's scheme", "doppler://project/name"],
  ["a 1Password reference", "op://vault/item"],
  ["another profile", "secret://work/docs"],
  ["an extra path level", "secret://personal/a/b"],
  ["no name", "secret://personal/"],
  ["text around the reference", "see secret://personal/docs"],
  ["another profile in an inline setting", "API_KEY=secret://work/docs"],
])("a setting refuses %s", (_name, setting) => {
  expect(references({ setting })).toEqual({ refs: [], at: ["/setting"] });
});

test.each([
  ["a credential variable", { API_KEY: "short" }, "/API_KEY"],
  ["a credential flag", ["--token", "short"], "/1"],
  ["an inline flag", ["--token=short"], "/0"],
  ["a container variable", ["-e", "API_KEY=short"], "/1"],
  ["an authorization header", { Authorization: "Basic a" }, "/Authorization"],
  ["a numeric credential", { password: 123456 }, "/password"],
  ["a nested credential", { secret: { value: "short" } }, "/secret/value"],
])("a literal in %s is refused", (_name, value, at) => {
  expect(references(value)).toEqual({ refs: [], at: [at] });
});

test("a duplicate JSON key cannot hide a literal", () => {
  const text = '{"API_KEY":"short","API_KEY":"secret://personal/a"}';
  expect(parseSource("a.json", text, true, yamlConfigCodec).ok).toBe(false);
});

test("deeply nested JSON is refused instead of crashing later checks", () => {
  const nested = (depth: number) => "[".repeat(depth) + "]".repeat(depth);
  expect(parseSource("a.json", nested(64), true, yamlConfigCodec).ok).toBe(
    true,
  );
  expect(parseSource("a.json", nested(10_000), true, yamlConfigCodec).ok).toBe(
    false,
  );
});

test("no diagnostic repeats a path or token used as an object key", () => {
  const folder = "/home/Alice Smith/private";
  const token = "gh" + "p_" + "a1B2".repeat(9);
  expect(references({ [folder]: { password: "short" } }).at).toEqual([
    "/[redacted]/password",
  ]);
  expect(references({ [token]: "plain" }).at).toEqual(["/[redacted]"]);
  expect(
    deniedProviderUses("a.json", { [folder]: "pi" }, ["pi"]).map(
      ({ at }) => at,
    ),
  ).toEqual(["/[redacted]"]);
  const invalid = parseSource(
    "a.json",
    JSON.stringify({ [folder]: 1, known: { [folder]: 1 } }),
    {
      type: "object",
      additionalProperties: false,
      properties: {
        known: { type: "object", additionalProperties: { type: "string" } },
      },
    },
    yamlConfigCodec,
  );
  expect(invalid.ok).toBe(false);
  expect(JSON.stringify(invalid)).not.toContain("Alice");
});

test("JSON escapes cannot hide a token", () => {
  const text = `{"note":"gh\\u0070_${"a1B2".repeat(9)}"}`;
  const parsed = parseSource("a.json", text, true, yamlConfigCodec);
  expect(references(parsed.ok && parsed.value).at).toEqual(["/note"]);
});

test("an unreadable file is named without quoting its text", () => {
  for (const [path, text] of [
    ["a.json", '{"private-words'],
    ["a.yaml", "private-words: ["],
  ] as const) {
    const result = parseSource(path, text, true, yamlConfigCodec);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("private-words");
  }
});

test("a schema failure names the place and rule, not the value", () => {
  expect(
    parseSource(
      "a.json",
      '{"mode":"private-words"}',
      { type: "object", properties: { mode: { enum: ["a", "b"] } } },
      yamlConfigCodec,
    ),
  ).toEqual({
    ok: false,
    problems: [
      {
        code: "FILE_INVALID",
        path: "a.json",
        at: "/mode",
        message: "The enum rule failed.",
      },
    ],
  });
});

test("a denied provider is found by name or model prefix, outside deny lists", () => {
  const policy = {
    roles: { a: { provider: "opencode", model: "OpenCode/fast" } },
    chain: [{ provider: "claude" }, { provider: "opencode" }],
    providers: { disabled: ["opencode"], deniedProviders: ["opencode"] },
    label: "opencode-like",
  };
  expect(
    deniedProviderUses("a.json", policy, ["openCode"]).map(({ at }) => at),
  ).toEqual(["/roles/a/provider", "/roles/a/model", "/chain/1/provider"]);
});

test("text uses the same bytes on Windows and Linux, and binary files stay exact", () => {
  const binary = new Uint8Array([0xff, 0x0d, 0x0a, 0x00]);
  const { sources } = readSources(
    new Map([
      ["a.md", encode("one\r\ntwo\r\n")],
      ["a.png", binary],
    ]),
  );
  expect(sources.get("a.md")?.content).toEqual(encode("one\ntwo\n"));
  expect(sources.get("a.png")).toEqual({ content: binary, text: undefined });
});

test.each([
  "skills/a/../../out.md",
  "/abs.md",
  "a\\b.md",
  "c:x.md",
  "a./b",
  "a//b",
  "a\nb",
])("the file name %j is refused and not repeated", (path) => {
  const { problems } = readSources(new Map([[path, encode("text")]]));
  expect(problems.map(({ code, path }) => [code, path])).toEqual([
    ["PATH_UNSAFE", "[redacted]"],
  ]);
});
