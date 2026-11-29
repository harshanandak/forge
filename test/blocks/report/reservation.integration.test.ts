import { expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import {
  admitFeedback,
  feedbackBlock,
  reportFixture,
  stageFeedback,
} from "./fixtures.ts";

test("a renamed block still owns report.create after its directory is deleted", async () => {
  using fixture = reportFixture();
  const folder = stageFeedback(fixture.root);
  await fixture.withAssembly(async ({ assembly, cli, call }) => {
    await admitFeedback(call);
    fixture.configure({ feedback: feedbackBlock });
    expect(
      (await cli(["report", "create", "--name", "World"])).envelope,
    ).toMatchObject({
      ok: true,
      op: "report.create",
      result: { message: "Hello, World!" },
    });
    const before = readFileSync(fixture.config);
    rmSync(folder, { recursive: true });
    expect(readFileSync(fixture.config)).toEqual(before);
    expect(assembly.catalog.unavailable()).toMatchObject([
      { name: "feedback", error: { code: "PROVIDER_MISSING" } },
    ]);
    expect(assembly.catalog.diagnose?.("report.create")).toMatchObject({
      code: "PROVIDER_MISSING",
      retry: "reconcile_first",
      reconcileWith: "config.show",
    });
  });
}, 30_000);
