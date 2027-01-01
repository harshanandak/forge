import { expect, test } from "bun:test";
import { join } from "node:path";
import { homeStartPlan } from "../../../tools/pack-smoke/home-start.ts";

test("only the Windows verify-packed matrix runs remote Home start", () => {
  for (const platform of ["darwin", "linux"] as const)
    expect(
      homeStartPlan(platform, "verify-packed", "repo", "install"),
    ).toBeUndefined();
  for (const job of [undefined, "verify-packed-pr", "verify", "release"])
    expect(homeStartPlan("win32", job, "repo", "install")).toBeUndefined();
}, 1000);

test("Home uses the installed shim and the frozen cloud fixture on each Windows leg", () => {
  const root = "source tree";
  const consumer = "packed consumer";
  expect(homeStartPlan("win32", "verify-packed", root, consumer)).toEqual({
    cloud: join(root, "cloud"),
    generate: ["run", "gen"],
    install: ["install", "--frozen-lockfile"],
    args: [
      join(root, "test/serve/home-start.conformance.ts"),
      join(root, "cloud/node_modules/wrangler/bin/wrangler.js"),
    ],
    bin: join(consumer, "node_modules/.bin/forge.cmd"),
  });
}, 1000);
