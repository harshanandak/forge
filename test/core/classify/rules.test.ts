import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  CLASSIFICATION_LABELS,
  compileRule,
  compileRules,
  DETECTOR_RULES,
  EGRESS_CEILINGS,
  GITLEAKS_LICENSE_NAME,
  GITLEAKS_NOTICE,
  GITLEAKS_RULES,
  GITLEAKS_SOURCE_URL,
  joinClassifications,
  maxClassification,
  TLP_LABELS,
  translatePattern,
} from "../../../src/core/classify/index.ts";

test("every detector rule compiles after RE2 to JS translation", () => {
  for (const definition of DETECTOR_RULES) {
    expect(() => compileRule(definition), definition.id).not.toThrow();
    expect(() => compileRule(definition, "gd"), definition.id).not.toThrow();
  }
}, 30_000);

test("every gitleaks rule compiles with the case-insensitive flag translated", () => {
  const tokenRule = GITLEAKS_RULES.find((rule) => rule.id === "github-token")!;
  const compiled = compileRule(tokenRule);
  expect(compiled.pattern.flags).toContain("i");
  expect(compiled.pattern.test("GHP_" + "AB3D".repeat(9))).toBe(true);
}, 30_000);

test("translation strips leading flags and rejects scoped flags", () => {
  expect(translatePattern("(?i)abc")).toEqual({ source: "abc", flags: "i" });
  expect(() => translatePattern("(?i:a)b")).toThrow();
  expect(() => translatePattern("(?-i)abc")).toThrow();
  expect(() => translatePattern("(?i-m:a)b")).toThrow();
  expect(() => translatePattern("(?x)abc")).toThrow();
  expect(translatePattern("(?:a)b")).toEqual({
    source: "(?:a)b",
    flags: "",
  });
  expect(translatePattern("[[:alpha:]0-9]+")).toEqual({
    source: "[A-Za-z0-9]+",
    flags: "",
  });
}, 30_000);

test("translation refuses unsupported RE2 forms instead of mistranslating them", () => {
  expect(() => translatePattern("[[:^digit:]]+")).toThrow(/unsupported/i);
  expect(() => translatePattern("[[:ascii:]]+")).toThrow(/unsupported/i);
  expect(() => translatePattern("[[:bogus:]]+")).toThrow(/unsupported/i);
  expect(() => translatePattern("\\P{L}+")).toThrow(/unsupported/i);
  expect(() => translatePattern("\\pL+")).toThrow(/unsupported/i);
  expect(translatePattern("\\p{L}+")).toEqual({
    source: "\\p{L}+",
    flags: "u",
  });
}, 30_000);

test("translation maps the posix space class to the ascii space set", () => {
  expect(translatePattern("[[:space:]]+")).toEqual({
    source: "[\\t\\n\\v\\f\\r ]+",
    flags: "",
  });
}, 30_000);

test("compiling an empty detector rule set is refused", () => {
  expect(DETECTOR_RULES.length).toBeGreaterThan(0);
  expect(() => compileRules([])).toThrow();
}, 30_000);

test("vendored gitleaks subset carries attribution and license name", () => {
  expect(GITLEAKS_RULES.length).toBeGreaterThanOrEqual(10);
  expect(GITLEAKS_NOTICE).toContain("gitleaks");
  expect(GITLEAKS_NOTICE).toContain(GITLEAKS_LICENSE_NAME);
  expect(GITLEAKS_SOURCE_URL).toStartWith("https://");
  for (const rule of GITLEAKS_RULES) expect(rule.origin).toBe("gitleaks");
}, 30_000);

test("label join is the high-water mark and the default is internal", () => {
  expect(joinClassifications("public", "team")).toBe("team");
  expect(joinClassifications("internal", "public")).toBe("internal");
  expect(joinClassifications("team", "secret-denied")).toBe("secret-denied");
  expect(joinClassifications("public", "public")).toBe("public");
  expect(maxClassification([])).toBe("internal");
  expect(maxClassification(["public", "team"])).toBe("team");
}, 30_000);

test("labels mirror TLP 2.0 names and the order is monotonic", () => {
  expect(CLASSIFICATION_LABELS).toEqual([
    "public",
    "team",
    "internal",
    "secret-denied",
  ]);
  expect(TLP_LABELS.public).toBe("TLP:CLEAR");
  expect(TLP_LABELS.team).toBe("TLP:GREEN");
  expect(TLP_LABELS.internal).toBe("TLP:AMBER");
  expect(TLP_LABELS["secret-denied"]).toContain("RED");
}, 30_000);

test("egress ceilings exclude secret-denied", () => {
  expect(EGRESS_CEILINGS).toEqual(["public", "team", "internal"]);
  expect(EGRESS_CEILINGS).not.toContain("secret-denied");
}, 30_000);

test("the classification schema declares the label enum and the egress ceiling", () => {
  const schema = JSON.parse(
    readFileSync(
      new URL("../../../schemas/classification.json", import.meta.url),
      "utf8",
    ),
  ) as {
    $defs: Record<
      string,
      { enum?: string[]; properties?: Record<string, unknown> }
    >;
  };
  expect(schema.$defs.ClassificationLabel?.enum).toEqual([
    "public",
    "team",
    "internal",
    "secret-denied",
  ]);
  expect(schema.$defs.EgressCeiling?.enum).toEqual([
    "public",
    "team",
    "internal",
  ]);
  expect(
    Object.keys(schema.$defs.ProjectClassification?.properties ?? {}),
  ).toContain("egressCeiling");
}, 30_000);

test("patterns avoid unbounded backtracking prefixes", () => {
  const byId = new Map(DETECTOR_RULES.map((rule) => [rule.id, rule.source]));
  expect(byId.get("forge/named-secret")).not.toContain("\\b[\\w-]*");
  expect(byId.get("url-password")).toContain("{0,64}");
  expect(byId.get("pii/EMAIL_ADDRESS")).toContain("{1,64}");
  expect(byId.get("forge/flag-secret")).toContain("{0,64}");
  expect(byId.get("private-key")).toContain("(?!");
  expect(byId.get("private-key")).toContain("|$)");
}, 30_000);

test("email rule finds second address after separators including plus", () => {
  const emailDef = DETECTOR_RULES.find((r) => r.id === "pii/EMAIL_ADDRESS")!;
  const pattern = compileRule(emailDef, "g").pattern;
  for (const input of [
    "a@b.com+x@c.org",
    "from=alice@example.com&to=bob@example.org",
    "mailto:alice@example.com?cc=bob@example.org",
    "https://api.test/alice@example.com/bob@example.org",
  ]) {
    const matches = [...input.matchAll(pattern)].map((m) => m[0]);
    expect(matches.length, input).toBe(2);
  }
  expect([..."a@b.com+x@c.org".matchAll(pattern)].map((m) => m[0])).toEqual([
    "a@b.com",
    "+x@c.org",
  ]);
}, 30_000);

test("email rule stays linear on unbroken text without an at sign", () => {
  const emailDef = DETECTOR_RULES.find((r) => r.id === "pii/EMAIL_ADDRESS")!;
  const pattern = compileRule(emailDef, "g").pattern;
  let warmed = 0;
  for (const _ of "warmup".matchAll(pattern)) warmed += 1;
  expect(warmed).toBe(0);
  const small = "a".repeat(16_000);
  const large = "a".repeat(64_000);
  const t0 = performance.now();
  const smallMatches = [...small.matchAll(pattern)];
  const smallMs = Math.max(performance.now() - t0, 1);
  const t1 = performance.now();
  const largeMatches = [...large.matchAll(pattern)];
  const largeMs = performance.now() - t1;
  expect(smallMatches).toEqual([]);
  expect(largeMatches).toEqual([]);
  expect(largeMs / smallMs).toBeLessThan(8);
}, 30_000);

test("every detector rule stays linear up to 100k chars on adversarial inputs", () => {
  const begin = "-----BE" + "GIN";
  const key = "PRIVATE " + "KEY";
  const samples = (size: number) => [
    "ab-".repeat(Math.floor(size / 3)),
    "--secret" + " ".repeat(size) + '"',
    "--" + "secret".repeat(Math.floor(size / 6)),
    `${begin} ${key}-----\n`.repeat(Math.floor(size / 28)),
  ];
  const half = samples(50_000);
  const full = samples(100_000);
  for (const def of DETECTOR_RULES) {
    const re = compileRule(def, "gd").pattern;
    for (let i = 0; i < half.length; i++) {
      let count = 0;
      for (const _ of "warmup".matchAll(re)) count += 1;
      const t0 = performance.now();
      for (const _ of half[i]!.matchAll(re)) count += 1;
      const halfMs = Math.max(performance.now() - t0, 1);
      const t1 = performance.now();
      for (const _ of full[i]!.matchAll(re)) count += 1;
      const fullMs = performance.now() - t1;
      expect(count).toBeGreaterThanOrEqual(0);
      expect(fullMs, `${def.id} sample ${i}`).toBeLessThan(
        Math.max(halfMs * 6, 150),
      );
    }
  }
}, 30_000);

test("url-password and email rules keep matching across prefixes", () => {
  const byId = new Map(DETECTOR_RULES.map((rule) => [rule.id, rule]));
  const urlRule = compileRule(byId.get("url-password")!).pattern;
  const emailRule = compileRule(byId.get("pii/EMAIL_ADDRESS")!).pattern;
  const oldUrl = /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/;
  const oldEmail =
    /[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.[A-Za-z]{2,}/u;
  const prefixes = [
    "",
    " ",
    "a",
    "Z",
    "1",
    ".",
    "-",
    "+",
    "_",
    '"',
    "'",
    "(",
    "[",
    "{",
    "<",
    "1.",
    "-a",
    "1_",
  ];
  const url = "https://user:pa55word@h.example.org/x";
  const email = "ada@example.test";
  expect(urlRule.test("1." + url)).toBe(true);
  expect(urlRule.test("-" + url)).toBe(true);
  for (const prefix of prefixes) {
    if (oldUrl.test(prefix + url)) {
      expect(urlRule.test(prefix + url), `url ${prefix}`).toBe(true);
    }
    if (oldEmail.test(prefix + email)) {
      expect(emailRule.test(prefix + email), `email ${prefix}`).toBe(true);
    }
  }
}, 30_000);
