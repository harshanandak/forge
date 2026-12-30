import { expect, setDefaultTimeout, test } from "bun:test";
import { commandKind } from "../../cloud/src/issue-commands.ts";
import { cloudCommandPolicy } from "../../src/assembly/cloud-state-client.ts";
import { safeCloudCommands } from "../../src/blocks/work/cloud-refusal.ts";
import cloud from "../../src/blocks/cloud/forge.block.json" with { type: "json" };
import memory from "../../src/blocks/memory/forge.block.json" with { type: "json" };
import work from "../../src/blocks/work/forge.block.json" with { type: "json" };

setDefaultTimeout(1000);

test("the client calls an unknown outcome safe exactly for the operations the cloud treats as reads", () => {
  const ops = [work, memory, cloud].flatMap((block) =>
    Object.keys(block.operations),
  );
  const reads = ops.filter(
    (op) => commandKind(JSON.stringify({ op })) === "read",
  );
  expect(reads.length).toBeGreaterThan(0);
  expect(ops.filter((op) => cloudCommandPolicy(op).retry === "safe")).toEqual(
    reads,
  );
});

test("the safe retry table stays exact", () => {
  expect([...safeCloudCommands].sort()).toEqual([
    "cloud.block-list",
    "cloud.block-show",
    "cloud.decision-show",
    "cloud.head-show",
    "cloud.memory-list",
    "decision.list",
    "issue.blocked",
    "issue.comments",
    "issue.links",
    "issue.list",
    "issue.orient",
    "issue.preflight",
    "issue.ready",
    "issue.show",
    "issue.stale",
    "lane.control",
    "memory.search",
    "memory.show",
  ]);
});
