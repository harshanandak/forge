import { expect, test } from "bun:test";
import { preToolUse } from "../../../src/assembly/agent-config/orientation.ts";
import { edit, fixture } from "./orientation-fixture.ts";

test("packaged startup orients a live claim and warm stamped p99 excludes launch", () => {
  using f = fixture({ FORGE_SESSION: "one" });
  const { id } = f.call([
    "issue",
    "create",
    "--title",
    "Claimed task",
    "--json",
  ]);
  f.call(["issue", "claim", id, "--json"]);
  const start = performance.now();
  const context = f.start();
  const cold = performance.now() - start;
  expect(context.message).toContain("Claimed task");
  expect(context.message).not.toContain("No active claim");
  const decide = () =>
    preToolUse(f.root, f.device, edit, { FORGE_SESSION: "one" });
  expect(decide()).toMatchObject({ decision: "allow" });
  const times = Array.from({ length: 1000 }, () => {
    const then = performance.now();
    const result = decide();
    const elapsed = performance.now() - then;
    expect(result).toMatchObject({ decision: "allow" });
    return elapsed;
  }).sort((a, b) => a - b);
  console.log({ coldStartupMs: cold, warmDecisionP99Ms: times[989] });
  expect(times[989]!).toBeLessThan(5);
}, 60_000);
