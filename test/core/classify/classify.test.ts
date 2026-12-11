import { expect, test } from "bun:test";
import {
  classify,
  MAX_CLASSIFY_INPUT_LENGTH,
  normalizeForClassification,
} from "../../../src/core/classify/index.ts";

const fakeGithubToken: string = "ghp_" + "Ab3d".repeat(9);
const fakeForgeToken: string = "fct_" + "X9kQ".repeat(6);
const fakeAwsKey: string = "AK" + "IA" + "1234567890ABCDEF";
const fakeSecretValue: string = "Zq7" + "Wm2".repeat(4);
const fakeEmail: string = "ada" + "@" + "example" + ".test";
const fakePhone: string = "+1 415-" + "555-" + "0132";
const fakeDenylistTerm: string = "Secret" + "Project";

test("clean text is unchanged and defaults to internal", () => {
  const text = "The build finished and the summary is ready for review.";
  const result = classify(text);
  expect(result.rendered).toBe(text);
  expect(result.label).toBe("internal");
  expect(result.findings).toEqual([]);
}, 30_000);

test("a declared public label survives when nothing is detected", () => {
  const result = classify("Release notes are ready.", {
    declaredLabel: "public",
    sink: "public",
  });
  expect(result.label).toBe("public");
  expect(result.rendered).toBe("Release notes are ready.");
}, 30_000);

test.each([
  ["sha256 hex digest", "0123456789abcdef".repeat(4)],
  ["git SHA", "0123456789abcdef".repeat(2) + "01234567"],
  ["short identifier", "forge-" + "1234"],
  ["version number", "v1.24.0"],
  ["calendar date", "2026-12-11"],
  ["ratio prose", "compare v1/v2 behavior"],
])(
  "no false positive on %s",
  (_name, text) => {
    const result = classify(`value ${text} recorded`);
    expect(result.findings).toEqual([]);
    expect(result.rendered).toBe(`value ${text} recorded`);
  },
  30_000,
);

test("a github token is secret-denied and never rendered", () => {
  const result = classify(`login failed with ${fakeGithubToken} today`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).not.toContain(fakeGithubToken);
  expect(result.rendered).not.toContain("Ab3dAb3d");
  expect(result.rendered).toContain("[redacted]");
  expect(JSON.stringify(result.findings)).not.toContain("Ab3d");
}, 30_000);

test("a forge token is secret-denied and never rendered", () => {
  const result = classify(`sync stopped near ${fakeForgeToken} now`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).not.toContain("X9kQX9kQ");
  expect(JSON.stringify(result.findings)).not.toContain("X9kQ");
}, 30_000);

test("an aws shaped key is redacted", () => {
  const result = classify(`key ${fakeAwsKey} was refused`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).not.toContain("1234567890ABCDEF");
}, 30_000);

test("a named secret assignment redacts only the value span", () => {
  const result = classify(`deploy failed password=${fakeSecretValue} done`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("deploy failed password=[redacted] done");
  expect(JSON.stringify(result.findings)).not.toContain(fakeSecretValue);
}, 30_000);

test("a flag shaped secret value is redacted", () => {
  const result = classify(`run --token ${fakeSecretValue} now`);
  expect(result.rendered).toBe("run --token [redacted] now");
}, 30_000);

test("a bearer value after an authorization label is redacted", () => {
  const result = classify(`Authorization: Bearer ${fakeSecretValue}`);
  expect(result.rendered).not.toContain(fakeSecretValue);
  expect(result.label).toBe("secret-denied");
}, 30_000);

test("an email address is detected as EMAIL_ADDRESS personal data", () => {
  const result = classify(`write to ${fakeEmail} about it`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).not.toContain("example.test");
  expect(result.findings.map((finding) => finding.rule)).toContain(
    "pii/EMAIL_ADDRESS",
  );
}, 30_000);

test("a phone number is detected as PHONE_NUMBER personal data", () => {
  const result = classify(`call ${fakePhone} after lunch`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).not.toContain("555-0132");
  expect(result.findings.map((finding) => finding.rule)).toContain(
    "pii/PHONE_NUMBER",
  );
}, 30_000);

test("a private key block is redacted as one span", () => {
  const block =
    "-----BEGIN PRIVATE KEY-----\n" +
    "QUJD".repeat(8) +
    "\n-----END PRIVATE KEY-----";
  const result = classify(`material ${block} refused`);
  expect(result.rendered).not.toContain("QUJDQUJD");
  expect(result.label).toBe("secret-denied");
}, 30_000);

test("a jwt shaped value is redacted", () => {
  const token =
    "eyJ" +
    "hbGciOiJIUzI1NiJ9" +
    "." +
    "eyJ" +
    "zdWIiOiIxMjM0NTY3ODkwIn0" +
    "." +
    "sig" +
    "NaturePartHere123";
  const result = classify(`header ${token} refused`);
  expect(result.rendered).not.toContain("zdWIiOiIxMjM0NTY3ODkwIn0");
  expect(result.label).toBe("secret-denied");
}, 30_000);

test("a denylist term raises the label to internal and respects the sink ceiling", () => {
  const text = `notes about ${fakeDenylistTerm} ship today`;
  const atPublic = classify(text, {
    declaredLabel: "public",
    sink: "public",
    projectDenylist: [fakeDenylistTerm],
  });
  expect(atPublic.label).toBe("internal");
  expect(atPublic.rendered).not.toContain(fakeDenylistTerm);
  const atInternal = classify(text, {
    sink: "internal",
    projectDenylist: [fakeDenylistTerm],
  });
  expect(atInternal.rendered).toContain(fakeDenylistTerm);
}, 30_000);

test("a denylist term matches across doubled whitespace", () => {
  const result = classify("about Jane  Doe today", {
    sink: "public",
    declaredLabel: "public",
    projectDenylist: ["Jane Doe"],
  });
  expect(result.rendered).not.toContain("Jane");
  expect(result.label).toBe("internal");
}, 30_000);

test("a zero width character inside a token prefix does not hide it", () => {
  const obfuscated = "gh\u200bp_" + "Ab3d".repeat(9);
  const result = classify(`login ${obfuscated} failed`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).not.toContain("Ab3dAb3d");
}, 30_000);

test("a percent escaped token separator does not hide it", () => {
  const escaped = "ghp%5f" + "Ab3d".repeat(9);
  const result = classify(`login ${escaped} failed`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).not.toContain("Ab3dAb3d");
}, 30_000);

test("a base64 wrapped token is detected through the wrapper", () => {
  const wrapped = Buffer.from(fakeForgeToken, "utf8").toString("base64");
  const result = classify(`payload ${wrapped} arrived`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).not.toContain(wrapped);
  expect(result.rendered).not.toContain("X9kQX9kQ");
  expect(result.findings.map((finding) => finding.rule)).toContain(
    "encoded/base64",
  );
}, 30_000);

test("overlapping detections merge into one sorted non-overlapping span", () => {
  const result = classify(`key ${fakeAwsKey} end`, {
    projectDenylist: ["1234567890"],
  });
  expect(result.findings.length).toBeGreaterThan(0);
  for (let index = 1; index < result.findings.length; index += 1) {
    const previous = result.findings[index - 1]!;
    const current = result.findings[index]!;
    expect(current.start).toBeGreaterThanOrEqual(previous.end);
  }
  expect(result.rendered).toBe("key [redacted] end");
}, 30_000);

test("secret-denied spans are removed even for a secret-denied sink", () => {
  const result = classify(`login ${fakeGithubToken} failed`, {
    sink: "secret-denied",
  });
  expect(result.rendered).not.toContain("Ab3dAb3d");
}, 30_000);

test("the label is the high-water mark of declared and detected floors", () => {
  const withEmail = classify(`mail ${fakeEmail}`, { declaredLabel: "public" });
  expect(withEmail.label).toBe("secret-denied");
  const withDenylist = classify(`about ${fakeDenylistTerm}`, {
    declaredLabel: "team",
    projectDenylist: [fakeDenylistTerm],
  });
  expect(withDenylist.label).toBe("internal");
}, 30_000);

test("findings carry offsets into normalized text and no matched value", () => {
  const text = `x ${fakeForgeToken} y`;
  const result = classify(text);
  expect(result.findings.length).toBe(1);
  const finding = result.findings[0]!;
  expect(text.slice(finding.start, finding.end)).toBe(fakeForgeToken);
  expect(Object.keys(finding).sort()).toEqual(["end", "rule", "start"]);
}, 30_000);

test("normalization folds compatibility characters before detection", () => {
  expect(normalizeForClassification("ﬁle")).toBe("file");
  expect(normalizeForClassification("a\u200bb")).toBe("ab");
}, 30_000);

test("input beyond the bound is refused", () => {
  expect(() => classify("x".repeat(MAX_CLASSIFY_INPUT_LENGTH + 1))).toThrow(
    RangeError,
  );
}, 30_000);
