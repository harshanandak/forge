import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  evidenceConsumerFixture,
  pr,
  refused,
  writes,
} from "./lane-evidence-consumer-driver.ts";
import type { Run } from "./lane-evidence-consumer-driver.ts";

setDefaultTimeout(60_000);
const { setup, setupSeeded, cleanTests, cleanTemplates } =
  evidenceConsumerFixture();
afterEach(cleanTests);
afterAll(cleanTemplates);

function setupFix(budgets?: object) {
  return fixFixture(setup(budgets));
}

function fixFixture(f: ReturnType<typeof setup>) {
  const run = (fault = "", step: object = {}) =>
    f.run(fault, "pass", {
      context: f.context,
      step: { kind: "reserve-fix", pr, generation: f.cli.generation, ...step },
    });
  return { ...f, run };
}

function expectFixIntentOnly(out: Run) {
  const operations = ["pr.state", "check.gate", "lane.dispatch", "lane.next"];
  for (const event of [...operations, "github", "launch", "forbidden"])
    expect(out.data(event)).toEqual([]);
}

const fixRecord = (revision: number, reservation = 1) => ({
  revision,
  value: {
    kind: "reserve-fix",
    reservation,
    actions: reservation,
    ciFixRounds: reservation,
    reviewRounds: 0,
    ...(revision % 2
      ? { phase: "reserved" }
      : { phase: "settled", result: "reserved" }),
  },
});

test("reserve-fix settles two explicit rounds and charges each one once", async () => {
  const started = performance.now();
  const f = fixFixture(
    await setupSeeded({ calls: 2, ciFixRounds: 2, reviewRounds: 1 }),
  );
  const setupMs = performance.now() - started;
  const probeStarted = performance.now();
  const probe = await f.run("probe", { argv: ["invalid"] });
  const probeMs = performance.now() - probeStarted;
  expect(probe.data("launch")).toEqual([undefined]);
  for (const event of ["git", "issue.show", "identity", "brief"])
    expect(probe.data(event)).toEqual([]);
  expect(probe.result.status).toBe("refused");
  expect(probe.result.code).toBe("INPUT_INVALID");
  const { issue: id, ...binding } = f.context;
  const { head } = binding;
  const status = "fix-reserved";
  let consumerMs = 0;
  let readbackMs = 0;
  for (const reservation of [1, 2]) {
    const revision = reservation * 2;
    const consumerStarted = performance.now();
    const out = await f.run();
    consumerMs += performance.now() - consumerStarted;
    expect(out.result).toEqual({ status, pr, head, reservation, revision });
    expect(out.exit).toBe(0);
    expect(out.data("identity")).toHaveLength(4);
    expect(out.data("brief")).toHaveLength(1);
    expectFixIntentOnly(out);
    expect(writes(out)).toMatchObject([
      {
        ...binding,
        id,
        pr,
        kind: "reserve-fix",
        generation: f.cli.generation,
        transition: "reserve",
        expectRevision: revision - 2,
      },
      {
        transition: "settle",
        expectRevision: revision - 1,
        result: "reserved",
        reservation,
      },
    ]);
    const readbackStarted = performance.now();
    const lane = await f.read();
    readbackMs += performance.now() - readbackStarted;
    expect(lane.evidence).toMatchObject(fixRecord(revision, reservation));
  }
  console.log(
    "Reserve-fix timing (ms)",
    Object.fromEntries(
      Object.entries({ setupMs, probeMs, consumerMs, readbackMs }).map(
        ([phase, ms]) => [phase, Math.round(ms)],
      ),
    ),
  );
});

test.each([
  ["calls", "ci-observe", "observed"],
  ["reviewRounds", "gate", "PASS"],
  ["ciFixRounds", "reserve-fix", "reserved"],
  ["activeHours", "ci-observe", "observed"],
])(
  "reserve-fix pauses at an exhausted %s budget",
  async (budget, kind, result) => {
    const f = setupFix({ [budget]: budget === "activeHours" ? 0.00001 : 1 });
    f.seed(kind, result);
    const before = f.show().evidence;
    const out = await f.run();
    refused(out, "reserve", "INPUT_CONFLICT", "paused");
    expect(writes(out)).toMatchObject([
      { transition: "reserve", expectRevision: 2 },
    ]);
    expectFixIntentOnly(out);
    expect(f.show().evidence).toEqual(before);
  },
);

test.each(["same", "head", "kind", "generation"])(
  "reserve-fix refuses pending evidence after restart with %s binding",
  async (fault) => {
    const f = setupFix();
    f.seed(
      fault === "kind" ? "ci-observe" : "reserve-fix",
      undefined,
      fault === "head" ? "a".repeat(40) : f.context.head,
    );
    const before = f.show().evidence;
    let { generation } = f.cli;
    if (fault === "generation") {
      f.cli.forge(["issue", "release", f.context.issue]);
      f.cli.forge(["issue", "claim", f.context.issue]);
      generation++;
      expect(f.generation()).toBe(generation);
    }
    const out = await f.run("", { generation });
    refused(out, "authority", "INPUT_CONFLICT", "reconcile-pending");
    expect(writes(out)).toEqual([]);
    expect(out.data("identity")).toEqual([]);
    expectFixIntentOnly(out);
    expect(f.show().evidence).toEqual(before);
  },
);

const uncertainFix = "EVIDENCE_UNCERTAIN";
test.each([
  ["stale-generation", "authority", "LEASE_STALE", 0],
  ["before-pr", "pr-preflight", "PR_IDENTITY_MISMATCH", 0],
  ["pre-effect-head", "pre-effect", "CONTEXT_MISMATCH", 1],
  ["pre-effect-pr", "pre-effect", "PR_IDENTITY_MISMATCH", 1],
  ["pre-effect-release", "pre-effect", "LEASE_NOT_HELD", 1],
  ["pre-effect-stop", "pre-effect", "LANE_STOPPED", 1],
  ["fix-settle-head", "settle", "CONTEXT_MISMATCH", 1],
  ["fix-settle-release", "settle", "LEASE_NOT_HELD", 1],
  ["fix-settle-stop", "settle", "LANE_STOPPED", 1],
  ["post-settle-head", "readback", "CONTEXT_MISMATCH", 2],
  ["post-settle-release", "readback", "LEASE_NOT_HELD", 2],
  ["lost-reserve", "reserve", uncertainFix, 1],
  ["missing-reserve", "pre-effect", uncertainFix, 1],
  ["altered-reserve", "pre-effect", uncertainFix, 1],
  ["lost-settle", "settle", uncertainFix, 2],
  ["missing-settle", "readback", uncertainFix, 2],
  ["altered-settle", "readback", uncertainFix, 2],
] as const)(
  "reserve-fix withholds fix-reserved after %s",
  async (fault, stage, code, revision) => {
    const f = setupFix();
    const stale = fault === "stale-generation";
    const out = await f.run(
      fault,
      stale ? { generation: f.cli.generation + 1 } : {},
    );
    refused(out, stage, code, revision ? "reconcile-pending" : "stop");
    if (stale) expect(out.data("identity")).toEqual([]);
    else if (code === uncertainFix)
      expect(out.data("injected")).toEqual([fault]);
    else expect(out.data("injected")).toEqual([fault.split("-").at(-1)]);
    expect(writes(out)).toHaveLength(revision);
    expectFixIntentOnly(out);
    if (revision) {
      expect(out.data("committed").at(-1)).toBe(revision);
      expect(f.show().evidence).toMatchObject(fixRecord(revision));
    } else expect(f.show().evidence).toBeUndefined();
    if (fault === "lost-reserve") {
      const restarted = await f.run();
      refused(restarted, "authority", "INPUT_CONFLICT", "reconcile-pending");
      expect(writes(restarted)).toEqual([]);
      expectFixIntentOnly(restarted);
      expect(f.show().evidence).toMatchObject(fixRecord(1));
    }
  },
);
