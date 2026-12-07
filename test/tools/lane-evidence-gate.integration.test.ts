import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  evidenceConsumerFixture,
  pr,
  refused,
  writes,
} from "./lane-evidence-consumer-driver.ts";

setDefaultTimeout(60_000);
const { setup, cleanTests, cleanTemplates } = evidenceConsumerFixture();
afterEach(cleanTests);
afterAll(cleanTemplates);

const setupGate = (budgets?: object) => setup(budgets, undefined, true);

test("interrupted gate omits the GitHub configuration directory from diagnostics", async () => {
  const f = setupGate();
  const marker = "private-gh-fixture-dir";
  const out = await f.run("interrupted-gate", "pass", undefined, {
    GH_CONFIG_DIR: join(f.cli.repo, "..", marker),
  });
  refused(out, "gate", "INVOCATION_CANCELLED", "reconcile-pending");
  const native = out.data("interrupted-native");
  expect(native).toMatchObject([{ error: { code: "INVOCATION_CANCELLED" } }]);
  expect(JSON.stringify(native)).toContain('"processes"');
  const evidence = (await f.show()).evidence;
  expect(evidence).toMatchObject({ value: { phase: "reserved" } });
  expect(
    JSON.stringify([native, out.result, out.stderr, evidence]),
  ).not.toContain(marker);
});

test("gate does not pass GitHub environment to an executable also resolved as Git", async () => {
  const f = setupGate();
  await f.receipt();
  const out = await f.run("shared-git-gh", "pass", undefined, {
    GH_CONFIG_DIR: join(f.cli.repo, "..", "gh-auth"),
  });
  expect(out.data("native-gate")).toMatchObject([{ verdict: "PASS" }]);
  expect(out.data("shared-git-path")).toContain(true);
  expect(out.data("clone-refused")).toEqual(["UNAVAILABLE"]);
});

test("gate preserves GitHub authentication from the configuration directory alone", async () => {
  const f = setupGate();
  await f.receipt();
  const config = join(f.cli.repo, "..", "gh-auth");
  mkdirSync(config);
  const out = await f.run("config-dir-auth", "pass", undefined, {
    GH_CONFIG_DIR: config,
  });
  expect(out.data("check.gate")).toHaveLength(1);
  expect(out.result).toMatchObject({
    status: "merge-ready",
    head: f.context.head,
  });
  expect(out.data("identity")).toHaveLength(4);
  expect(out.data("github-config")).toHaveLength(4 + out.data("github").length);
  expect(new Set(out.data("github-config"))).toEqual(new Set([config]));
  expect(out.data("git-config")).toEqual([]);
  expect((await f.show()).evidence).toMatchObject({
    value: { phase: "settled", result: "PASS" },
  });
});

test("gate returns merge-ready only after native PASS and its last allowed settlement", async () => {
  const f = setupGate({ calls: 1, reviewRounds: 1 });
  const receipt = await f.receipt();
  const out = await f.run("actions");
  const { head } = f.context;
  expect(out.result).toEqual({
    status: "merge-ready",
    pr,
    head,
    reservation: 1,
    revision: 2,
  });
  expect(out.exit).toBe(0);
  expect(out.data("native-gate")).toEqual([
    {
      ok: true,
      verdict: "PASS",
      head,
      receipt,
      reviews: [
        {
          kind: "merge-gate",
          reviewer: "review-agent",
          head,
          verdict: "PASS",
          evidence: pr + "#pullrequestreview-1",
        },
      ],
    },
  ]);
  expect(out.data("check.gate")).toEqual([{ input: { pr: 7 } }]);
  expect(out.data("injected")).toEqual(["actions"]);
  expect(out.data("launch")).toEqual([]);
  expect(out.data("forbidden")).toEqual([]);
  expect(out.data("pr.state")).toEqual([]);
  expect(out.data("identity")).toHaveLength(4);
  expect(out.data("github").length).toBeGreaterThan(0);
  for (const binding of out.data("github"))
    expect(binding).toEqual({ host: "github.com", repo: "example/project" });
  expect(writes(out)).toMatchObject([
    { kind: "gate", transition: "reserve", expectRevision: 0 },
    {
      kind: "gate",
      transition: "settle",
      expectRevision: 1,
      reservation: 1,
      result: "PASS",
    },
  ]);
  expect((await f.show()).evidence).toMatchObject({
    revision: 2,
    value: {
      phase: "settled",
      result: "PASS",
      actions: 1,
      reviewRounds: 1,
      ciFixRounds: 0,
    },
  });
});

test.each([
  ["fail", "", "FAIL", "REQUIRED_CHECK_FAILED"],
  ["stale-review", "", "FAIL", "REQUIRED_REVIEW_NOT_COVERED"],
  ["incomplete", "", "INCOMPLETE", "GITHUB_EVIDENCE_INVALID"],
  ["early-incomplete", "", "INCOMPLETE", "GITHUB_EVIDENCE_INVALID"],
  [
    "early-incomplete",
    "gate-result-INVOCATION_TIMEOUT",
    "INCOMPLETE",
    "INVOCATION_TIMEOUT",
  ],
  [
    "early-incomplete",
    "gate-result-INVOCATION_CANCELLED",
    "INCOMPLETE",
    "INVOCATION_CANCELLED",
  ],
  [
    "fail",
    "gate-result-INVOCATION_TIMEOUT",
    "INCOMPLETE",
    "INVOCATION_TIMEOUT",
  ],
  [
    "fail",
    "gate-result-INVOCATION_CANCELLED",
    "INCOMPLETE",
    "INVOCATION_CANCELLED",
  ],
])(
  "gate settles %s evidence with fault %j as %s",
  async (bucket, fault, verdict, reason) => {
    const f = setupGate();
    await f.receipt();
    const out = await f.run(fault, bucket);
    const early = bucket === "early-incomplete";
    expect(out.result).toEqual({
      status: "gate",
      verdict,
      reasons: [reason],
      pr,
      head: f.context.head,
      reservation: 1,
      revision: 2,
    });
    expect(out.exit).toBe(0);
    expect(out.data("native-gate")).toMatchObject([
      { ok: false, verdict: "REFUSED", head: early ? "" : f.context.head },
    ]);
    expect(out.data("injected")).toEqual([
      ...(early ? ["first-native-view"] : []),
      ...(fault ? [reason] : []),
    ]);
    expect(out.data("forbidden")).toEqual([]);
    expect(out.data("launch")).toEqual([]);
    expect(writes(out)).toHaveLength(2);
    expect((await f.show()).evidence).toMatchObject({
      revision: 2,
      value: { phase: "settled", result: verdict, pr, head: f.context.head },
    });
  },
);

test.each([
  ["head", "pass"],
  ["empty", "fail"],
  ["malformed", "pass"],
  ["missing", "pass"],
  ["headless-pass", "pass"],
  ["headless-empty", "early-incomplete"],
  ["headless-mixed", "early-incomplete"],
  ["foreign-refusal", "fail"],
])(
  "gate leaves a reservation pending on %s native result",
  async (fault, bucket) => {
    const f = setupGate();
    await f.receipt();
    const out = await f.run("gate-result-" + fault, bucket);
    const early = bucket === "early-incomplete";
    refused(out, "gate", "GATE_RESULT_INVALID", "reconcile-pending");
    expect(out.result.reservation).toBe(1);
    expect(out.data("injected")).toEqual([
      ...(early ? ["first-native-view"] : []),
      fault,
    ]);
    expect(out.data("native-gate")).toMatchObject([
      {
        verdict: bucket === "pass" ? "PASS" : "REFUSED",
        head: early ? "" : f.context.head,
      },
    ]);
    expect(writes(out)).toHaveLength(1);
    expect((await f.show()).evidence).toMatchObject({
      revision: 1,
      value: { phase: "reserved" },
    });
  },
);

test.each([
  ["post-gate-head", "settle", "CONTEXT_MISMATCH", 1, 1],
  ["post-gate-release", "settle", "LEASE_NOT_HELD", 1, 1],
  ["post-gate-stop", "settle", "LANE_STOPPED", 1, 1],
])(
  "gate withholds merge-ready after %s",
  async (fault, stage, code, operations, revision) => {
    const f = setupGate();
    if (operations) await f.receipt();
    const out = await f.run(fault);
    refused(out, stage, code, "reconcile-pending");
    expect(out.data("injected")).toEqual([fault.split("-").at(-1)]);
    expect(out.data("check.gate")).toHaveLength(operations);
    if (operations)
      expect(out.data("native-gate")).toMatchObject([{ verdict: "PASS" }]);
    expect(writes(out)).toHaveLength(revision);
    expect((await f.show()).evidence).toMatchObject({
      revision,
      value:
        revision === 1
          ? { phase: "reserved" }
          : { phase: "settled", result: "PASS" },
    });
  },
);
