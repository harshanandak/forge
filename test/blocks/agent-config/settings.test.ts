import { expect, setDefaultTimeout, test } from "bun:test";
import { yamlConfigCodec } from "../../../src/adapters/config-yaml/index.ts";
import {
  findManagedBlock,
  formatSettingsDoc,
  parseSettingsDoc,
  readNestedKey,
  renderTomlServers,
  spliceManagedBlock,
  TOML_BLOCK_END,
  TOML_BLOCK_START,
  writeNestedKey,
} from "../../../src/blocks/agent-config/settings.ts";

setDefaultTimeout(15_000);

const START = "<!-- BEGIN -->";
const END = "<!-- END -->";

test("findManagedBlock handles absent, valid, unclosed, reversed and duplicate markers", () => {
  expect(findManagedBlock("plain text\n", START, END)).toEqual({
    kind: "absent",
  });
  const ok = findManagedBlock(
    `before\n${START}\nbody\n${END}\nafter\n`,
    START,
    END,
  );
  expect(ok).toMatchObject({
    kind: "found",
    block: `${START}\nbody\n${END}\n`,
  });
  expect(findManagedBlock(`${START}\nno end\n`, START, END)).toEqual({
    kind: "invalid",
  });
  expect(findManagedBlock(`${END}\n${START}\n`, START, END)).toEqual({
    kind: "invalid",
  });
  expect(
    findManagedBlock(`${START}\na\n${END}\n${START}\nb\n${END}\n`, START, END),
  ).toEqual({ kind: "invalid" });
});

test("spliceManagedBlock creates, appends, and replaces while preserving surrounding text", () => {
  const next = `${START}\nv2\n${END}\n`;
  expect(spliceManagedBlock(undefined, next, undefined)).toBe(next);
  expect(spliceManagedBlock("user notes\n", next, undefined)).toBe(
    `user notes\n\n${next}`,
  );
  const existing = `top\n${START}\nv1\n${END}\nbottom\n`;
  const match = findManagedBlock(existing, START, END);
  expect(match.kind).toBe("found");
  if (match.kind !== "found") return;
  expect(spliceManagedBlock(existing, next, match)).toBe(
    `top\n${START}\nv2\n${END}\nbottom\n`,
  );
});

test("renderTomlServers produces deterministic TOML with quoted special keys and inline tables", () => {
  const toml = renderTomlServers({
    zeta: {
      command: "doppler",
      args: ["run", "--", "mcp-server"],
      env_vars: ["DOPPLER_TOKEN"],
    },
    alpha: {
      url: "https://example.test/mcp",
      http_headers: { "X-Custom": "1", Accept: "application/json" },
    },
  });
  expect(toml).toBe(
    `${TOML_BLOCK_START}\n[mcp_servers.alpha]\nhttp_headers = { Accept = "application/json", X-Custom = "1" }\nurl = "https://example.test/mcp"\n\n[mcp_servers.zeta]\nargs = ["run", "--", "mcp-server"]\ncommand = "doppler"\nenv_vars = ["DOPPLER_TOKEN"]\n${TOML_BLOCK_END}\n`,
  );
});

test("parseSettingsDoc, readNestedKey, writeNestedKey and formatSettingsDoc preserve unrelated keys", () => {
  expect(parseSettingsDoc(undefined, false, yamlConfigCodec)).toEqual({});
  expect(
    parseSettingsDoc('{"a":1,"a":2}', false, yamlConfigCodec),
  ).toBeUndefined();
  expect(parseSettingsDoc("[1,2]", false, yamlConfigCodec)).toBeUndefined();

  const jsonDoc = parseSettingsDoc(
    '{"theme":"dark","mcp":{"other":true}}',
    false,
    yamlConfigCodec,
  )!;
  expect(readNestedKey(jsonDoc, ["mcp", "servers"])).toEqual({
    ok: true,
    value: undefined,
  });
  expect(readNestedKey({ mcp: "not-an-object" }, ["mcp", "servers"])).toEqual({
    ok: false,
  });

  const updated = writeNestedKey(jsonDoc, ["mcp", "servers"], {
    docs: { type: "remote" },
  });
  expect(updated).toEqual({
    theme: "dark",
    mcp: { other: true, servers: { docs: { type: "remote" } } },
  });
  expect(
    JSON.parse(
      formatSettingsDoc(
        updated,
        undefined,
        false,
        ["mcp", "servers"],
        { docs: { type: "remote" } },
        yamlConfigCodec,
      ),
    ),
  ).toEqual(updated);

  const yamlText = "theme: dark\nmcp_servers:\n  old: {}\n";
  const yamlDoc = parseSettingsDoc(yamlText, true, yamlConfigCodec)!;
  const yamlNext = writeNestedKey(yamlDoc, ["mcp_servers"], {
    docs: { url: "https://docs.example.test/mcp" },
  });
  const formattedYaml = formatSettingsDoc(
    yamlNext,
    yamlText,
    true,
    ["mcp_servers"],
    { docs: { url: "https://docs.example.test/mcp" } },
    yamlConfigCodec,
  );
  expect(formattedYaml).toContain("theme: dark");
  expect(formattedYaml).toContain("https://docs.example.test/mcp");
});
