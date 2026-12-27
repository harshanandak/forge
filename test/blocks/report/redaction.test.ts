import { expect, test } from "bun:test";
import { redactReport } from "../../../src/blocks/report/redact.ts";

test.each([
  ["password=", "Password strength matters"],
  ["passwd:", "The passwd command failed"],
  ["db_secret=", "Keep the secret safe"],
  ["credential was ", "The credential cache failed"],
  ["access-token is ", "Access token refresh failed"],
  ["API_KEY=", "API keys rotate monthly"],
  ["secretKey:", "The secret key length varies"],
  ["private key is ", "The private key format is unsupported"],
  ["--secret-access-key ", "The secret access key id is missing"],
  ["token is ", "The token budget is exhausted"],
  ["xoxc-", "The Slack client disconnected"],
  ["rk_live_", "Stripe restricted access failed"],
])(
  "redacts the %s form and preserves nearby prose",
  (head, prose) => {
    expect([
      redactReport(`Saw ${head}FixtureOpaqueValue during login`, []),
      redactReport(prose, []),
    ]).toEqual(["Saw [redacted] during login", prose]);
  },
  30_000,
);

test("FR-REDACT1 strips absolute, relative, drive, UNC, home and URI paths", () => {
  for (const path of [
    "/private/PosixFixture/output",
    "./RelativeFixture/output",
    "NestedFixture/src/file.txt",
    "_privateFixture/log.txt",
    "_cache/a,/Private Two Words/file",
    String.raw`C:\DriveFixture\output`,
    String.raw`\\UncFixture\share\output`,
    "~/HomeFixture/output",
    "file:///UriFixture/private/output",
  ]) {
    expect(redactReport(`Cannot open ${path}`, [])).toBe(
      "Cannot open [redacted]",
    );
  }
}, 30_000);

test("FR-REDACT2 removes known labels, including checkout directory names with spaces", () => {
  const labels = ["SecretProject", "Secret Repository"];
  expect(
    redactReport(
      "Add a tooltip in SecretProject and Secret Repository",
      labels,
    ),
  ).toBe("Add a tooltip in [redacted] and [redacted]");
  expect(redactReport("Cannot open /workspace/Secret Repository", labels)).toBe(
    "Cannot open [redacted]",
  );
}, 30_000);

test("FR-REDACT3 strips credential shapes, encoded prefixes, assignments and password URLs", () => {
  const line = String.raw`Cannot use embedded-fct_FixtureDevice sk-FixtureProvider ghp_FixtureGitHub token=FixtureGeneric ghp\u005fFixtureEscaped g%68p%5fFixturePercent postgres://who:FixturePassword@example.test/db`;
  const summary = redactReport(line, []);
  expect(summary).toStartWith("Cannot use");
  expect(summary).not.toContain("Fixture");
}, 30_000);

test("FR-REDACT4 replaces structured content and removes controls", () => {
  expect(redactReport('The file is {"private":"PastedFixture"}', [])).toBe(
    "[redacted]",
  );
  expect(redactReport("Show a\u0000 label", [])).toBe("Show a label");
}, 30_000);

test.each([
  "Authorization: Bearer ghs_FixtureInstallation",
  "Authorization: Bearer FixtureOpaque.payload/signature==",
  "Failed to authenticate ghs_FixtureInstallation",
  "Delivery failed for report+FixtureMail@example.test",
])(
  "P1 omits the complete credential or email in %j",
  (message) => {
    const safe = redactReport(message, []);
    expect(safe).toContain("[redacted]");
    expect(safe).not.toMatch(/Fixture|example\.test|payload|signature/);
  },
  30_000,
);

test.each([
  String.raw`Refused password="Alpha\"PrivateTail"`,
  String.raw`Refused secret='Alpha\'PrivateTail'`,
  String.raw`Rejected "Alpha\"PrivateTail"`,
  String.raw`Rejected "Alpha\u0022PrivateTail"`,
])(
  "P2 redacts an escaped quoted value in %j",
  (message) => {
    const safe = redactReport(message, []);
    expect(safe).toContain("[redacted]");
    expect(safe).not.toMatch(/Alpha|PrivateTail/);
  },
  30_000,
);

test.each([
  "/home/alice/Project[Orchid]/config.yml",

  "/tmp/Private Customer Folder/log.txt",
  String.raw`C:\Users\Private [Customer]\log.txt`,
  String.raw`\\Private Host\Private Share\log.txt`,

  "/tmp/Private, Customer (Folder)/log.txt",
])(
  "P3 redacts the complete path span in %j",
  (path) => {
    expect(redactReport(`Cannot open ${path}`, [])).toBe(
      "Cannot open [redacted]",
    );
  },
  30_000,
);

test("P3 preserves the word after an unquoted terminal path token", () => {
  expect(redactReport("Cannot open /Users/Jane Doe", [])).toBe(
    "Cannot open [redacted] Doe",
  );
  expect(redactReport("Cannot open /Users/Jane Doe", ["Jane Doe"])).toBe(
    "Cannot open [redacted]",
  );
}, 30_000);

test("P3 redacts each unrooted path token independently", () => {
  expect(
    redactReport("Cannot open relative[Orchid]/Private Folder/log.txt", []),
  ).toBe("Cannot open [redacted] [redacted]");
}, 30_000);

test.each(['Acme "Private" Repository', 'Acme "Private" sk-FixtureLabel'])(
  "FR-REDACT2 removes an intact known label %j before other substitutions",
  (label) => {
    expect(redactReport(`Add a tooltip in ${label}`, [label])).toBe(
      "Add a tooltip in [redacted]",
    );
  },
  30_000,
);

test.each([
  ["Authorization: Bearer OpaqueFixture", "Bearer"],
  ["Authorization: Bearer OpaqueFixture", "Authorization"],
  ["Rejected Authorization: Bearer OpaqueFixture", "Authorization: Bearer"],
  ["Cannot use token=OpaqueFixture", "token"],
  ["Cannot use password=OpaqueFixture", "password"],
  ['Cannot use password="Alpha\\"OpaqueFixture"', "password"],
  ["Cannot use Bearer OpaqueFixture", "Opaque"],
  ["Failed ghs_AcmePrivateTail", "Acme"],
  ["Delivery failed for alice@acme.test", "Acme"],
  ["Cannot use Bearer Opaque%46ixture", "Bearer"],
])(
  "protects the entire sensitive value when a label overlaps %j",
  (message, label) => {
    expect(redactReport(message, [label])).not.toMatch(
      /Opaque|Fixture|PrivateTail|alice@|\.test/,
    );
  },
  30_000,
);

test.each(["Secret%50roject", "Secret\u200bProject"])(
  "redacts the known label revealed by normalization in %j",
  (encoded) => {
    expect(redactReport(`Add a tooltip in ${encoded}`, ["SecretProject"])).toBe(
      "Add a tooltip in [redacted]",
    );
  },
  30_000,
);

test.each([
  ["Cannot open /tmp/Acme/PrivateTail", "Acme"],
  ["Cannot open Acme /tmp/PrivateTail", "Acme /tmp"],
  ['Cannot open "Acme PrivateTail"', "Acme"],
  [
    'Cannot open Acme "PrivateTail" Repository',
    'Acme "PrivateTail" Repository',
  ],
  ["Delivery failed for alice@acme.test", "alice@acme"],
  [
    "Delivery failed for alice@acme.test repository",
    "alice@acme.test repository",
  ],
])(
  "merges a known label with an overlapping sensitive span in %j",
  (message, label) => {
    expect(redactReport(message, [label])).not.toMatch(
      /Acme|PrivateTail|alice|\.test|Repository/i,
    );
  },
  30_000,
);

test.each([
  'Cannot use password="Private Tail"',
  'Cannot use "password=PrivateTail"',
  'Cannot use Bearer "Private Tail"',
  'Cannot use "Bearer PrivateTail"',
  'Cannot email "private"@example.test',
  'Cannot email "private@example.test"',
  'Cannot open "/tmp/Private Tail"',
  'Cannot open /tmp/"Private Tail"',
  "Cannot open /tmp/private@example.test",
  "Cannot open private@example.test/file",
  "Cannot use token=/tmp/PrivateTail",
  "Cannot open /tmp/token=PrivateTail",
  "Cannot use Bearer private@example.test",
  "Cannot email private@example.test then Bearer PrivateTail",
])(
  "merges independently detected sensitive spans in %j",
  (message) => {
    expect(redactReport(message, [])).not.toMatch(/private|example\.test/i);
  },
  30_000,
);

test.each([
  "o'brien.x!y#z@example.test",
  "prefix!tag#name&other+mail@example.test",
  '"quoted local"@example.test',
  String.raw`"quoted \"local\""@example.test`,
])(
  "masks the entire email local part and domain in %j",
  (email) => {
    expect(redactReport(`Cannot email ${email} today`, [])).toBe(
      "Cannot email [redacted] today",
    );
  },
  30_000,
);

test.each([
  "Authorization: Basic dXNlcjpwYXNz",
  "authorization = Bearer FixtureAccessToken",
  'Proxy-Authorization: Digest username="FixtureUser", response=FixtureDigest',
  "pRoXy-AuThOrIzAtIoN=Token FixtureAccessToken",
  "Authorization: Negotiate FixtureTicket==",
  'Authorization=Custom-Scheme FixtureKey first=FixtureOne, next="FixtureTwo"',
])(
  "masks the complete authorization value in %j",
  (header) => {
    expect(redactReport(`Request failed with ${header}`, [])).toBe(
      "Request failed with [redacted]",
    );
  },
  30_000,
);

test.each(["Basic dXNlcjpwYXNz", "bAsIc Zm9vOmI=", "Bearer FixtureToken"])(
  "masks a bare credential pair in %j",
  (credentials) => {
    expect(redactReport(`Rejected ${credentials} today`, [])).toBe(
      "Rejected [redacted] today",
    );
  },
  30_000,
);

test.each([
  [
    "Input/output validation should explain why the request failed.",
    "[redacted] validation should explain why the request failed.",
  ],
  ["Use and/or to join them.", "Use [redacted] to join them."],
  [
    "Compare v1/v2 behavior after the 3/4 rollout.",
    "Compare [redacted] behavior after the [redacted] rollout.",
  ],
])(
  "preserves prose after unrooted slash tokens in %j",
  (message, expected) => {
    expect(redactReport(message, [])).toBe(expected);
  },
  30_000,
);

test.each([
  "/home/alice/My Project/config.yml",
  String.raw`C:\Users\alice\My Project\x.ts`,
])(
  "redacts rooted paths across spaces and preserves the prose in %j",
  (path) => {
    expect(redactReport(`Cannot open ${path} after the update.`, [])).toBe(
      "Cannot open [redacted] after the update.",
    );
  },
  30_000,
);

test.each([
  ["Cannot open (/home/alice/x.yml) today.", "Cannot open ([redacted]) today."],
  ["Cannot open [/home/alice/x] today.", "Cannot open [[redacted]] today."],
  [
    "Cannot open path=/home/alice/x today.",
    "Cannot open path=[redacted] today.",
  ],
  ["Cannot open at:/home/alice/x today.", "Cannot open at:[redacted] today."],
  ["Cannot open at,/home/alice/x today.", "Cannot open at,[redacted] today."],
  ["Cannot open at;/home/alice/x today.", "Cannot open at;[redacted] today."],
  [
    String.raw`Cannot open "C:\Users\alice\x" today.`,
    "Cannot open [redacted] today.",
  ],
])(
  "masks rooted paths next to punctuation in %j",
  (message, expected) => {
    expect(redactReport(message, [])).toBe(expected);
  },
  30_000,
);

test("forge-1979 redacts secret-named flag values separated by whitespace", () => {
  for (const flag of ["--token", "--api-key", "--password"]) {
    expect(redactReport(`Deploy ${flag} OpaqueFixtureValue now`, [])).toBe(
      "Deploy [redacted] now",
    );
  }
}, 30_000);

test("forge-1979 leaves non-secret flags untouched", () => {
  expect(redactReport("Run --verbose value now", [])).toBe(
    "Run --verbose value now",
  );
}, 30_000);

test.each([
  [
    "Command failed: build>/var/lib/PrivateFixture/output.log",
    "Command failed: build>[redacted]",
  ],
  ["Command failed 2>/tmp/x", "Command failed 2>[redacted]"],
  [String.raw`Log >>C:\Users\Jane\out.txt`, "Log >>[redacted]"],
  ["Read <input/path", "Read <[redacted]"],
])(
  "forge-1979 redacts paths after redirections in %j",
  (message, expected) => {
    expect(redactReport(message, [])).toBe(expected);
  },
  30_000,
);

test("forge-1979 leaves prose comparisons untouched", () => {
  expect(redactReport("a > b", [])).toBe("a > b");
}, 30_000);

test("forge-1979 matches labels across doubled whitespace", () => {
  expect(redactReport("Cannot open Jane  Doe settings", ["Jane Doe"])).toBe(
    "Cannot open [redacted] settings",
  );
}, 30_000);

test("forge-1979 leaves similar non-label prose untouched", () => {
  expect(redactReport("Jane and Doe met", ["Jane Doe"])).toBe(
    "Jane and Doe met",
  );
}, 30_000);

test.each([
  ["Open |/var/lib/PrivateFixture/output.log", "Open |[redacted]"],
  [String.raw`Open |C:\PrivateFixture\out.log`, "Open |[redacted]"],
  [String.raw`Open |\\PrivateFixture\share\out.log`, "Open |[redacted]"],
])(
  "forge-1979 r2 redacts rooted paths after pipes in %j",
  (message, expected) => {
    expect(redactReport(message, [])).toBe(expected);
  },
  30_000,
);

test("forge-1979 r2 leaves short tag flags untouched", () => {
  expect(redactReport("Run build -t web now", [])).toBe("Run build -t web now");
  expect(redactReport("Deploy -t OpaqueFixtureValue now", [])).toBe(
    "Deploy -t OpaqueFixtureValue now",
  );
}, 30_000);

test.each([
  ["Deploy --auth OpaqueFixtureValue now", "Deploy [redacted] now"],
  ["Deploy --pat OpaqueFixtureValue now", "Deploy [redacted] now"],
  ["Deploy --auth=OpaqueFixtureValue now", "Deploy [redacted] now"],
  ["Deploy --pat=OpaqueFixtureValue now", "Deploy [redacted] now"],
])(
  "forge-1979 r2 redacts auth and pat flag values in %j",
  (message, expected) => {
    expect(redactReport(message, [])).toBe(expected);
  },
  30_000,
);

test("forge-1992 redacts secret values across commas and semicolons", () => {
  expect(redactReport("Deploy --password Alpha,PrivateTail now", [])).toBe(
    "Deploy [redacted] now",
  );
  expect(redactReport("password=Alpha,PrivateTail", [])).toBe("[redacted]");
  expect(redactReport("Bearer Alpha;PrivateTail done", [])).toBe(
    "[redacted] done",
  );
  expect(redactReport("--token abc,--verbose value", [])).toBe(
    "[redacted],--verbose value",
  );
}, 30_000);

test("forge-1992 leaves non-secret comma text untouched", () => {
  expect(redactReport("token=abc, and more", [])).toBe("[redacted], and more");
  expect(redactReport("token=abc,, and more", [])).toBe(
    "[redacted],, and more",
  );
  expect(redactReport("--verbose value", [])).toBe("--verbose value");
  expect(redactReport("a,b,c", [])).toBe("a,b,c");
}, 30_000);

test("forge-1992 r2 keeps adjacent secret assignments detected", () => {
  expect(
    redactReport("Failed password=Alpha,password= PrivateTail now", []),
  ).toBe("Failed [redacted],[redacted] now");
  expect(redactReport("Bearer Alpha;Bearer PrivateTail done", [])).toBe(
    "[redacted];[redacted] done",
  );
  expect(redactReport("token=a,,PrivateTail", [])).toBe("[redacted]");
}, 30_000);

test("forge-1994 keeps redacting a secret tail that contains = or :", () => {
  expect(redactReport("password=Alpha,PrivateTail=", [])).toBe("[redacted]");
  expect(redactReport("--password Alpha,PrivateTail=", [])).toBe("[redacted]");
  expect(redactReport("Bearer Alpha;PrivateTail=", [])).toBe("[redacted]");
  expect(redactReport("token=a,user=bob", [])).toBe("[redacted]");
  expect(redactReport("password=Alpha,password= PrivateTail", [])).toBe(
    "[redacted],[redacted]",
  );
  expect(redactReport("Bearer Alpha;Bearer PrivateTail", [])).toBe(
    "[redacted];[redacted]",
  );
  expect(redactReport("token=abc,, and more", [])).toBe(
    "[redacted],, and more",
  );
  expect(redactReport("token=abc,--verbose", [])).toBe("[redacted],--verbose");
  expect(redactReport("password=Alpha,db.password= PrivateTail", [])).toBe(
    "[redacted],db.[redacted]",
  );
  expect(redactReport("--token Alpha,x=--password PrivateTail", [])).toBe(
    "[redacted],x=[redacted]",
  );
  expect(redactReport("Bearer Alpha;prefix=Bearer PrivateTail", [])).toBe(
    "[redacted];prefix=[redacted]",
  );
}, 30_000);

test("forge-1996 keeps redacting a secret tail after a flag-shaped word followed by a delimiter", () => {
  expect(redactReport("token=a,x.-pat,PrivateTail", [])).toBe("[redacted]");
  expect(redactReport("BEARER a;x.--AUTH;PrivateTail", [])).toBe("[redacted]");
  expect(redactReport("--TOKEN a,x.-PAT,PrivateTail", [])).toBe("[redacted]");
  expect(redactReport("token=a,--pat b", [])).toBe("[redacted],[redacted]");
  expect(redactReport("token=a,--pat=b", [])).toBe("[redacted],[redacted]");
  expect(redactReport("token=abc,--verbose", [])).toBe("[redacted],--verbose");
  expect(redactReport("password=Alpha,PrivateTail=", [])).toBe("[redacted]");
  expect(redactReport("token=a,x.-pat=,PrivateTail", [])).toBe("[redacted]");
  expect(redactReport("BEARER a;x.--AUTH:;PrivateTail", [])).toBe("[redacted]");
  expect(redactReport("--TOKEN a,x.-PAT=,PrivateTail", [])).toBe("[redacted]");
  expect(redactReport("token=a,x.password=,Tail", [])).toBe("[redacted]");
  expect(redactReport("token=a,bearer ,Tail", [])).toBe("[redacted] ,Tail");
  expect(redactReport("--pat         ", [])).toBe("--pat");
}, 30_000);

test("forge-1997 keeps masking past a secret flag with no value", () => {
  expect(redactReport("token=a,-pat=,PrivateTail", [])).toBe("[redacted]");
  expect(redactReport("BEARER a;--AUTH:;PrivateTail", [])).toBe("[redacted]");
  expect(redactReport("--TOKEN a,-PAT=,PrivateTail", [])).toBe("[redacted]");
  expect(redactReport("token=a,-pat,PrivateTail", [])).toBe("[redacted]");
  expect(redactReport("token=abc,--verbose", [])).toBe("[redacted],--verbose");
  expect(redactReport("token=a,--pat b", [])).toBe("[redacted],[redacted]");
  expect(redactReport("token=a,--pat=b", [])).toBe("[redacted],[redacted]");
}, 30_000);

test("private detail preserves paths but masks complete network credentials", () => {
  const url = ["postgres://dbuser", "made", "up@db.internal/app"].join(":");
  expect(redactReport("/tmp/example " + url, [], true)).toBe(
    "/tmp/example [redacted]",
  );
}, 30_000);
