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
import { secretShapePolicy } from "../../src/contract/secrets.ts";
import { MAX_CLASSIFY_INPUT_LENGTH } from "../../src/core/classify/classify.ts";
import { DETECTOR_RULES } from "../../src/core/classify/rules.ts";
import { canonicalJson } from "../../src/core/config/pointer.ts";

const issue = "forge/work/issue:work-1";
const stamp = "2026-01-01T00:00:00.000Z";
const marker = "gh" + "p_" + "Ab3d".repeat(9);
const digestOf = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");

function fullIssue(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    title: "clean title",
    status: "open",
    labels: [],
    dependsOn: [],
    createdAt: stamp,
    ...overrides,
  };
}

function snapshot(
  entries: ReadonlyArray<readonly [string, Record<string, unknown>]>,
) {
  const records = new Map<string, MirrorRecord>();
  const sourceInventory = new Map<
    string,
    { revision: number; digest: string }
  >();
  for (const [key, value] of entries) {
    const record: MirrorRecord = { value, updatedAt: stamp };
    records.set(key, record);
    sourceInventory.set(key, { revision: 1, digest: digestOf(record) });
  }
  return { records, sourceInventory };
}

test("only the closed allowed issue fields survive at every depth", () => {
  const labels = ["bug", "cli"];
  const dependsOn = ["work-2"];
  const result = filterMirrorSource(
    snapshot([
      [
        issue,
        fullIssue("work-1", {
          labels,
          dependsOn,
          parent: "work-3",
          body: "private body",
          kind: "task",
          receipt: "r-1",
          closeReason: "done",
          updatedBy: { id: "alice" },
          unlistedNewField: "should drop",
        }),
      ],
      ["forge/work/issue:work-2", fullIssue("work-2")],
    ]),
  );
  const first = result.records.get(issue);
  expect(first).toBeDefined();
  expect(first!.updatedAt).toBe(stamp);
  expect(Object.keys(first!.value).sort()).toEqual([
    "createdAt",
    "dependsOn",
    "id",
    "labels",
    "parent",
    "status",
    "title",
  ]);
  expect(first!.value).toEqual({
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
  expect(first!.value.labels).toEqual(["bug", "cli"]);
  expect(first!.value.dependsOn).toEqual(["work-2"]);
  const second = result.records.get("forge/work/issue:work-2");
  expect(Object.keys(second!.value).sort()).toEqual([
    "createdAt",
    "dependsOn",
    "id",
    "labels",
    "status",
    "title",
  ]);
}, 5000);

test("non-issue keys such as comments, notes, decisions, links and leases are refused", () => {
  for (const key of [
    "forge/work/comment:work-1:1",
    "forge/work/link:work-1:1",
    "forge/work/lease/issue:work-1",
    "forge/memory/note/000000001",
    "forge/memory/decision/000000001",
  ]) {
    expect(() =>
      filterMirrorSource(snapshot([[key, { text: "plain" }]])),
    ).toThrow("Mirror filtering failed");
  }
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
  expect(result.report.byReason.suspicious).toBe(3);
}, 5000);

test("export JSON and report contain none of the forbidden markers or secret values", () => {
  const repeatedSecret = "zQ8wE4rT6yU2";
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
    "M_PARTICIPANT_114",
    "M_INVENTED_115",
    "M_UPDATED_BY_120",
    marker,
    repeatedSecret,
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
          participants: [{ holder: "M_PARTICIPANT_114" }],
          invented: "M_INVENTED_115",
          updatedBy: { id: "M_UPDATED_BY_120" },
        }),
      ],
      [
        "forge/work/issue:work-2",
        fullIssue("work-2", { body: `${marker} password=${repeatedSecret}` }),
      ],
      [
        "forge/work/issue:work-3",
        fullIssue("work-3", { title: `repeat ${repeatedSecret}` }),
      ],
    ]),
  );
  const exported = JSON.stringify({
    records: [...result.records.entries()],
    inventory: [...result.inventory.entries()],
    byFamily: [...result.report.byFamily.entries()],
    byReason: result.report.byReason,
    byDetector: [...result.report.byDetector.entries()],
  });
  for (const forbidden of markers) expect(exported).not.toContain(forbidden);
  expect(result.report.byReason.suspicious).toBe(1);
  expect(result.report.byReason.repeated).toBe(1);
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
      held: 0,
      repeated: 0,
      tooLong: 0,
      suspicious: 0,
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
  expect(updatedResult.report.byReason.invalid).toBe(1);
}, 5000);

test("basic authorization header spreads the decoded password half", () => {
  const password = "s3cr3tPassword42";
  const basic = Buffer.from(`user:${password}`, "utf8").toString("base64");
  const result = filterMirrorSource(
    snapshot([
      [issue, fullIssue("work-1", { body: `Authorization: Basic ${basic}` })],
      ["forge/work/issue:work-2", fullIssue("work-2", { title: password })],
    ]),
  );
  expect(result.records.size).toBe(0);
  expect(result.report.byReason.suspicious).toBe(1);
  expect(result.report.byReason.repeated).toBe(1);
}, 5000);

test("tooLong records still collect repeat values across overlapping windows", () => {
  const secret = "Qw9Er7Ty5Ui3";
  const pad = "word ".repeat(Math.ceil(MAX_CLASSIFY_INPUT_LENGTH / 5));
  const result = filterMirrorSource(
    snapshot([
      [
        issue,
        fullIssue("work-1", {
          body: pad + `password=${secret}` + " tail",
        }),
      ],
      [
        "forge/work/issue:work-2",
        fullIssue("work-2", { title: `saw ${secret}` }),
      ],
    ]),
  );
  expect(result.records.size).toBe(0);
  expect(result.report.byReason.tooLong).toBe(1);
  expect(result.report.byReason.repeated).toBe(1);
}, 15000);

test("missing or mismatched inventory is refused without disclosing input", () => {
  const bad = snapshot([[issue, fullIssue("work-1", { body: marker })]]);
  bad.sourceInventory.clear();
  expect(() => filterMirrorSource(bad)).toThrow("Mirror filtering failed");
}, 5000);

test("policy digest includes filter version, detector rules and secret shape policy", () => {
  const expected = digestOf([
    MIRROR_FILTER_VERSION,
    DETECTOR_RULES,
    secretShapePolicy,
  ]);
  const result = filterMirrorSource(snapshot([[issue, fullIssue("work-1")]]));
  const record = result.records.get(issue)!;
  expect(result.inventory.get(issue)!.digest).toBe(
    digestOf([expected, record]),
  );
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
  const serialized = JSON.stringify([...result.records.entries()]);
  expect(serialized).not.toContain("secret parent title text");
  expect(serialized).not.toContain(marker);
}, 5000);

test("a body secret repeated only in another body leaves the second issue uploadable", () => {
  const secret = "xk9mP2qR7vL4";
  const second = "forge/work/issue:work-2";
  const result = filterMirrorSource(
    snapshot([
      [issue, fullIssue("work-1", { body: "password=" + secret })],
      [second, fullIssue("work-2", { body: "check " + secret })],
    ]),
  );
  expect([...result.records.keys()]).toEqual([second]);
  expect(result.report.byReason.suspicious).toBe(1);
  expect(result.report.byReason.repeated).toBe(0);
}, 5000);

for (const digit of ["7", "123"])
  test(`a ${digit.length}-digit secret holds its source and is omitted from repeat searches`, () => {
    const result = filterMirrorSource(
      snapshot([
        [issue, fullIssue("work-1", { body: "password=" + digit })],
        [
          "forge/work/issue:work-2",
          fullIssue("work-2", { title: "step " + digit }),
        ],
        ["forge/work/issue:work-3", fullIssue("work-3", { labels: [digit] })],
      ]),
    );
    expect(result.records.size).toBe(2);
    expect(result.report.byReason.suspicious).toBe(1);
    expect(
      result.report.byDetector.get("forge/named-secret")?.omitted,
    ).toBeGreaterThan(0);
  }, 5000);

test("a newly held issue is deleted by mirrorDelta and its non-sensitive id stays in parent and dependsOn", () => {
  const child = "forge/work/issue:work-2";
  const source = snapshot([
    [issue, fullIssue("work-1")],
    [child, fullIssue("work-2", { parent: "work-1", dependsOn: ["work-1"] })],
  ]);
  const previous = filterMirrorSource(source);
  const next = filterMirrorSource(source, undefined, new Set(["work-1"]));
  expect(mirrorDelta(previous.inventory, next.inventory)).toEqual({
    deletions: [issue],
    upserts: [],
  });
  expect(next.report.byReason.held).toBe(1);
  expect(next.records.get(child)?.value).toMatchObject({
    parent: "work-1",
    dependsOn: ["work-1"],
  });
}, 5000);

test("explicitly held bodies still supply repeat values for uploaded titles", () => {
  const secret = "xk9mP2qR7vL4";
  const source = snapshot([
    [issue, fullIssue("work-1", { body: "password=" + secret })],
    [
      "forge/work/issue:work-2",
      fullIssue("work-2", { title: "check " + secret }),
    ],
  ]);
  const next = filterMirrorSource(source, undefined, new Set(["work-1"]));
  expect(next.report.byReason.held).toBe(1);
  expect(next.report.byReason.repeated).toBe(1);
  expect(next.records.size).toBe(0);
}, 5000);

for (const [id, reason] of [
  ["work-1\n", "Malformed"],
  ["work-9", "Unknown"],
] as const)
  test(`${reason} hold ids stop filtering`, () => {
    const source = snapshot([[issue, fullIssue("work-1")]]);
    expect(() => filterMirrorSource(source, undefined, new Set([id]))).toThrow(
      reason + " mirror hold issue id",
    );
  }, 5000);

function pair(
  first: Record<string, unknown>,
  second: Record<string, unknown>,
  extra?: (text: string) => boolean,
) {
  return filterMirrorSource(
    snapshot([
      [issue, fullIssue("work-1", first)],
      ["forge/work/issue:work-2", fullIssue("work-2", second)],
    ]),
    extra,
  );
}

test.each([
  ["letters", { body: "password=AbcdEfgh" }, { title: "AbcdEfgh" }],
  ["symbol", { body: "password=Ab!c" }, { title: "Ab!c" }],
  [
    "basic",
    {
      body:
        "Authorization: Basic " + Buffer.from("user:Ab!c").toString("base64"),
    },
    { title: "Ab!c" },
  ],
  ["decoded", { body: "password=Ab%21c" }, { title: "Ab!c" }],
  ["source labels", { labels: ["password=Ab", "Cd7Q"] }, { title: "AbCd7Q" }],
  ["target labels", { body: "password=AbCd7Q" }, { labels: ["AbC", "d7Q"] }],
  ["underscores", { body: "password=AbCd7Q" }, { title: "prod_AbCd7Q_v2" }],
  ["unicode", { body: "password=ςafe7Q" }, { title: "σafe7Q" }],
  ["unicode title", { body: "password=σafe7Q" }, { title: "ςafe7Q" }],
  [
    "normal expansion",
    { body: "…".repeat(35000) + " ｐａｓｓｗｏｒｄ=AbCd7Q" },
    { title: "AbCd7Q" },
  ],
  [
    "long expansion",
    { body: "ﷺ".repeat(100001), note: "password=AbCd7Q" },
    { title: "AbCd7Q" },
  ],
] as const)(
  "repeat from %s is held",
  (_, first, second) => {
    expect(pair(first, second).report.byReason.repeated).toBe(1);
  },
  5000,
);

test("a single plain lowercase ASCII word is counted as omitted", () => {
  const result = pair({ body: "password=secret" }, { title: "secret" });
  expect(result.records.size).toBe(1);
  expect(
    result.report.byDetector.get("forge/named-secret")?.omitted,
  ).toBeGreaterThan(0);
}, 5000);

test("a failed field does not stop collection in later fields", () => {
  expect(
    pair(
      { body: "fault", labels: ["password=Ab", "Cd7Q"] },
      { title: "AbCd7Q" },
      (text) => {
        if (text.includes("fault")) throw new Error();
        return false;
      },
    ).report.byReason.repeated,
  ).toBe(1);
}, 5000);

test("long records capture random tokens", () => {
  const result = pair(
    { body: "word ".repeat(21000) + "Ab2Cd3Ef4Gh5Ij6Kl7Mn8Op9Qr0St1Uv2Wx3Yz4" },
    { title: "clean" },
  );
  expect(result.report.byDetector.get("random-looking value")?.detected).toBe(
    1,
  );
}, 5000);

test("expanded ellipses still allow inspection of the next field", () => {
  let reached = false;
  pair(
    { body: "…".repeat(35000), note: "next field" },
    { title: "clean" },
    (text) => {
      if (text === "next field") reached = true;
      return false;
    },
  );
  expect(reached).toBe(true);
}, 5000);

test.each([
  ["Bearer", "AbCd7Q", "AbCd7Q"],
  ["Basic", Buffer.from("user:Ab!c").toString("base64"), "Ab!c"],
  ["--token", "AbCd7Q", "AbCd7Q"],
] as const)(
  "a %s credential across labels holds a repeated title",
  (prefix, value, title) => {
    expect(
      pair({ labels: [prefix, value] }, { title }).report.byReason.repeated,
    ).toBe(1);
  },
  5000,
);

test("a password with a space holds adjacent labels", () => {
  expect(
    pair({ body: 'password="Ab Cd7Q"' }, { labels: ["Ab", "Cd7Q"] }).report
      .byReason.repeated,
  ).toBe(1);
}, 5000);

test.each(["\u034f", "%CD%8F"])(
  "Basic passwords with %s hold clean copies",
  (separator) => {
    const parts = ["Demo42", "Sample9"];
    const basic = Buffer.from("user:" + parts.join(separator)).toString(
      "base64",
    );
    const result = filterMirrorSource(
      snapshot([
        [issue, fullIssue("work-1", { body: `Authorization: Basic ${basic}` })],
        [
          "forge/work/issue:work-2",
          fullIssue("work-2", { title: parts.join("") }),
        ],
      ]),
    );
    expect(result.records.size).toBe(0);
    expect(result.report.byReason.repeated).toBe(1);
  },
  5000,
);
