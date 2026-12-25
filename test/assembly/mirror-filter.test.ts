import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import {
  filterMirrorSource,
  MIRROR_FILTER_VERSION,
} from "../../src/assembly/mirror-filter.ts";
import {
  mirrorDelta,
  type MirrorRecord,
} from "../../src/assembly/mirror-source.ts";
import { secretShapePolicy } from "../../src/blocks/agent-config/secrets.ts";
import { DETECTOR_RULES } from "../../src/core/classify/rules.ts";
import { canonicalJson } from "../../src/core/config/pointer.ts";

const issue = "forge/work/issue:work-1";
const comment = "forge/work/comment:work-1:1";
const link = "forge/work/link:work-1:1";
const note = "forge/memory/note/000000001";
const stamp = "2026-01-01T00:00:00Z";
function fullIssue(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    title: "issue " + id,
    status: "open",
    labels: [],
    dependsOn: [],
    createdAt: stamp,
    ...overrides,
  };
}
function snapshot(entries: [string, Record<string, unknown>][]) {
  const records = new Map<string, MirrorRecord>();
  for (const [key, value] of entries) {
    const at = "2026-01-01T00:00:00Z";
    records.set(
      key,
      typeof value.subject === "string"
        ? { subject: value.subject, expiresAt: at }
        : { value, updatedAt: at },
    );
  }
  return {
    records,
    sourceInventory: new Map(
      entries.map(([key]) => [key, { revision: 1, digest: "source" }]),
    ),
  };
}
const tail = "Q7".repeat(18);
const marker = "ghp_" + tail;
const examples = [
  ...["AKIA", "ASIA"].map((prefix) => prefix + tail.slice(0, 16)),
  ...[
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "ghr_",
    "glpat-",
    "sk-proj-",
    "xoxb-",
    "xapp-",
    "sk_live_",
    "rk_test_",
    "whsec_",
    "AIza",
    "GOCSPX-",
    "npm_",
    "hf_",
    "dp.st.",
    "fct_",
  ].map((prefix) => prefix + tail),
  "github_pat_" + tail.slice(0, 22) + "_" + tail.repeat(2).slice(0, 59),
  "SG." + tail + "." + tail,
  "eyJ" + tail + ".eyJ" + tail + "." + tail,
  "-----BEGIN " +
    "RSA PRIVATE KEY-----\n" +
    tail +
    "\n-----END RSA PRIVATE KEY-----",
  "https://user:" + tail + "@example.org",
  "Bearer " + tail,
  "Basic " + tail,
  "Authorization: " + tail,
  "12345678:" + tail.slice(1),
  "?key=" + tail,
  "SERVICE_KEY=" + tail,
  'access_key="' + tail + '"',
  "client_secret=" + tail,
  "--auth " + tail,
  Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i)).join("") +
    "a7",
  "person@" + "example.org",
  ["212", "555", "0123"].join("-"),
];

test("each detector family holds every publishable text position", () => {
  for (const text of examples) {
    for (const [key, value] of [
      [issue, { title: text }],
      [issue, { body: text }],
      [issue, { labels: [text] }],
      [comment, { body: text }],
      [link, { url: "https://example.org/" + text }],
      [note, { text }],
      ["forge/memory/decision/000000001", { rawTrail: [text] }],
      [note, { nested: [{ [text]: true }] }],
      [issue, { close: { receipt: { detail: text } } }],
    ] as const) {
      const result = filterMirrorSource(
        snapshot([
          [issue, { title: "parent" }],
          [key, value],
        ]),
      );
      expect(result.report.byReason.suspicious).toBeGreaterThan(0);
      expect(result.records.has(key)).toBe(false);
    }
  }
}, 15000);

test("adjacent values, keys and encoded shapes are scanned before publishing", () => {
  for (const value of [
    { title: "gh", body: "p_" + tail },
    { labels: ["Bearer", tail] },
    { labels: ["gh", "p_" + tail] },
    { gh: 1, ["p_" + tail]: 2 },
    { text: "%67hp_" + tail },
  ]) {
    expect(filterMirrorSource(snapshot([[issue, value]])).records.size).toBe(0);
  }
}, 5000);

test("size applies across fields and scanner failures never disclose input", () => {
  const long = "x".repeat(51000);
  const result = filterMirrorSource(
    snapshot([
      [issue, { title: long, body: long }],
      [note, { text: "plain" }],
    ]),
    () => {
      throw new Error(marker);
    },
  );
  expect(result.records.size).toBe(0);
  expect(result.report.byReason).toEqual({
    repeated: 0,
    tooLong: 1,
    suspicious: 1,
    dependent: 0,
    invalid: 0,
  });
  expect(result.report.byFamily.get("note")).toBe(1);
  const held = filterMirrorSource(snapshot([[issue, { title: marker }]]));
  expect(held.report.byFamily.get("issue")).toBe(1);
  expect(held.report.byReason.suspicious).toBe(1);
  expect(
    JSON.stringify(held.report, (_, v: unknown) =>
      v instanceof Map ? [...v] : v,
    ),
  ).not.toContain(marker);
  const source = snapshot([]);
  source.records.set(marker, { value: {}, updatedAt: "invalid" });
  expect(() => filterMirrorSource(source)).toThrow(/^Mirror filtering failed$/);
}, 5000);

test("a newly suspicious closed issue deletes its prior public version and dependents", () => {
  const entries: [string, Record<string, unknown>][] = [
    [comment, { body: "update" }],
    [link, { url: "https://example.org" }],
    ["forge/work/lease/issue:work-1", { subject: "issue:work-1" }],
    [note, { text: "See work-1: private title" }],
    [
      issue,
      fullIssue("work-1", {
        title: "private title",
        status: "closed",
        close: { reason: "done" },
      }),
    ],
    ["forge/work/issue:work-2", fullIssue("work-2", { dependsOn: ["work-1"] })],
  ];
  const before = filterMirrorSource(snapshot(entries));
  expect([...before.records.keys()]).toEqual([
    issue,
    "forge/work/issue:work-2",
  ]);
  const after = filterMirrorSource(
    snapshot([
      ...entries,
      [
        issue,
        fullIssue("work-1", {
          title: "private title",
          body: marker,
          status: "closed",
        }),
      ],
    ]),
  );
  expect(after.report.byReason.dependent).toBe(4);
  expect([...after.records.keys()]).toEqual(["forge/work/issue:work-2"]);
  expect(mirrorDelta(before.inventory, after.inventory)).toEqual({
    upserts: [],
    deletions: [issue],
  });
  expect(before.inventory.get(issue)?.digest).not.toBe("source");
  expect(before.digest).toBe(
    filterMirrorSource(snapshot(entries.toReversed())).digest,
  );
}, 5000);

test("zero false alarms across 3000 technical tracker records", () => {
  const entries: [string, Record<string, unknown>][] = [];
  for (let i = 1; i <= 1000; i++) {
    const id = "work-" + i;
    const commit = i.toString(16).padStart(40, "abcdef");
    const uuid = "ad347cba-4321-4abc-8abc-" + i.toString(16).padStart(12, "0");
    entries.push(
      [
        "forge/work/issue:" + id,
        {
          id,
          title: "Fix parser regression " + i,
          labels: ["bug", "cli"],
          status: "open",
          dependsOn: [],
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
      [
        "forge/work/comment:" + id + ":1",
        {
          id,
          body:
            "Verified " +
            commit +
            " at src/assembly/mirror-source.ts for " +
            uuid,
        },
      ],
      [
        "forge/memory/note/" + String(i).padStart(9, "0"),
        {
          text: "Artifact sha256:" + commit.padEnd(64, "defabc"),
          tags: ["release"],
          links: ["https://example.org/build/" + i],
        },
      ],
    );
  }
  const result = filterMirrorSource(snapshot(entries));
  expect(result.report.byReason).toEqual({
    repeated: 0,
    tooLong: 0,
    suspicious: 0,
    dependent: 0,
    invalid: 0,
  });
  expect(result.records.size).toBe(1000);
}, 30000);

test("only distinctive held text propagates while short matches still undergo scanning", () => {
  const result = filterMirrorSource(
    snapshot([
      [issue, { title: "fix", body: "private plan", labels: [marker] }],
      [note, { text: "fix parser" }],
      ["forge/memory/note/000000002", { text: "see private plan here" }],
      ["forge/memory/note/000000003", { text: "flag" }],
    ]),
    (text) => text === "flag",
  );
  expect([...result.records.keys()]).toEqual([]);
  expect(result.report.byReason).toEqual({
    repeated: 0,
    suspicious: 2,
    dependent: 1,
    tooLong: 0,
    invalid: 0,
  });
  expect(
    JSON.stringify(result.report, (_, v: unknown) =>
      v instanceof Map ? [...v] : v,
    ),
  ).not.toContain("private plan");
}, 5000);

test("short values propagate before their source without matching inside words", () => {
  const word = ["ca", "r7"].join("");
  const entries: [string, Record<string, unknown>][] = [
    [issue, fullIssue("work-1", { title: word })],
    [comment, { body: "update" }],
    [link, { url: "https://example.org" }],
    ["forge/work/lease/issue:work-1", { subject: "issue:work-1" }],
    [note, { text: "the " + word + " here" }],
    ["forge/memory/note/000000002", { labels: [word] }],
    ["forge/memory/note/000000003", { url: "https://example.org/" + word }],
    ["forge/memory/note/000000004", { [word]: true }],
    ["forge/memory/note/000000005", { text: "ca\u200br7" }],
    [
      "forge/memory/note/000000006",
      { text: "car7ography and password advice" },
    ],
  ];
  const before = filterMirrorSource(snapshot(entries));
  expect([...before.records.keys()]).toEqual([issue]);
  const after = filterMirrorSource(
    snapshot([
      ...entries,
      ["forge/work/issue:work-2", { body: "password=" + word }],
    ]),
  );
  expect(after.report.byReason.repeated).toBe(6);
  expect(after.records.size).toBe(0);
  expect(mirrorDelta(before.inventory, after.inventory).deletions).toEqual([
    issue,
  ]);
  expect(
    JSON.stringify(after.report, (_, v: unknown) =>
      v instanceof Map ? [...v] : v,
    ),
  ).not.toContain(word);
  const broken = snapshot(entries);
  broken.records.set(word, { value: {}, updatedAt: "invalid" });
  expect(() => filterMirrorSource(broken)).toThrow(/^Mirror filtering failed$/);
}, 5000);

test("a URL password and a second normalized assignment both propagate", () => {
  const first = ["Q", "7"].join("");
  const second = ["pl", "u7"].join("");
  const result = filterMirrorSource(
    snapshot([
      [
        issue,
        { body: "https://user:" + first + "@example.org password=" + second },
      ],
      [note, { text: first }],
      ["forge/memory/note/000000002", { text: "%70" + second.slice(1) }],
    ]),
  );
  expect(result.report.byReason.repeated).toBe(2);
  expect(result.inventory.size).toBe(0);
}, 5000);

test("all detectors omit plain words and short digit-free values from whole-word repeats", () => {
  for (const [prefix, detector] of [
    ["password=", "forge/named-secret"],
    ["--auth ", "forge/flag-secret"],
    ["Bearer ", "forge/bearer-token"],
    ["Basic ", "forge/basic-credentials"],
  ] as const) {
    for (const [word, spread, omitted] of [
      ["meadow", false, 1],
      ["meadowflowers", false, 1],
      ["r8ab", true, 0],
      ["red+fern", true, 0],
      ["red+oak", false, 1],
    ] as const) {
      const safeIssue = "forge/work/issue:work-2";
      const longer = "forge/work/issue:work-3";
      const result = filterMirrorSource(
        snapshot([
          [issue, { body: prefix + word }],
          [safeIssue, fullIssue("work-2", { title: "(" + word + ")" })],
          [longer, fullIssue("work-3", { title: word + "land" })],
        ]),
      );
      expect(result.records.has(issue)).toBe(false);
      expect(result.records.has(safeIssue)).toBe(!spread);
      expect(result.records.has(longer)).toBe(true);
      expect(result.report.byDetector.get(detector)).toEqual({
        detected: 1,
        repeated: Number(spread),
        omitted,
      });
    }
  }
}, 5000);

test("escaped json quotes inside logs are normalized and held", () => {
  for (const field of [
    String.raw`log {\"password\":\"myPass99\"}`,
    String.raw`log {\"api_key\":\"myKey99\"}`,
    String.raw`log {\"authorization\":\"Token myTok99\"}`,
  ]) {
    const result = filterMirrorSource(snapshot([[issue, { body: field }]]));
    expect(result.records.has(issue)).toBe(false);
    expect(result.report.byReason.suspicious).toBe(1);
  }
}, 5000);

test("labelled values spread after trimming punctuation, separators and auth schemes", () => {
  for (const [source, repeat, safe] of [
    ["Run `password=s3cr3t99` now", "s3cr3t99", "Run"],
    ["(token=ab12cd34) then", "ab12cd34", "then"],
    ["password=s3cr3t99,user=admin", "s3cr3t99", "admin"],
    [
      "https://example.org/cb?client_secret=tok1234567&mode=fast",
      "tok1234567",
      "fast",
    ],
    ["Authorization: Token myTok3n999 (staging)", "myTok3n999", "staging"],
  ] as const) {
    const other = "forge/work/issue:work-2";
    const result = filterMirrorSource(
      snapshot([
        [issue, { body: source }],
        [note, { text: repeat }],
        [other, fullIssue("work-2", { title: safe })],
      ]),
    );
    expect(result.records.has(issue)).toBe(false);
    expect(result.records.has(note)).toBe(false);
    expect(result.records.has(other)).toBe(true);
  }
}, 5000);

test("percent-encoded captured values spread in normalized form", () => {
  for (const [source, repeat] of [
    ["postgres://user:p%40ss1234@db.example.org/app", "p@ss1234"],
    ["password=a%2Fb12345", "a/b12345"],
  ] as const) {
    const result = filterMirrorSource(
      snapshot([
        [issue, { body: source }],
        [note, { text: repeat }],
      ]),
    );
    expect(result.records.has(issue)).toBe(false);
    expect(result.records.has(note)).toBe(false);
  }
}, 5000);

test("tooLong records still collect repeat values across overlapping windows", () => {
  const filler = "x".repeat(100_100);
  const result = filterMirrorSource(
    snapshot([
      [issue, { body: "password=car7 " + filler }],
      [note, { text: "use car7 now" }],
    ]),
  );
  expect(result.records.has(issue)).toBe(false);
  expect(result.records.has(note)).toBe(false);
  expect(result.report.byReason.tooLong).toBe(1);
  expect(result.report.byReason.repeated).toBe(1);
}, 15000);

test("joined neighbouring fields hold their own record without spreading bogus values", () => {
  const bogus = "meadowupdatedAt";
  const safeIssue = "forge/work/issue:work-2";
  const result = filterMirrorSource(
    snapshot([
      [issue, { body: "password=meadow" }],
      [safeIssue, fullIssue("work-2", { title: bogus })],
      ["forge/memory/note/000000002", { title: "gh", body: "p_" + tail }],
    ]),
  );
  expect(result.records.has(issue)).toBe(false);
  expect(result.records.has("forge/memory/note/000000002")).toBe(false);
  expect(result.records.has(safeIssue)).toBe(true);
}, 5000);

test("repeats match case-insensitively when containing a digit or length at least eight", () => {
  const result = filterMirrorSource(
    snapshot([
      [issue, { body: "api_key=AbCdEf123456" }],
      [note, { text: "abcdef123456" }],
    ]),
  );
  expect(result.records.has(issue)).toBe(false);
  expect(result.records.has(note)).toBe(false);
  expect(result.report.byReason.repeated).toBe(1);
}, 5000);

test("basic authorization header spreads the decoded password half", () => {
  const encoded = Buffer.from("user:myPass99!", "utf8").toString("base64");
  const result = filterMirrorSource(
    snapshot([
      [issue, { body: "Authorization: Basic " + encoded }],
      [note, { text: "myPass99!" }],
    ]),
  );
  expect(result.records.has(issue)).toBe(false);
  expect(result.records.has(note)).toBe(false);
}, 5000);

test("values found only by secretShape spread to repeats", () => {
  const secret = "zx9k2mQp7wR4";
  const result = filterMirrorSource(
    snapshot([
      [issue, { body: "https://example.org/?key=" + secret }],
      [note, { text: secret }],
    ]),
  );
  expect(result.records.has(issue)).toBe(false);
  expect(result.records.has(note)).toBe(false);
  expect(result.report.byReason.repeated).toBe(1);
}, 5000);

test("values found only after base64 decoding spread to repeats", () => {
  const secret = "zx9k2mQp7wR4";
  const wrapped = Buffer.from("password=" + secret, "utf8").toString("base64");
  const result = filterMirrorSource(
    snapshot([
      [issue, { body: wrapped }],
      [note, { text: secret }],
    ]),
  );
  expect(result.records.has(issue)).toBe(false);
  expect(result.records.has(note)).toBe(false);
  expect(result.report.byReason.repeated).toBe(1);
}, 5000);

test("comments and links whose issue is absent are held", () => {
  const safeIssue = "forge/work/issue:work-2";
  const result = filterMirrorSource(
    snapshot([
      ["forge/work/comment:work-99:1", { body: "orphan comment" }],
      ["forge/work/link:work-99:1", { url: "https://example.org" }],
      [safeIssue, fullIssue("work-2", { title: "unrelated" })],
    ]),
  );
  expect(result.records.has("forge/work/comment:work-99:1")).toBe(false);
  expect(result.records.has("forge/work/link:work-99:1")).toBe(false);
  expect(result.records.has(safeIssue)).toBe(true);
  expect(result.report.byReason.dependent).toBe(2);
}, 5000);

test("a two-step chain of dependent private text is held", () => {
  const stepOne = "alpha private phrase";
  const stepTwo = "beta follow-up phrase";
  const safeIssue = "forge/work/issue:work-2";
  const result = filterMirrorSource(
    snapshot([
      [issue, { title: stepOne, body: marker }],
      [note, { title: stepTwo, body: "mentions " + stepOne }],
      ["forge/memory/note/000000002", { text: "mentions " + stepTwo }],
      [safeIssue, fullIssue("work-2", { title: "unrelated" })],
    ]),
  );
  expect(result.records.has(issue)).toBe(false);
  expect(result.records.has(note)).toBe(false);
  expect(result.records.has("forge/memory/note/000000002")).toBe(false);
  expect(result.records.has(safeIssue)).toBe(true);
  expect(result.report.byReason.dependent).toBe(2);
}, 5000);

test("missing or mismatched inventory is refused", () => {
  const mismatched = snapshot([[issue, { title: "ok" }]]);
  mismatched.sourceInventory.clear();
  expect(() => filterMirrorSource(mismatched)).toThrow(
    /^Mirror filtering failed$/,
  );
  const wrongKey = snapshot([[issue, { title: "ok" }]]);
  wrongKey.sourceInventory.clear();
  wrongKey.sourceInventory.set(note, { revision: 1, digest: "source" });
  expect(() => filterMirrorSource(wrongKey)).toThrow(
    /^Mirror filtering failed$/,
  );
}, 5000);

test("derived repeat values shorter than four characters are not spread", () => {
  const safeIssue = "forge/work/issue:work-2";
  const result = filterMirrorSource(
    snapshot([
      [issue, { body: "token=v2,Zk39xQ81" }],
      [safeIssue, fullIssue("work-2", { title: "we shipped v2 today" })],
    ]),
  );
  expect(result.records.has(issue)).toBe(false);
  expect(result.records.has(safeIssue)).toBe(true);
}, 5000);

test("raw short captured values with a digit still spread", () => {
  const result = filterMirrorSource(
    snapshot([
      [issue, { body: "token=v2" }],
      [note, { text: "v2" }],
    ]),
  );
  expect(result.records.has(issue)).toBe(false);
  expect(result.records.has(note)).toBe(false);
  expect(result.report.byReason.repeated).toBe(1);
}, 5000);

test("escaped single quotes and escaped url slashes are caught in filter views", () => {
  const first = filterMirrorSource(
    snapshot([
      [issue, { body: String.raw`{\'password\':\'myPass99\'}` }],
      [note, { text: "myPass99" }],
    ]),
  );
  expect(first.records.has(issue)).toBe(false);
  expect(first.records.has(note)).toBe(false);
  const second = filterMirrorSource(
    snapshot([
      [
        issue,
        { body: String.raw`postgres:\/\/user:p%2Fss1234@10.0.0.5:5432/app` },
      ],
      [note, { text: "p/ss1234" }],
    ]),
  );
  expect(second.records.has(issue)).toBe(false);
  expect(second.records.has(note)).toBe(false);
}, 5000);

test("run-based repeat extraction covers punctuation, quotes, json escapes and skips safe identifiers", () => {
  const basic = Buffer.from("user:myPass99!", "utf8").toString("base64");
  for (const [source, repeat, safe] of [
    ["password=s3cr3t99: invalid", "s3cr3t99", "invalid"],
    ["**password=s3cr3t99**", "s3cr3t99", "unrelated"],
    ["?client_secret=tok1234567#done", "tok1234567", "done"],
    [String.raw`{"password":"s3cr3t99\nnext"}`, "s3cr3t99", "next"],
    [String.raw`{"password":"s3cr3t99\r\nnext"}`, "s3cr3t99", "next"],
    ["Authorization: myKey998877 (staging)", "myKey998877", "staging"],
    [`Authorization: Basic "${basic}"`, "myPass99!", "Authorization"],
    ["Authorization: Token myTok3n999;realm=prod", "myTok3n999", "prod"],
    [String.raw`{"password":"abc\"def99"}`, 'abc"def99', "unrelated"],
    ["tokens=v1,realToken9988", "realToken9988", "v1"],
    ["postgres://user:p%40ss1234@db.example.org/app", "p@ss1234", "example"],
  ] as const) {
    const other = "forge/work/issue:work-2";
    const result = filterMirrorSource(
      snapshot([
        [issue, { body: source }],
        [note, { text: repeat }],
        [other, fullIssue("work-2", { title: safe })],
      ]),
    );
    expect(result.records.has(issue), source).toBe(false);
    expect(result.records.has(note), source + " -> " + repeat).toBe(false);
    expect(result.records.has(other), source + " safe " + safe).toBe(true);
  }
  const safeIssue = "forge/work/issue:work-2";
  const skipped = filterMirrorSource(
    snapshot([
      [issue, { body: "tokens=work-123,2026-12-25,1234567,realTok9988" }],
      [
        safeIssue,
        fullIssue("work-2", {
          title: "see work-123 on 2026-12-25 build 1234567",
        }),
      ],
    ]),
  );
  expect(skipped.records.has(issue)).toBe(false);
  expect(skipped.records.has(safeIssue)).toBe(true);
}, 5000);

test("window scanning crosses the 100k boundary and reads beyond it", () => {
  const boundaryFiller = "x".repeat(99_990);
  const tailFiller = "y".repeat(20_000);
  const result = filterMirrorSource(
    snapshot([
      [
        issue,
        {
          body:
            boundaryFiller +
            " password=bndTok99 " +
            tailFiller +
            " password=endTok88 ",
        },
      ],
      [note, { text: "bndTok99" }],
      ["forge/memory/note/000000002", { text: "endTok88" }],
    ]),
  );
  expect(result.records.has(issue)).toBe(false);
  expect(result.records.has(note)).toBe(false);
  expect(result.records.has("forge/memory/note/000000002")).toBe(false);
  expect(result.report.byReason.tooLong).toBe(1);
  expect(result.report.byReason.repeated).toBe(2);
}, 15000);

test("standalone basic credential, split key-value, three-part split and encoded repeats are held", () => {
  const encoded = Buffer.from("user:basPass99!", "utf8").toString("base64");
  const basic = filterMirrorSource(
    snapshot([
      [issue, { body: "Basic " + encoded }],
      [note, { text: "basPass99!" }],
    ]),
  );
  expect(basic.records.has(issue)).toBe(false);
  expect(basic.records.has(note)).toBe(false);

  const keyVal = filterMirrorSource(
    snapshot([
      [issue, { password: "kvSec9988" }],
      [note, { text: "kvSec9988" }],
    ]),
  );
  expect(keyVal.records.has(issue)).toBe(false);
  expect(keyVal.records.has(note)).toBe(false);

  const threePart = filterMirrorSource(
    snapshot([[issue, { labels: ["gh", "p_", tail] }]]),
  );
  expect(threePart.records.size).toBe(0);

  const hexSecret = "hx9k2mQp7wR4";
  const hexWrapped = Buffer.from("password=" + hexSecret, "utf8").toString(
    "hex",
  );
  const hexResult = filterMirrorSource(
    snapshot([
      [issue, { body: hexWrapped }],
      [note, { text: hexSecret }],
    ]),
  );
  expect(hexResult.records.has(issue)).toBe(false);
  expect(hexResult.records.has(note)).toBe(false);

  const innerSecret = "nst9k2mQp7wR";
  const inner = Buffer.from("password=" + innerSecret, "utf8").toString(
    "base64",
  );
  const outer = Buffer.from(inner, "utf8").toString("base64");
  const nestedResult = filterMirrorSource(
    snapshot([
      [issue, { body: outer }],
      [note, { text: innerSecret }],
    ]),
  );
  expect(nestedResult.records.has(issue)).toBe(false);
  expect(nestedResult.records.has(note)).toBe(false);
}, 5000);

test("policy digest includes filter version, detector rules and secret shape policy", () => {
  const hash = (value: unknown) =>
    createHash("sha256").update(canonicalJson(value)).digest("hex");
  const expectedPolicy = hash([
    MIRROR_FILTER_VERSION,
    DETECTOR_RULES,
    secretShapePolicy,
  ]);
  const projected = fullIssue("work-1", { title: "ok" });
  const value = { value: projected, updatedAt: stamp };
  const recordDigest = hash([expectedPolicy, value]);
  const expectedDigest = hash([
    expectedPolicy,
    [[issue, { revision: 1, digest: recordDigest }]],
  ]);
  const result = filterMirrorSource(snapshot([[issue, projected]]));
  expect(result.inventory.get(issue)?.digest).toBe(recordDigest);
  expect(result.digest).toBe(expectedDigest);
}, 5000);

test("only the closed allowed issue fields survive at every depth", () => {
  const labels = ["bug", "cli"];
  const dependsOn = ["work-2"];
  const withParent = fullIssue("work-1", {
    title: "clean title",
    labels,
    parent: "work-3",
    dependsOn,
    body: "FORBID_BODY_MARK",
    kind: "task",
    receipt: "FORBID_RECEIPT_MARK",
    withoutReceipt: "FORBID_WITHOUT_RECEIPT_MARK",
    expectedFiles: ["FORBID_EXPECTED_FILE_MARK"],
    actualFiles: ["FORBID_ACTUAL_FILE_MARK"],
    filesAt: "a".repeat(40),
    lease: { holder: { id: "FORBID_LEASE_MARK" } },
    revision: 9,
    mode: "exclusive",
    slots: 2,
    attempts: [{ id: "FORBID_ATTEMPT_MARK" }],
    selection: { reason: "FORBID_SELECTION_MARK" },
    participants: [{ id: "FORBID_PARTICIPANT_MARK" }],
    prefix: "FORBID_PREFIX_MARK",
    closeReason: "FORBID_CLOSE_REASON_MARK",
    updatedAt: "2026-01-02T00:00:00Z",
    invented: "FORBID_INVENTED_MARK",
    extraNested: { deep: "FORBID_DEEP_MARK" },
  });
  const withoutParent = fullIssue("work-2", {
    title: "no parent",
    invented: "FORBID_INVENTED_2",
  });
  const result = filterMirrorSource(
    snapshot([
      [issue, withParent],
      ["forge/work/issue:work-2", withoutParent],
    ]),
  );
  const first = result.records.get(issue);
  expect(first).toBeDefined();
  expect(Object.keys(first!).sort()).toEqual(["updatedAt", "value"]);
  const firstVal = (first as { value: Record<string, unknown> }).value;
  expect(Object.keys(firstVal).sort()).toEqual([
    "createdAt",
    "dependsOn",
    "id",
    "labels",
    "parent",
    "status",
    "title",
  ]);
  expect(firstVal).toEqual({
    id: "work-1",
    title: "clean title",
    status: "open",
    labels: ["bug", "cli"],
    parent: "work-3",
    dependsOn: ["work-2"],
    createdAt: stamp,
  });
  labels.push("mutated");
  dependsOn.push("work-9");
  expect(firstVal.labels).toEqual(["bug", "cli"]);
  expect(firstVal.dependsOn).toEqual(["work-2"]);
  const second = result.records.get("forge/work/issue:work-2");
  expect(second).toBeDefined();
  const secondVal = (second as { value: Record<string, unknown> }).value;
  expect(Object.keys(secondVal).sort()).toEqual([
    "createdAt",
    "dependsOn",
    "id",
    "labels",
    "status",
    "title",
  ]);
}, 5000);

test("comments, notes, decisions, links and leases yield nothing in output", () => {
  const result = filterMirrorSource(
    snapshot([
      [issue, fullIssue("work-1")],
      [comment, { id: "work-1", body: "plain comment" }],
      [link, { id: "work-1", relation: "source", url: "https://example.org" }],
      ["forge/work/lease/issue:work-1", { subject: "issue:work-1" }],
      [note, { text: "plain note" }],
      [
        "forge/memory/decision/000000001",
        { id: "D1", title: "plain decision", text: "yes", status: "adopted" },
      ],
    ]),
  );
  expect([...result.records.keys()]).toEqual([issue]);
  expect([...result.inventory.keys()]).toEqual([issue]);
}, 5000);

test("made-up secrets in title, label or body hold the issue and repeated body secrets hold titles", () => {
  const repeatedSecret = "xk9mP2qR7vL4";
  const result = filterMirrorSource(
    snapshot([
      [issue, fullIssue("work-1", { title: marker })],
      ["forge/work/issue:work-2", fullIssue("work-2", { labels: [marker] })],
      [
        "forge/work/issue:work-3",
        fullIssue("work-3", { body: "password=" + repeatedSecret }),
      ],
      [
        "forge/work/issue:work-4",
        fullIssue("work-4", { title: "check " + repeatedSecret }),
      ],
      [
        "forge/work/issue:work-5",
        fullIssue("work-5", { title: "unrelated issue" }),
      ],
    ]),
  );
  expect([...result.records.keys()]).toEqual(["forge/work/issue:work-5"]);
  const serialized = JSON.stringify([...result.records.entries()]);
  expect(serialized).not.toContain(marker);
  expect(serialized).not.toContain(repeatedSecret);
  expect(result.report.byReason.repeated).toBe(1);
}, 5000);

test("export JSON contains none of the forbidden field markers", () => {
  const markers = [
    "M_BODY_111",
    "M_KIND_222",
    "M_RECEIPT_333",
    "M_WITHOUT_RECEIPT_444",
    "M_EXP_FILE_555",
    "M_ACT_FILE_666",
    "M_CLOSE_REASON_777",
    "M_PREFIX_888",
    "M_LEASE_999",
    "M_ATTEMPT_112",
    "M_SELECTION_113",
    "M_PARTICIPANT_114",
    "M_INVENTED_115",
    "M_COMMENT_116",
    "M_NOTE_117",
    "M_DECISION_118",
    "M_LINK_URL_119",
    "M_UPDATED_BY_120",
  ];
  const result = filterMirrorSource(
    snapshot([
      [
        issue,
        fullIssue("work-1", {
          title: "clean",
          body: "M_BODY_111",
          kind: "M_KIND_222",
          receipt: "M_RECEIPT_333",
          withoutReceipt: "M_WITHOUT_RECEIPT_444",
          expectedFiles: ["M_EXP_FILE_555"],
          actualFiles: ["M_ACT_FILE_666"],
          filesAt: "b".repeat(40),
          closeReason: "M_CLOSE_REASON_777",
          prefix: "M_PREFIX_888",
          lease: { holder: "M_LEASE_999" },
          attempts: [{ label: "M_ATTEMPT_112" }],
          selection: { reason: "M_SELECTION_113" },
          participants: [{ holder: "M_PARTICIPANT_114" }],
          invented: "M_INVENTED_115",
          updatedBy: { id: "M_UPDATED_BY_120" },
        }),
      ],
      [comment, { id: "work-1", body: "M_COMMENT_116" }],
      [note, { text: "M_NOTE_117" }],
      [
        "forge/memory/decision/000000001",
        { id: "D1", title: "M_DECISION_118", text: "M_DECISION_118" },
      ],
      [
        link,
        { id: "work-1", relation: "source", url: "https://M_LINK_URL_119.org" },
      ],
    ]),
  );
  const exported = JSON.stringify({
    records: [...result.records.entries()],
    inventory: [...result.inventory.entries()],
    report: result.report,
  });
  for (const forbidden of markers) expect(exported).not.toContain(forbidden);
}, 5000);

test("allowed fields with wrong type or shape hold the record", () => {
  const cases: Record<string, unknown>[] = [
    fullIssue("work-2"),
    fullIssue("work-1", { title: "" }),
    fullIssue("work-1", { title: "x".repeat(501) }),
    fullIssue("work-1", { title: 42 }),
    fullIssue("work-1", { status: "pending" }),
    fullIssue("work-1", { labels: "bug" }),
    fullIssue("work-1", { labels: [""] }),
    fullIssue("work-1", { labels: ["dup", "dup"] }),
    fullIssue("work-1", { labels: [123] }),
    fullIssue("work-1", { dependsOn: "work-2" }),
    fullIssue("work-1", { dependsOn: ["https://example.org"] }),
    fullIssue("work-1", { dependsOn: ["work-2", "work-2"] }),
    fullIssue("work-1", { parent: "https://example.org" }),
    fullIssue("work-1", { parent: 99 }),
    fullIssue("work-1", { createdAt: "not-a-date" }),
  ];
  for (const bad of cases) {
    const result = filterMirrorSource(snapshot([[issue, bad]]));
    expect(result.records.size).toBe(0);
    expect(result.report.byReason).toEqual({
      repeated: 0,
      tooLong: 0,
      suspicious: 0,
      dependent: 0,
      invalid: 1,
    });
  }
  const badUpdated = snapshot([[issue, fullIssue("work-1")]]);
  badUpdated.records.set(issue, {
    value: fullIssue("work-1"),
    updatedAt: "not-a-date",
  });
  const updatedResult = filterMirrorSource(badUpdated);
  expect(updatedResult.records.size).toBe(0);
  expect(updatedResult.report.byReason).toEqual({
    repeated: 0,
    tooLong: 0,
    suspicious: 0,
    dependent: 0,
    invalid: 1,
  });
}, 5000);

test("a link to a held issue reveals only its id", () => {
  const result = filterMirrorSource(
    snapshot([
      [
        issue,
        fullIssue("work-1", {
          title: "secret parent title text",
          body: marker,
        }),
      ],
      [
        "forge/work/issue:work-2",
        fullIssue("work-2", {
          title: "child task",
          parent: "work-1",
          dependsOn: ["work-1"],
        }),
      ],
    ]),
  );
  expect([...result.records.keys()]).toEqual(["forge/work/issue:work-2"]);
  expect(result.records.get("forge/work/issue:work-2")).toEqual({
    updatedAt: stamp,
    value: {
      id: "work-2",
      title: "child task",
      status: "open",
      labels: [],
      parent: "work-1",
      dependsOn: ["work-1"],
      createdAt: stamp,
    },
  });
  const serialized = JSON.stringify([...result.records.entries()]);
  expect(serialized).not.toContain("secret parent title text");
  expect(serialized).not.toContain(marker);
}, 5000);
