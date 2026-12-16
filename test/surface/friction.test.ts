import { expect, setDefaultTimeout, test } from "bun:test";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import {
  createFrictionTracker,
  FRICTION_CURSOR_CODE,
} from "../../src/surface/friction.ts";

setDefaultTimeout(30_000);

const ok: ResultEnvelope = {
  ok: true,
  op: "sample.echo",
  status: "OK",
  result: {},
  warnings: [],
};

function failed(code: string): ResultEnvelope {
  return {
    ok: false,
    op: "sample.echo",
    status: "FAIL",
    error: { code, message: `${code} fixture`, retry: "safe" },
    warnings: [],
  };
}

test("revision-conflict-and-lease-held-emit-immediate-friction", () => {
  const tracker = createFrictionTracker();
  for (const code of ["REVISION_CONFLICT", "LEASE_HELD"] as const) {
    expect(
      tracker.observe("sample.echo", { value: "x" }, failed(code)),
    ).toEqual([
      {
        op: "sample.echo",
        code,
        kind: "friction",
        message: `FRICTION sample.echo: ${code}`,
      },
    ]);
  }
});

test("same-input-failure-emits-once-at-third-failure", () => {
  const tracker = createFrictionTracker();
  const input = { value: "secret input", count: 2 };
  expect(
    tracker.observe("sample.echo", input, failed("INPUT_INVALID")),
  ).toEqual([]);
  expect(
    tracker.observe("sample.echo", input, failed("INPUT_INVALID")),
  ).toEqual([]);
  expect(
    tracker.observe(
      "sample.echo",
      { count: 2, value: "secret input" },
      failed("INPUT_INVALID"),
    ),
  ).toEqual([
    {
      op: "sample.echo",
      code: "INPUT_INVALID",
      kind: "friction",
      message: "FRICTION repeated failure sample.echo: INPUT_INVALID",
    },
  ]);
  expect(
    tracker.observe("sample.echo", input, failed("INPUT_INVALID")),
  ).toEqual([]);
  expect(
    tracker.observe("sample.echo", { value: "other" }, failed("INPUT_INVALID")),
  ).toEqual([]);
  expect(
    tracker.observe("sample.echo", { value: "other" }, failed("INPUT_INVALID")),
  ).toEqual([]);
  expect(
    tracker.observe("sample.echo", { value: "other" }, failed("INPUT_INVALID")),
  ).toEqual([]);
});

test("three-cursor-continuations-emit-once-per-op", () => {
  const tracker = createFrictionTracker();
  const input = (cursor: string) => ({ cursor, value: "private id" });
  expect(tracker.observe("sample.echo", input("1"), ok)).toEqual([]);
  expect(tracker.observe("sample.echo", input("2"), ok)).toEqual([]);
  expect(tracker.observe("sample.echo", input("3"), ok)).toEqual([
    {
      op: "sample.echo",
      code: FRICTION_CURSOR_CODE,
      kind: "friction",
      message: `FRICTION cursor continuations sample.echo: ${FRICTION_CURSOR_CODE}`,
    },
  ]);
  expect(tracker.observe("sample.echo", input("4"), ok)).toEqual([]);
  expect(tracker.observe("sample.other", input("1"), ok)).toEqual([]);
});

test("failed-cursor-calls-do-not-count-as-continuations", () => {
  const tracker = createFrictionTracker();
  for (let count = 0; count < 3; count += 1)
    expect(
      tracker.observe(
        "sample.echo",
        { cursor: String(count + 1), value: count },
        failed("INPUT_INVALID"),
      ),
    ).toEqual([]);
});

test("tally-bound-evicts-old-counters-without-throwing", () => {
  const tracker = createFrictionTracker(1);
  const first = { value: "first" };
  const second = { value: "second" };
  expect(
    tracker.observe("sample.echo", first, failed("INPUT_INVALID")),
  ).toEqual([]);
  expect(
    tracker.observe("sample.echo", second, failed("INPUT_INVALID")),
  ).toEqual([]);
  expect(
    tracker.observe("sample.echo", first, failed("INPUT_INVALID")),
  ).toEqual([]);
  expect(
    tracker.observe("sample.echo", second, failed("INPUT_INVALID")),
  ).toEqual([]);
  expect(
    tracker.observe("sample.echo", second, failed("INPUT_INVALID")),
  ).toEqual([]);
  expect(
    tracker.observe("sample.echo", second, failed("INPUT_INVALID")),
  ).toEqual([
    expect.objectContaining({ kind: "friction", code: "INPUT_INVALID" }),
  ]);
});

test("tally-eviction-does-not-emit-twice-for-one-op", () => {
  const tracker = createFrictionTracker(1);
  const input = { value: "same" };
  const first = Array.from({ length: 3 }, () =>
    tracker.observe("sample.echo", input, failed("INPUT_INVALID")),
  );
  const second = Array.from({ length: 3 }, () =>
    tracker.observe("sample.other", input, failed("INPUT_INVALID")),
  );
  expect(first[2]).toEqual([
    expect.objectContaining({ op: "sample.echo", kind: "friction" }),
  ]);
  expect(second[2]).toEqual([
    expect.objectContaining({ op: "sample.other", kind: "friction" }),
  ]);
  for (let count = 0; count < 3; count += 1)
    expect(
      tracker.observe("sample.echo", input, failed("INPUT_INVALID")),
    ).toEqual([]);
});

test("catalog-operations-do-not-double-report-friction", () => {
  const tracker = createFrictionTracker();
  for (let count = 0; count < 3; count += 1)
    expect(
      tracker.observe(
        "catalog.call",
        { value: "x" },
        failed("REVISION_CONFLICT"),
      ),
    ).toEqual([]);
  expect(tracker.observe("catalog.call", { cursor: "1" }, ok)).toEqual([]);
});

test("unknown-commands-and-successful-calls-do-not-count-as-retries", () => {
  const tracker = createFrictionTracker();
  for (let count = 0; count < 3; count += 1) {
    expect(
      tracker.observe("sample.echo", { value: "x" }, failed("UNKNOWN_COMMAND")),
    ).toEqual([]);
    expect(tracker.observe("sample.echo", { value: "x" }, ok)).toEqual([]);
  }
});

test("deep-inputs-keep-their-own-identity-and-too-deep-inputs-are-not-counted", () => {
  const nested = (depth: number, leaf: string) => {
    let value: unknown = leaf;
    for (let level = 0; level < depth; level += 1) value = [value];
    return { value };
  };
  const observe = (depth: number, leaves: readonly string[]) => {
    const tracker = createFrictionTracker();
    return leaves.flatMap((leaf) =>
      tracker.observe(
        "sample.echo",
        nested(depth, leaf),
        failed("INPUT_INVALID"),
      ),
    );
  };
  expect(observe(18, ["a", "b", "c"])).toEqual([]);
  expect(observe(18, ["a", "a", "a"])).toHaveLength(1);
  expect(observe(200, ["a", "a", "a"])).toEqual([]);
});
