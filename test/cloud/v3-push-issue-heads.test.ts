import { expect, test } from "bun:test";
import { changedIds } from "../../cloud/src/v3-push.ts";

test("changedIds maps issue-head slots onto their issue, deduped and in number order", () => {
  expect(
    changedIds(["h10", "r10", "h2", "h0", "hx", "h01", "r3"], "proj"),
  ).toEqual(["proj-2", "proj-3", "proj-10"]);
}, 5_000);
