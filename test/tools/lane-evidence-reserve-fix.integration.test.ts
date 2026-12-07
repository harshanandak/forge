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
      Object.entries({ setupMs, consumerMs, readbackMs }).map(([phase, ms]) => [
        phase,
        Math.round(ms),
      ]),
    ),
  );
});

const uncertainFix = "EVIDENCE_UNCERTAIN";
test("reserve-fix withholds fix-reserved after a lost reserve and restarts cleanly", async () => {
  const f = setupFix();
  const out = await f.run("lost-reserve");
  refused(out, "reserve", uncertainFix, "reconcile-pending");
  expect(out.data("injected")).toEqual(["lost-reserve"]);
  expect(writes(out)).toHaveLength(1);
  expectFixIntentOnly(out);
  expect(out.data("committed").at(-1)).toBe(1);
  expect((await f.show()).evidence).toMatchObject(fixRecord(1));
  const restarted = await f.run();
  refused(restarted, "authority", "INPUT_CONFLICT", "reconcile-pending");
  expect(writes(restarted)).toEqual([]);
  expectFixIntentOnly(restarted);
  expect((await f.show()).evidence).toMatchObject(fixRecord(1));
});
