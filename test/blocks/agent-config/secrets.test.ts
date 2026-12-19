import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { redactPathSecrets } from "../../../src/blocks/agent-config/secrets.ts";
import { readSources } from "../../../src/blocks/agent-config/source.ts";

setDefaultTimeout(30_000);

const random = (length: number) =>
  createHash("sha512")
    .update("agent-config")
    .digest("base64")
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(0, length);
const upper = random(60).toUpperCase();
const shapes: readonly (readonly [string, string])[] = [
  ["a private key", ["-----BEGIN RSA", "PRIVATE KEY-----"].join(" ")],
  ["an AWS key", "AKIA" + upper.slice(0, 16)],
  ["a GitHub token", "ghp" + "_" + random(36)],
  ["a fine-grained GitHub token", "github" + "_pat_" + random(40)],
  ["a GitLab token", "glpat" + "-" + random(20)],
  ["an OpenAI key", "sk" + "-proj-" + random(40)],
  ["an Anthropic key", "sk" + "-ant-" + random(40)],
  ["a Slack token", "xoxb" + "-" + random(24)],
  ["a Stripe key", "sk" + "_live_" + random(24)],
  ["a Google key", "AIza" + random(35)],
  ["an npm token", "npm" + "_" + random(36)],
  ["a Hugging Face token", "hf" + "_" + random(34)],
  ["a SendGrid key", ["SG", random(22), random(43)].join(".")],
  ["a Doppler token", ["dp", "st", "dev", random(40)].join(".")],
  ["a Forge device credential", "fct" + "_" + random(32)],
  ["a JSON web token", ["eyJ" + random(20), random(40), random(20)].join(".")],
  ["a URL password", "postgres://user:" + random(9) + "@db.example.test/a"],
  ["a bearer token", "Authorization: Bearer " + random(32).toLowerCase()],
  ["a quoted credential", `api_key = "${random(20).toLowerCase()}7"`],
  ["an unknown random value", random(40)],
  ["a token in a URL", "https://a.test/mcp?api" + "Key=abcdefgh"],
  ["a bare environment name", "PASSWORD=" + random(14).toLowerCase() + "7"],
  ["an environment line", "export A_TOKEN=" + random(14).toLowerCase() + "7"],
];

const encode = (text: string) => new TextEncoder().encode(text);

function scan(path: string, bytes: Uint8Array) {
  return readSources(new Map([[path, bytes]])).problems;
}

test.each(shapes)(
  "%s stops the bundle and is never repeated",
  (_name, value) => {
    for (const path of ["skills/a/SKILL.md", "notes/unselected.txt"]) {
      const problems = scan(path, encode(`one\ntwo ${value} end\n`));
      expect(problems.map(({ code, path, at }) => [code, path, at])).toEqual([
        ["SECRET_FOUND", path, "line 2"],
      ]);
      expect(JSON.stringify(problems)).not.toContain(value);
    }
  },
);

test("a token is found in binary, UTF-16 and pin files", () => {
  const token = "ghp" + "_" + random(36);
  const wide = Buffer.from(`﻿${token}`, "utf16le");
  const binary = Buffer.concat([
    Buffer.from([0xff, 0xfe, 0x80]),
    encode(token),
  ]);
  expect(scan("a.txt", wide)[0]?.code).toBe("SECRET_FOUND");
  expect(scan("a.png", binary)[0]?.code).toBe("SECRET_FOUND");
  expect(scan("bundle.pin.json", encode(token))[0]?.code).toBe("SECRET_FOUND");
});

test("a token in a file name is refused without repeating the name", () => {
  const token = "ghp" + "_" + random(36);
  const problems = scan(`notes/${token}.md`, encode("text"));
  expect(problems[0]?.code).toBe("SECRET_FOUND");
  expect(JSON.stringify(problems)).not.toContain(token);
});

test.each([
  ["a commit id", "57d4b3070e1c4a5b8f90d2c6a1b3e4f5a6b7c8d9"],
  ["an integrity digest", `"integrity": "sha512-${random(80)}=="`],
  [
    "a provider instance id",
    "claudeAgent_90dc0873-bba4-4598-888a-72c20a7874de",
  ],
  ["a long constant name", "MAX_SCHEMA_VISITS_PER_VALUE_2"],
  ["a file path", "src/blocks/work/context-docs/FrontmatterReader2.ts"],
  ["a token read from a variable", "const token = readToken(name);"],
  ["a secret reference", "secret://personal/docs-token"],
  ["a URL with a port", "http://localhost:4791/path@2"],
  ["a variable in a URL", "https://${USER}:${PASSWORD}@example.test"],
  ["an environment placeholder", "API_KEY=<your-key-1> TOKEN=$TOKEN_2"],
  ["prose about tokens", "Use a bearer token; never store the password."],
])("%s is not mistaken for a secret", (_name, text) => {
  expect(scan("notes.md", encode(text))).toEqual([]);
});

test("reported paths preserve credential labels and benign settings while masking entire values", () => {
  expect(
    redactPathSecrets(
      "token=abc/api_key=xyz==/password=short/secret=one.md/mode=dark",
    ),
  ).toBe(
    "token=[redacted]/api_key=[redacted]/password=[redacted]/secret=[redacted]/mode=dark",
  );
});
