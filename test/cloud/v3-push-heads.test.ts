import { expect, test } from "bun:test";
import {
  changedFrameText,
  changedHeads,
  SYNC_CHANGED_MAX_ISSUES,
} from "../../cloud/src/v3-push.ts";

test("changedHeads keeps only head-slot keys and sorts them by issue number", () => {
  expect(
    changedHeads(["h10", "h2", "r3", "h0", "hx", "issue", "h01"], "proj"),
  ).toEqual(["proj-2", "proj-10"]);
});

test("changedFrameText carries heads and enforces the combined cap", () => {
  const text = changedFrameText("e", 3, ["proj-1"], ["proj-2"]);
  expect(text && JSON.parse(text)).toEqual({
    type: "changed",
    epoch: "e",
    head: 3,
    issues: ["proj-1"],
    heads: ["proj-2"],
  });
  const many = Array.from(
    { length: SYNC_CHANGED_MAX_ISSUES },
    (_, index) => `proj-${index + 1}`,
  );
  expect(changedFrameText("e", 3, many, ["proj-999"])).toBeUndefined();
});
