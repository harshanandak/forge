import { expect, test } from "bun:test";
import {
  classify,
  compileRule,
  DETECTOR_RULES,
  MAX_CLASSIFY_INPUT_LENGTH,
} from "../../../src/core/classify/index.ts";

import { SCAN_RULES } from "../../../src/core/classify/rules.ts";

const cases: Record<string, string[][]> = {
  "aws-access-key-id": [["AKIA0-"]],
  "github-pat": [["github_pat_X_"]],
  "github-token": [["ghp_-"], ["X", "ghp_"]],
  "google-api-key": [["AIza-"]],
  jwt: [
    ["xeyJ"],
    ["eyJaeyJ----------."],
    ["eyJ-"],
    ["eyJ-.", "eyJ" + "x".repeat(12) + "."],
  ],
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
  "forge/shape/private-key": [["-----BEGIN A-"]],
  "forge/shape/aws-access-key": [["ASIA0-"]],
  "forge/shape/gitlab-token": [["glpat-"]],
  "forge/shape/slack-token": [["xapp-"]],
  "forge/shape/stripe-key": [["whsec_"]],
  "forge/shape/google-key": [["GOCSPX-"]],
  "forge/shape/package-registry-token": [["npm_"]],
  "forge/shape/hugging-face-token": [["hf_"]],
  "forge/shape/sendgrid-key": [["SG." + "a".repeat(16) + "."]],
  "forge/shape/doppler-token": [["dp.ab."]],
  "forge/shape/json-web-token": [["eyJ-"], ["eyJ" + "a".repeat(10) + "."]],
  "forge/shape/password-in-a-url": [
    ["://" + "a".repeat(256)],
    ["x://u:p"],
    ["://u:"],
  ],
  "pii/EMAIL_ADDRESS": [["a-"], ["a.", "a@"], ["a@"]],
  "pii/PHONE_NUMBER": [["+123-123."]],
};

const body = "Z9".repeat(30);
const segment = "eyJ" + body;
const github = "ghp_" + body.slice(0, 36);
const examples: [string, string][] = [
  ["aws-access-key-id", "AKIA" + body.slice(0, 16)],
  ["forge/token-prefix", "xoxc-" + body.slice(0, 10)],
  ["slack-token", "xoxb-" + body.slice(0, 48)],
  ["jwt", [segment, segment, body].join(".")],
  ...["sk_live_", "sk_test_", "rk_test_"].map((prefix): [string, string] => [
    "stripe-key",
    prefix + body,
  ]),
  ["forge/token-prefix", "fct_" + "a".repeat(16) + "." + "Z".repeat(43)],
  ...(
    [
      ["github-pat", "github_pat_" + body.slice(0, 22) + "_" + body.slice(1)],
      ["github-token", github],
      ["google-api-key", "AIza" + body.slice(0, 35)],
      ["openai-api-key", "sk-proj-" + body.slice(0, 38) + "_-"],
      ["slack-token", "xoxb-" + body.slice(0, 10)],
      ["stripe-key", "rk_live_" + body.slice(0, 24)],
    ] as const
  ).flatMap(([id, token]): [string, string][] => [
    [id, token],
    ["forge/token-prefix", token],
  ]),
];

for (const rule of SCAN_RULES) {
  test(
    rule.id +
      (rule.source === rule.embeddedSource ? " embedded" : "") +
      " scales on hostile windows",
    () => {
      const { pattern } = compileRule(rule, "gd");
      const windows = [...cases[rule.id]!];
      if (rule.source === rule.embeddedSource) {
        const token = examples.find(([id]) => id === rule.id)![1];
        const unit = "x" + token + "_ ";
        expect(pattern.exec(unit)?.index).toBe(1);
        pattern.lastIndex = 0;
        windows.push([unit]);
      }
      for (const [unit, prefix = ""] of windows) {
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
  for (const [id, token] of examples) {
    const rules = SCAN_RULES.filter((rule) => rule.id === id);
    for (const word of ["a", "7", "_"]) {
      for (const [lead, tail] of [
        [word, ""],
        ["", word],
        [word, word],
      ] as const) {
        const input = lead + token + tail;
        const covers = ({ start, end }: { start: number; end: number }) =>
          start === lead.length && end >= lead.length + token.length;
        expect(
          rules.some((rule) => {
            const match = compileRule(rule, "gd").pattern.exec(input);
            return (
              match &&
              covers({ start: match.index, end: match.index + match[0].length })
            );
          }),
          id,
        ).toBe(true);
        expect(classify(input).findings.some(covers), id).toBe(true);
      }
    }
  }
  const token = github;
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
    [1, token.length + 1],
    [token.length + 2, text.length],
    [1, token.length + 1],
    [token.length + 2, text.length],
  ]);
}, 5000);

const slackId = "1".repeat(12);
for (const [kind, token] of [
  [
    "Slack user",
    "xoxp-" + [slackId, slackId, slackId, "a".repeat(32)].join("-"),
  ],
  ["Slack bot", "xoxb-" + [slackId, slackId, "b".repeat(24)].join("-")],
  ["GitHub refresh", "ghr_" + "Z9".repeat(38)],
] as const) {
  for (const suffix of ["", "y"]) {
    test(`redacts the entire embedded ${kind} token with suffix '${suffix}'`, () => {
      expect(classify("x" + token + suffix).rendered).toBe("x[redacted]");
    }, 5000);
  }
}

test.each([
  "walkthroughs_completed",
  "boroughs_population",
  "network_live_migration",
  "framework_live_reload_enabled",
  "task-proj-migration-of-database",
  "breakthroughs_recorded",
  "burgho_population",
  "highp_precision",
  "highr_resolution",
  "highu_threshold",
  "network_live_migration_configuration_for_active_regions",
  "disk-proj-configuration-backup",
  "walkthroughs_completed_for_all_registered_workspace_members",
])(
  "%s stays public",
  (name) => {
    expect(classify(name).findings).toEqual([]);
  },
  5000,
);

test("ordinary names and noncanonical embedded prefixes stay public", () => {
  for (const input of [
    "task-proj-migration",
    "disk-proj-settings",
    "task-proj-board-view",
    "task-cancellation-controller",
    "disk-space-allocation-limit",
    "risk-assessment-configuration",
    "src/task-scheduler-implementation.ts",
    "feat/task-cancellation-handling",
    "aGHP_" + body,
    "aSK-PROJ-" + body,
    "ask-" + body,
  ])
    expect(classify(input).findings).toEqual([]);
  const legacy = "sk-" + body.slice(0, 48);
  expect(classify("a" + legacy + "Z").findings).toEqual([]);
  expect(classify("a" + legacy).findings[0]?.start).toBe(1);
  expect(classify("sk-" + body.slice(0, 20)).findings[0]?.start).toBe(0);
}, 5000);

test("embedded rules stay quiet on seeded base64url, hex and base64", () => {
  const embedded = SCAN_RULES.filter(
    (rule) => rule.source === rule.embeddedSource,
  ).map((rule) => compileRule(rule));
  let seed = 42;
  const letters =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (const alphabet of [letters + "-_", "0123456789abcdef", letters + "+/"]) {
    for (let i = 0; i < 32; i++) {
      const input = Array.from({ length: 80000 }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return alphabet[Math.floor((seed / 2 ** 32) * alphabet.length)];
      }).join("");
      for (const { pattern, definition } of embedded)
        expect(pattern.test(input), definition.id).toBe(false);
    }
  }
}, 30000);

test("classify scans repeated a- at the input limit", () => {
  const input = "a-".repeat(MAX_CLASSIFY_INPUT_LENGTH / 2);
  expect(classify(input).rendered).toBe(input);
}, 5000);

test("an invisible separator still starts a split token", () => {
  const split = "gh\u034fp_" + body.slice(0, 16);
  expect(classify("key\u034f" + split).rendered).toBe("key\u034f[redacted]");
}, 5000);

test("an embedded GitHub token does not hide the next token", () => {
  const slack = "xoxp-" + [slackId, slackId, slackId, "a".repeat(32)].join("-");
  for (const next of [github, slack])
    expect(classify("x" + github + next).rendered).toBe("x[redacted]");
}, 5000);

const adjacentTokens: ReadonlyArray<readonly [string, string]> = [
  ["aws", "AK" + "IA" + "1234567890ABCDEF"],
  ["github-pat", "github_pat_" + body.slice(0, 22) + "_" + body.slice(1)],
  ["github-token", github],
  ["google", "AI" + "za" + body.slice(0, 35)],
  ["jwt", [segment, segment, body.slice(0, 16)].join(".")],
  ["openai-proj", "sk-proj-" + body.slice(0, 42) + "_-"],
  ["openai-legacy", "sk-" + body.slice(0, 48)],
  ["slack-b", "xoxb-" + body.slice(0, 24)],
  ["slack-c", "xoxc-" + body.slice(0, 24)],
  ["stripe-rk-live", "rk_live_" + body.slice(0, 24)],
  ["stripe-sk-live", "sk_live_" + body.slice(0, 24)],
  ["stripe-rk-test", "rk_test_" + body.slice(0, 24)],
  ["stripe-sk-test", "sk_test_" + body.slice(0, 24)],
  ["fct", "fct_" + "a".repeat(16) + "." + "Z".repeat(43)],
];

test("every ordered pair of adjacent tokens is completely redacted", () => {
  const misses: string[] = [];
  for (const lead of ["", "x"]) {
    for (const [firstName, first] of adjacentTokens) {
      for (const [secondName, second] of adjacentTokens) {
        const rendered = classify(lead + first + second).rendered;
        if (rendered !== lead + "[redacted]") {
          misses.push(`${lead}:${firstName}+${secondName}`);
        }
      }
    }
  }
  expect(misses).toEqual([]);
}, 15_000);

test("a web token after one that ends in a hyphen is completely redacted", () => {
  const second = [segment, segment, body].join(".");
  const first = [segment, segment, body.slice(0, 15) + "-"].join(".");
  for (const lead of ["", "x"])
    expect(classify(lead + first + second).rendered).toBe(lead + "[redacted]");
}, 5000);

test("a long token keeps its full run when its body looks like another token", () => {
  const inner = [
    "AK" + "IA" + "B".repeat(16),
    "AI" + "za" + "B".repeat(35),
    "AK" + "IA" + "B".repeat(16) + "AI" + "za" + "B".repeat(35),
  ];
  for (const prefix of ["ghr_", "sk_live_", "rk_test_", "rk_live_"])
    for (const middle of inner)
      for (const lead of ["", "x"]) {
        const token = prefix + "A".repeat(36) + middle + "C".repeat(20);
        expect(classify(lead + token).rendered).toBe(lead + "[redacted]");
      }
}, 5000);

const fiveInvisibles: ReadonlyArray<readonly [string, string, boolean]> = [
  ["U+200B", "\u200b", true],
  ["U+00AD", "\u00ad", true],
  ["U+200D", "\u200d", true],
  ["U+FEFF", "\ufeff", true],
  ["U+034F", "\u034f", false],
];

test.each(fiveInvisibles)(
  "%s as a separator before a token and inside its prefix redacts the exact span",
  (_name, sep, removedInShown) => {
    const ghBody = "p_" + body.slice(0, 16);
    const ghInput = "key" + sep + "gh" + sep + ghBody;
    const ghResult = classify(ghInput);
    const ghLead = removedInShown ? "key" : "key" + sep;
    const ghStart = ghLead.length;
    const ghEnd = ghStart + (removedInShown ? 2 : 3) + ghBody.length;
    expect(ghResult.rendered).toBe(ghLead + "[redacted]");
    expect(ghResult.findings).toEqual([
      { rule: "forge/token-prefix", start: ghStart, end: ghEnd },
    ]);

    const skToken = "sk-" + body.slice(0, 16);
    const skInput = "key" + sep + skToken;
    const skResult = classify(skInput);
    expect(skResult.rendered).toBe(ghLead + "[redacted]");
    expect(skResult.findings).toEqual([
      {
        rule: "forge/token-prefix",
        start: ghStart,
        end: ghStart + skToken.length,
      },
    ]);
  },
  5000,
);

test("ordinary text with soft hyphens, joined emoji, and non-token prefixes stays clean", () => {
  for (const input of [
    "con\u00adfirmation",
    "hy\u00adphen\u00adated",
    "\u{1f469}\u200d\u{1f4bb}",
    "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}",
    "task-scheduler-service",
    "my\u200bsk-a",
    "high\u200bghp_12",
    "key\u200bghp_short",
  ]) {
    expect(classify(input).findings, input).toEqual([]);
  }
}, 5000);

test("invisible separator scanning scales linearly on hostile inputs", () => {
  for (const unit of ["a\u200b", "ghp_1234567\u200b!", "sk-1234567\u00ad!"]) {
    let previous = 0;
    for (const size of [25_000, 50_000, 100_000]) {
      const input = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
      const samples = Array.from({ length: 3 }, () => {
        const start = performance.now();
        classify(input);
        return performance.now() - start;
      });
      const elapsed = Math.min(...samples);
      expect(elapsed).toBeLessThan(500);
      if (previous) expect(elapsed).toBeLessThan(previous * 3.5 + 15);
      previous = elapsed;
    }
  }
}, 30_000);
