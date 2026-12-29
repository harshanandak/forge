import { expect, test } from "bun:test";
import {
  compileRule,
  DETECTOR_RULES,
} from "../../../src/core/classify/index.ts";

import { SCAN_RULES } from "../../../src/core/classify/rules.ts";

const cases: Record<string, string[][]> = {
  "aws-access-key-id": [["AKIA0-"]],
  "github-pat": [["github_pat_X_"]],
  "github-token": [["ghp_-"]],
  "google-api-key": [["AIza-"]],
  jwt: [["xeyJ"], ["eyJ-"], ["eyJ-.", "eyJ" + "x".repeat(12) + "."]],
  "openai-api-key": [["-", "sk-"]],
  "private-key": [["-----BEGIN A-"]],
  "slack-token": [["xoxb-"]],
  "stripe-key": [["X", "rk_test_"]],
  "telegram-bot-token": [["bot12345678:"]],
  "url-password": [
    ["a-"],
    ["a.+b-"],
    ["x://u:p"],
    ["@", "x://"],
    ["x", "x://u:"],
  ],
  "generic-credential": [[" ", 'token" :'], ["secret=';"]],
  "forge/token-prefix": [["fct_~"]],
  "forge/named-secret": [
    ["a-"],
    ["secret-key_"],
    ["x", "token='"],
    ["a,", "key_token="],
  ],
  "forge/flag-secret": [[" ", "--token"], ["token-", "--"], ["--pat '"]],
  "forge/bearer-token": [[" ", "Bearer"]],
  "forge/basic-credentials": [["=", "Basic AAAA"]],
  "forge/authorization-header": [[" ", "Authorization"]],
  "pii/EMAIL_ADDRESS": [["a-"], ["a.", "a@"], ["a@"]],
  "pii/PHONE_NUMBER": [["+123-123."]],
};

for (const rule of SCAN_RULES) {
  test(
    rule.id +
      (rule.source === rule.embeddedSource ? " embedded" : "") +
      " scales on hostile windows",
    () => {
      const { pattern } = compileRule(rule, "gd");
      for (const [unit, prefix = ""] of cases[rule.id]!) {
        let previous = 0;
        for (const size of [25000, 50000, 100000]) {
          const input =
            prefix +
            unit!
              .repeat(Math.ceil(size / unit!.length))
              .slice(0, size - prefix.length);
          const samples = Array.from({ length: 5 }, () => {
            const start = performance.now();
            for (const match of input.matchAll(pattern)) void match;
            return performance.now() - start;
          });
          const elapsed = Math.min(...samples);
          expect(elapsed).toBeLessThan(500);
          if (previous) expect(elapsed).toBeLessThan(previous * 3.5 + 15);
          previous = elapsed;
        }
      }
    },
    30000,
  );
}

test("failed runs preserve the earliest valid boundary and exact secret groups", () => {
  const value = "Demo" + "42".repeat(3);
  const segment = "eyJ" + value;
  const jwt = segment + "." + segment + "." + value;
  const run = "a-".repeat(20000);
  const examples: [string, string, string, string, string][] = [
    ["jwt", "é", "eyJ-" + jwt, "", " "],
    ["jwt", "eyJ-short.𐐀", jwt, "", ""],
    ["url-password", "1.-", run + "x+y.z://u:" + value + "@", "", "host"],
    ["url-password", "x://bad@", "a://u:" + value + "@", "", ""],
    ["forge/named-secret", "é--", run + 'Api_KEY": "', value, '"'],
    ["forge/named-secret", "𐐀", "a-Access-Token_values='", value, "'"],
    ["forge/named-secret", "", "TOKEN=", value + ",x", ";"],
    ["forge/flag-secret", "é", "--" + run + "pAt = '", value, ""],
    ["forge/flag-secret", "", "-token" + " ".repeat(20000), value, ""],
    ["forge/flag-secret", "", "--auth  ", "=x", ""],
  ];
  for (const [id, before, lead, secret, after] of examples) {
    const rule = DETECTOR_RULES.find((candidate) => candidate.id === id)!;
    const { pattern } = compileRule(rule, "gd");
    const text = before + lead + secret + after;
    const start = before.length + (secret ? lead.length : 0);
    expect(
      Array.from(text.matchAll(pattern), (match) => {
        const groups = match.indices!;
        return [match.index, groups[1] ?? groups[2] ?? groups[0]];
      }),
      id,
    ).toEqual([[before.length, [start, start + (secret || lead).length]]]);
  }
}, 30000);

test("candidate boundaries use the same Unicode folding as the rule", () => {
  const rule = DETECTOR_RULES.find(
    (candidate) => candidate.id === "forge/named-secret",
  )!;
  const text = "Key-ToKen=" + "demo".repeat(3);
  const pattern = compileRule(rule, "gdu").pattern;
  expect(pattern.exec(text)?.indices?.[0]).toEqual([0, text.length]);
}, 5000);

test("embedded tokens preserve original offsets and overlapping boundary matches", () => {
  const body = "Z9".repeat(30);
  const segment = "eyJ" + body;
  const examples: [string, string][] = [
    ["aws-access-key-id", "AKIA" + body.slice(0, 16)],
    ["github-pat", "github_pat_" + body.slice(0, 22) + "_" + body.slice(1)],
    ["github-token", "ghp_" + body],
    ["google-api-key", "AIza" + body.slice(0, 35)],
    ["jwt", [segment, segment, body].join(".")],
    ["openai-api-key", "sk-" + body],
    ["slack-token", "xoxb-" + body.slice(0, 30)],
    ["stripe-key", "sk_live_" + body],
    ...[
      "fct_",
      "ghp_",
      "github_pat_",
      "sk-proj-",
      "xoxb-",
      "rk_live_",
      "AIza",
    ].map((prefix): [string, string] => ["forge/token-prefix", prefix + body]),
  ];
  for (const [id, token] of examples) {
    const rules = SCAN_RULES.filter((rule) => rule.id === id);
    for (const lead of ["a", "7", "_"]) {
      const input = lead + token;
      const spans = rules.flatMap((rule) =>
        Array.from(
          input.matchAll(compileRule(rule, "gd").pattern),
          (m) => m.indices![0],
        ),
      );
      expect(spans, id).toEqual([[1, input.length]]);
    }
  }
  const token = "ghp_" + body;
  const text = "x" + token + "-" + token;
  const spans = SCAN_RULES.filter((rule) => rule.id === "github-token").flatMap(
    (rule) =>
      Array.from(
        text.matchAll(compileRule(rule, "gd").pattern),
        (m) => m.indices![0],
      ),
  );
  expect(spans).toEqual([
    [token.length + 2, text.length],
    [1, text.length],
  ]);
}, 5000);
