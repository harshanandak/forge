import { expect, test } from "bun:test";
import { changedFrames } from "../../src/serve/sync.ts";

const parse = (text: string): Record<string, unknown> =>
  JSON.parse(text) as Record<string, unknown>;

test("changed frames carry head-slot ids alongside issues", () => {
  const frames = changedFrames("e", 9, ["proj-1", "proj-2"], ["proj-3"]);
  expect(frames.map(parse)).toEqual([
    {
      type: "changed",
      epoch: "e",
      head: 9,
      issues: ["proj-1", "proj-2"],
      heads: ["proj-3"],
    },
  ]);
});

test("changed frames omit the heads field when no head slot changed", () => {
  expect(parse(changedFrames("e", 9, ["proj-1"])[0] ?? "")).not.toHaveProperty(
    "heads",
  );
});

test("changed frames send head-slot ids once, in the first frame of a split batch", () => {
  const issues = Array.from({ length: 300 }, (_, index) => `proj-${index + 1}`);
  const frames = changedFrames("e", 9, issues, ["proj-1000"]).map(parse);
  expect(frames.length).toBeGreaterThan(1);
  expect(frames[0]).toHaveProperty("heads", ["proj-1000"]);
  for (const frame of frames.slice(1))
    expect(frame).not.toHaveProperty("heads");
  expect(frames.flatMap((frame) => frame.issues as string[])).toEqual(issues);
});

test("a head-only change still produces one frame carrying the heads", () => {
  const frames = changedFrames("e", 4, [], ["proj-2"]).map(parse);
  expect(frames).toEqual([
    { type: "changed", epoch: "e", head: 4, issues: [], heads: ["proj-2"] },
  ]);
});
