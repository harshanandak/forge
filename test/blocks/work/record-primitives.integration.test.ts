import { expect, test, setDefaultTimeout } from "bun:test";
import { deepStrictEqual as eq, ok, rejects } from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { nodeRunIsolation } from "../../../src/adapters/node-runtime/isolation.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { refuse } from "../../../src/core/trust/index.ts";

setDefaultTimeout(30_000);
const root = resolve(import.meta.dirname, "../../..");
const helper = resolve(root, "tools/bundle-work-primitives.ts");
const loaded = (existsSync(helper) ? require(helper) : {}) as Record<
  string,
  unknown
>;
async function run(
  source: string,
  operation = "lane.record",
  args: unknown = { input: {}, services: {} },
) {
  const opened = await nodeRunIsolation.open();
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  try {
    return await opened.handle.value.run({
      source,
      filename: "captured-work.cjs",
      operation,
      args,
      encode: JSON.stringify,
      fail: refuse,
      timeoutMs: 5000,
      deadline: Date.now() + 5000,
      signal: new AbortController().signal,
      settled: () => undefined,
    });
  } finally {
    await opened.handle.close();
  }
}
const messages = (error: unknown): string[] =>
  error !== null && typeof error === "object"
    ? [
        String(Reflect.get(error, "message")),
        ...messages(Reflect.get(error, "cause")),
      ]
    : [];
const inputInvalid = (error: unknown) =>
  error instanceof ForgeFailure && error.error.code === "INPUT_INVALID";

test("captured work execution needs inlined primitives and no VM loader", async () => {
  const inline = loaded.inlineWorkPrimitives;
  ok(typeof inline === "function", "Missing work primitive bundler");
  const source = new Bun.Transpiler({ loader: "ts" }).transformSync(
    readFileSync(resolve(root, "src/blocks/work/entry.cts"), "utf8"),
  );
  await rejects(run(source), (error) =>
    messages(error).some((text) => text.includes("require is not defined")),
  );
  const bundled = await (
    inline as (entry: string, path: string) => Promise<string>
  )(source, resolve(root, "src/blocks/work/record-primitives.ts"));
  await rejects(run(bundled), inputInvalid);
});

test("the built captured work entry executes without its dependency file", async () => {
  const source = readFileSync(
    resolve(root, "dist/src/blocks/work/entry.cjs"),
    "utf8",
  );
  await rejects(run(source), inputInvalid);
});

test("the built work entry displays a quoted owner budget ask inside the VM", async () => {
  const source = readFileSync(
    resolve(root, "dist/src/blocks/work/entry.cjs"),
    "utf8",
  );
  expect(new Bun.Transpiler({ loader: "js" }).scan(source).imports).toEqual([]);
  const row = { value: { startedAt: "2026-01-01T00:00:00.000Z" } };
  const state = {
    get: (key: string) =>
      key === "issue:work-1" || key === "autopilot-clock:work-1"
        ? row
        : undefined,
    list: (prefix: string) =>
      prefix === "comment:work-1:"
        ? [
            {
              key: "comment:work-1:1",
              value: { call: 1 },
              updatedAt: row.value.startedAt,
            },
          ]
        : [],
    now: () => Date.parse(row.value.startedAt),
    lease: () => undefined,
    acquire: () => undefined,
  };
  const output = await run(source, "lane.next", {
    input: { id: "work-1" },
    services: { state },
    config: { lanes: { autopilot: { budgets: { calls: 1 } } } },
  });
  expect(JSON.parse(String(output))).toMatchObject({
    kind: "pause",
    ask: expect.stringContaining(
      '"work-1" has used its calls budget',
    ) as unknown,
  });
}, 30_000);

const path = resolve(
  import.meta.dirname,
  "../../../src/blocks/work/record-primitives.ts",
);
const primitives = (existsSync(path) ? require(path) : {}) as Record<
  string,
  unknown
>;
const call = (name: string, ...args: unknown[]): unknown => {
  const fn = primitives[name];
  ok(typeof fn === "function", `Missing shared primitive ${name}`);
  return (fn as (...values: unknown[]) => unknown)(...args);
};
test.each([
  ["40-hex commit", "isCommit", "a".repeat(40), true],
  ["64-hex commit", "isCommit", "A".repeat(64), true],
  ["short commit", "isCommit", "a".repeat(39), false],
  ["non-hex commit", "isCommit", "z".repeat(40), false],
  ["empty reason", "validReason", "", false],
  ["whitespace reason", "validReason", " ", false],
  ["normalized reason", "validReason", "chosen", true],
  ["reason boundary", "validReason", "x".repeat(65536), true],
  ["Unicode reason boundary", "validReason", "😀".repeat(65536), true],
  ["oversized reason", "validReason", "x".repeat(65537), false],
  ["empty receipt", "validReceipt", "", false],
  ["receipt boundary", "validReceipt", "x".repeat(200), true],
  ["oversized receipt", "validReceipt", "x".repeat(201), false],
  ["UTF-16 receipt boundary", "validReceipt", "😀".repeat(100), true],
  ["oversized UTF-16 receipt", "validReceipt", "😀".repeat(101), false],
  ["existing whitespace receipt", "validReceipt", " ", true],
  [
    "uppercase evidence",
    "normalizedEvidenceSha",
    "A".repeat(40),
    "a".repeat(40),
  ],
  ["invalid evidence", "normalizedEvidenceSha", "bad", undefined],
  ["bad evidence sha", "evidenceProblem", { sha: "bad" }, "sha"],
  [
    "valid flat metrics",
    "evidenceProblem",
    { sha: "a".repeat(40), metrics: { duration: 1, state: "" } },
    undefined,
  ],
  [
    "null metrics",
    "evidenceProblem",
    { sha: "a".repeat(40), metrics: null },
    "metrics",
  ],
  [
    "nested metrics",
    "evidenceProblem",
    { sha: "a".repeat(40), metrics: { nested: {} } },
    "metrics",
  ],
  [
    "nonfinite metrics",
    "evidenceProblem",
    { sha: "a".repeat(40), metrics: { value: Infinity } },
    "metrics",
  ],
  [
    "too many metrics",
    "evidenceProblem",
    {
      sha: "a".repeat(40),
      metrics: Object.fromEntries(
        Array.from({ length: 33 }, (_, n) => [`m${n}`, n]),
      ),
    },
    "metrics",
  ],
] as const)("shared primitive preserves %s", (_name, fn, value, expected) => {
  eq(call(fn, value), expected);
});

test.each([
  ["ASK", "autopilot-ask:work-1"],
  ["journalKey", "autopilot:work-1"],
  ["clockKey", "autopilot-clock:work-1"],
  ["MERGE_KEY", "autopilot-merge:work-1"],
] as const)("shared key builder %s preserves its spelling", (fn, expected) => {
  eq(call(fn, "work-1"), expected);
});

test("approval construction keeps the selected option and gated request requirements", () => {
  const source = { harness: "test", thread: "owner", message: "1" };
  eq(call("approvalFor", true, "request-1", "#1 1A", source), {
    request: "request-1",
    quote: "#1 1A",
    source,
  });
  eq(call("approvalFor", undefined, "request-1", "#1 1A", source), undefined);
  eq(call("approvalFor", true, undefined, "#1 1A", source), undefined);
});

test.each(["Owner Project", 'quote"and\\slash', "😀", "\ud800", "\udc00"])(
  "bound key builder and parser preserve canonical %s",
  (project) => {
    const value = { origin: "local", identity: "identity", project };
    const key = `bound-lane:${JSON.stringify(Object.values(value))}:work-1`;
    eq(call("boundLaneKey", value, "work-1"), key);
    eq(call("boundLaneKey", value), key.slice(0, -6));
    eq(call("readBoundLaneKey", key), { ...value, id: "work-1" });
  },
);
test.each([
  "bound-lane:[]:work-1",
  'bound-lane:["local","identity",1]:work-1',
  'bound-lane:["local", "identity","project"]:work-1',
  'bound-lane:["local","identity","\\u0041"]:work-1',
  'bound-lane:["local","identity","Owner\\nProject"]:work-1',
  'bound-lane:["local","identity","Owner\\u200bProject"]:work-1',
])(
  "bound key parser refuses noncanonical or forbidden components %s",
  (key) => {
    eq(call("readBoundLaneKey", key), undefined);
  },
);

test("the work entry still loads through ordinary CommonJS require", () => {
  const operations = require("../../../src/blocks/work/entry.cts") as Record<
    string,
    unknown
  >;
  eq(typeof operations["lane.record"], "function");
  eq(typeof operations["issue.claim"], "function");
});
