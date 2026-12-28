import { expect, spyOn, test } from "bun:test";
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

test("a declared secret-denied label redacts the whole text at a public sink", () => {
  const result = classify("declared secret text", {
    declaredLabel: "secret-denied",
    sink: "public",
  });
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("[redacted]");
}, 30_000);

test("a declared label above the sink ceiling redacts the whole text", () => {
  const result = classify("declared internal text stays home", {
    declaredLabel: "internal",
    sink: "public",
  });
  expect(result.label).toBe("internal");
  expect(result.rendered).toBe("[redacted]");
}, 30_000);

test("a doubly percent escaped aws key is decoded repeatedly before detection", () => {
  const escaped = "%2541" + fakeAwsKey.slice(1);
  const result = classify(`key ${escaped} was refused`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).not.toContain("1234567890ABCDEF");
}, 30_000);

test("base64 with a leading non printable byte still reveals the token inside", () => {
  const payload = Buffer.concat([
    Buffer.from([1]),
    Buffer.from(fakeAwsKey, "utf8"),
  ]).toString("base64");
  const result = classify(`payload ${payload} arrived`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("payload [redacted] arrived");
}, 30_000);

test("base64 with a trailing nul byte still reveals the token inside", () => {
  const payload = Buffer.concat([
    Buffer.from(fakeAwsKey, "utf8"),
    Buffer.from([0]),
  ]).toString("base64");
  const result = classify(`payload ${payload} arrived`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("payload [redacted] arrived");
}, 30_000);

test("a hex encoded aws key is detected through the encoding", () => {
  const encoded = Buffer.from(fakeAwsKey, "utf8").toString("hex");
  const result = classify(`value ${encoded.toUpperCase()} recorded`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("value [redacted] recorded");
  expect(result.findings.map((finding) => finding.rule)).toContain(
    "encoded/hex",
  );
}, 30_000);

test("base64 of a denylisted phrase is detected at a public sink", () => {
  const wrapped = Buffer.from(
    `about ${fakeDenylistTerm} ship`,
    "utf8",
  ).toString("base64");
  const result = classify(`payload ${wrapped} arrived`, {
    declaredLabel: "public",
    sink: "public",
    projectDenylist: [fakeDenylistTerm],
  });
  expect(result.label).toBe("internal");
  expect(result.rendered).toBe("payload [redacted] arrived");
}, 30_000);

test("a doubly base64 wrapped token is detected through both layers", () => {
  const inner = Buffer.from(fakeForgeToken, "utf8").toString("base64");
  const outer = Buffer.from(inner, "utf8").toString("base64");
  const result = classify(`payload ${outer} arrived`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("payload [redacted] arrived");
  expect(result.rendered).not.toContain(inner);
}, 30_000);

test("base64 of a percent escaped token is detected after decoding", () => {
  const escaped = "%41" + fakeAwsKey.slice(1);
  const wrapped = Buffer.from(escaped, "utf8").toString("base64");
  const result = classify(`payload ${wrapped} arrived`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("payload [redacted] arrived");
}, 30_000);

test("base64 wrapped every sixteen characters is detected", () => {
  const wrapped = Buffer.from(fakeForgeToken, "utf8")
    .toString("base64")
    .match(/.{1,16}/g)!
    .join("\n");
  const result = classify(`payload ${wrapped} arrived`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("payload [redacted] arrived");
}, 30_000);

test("base64 wrapped every sixty four characters is detected", () => {
  const longPayload = `data ${fakeGithubToken} ${"x".repeat(60)} end`;
  const wrapped = Buffer.from(longPayload, "utf8")
    .toString("base64")
    .match(/.{1,64}/g)!
    .join("\n");
  const result = classify(`payload ${wrapped} arrived`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("payload [redacted] arrived");
}, 30_000);

test("a json password value is detected despite the closing quote before the colon", () => {
  const result = classify(`{"password":"${fakeSecretValue}"}`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe(`{"password":"[redacted]"}`);
}, 30_000);

test("a quoted flag secret value is detected", () => {
  const result = classify(`run --token '${fakeSecretValue}' now`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("run --token '[redacted]' now");
}, 30_000);

test("a credentials assignment is detected", () => {
  const result = classify(`credentials=${fakeSecretValue}`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("credentials=[redacted]");
}, 30_000);

test("an api_key_value assignment is detected", () => {
  const result = classify(`api_key_value=${fakeSecretValue}`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("api_key_value=[redacted]");
}, 30_000);

test("a telegram bot token in a bot url is secret-denied and redacted", () => {
  const token = "1234" + "5678" + ":" + "Ab3d".repeat(8) + "Ab3";
  const result = classify(
    `check https://api.telegram.org/bot${token}/getMe ok`,
  );
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe(
    "check https://api.telegram.org/bot[redacted]/getMe ok",
  );
  expect(result.rendered).not.toContain("Ab3dAb3d");
}, 30_000);

test("a base64 wrapped email is detected through the wrapper", () => {
  const wrapped = Buffer.from(`mail ${fakeEmail} end`, "utf8").toString(
    "base64",
  );
  const result = classify(`payload ${wrapped} arrived`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("payload [redacted] arrived");
  expect(result.findings.map((finding) => finding.rule)).toContain(
    "encoded/base64",
  );
}, 30_000);

test("a base64 wrapped phone number is detected through the wrapper", () => {
  const wrapped = Buffer.from(`call ${fakePhone} end`, "utf8").toString(
    "base64",
  );
  const result = classify(`payload ${wrapped} arrived`);
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("payload [redacted] arrived");
  expect(result.findings.map((finding) => finding.rule)).toContain(
    "encoded/base64",
  );
}, 30_000);

test("a decoded layer joining a denylist hit and a nested encoded secret is secret-denied", () => {
  const inner = Buffer.from(fakeForgeToken, "utf8").toString("base64");
  const decoded = `about ${fakeDenylistTerm} ${inner}`;
  const outer = Buffer.from(decoded, "utf8").toString("base64");
  const result = classify(`payload ${outer} arrived`, {
    declaredLabel: "public",
    sink: "internal",
    projectDenylist: [fakeDenylistTerm],
  });
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("payload [redacted] arrived");
}, 30_000);

test("a decoded layer joining two nested encoded floors is secret-denied", () => {
  const denylistPayload = Buffer.from(
    `about ${fakeDenylistTerm} ship`,
    "utf8",
  ).toString("base64");
  const secretPayload = Buffer.from(fakeForgeToken, "utf8").toString("base64");
  const decoded = `${denylistPayload} ${secretPayload}`;
  const outer = Buffer.from(decoded, "utf8").toString("base64");
  const result = classify(`payload ${outer} arrived`, {
    declaredLabel: "public",
    sink: "internal",
    projectDenylist: [fakeDenylistTerm],
  });
  expect(result.label).toBe("secret-denied");
  expect(result.rendered).toBe("payload [redacted] arrived");
}, 30_000);

test.each([
  ["base64", Buffer.from(fakeGithubToken + "!!").toString("base64") + "Z"],
  ["hex", Buffer.from(fakeGithubToken).toString("hex") + "a"],
])(
  "a trailing partial byte cannot hide a %s secret",
  (encoding, text) => {
    const result = classify(text);
    expect(result.label).toBe("secret-denied");
    expect(result.rendered).toBe("[redacted]");
    expect(result.findings[0]?.rule).toBe(`encoded/${encoding}`);
  },
  30_000,
);

const keyHeader = "-----BEGIN " + "RSA PRIVATE KEY-----";

test("an unfinished private key is masked through the last byte", () => {
  const result = classify("before\n" + keyHeader + "\n" + "abCD".repeat(12));
  expect(result.rendered).toBe("before\n[redacted]");
  expect(result.label).toBe("secret-denied");
}, 30_000);

test("repeated unfinished headers at the input limit", () => {
  const text = (keyHeader + "\n")
    .repeat(4000)
    .slice(0, MAX_CLASSIFY_INPUT_LENGTH);
  const start = performance.now();
  const result = classify(text);
  console.log("classify repeated headers ms", performance.now() - start);
  expect(result.findings[0]?.rule).toBe("private-key");
}, 30_000);

test("a longer email preserves the presence of an overlapping secret", () => {
  const result = classify(fakeGithubToken + "@example.test");
  expect(result.findings.map(({ rule }) => rule)).toEqual([
    "pii/EMAIL_ADDRESS",
  ]);
  expect(result).toMatchObject({ hasNonPiiFinding: true });
}, 30_000);

test.each([fakeEmail, fakePhone])(
  "contact information alone has no non-PII finding",
  (text) => {
    expect(classify(text)).toMatchObject({ hasNonPiiFinding: false });
  },
  30_000,
);

test.each([
  "The quick brown fox jumps over the lazy dog.",
  "abcdef01".repeat(5),
  "abcdef01".repeat(5) + "a",
  "123e4567-e89b-12d3-a456-426614174000",
  "sha512-" + Buffer.alloc(64, 173).toString("base64"),
])(
  "ordinary prose and identifiers remain clean: %s",
  (text) => {
    expect(classify(text).findings).toEqual([]);
  },
  30_000,
);

test.each(
  ["A", "AB", "ABC", "config/", "x_"].flatMap((prefix) => [
    ["base64", prefix, Buffer.from(fakeGithubToken).toString("base64")],
    ["hex", prefix, Buffer.from(fakeGithubToken).toString("hex")],
  ]),
)(
  "a %s secret is found behind the leading text %s",
  (_encoding, prefix, encoded) => {
    const result = classify(`${prefix}${encoded}`);
    expect(result.label).toBe("secret-denied");
    expect(result.rendered).not.toContain(encoded);
  },
  30_000,
);

test("normalizeForClassification preserves windows paths and regex backslashes", () => {
  expect(normalizeForClassification(String.raw`C:\new\path`)).toBe(
    String.raw`C:\new\path`,
  );
  expect(normalizeForClassification(String.raw`\"a\/b\\c\"`)).toBe(
    String.raw`\"a\/b\\c\"`,
  );
}, 30_000);

test("classify still detects secrets preceded by a prefix longer than 64 characters", () => {
  const prefix = "ab-".repeat(40);
  expect(classify(prefix + "password=" + fakeSecretValue).label).toBe(
    "secret-denied",
  );
  expect(
    classify(prefix + "https://user:" + fakeSecretValue + "@example.test")
      .label,
  ).toBe("secret-denied");
  expect(classify(prefix + fakeEmail).label).toBe("secret-denied");
}, 30_000);

test("classify capture callback reports raw and decoded findings", () => {
  const captured: Array<[string, string]> = [];
  const wrapped = Buffer.from(fakeAwsKey, "utf8").toString("base64");
  classify(`see ${wrapped}`, {}, (rule, value) => {
    captured.push([rule, value]);
  });
  expect(captured).toContainEqual(["aws-access-key-id", fakeAwsKey]);
}, 30_000);

const keyStart = "-----BEGIN " + "PRIVATE KEY-----";
const wideGap = " ".repeat(40);

test.each([
  [
    "unterminated key before a complete key",
    `${keyStart}\npretendOne\n${keyStart}\npretendTwo\n-----END PRIVATE KEY-----`,
    "[redacted]",
  ],
  [
    "80-character email local part",
    "v".repeat(80) + "@example.test",
    "[redacted]",
  ],
  [
    "quoted password ending in a backslash",
    'password="toy\\"',
    'password="[redacted]"',
  ],
  [
    "secret flag with 40 spaces",
    `--secret${wideGap}toyValue`,
    `--secret${wideGap}[redacted]`,
  ],
  [
    "URL password after a long scheme",
    "s".repeat(70) + "://user:toyValue@localhost",
    "[redacted]localhost",
  ],
])(
  "fully hides %s",
  (_, input, expected) => {
    expect(classify(input).rendered).toBe(expected);
  },
  5000,
);

test("three base64 layers expose the underlying finding", () => {
  let text = fakeGithubToken;
  for (let i = 0; i < 3; i++) text = btoa(text);
  const captured: string[] = [];
  expect(classify(text, {}, (_, value) => captured.push(value)).rendered).toBe(
    "[redacted]",
  );
  expect(captured).toContain(fakeGithubToken);
}, 5000);

test("deep percent and backslash escapes never silently pass", () => {
  for (const prefix of [
    "%" + "25".repeat(100),
    "\\" + "x5c".repeat(100) + "x",
  ]) {
    expect(classify(prefix + "67" + fakeGithubToken.slice(1)).label).toBe(
      "secret-denied",
    );
  }
}, 5000);

test("escaped fullwidth letters normalize after Unicode and UTF-8 decoding", () => {
  for (const prefix of ["\\uff47", encodeURIComponent("\uff47")]) {
    expect(classify(prefix + fakeGithubToken.slice(1)).rendered).toBe(
      "[redacted]",
    );
  }
}, 5000);

test("uniform eight-character base64 fragments allow a short tail", () => {
  expect(
    classify(
      btoa(fakeForgeToken)
        .match(/.{1,8}/g)!
        .join(" "),
    ).rendered,
  ).toBe("[redacted]");
}, 5000);

test("directional isolates and variation selectors cannot split tokens", () => {
  for (const mark of [
    "\u2066",
    "\u2067",
    "\u2068",
    "\u2069",
    "\ufe00",
    "\ufe0f",
  ]) {
    expect(classify(fakeGithubToken.replace("_", mark + "_")).rendered).toBe(
      "[redacted]",
    );
  }
}, 5000);

test("ordinary code, hashes, UUIDs, emoji and RTL prose stay clean", () => {
  for (const text of [
    "The build is ready.",
    "const result = items.map(x => x.id);",
    "0123456789abcdef".repeat(4),
    "123e4567-e89b-12d3-a456-426614174000",
    "✈️",
    "\u2067مرحبا بالعالم\u2069",
  ]) {
    expect(classify(text).findings).toEqual([]);
  }
}, 5000);

test("slowly shrinking escapes exhaust a linear character budget", () => {
  const input = "%" + "25".repeat(4000) + "67" + fakeGithubToken.slice(1);
  const normalize = spyOn(String.prototype, "normalize");
  try {
    expect(classify(input)).toMatchObject({
      label: "secret-denied",
      rendered: "[redacted]",
      findings: [{ rule: "encoded/budget", start: 0, end: input.length }],
    });
    const work = normalize.mock.results.reduce(
      (total, result) =>
        total + (result.type === "return" ? result.value.length : 0),
      0,
    );
    expect(work).toBeGreaterThan(input.length);
    expect(work).toBeLessThanOrEqual(65 * input.length);
  } finally {
    normalize.mockRestore();
  }
}, 5000);

test("decoded delimiters cannot erase direct or wrapped URL credentials", () => {
  for (const slash of ["%EF%BC%8F", "\\uff0f"]) {
    const url = [
      "https://user",
      ["made", slash, "up"].join("") + "@localhost",
    ].join(":");
    for (const input of [url, Buffer.from(url).toString("base64")]) {
      const result = classify(input);
      expect(result.label).toBe("secret-denied");
      expect(result.rendered).toBe("[redacted]");
    }
  }
}, 5000);

test("an escaped digit after a phone number cannot hide the number", () => {
  for (const digit of ["\\uff11", "\\u0031", "%31", "%EF%BC%91"]) {
    const result = classify(fakePhone + digit);
    expect(result.findings.map(({ rule }) => rule)).toEqual([
      "pii/PHONE_NUMBER",
    ]);
  }
  expect(classify(`call%20${fakePhone}%20now`).rendered).toContain("now");
}, 5000);

const invisibleRanges: Array<[string, string]> = [];
for (let code = 0, previous = -2; code <= 0x10ffff; code++) {
  const character = String.fromCodePoint(code);
  if (!/[\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(character)) continue;
  if (code !== previous + 1)
    invisibleRanges.push([`U+${code.toString(16)}`, character]);
  previous = code;
}

test.each(invisibleRanges)(
  "%s cannot split a token",
  (_name, mark) => {
    const split = fakeGithubToken.replace("Ab3d", `Ab${mark}3d`);
    const captured: string[] = [];
    const result = classify(`before ${split} after`, {}, (_rule, value) =>
      captured.push(value),
    );
    expect(result.label).toBe("secret-denied");
    expect(result.rendered).toBe("before [redacted] after");
    expect(captured).toContain(fakeGithubToken);
    for (const wrapped of [
      Buffer.from(split).toString("base64"),
      encodeURIComponent(split),
    ])
      expect(classify(wrapped).rendered).toBe("[redacted]");
    expect(classify(split.replace("_", `%5${mark}f`)).rendered).toBe(
      "[redacted]",
    );
  },
  5000,
);

const englandFlag =
  "\u{1f3f4}" +
  String.fromCodePoint(0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f);
const verseMark = "\u06dd\u0661\u0662";

test.each([
  ["Arabic with a verse mark", `\u0633\u0644\u0627\u0645 ${verseMark}`],
  ["Arabic with a letter mark", "\u0633\u0644\u0627\u0645\u061c 12"],
  ["Hebrew", "\u05e9\u05b8\u05c1\u05dc\u05d5\u05b9\u05dd"],
  ["Hindi", "\u0928\u092e\u0938\u094d\u0924\u0947"],
  ["Mongolian with a variation selector", "\u182d\u180b\u1820"],
  ["country and England flags", `\u{1f1ee}\u{1f1f3} ${englandFlag}`],
])(
  "%s is shown unchanged",
  (_name, text) => {
    const result = classify(text);
    expect(result.findings).toEqual([]);
    expect(result.rendered).toBe(text);
  },
  5000,
);

test("joined emoji keep their existing normalized form", () => {
  const result = classify("\u{1f469}\u200d\u{1f4bb} \u2764\ufe0f");
  expect(result.findings).toEqual([]);
  expect(result.rendered).toBe("\u{1f469}\u{1f4bb} \u2764");
}, 5000);

test("a finding beside flags and verse marks redacts only its own span", () => {
  const text = (value: string) => `${englandFlag} ${value} ${verseMark}`;
  const result = classify(text(fakeGithubToken));
  expect(result.rendered).toBe(text("[redacted]"));
  const at = englandFlag.length + 1;
  expect(result.findings.map(({ start, end }) => [start, end])).toEqual([
    [at, at + fakeGithubToken.length],
  ]);
}, 5000);

test("an invisible character beside a token still leaves it a separate word", () => {
  expect(classify(`word\u3164${fakeGithubToken}`).rendered).toBe(
    "word\u1160[redacted]",
  );
}, 5000);

test("an invisible character cannot split a denylist term", () => {
  const split = fakeDenylistTerm.replace("P", "\u034fP");
  for (const [text, term] of [
    [split, fakeDenylistTerm],
    [split, split],
  ] as const)
    expect(
      classify(text, { projectDenylist: [term], sink: "public" }).findings,
    ).toEqual([{ rule: "project-denylist", start: 0, end: split.length }]);
}, 5000);

test("many denylist matches beside an invisible character are all reported", () => {
  const text = `${"ab ".repeat(33_333)}\u034f`;
  const projectDenylist = Array<string>(24).fill("ab");
  const result = classify(text, { projectDenylist, sink: "public" });
  expect(result.findings).toHaveLength(33_333);
}, 5000);
