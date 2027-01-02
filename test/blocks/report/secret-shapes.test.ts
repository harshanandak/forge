import { expect, test } from "bun:test";
import { redactReport } from "../../../src/blocks/report/redact.ts";
import { SECRET_SHAPES, secretShape } from "../../../src/contract/secrets.ts";
import { classify } from "../../../src/core/classify/index.ts";

const alpha = "A1b2";
const upper = "A1B2";
const jwtHead = "eyJ" + "hbGciOiJIUzI1NiJ9";
const jwtBody = "eyJ" + "zdWIiOiJmaXh0dXJlIn0";
const urlSecret = ["fixture", "secret", "value"].join("_");

const SAMPLES: ReadonlyArray<
  readonly [
    name: string,
    sample: string,
    expectedPrivate: string,
    expectedClassify: string | undefined,
  ]
> = [
  [
    "private key",
    "-----BEGIN " + "RSA PRIVATE KEY-----",
    "seen [redacted]",
    "seen [redacted]",
  ],
  [
    "AWS access key",
    "AS" + "IA" + upper.repeat(4),
    "seen [redacted] done",
    "seen [redacted] done",
  ],
  [
    "GitHub token",
    "gh" + "p_" + alpha.repeat(6),
    "seen [redacted] done",
    "seen [redacted] done",
  ],
  [
    "GitLab token",
    "gl" + "pat-" + alpha.repeat(5),
    "seen [redacted] done",
    "seen [redacted] done",
  ],
  [
    "model provider key",
    "s" + "k-" + alpha.repeat(6),
    "seen [redacted] done",
    "seen [redacted] done",
  ],
  [
    "Slack token",
    "xa" + "pp-" + alpha.repeat(4),
    "seen [redacted] done",
    "seen [redacted] done",
  ],
  [
    "Stripe key",
    "wh" + "sec_" + alpha.repeat(5),
    "seen [redacted] done",
    "seen [redacted] done",
  ],
  [
    "Google key",
    "GOCS" + "PX-" + alpha.repeat(6),
    "seen [redacted] done",
    "seen [redacted] done",
  ],
  [
    "package registry token",
    "np" + "m_" + alpha.repeat(8),
    "seen [redacted] done",
    "seen [redacted] done",
  ],
  [
    "Hugging Face token",
    "h" + "f_" + alpha.repeat(6),
    "seen [redacted] done",
    "seen [redacted] done",
  ],
  [
    "SendGrid key",
    "S" + "G." + alpha.repeat(5) + "." + alpha.repeat(5),
    "seen [redacted] done",
    "seen [redacted] done",
  ],
  [
    "Doppler token",
    "d" + "p.prd." + alpha.repeat(6),
    "seen [redacted] done",
    "seen [redacted] done",
  ],
  [
    "Forge device credential",
    "fc" + "t_" + "a".repeat(16) + "." + "Z".repeat(43),
    "seen [redacted] done",
    "seen [redacted] done",
  ],
  [
    "JSON web token",
    [jwtHead, jwtBody, alpha.repeat(4)].join("."),
    "seen [redacted] done",
    "seen [redacted] done",
  ],
  [
    "password in a URL",
    "postgres://who:" + urlSecret + "@example.test/db",
    "seen [redacted] done",
    undefined,
  ],
  [
    "bearer token",
    "Bearer " + alpha.repeat(6),
    "seen [redacted] done",
    "seen Bearer [redacted] done",
  ],
];

test("every shape in SECRET_SHAPES has a sample and is caught by all three detectors", () => {
  expect(SAMPLES.map(([name]) => name)).toEqual(
    SECRET_SHAPES.map(([name]) => name),
  );
  for (const [name, sample, expectedPrivate, expectedClassify] of SAMPLES) {
    expect(secretShape(sample, false), name).toBe(name);
    const input = `seen ${sample} done`;
    expect(redactReport(input, [], false), `${name} summary`).toBe(
      "seen [redacted] done",
    );
    expect(redactReport(input, [], true), `${name} private`).toBe(
      expectedPrivate,
    );
    const result = classify(input);
    expect(result.label, `${name} label`).toBe("secret-denied");
    expect(result.hasNonPiiFinding, `${name} non-pii`).toBe(true);
    if (expectedClassify !== undefined) {
      expect(result.rendered, `${name} classify`).toBe(expectedClassify);
    } else {
      expect(result.rendered, `${name} classify`).toContain("[redacted]");
      expect(result.rendered, `${name} classify secret`).not.toContain(
        urlSecret,
      );
    }
  }
}, 30_000);

test("additional variants missing from older lists are masked in full", () => {
  const variants: readonly string[] = [
    "sk" + "_live_" + alpha.repeat(5),
    "sk" + "_test_" + alpha.repeat(5),
    "rk" + "_test_" + alpha.repeat(5),
    "xox" + "d-" + alpha.repeat(4),
    "://who:" + urlSecret + "@example.test/db",
  ];
  for (const token of variants) {
    const input = `seen ${token} done`;
    expect(secretShape(token, false), token).toBeDefined();
    expect(redactReport(input, [], false), token).toBe("seen [redacted] done");
    expect(redactReport(input, [], true), token).toBe("seen [redacted] done");
    const result = classify(input);
    expect(result.label, token).toBe("secret-denied");
    expect(result.rendered, token).not.toContain(urlSecret);
    if (!token.startsWith("://")) {
      expect(result.rendered, token).toBe("seen [redacted] done");
    }
  }
}, 30_000);

test("prefix-like ordinary words below minimum lengths stay unmasked", () => {
  const words = [
    "dp.config.value",
    "hf_hub",
    "SG.short.key",
    "npm_config_prefix",
    "The Asia region failed",
    "Slack xapp client failed",
    "glpat-short",
    "whsec_short",
    "GOCSPX-short",
    "xapp-short",
  ];
  for (const word of words) {
    expect(secretShape(word, false), word).toBeUndefined();
    expect(redactReport(word, [], false), word).toBe(word);
    expect(redactReport(word, [], true), word).toBe(word);
    expect(classify(word).findings, word).toEqual([]);
  }
}, 30_000);
