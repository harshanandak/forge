import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { reportFixture } from "./fixtures.ts";
import { summary } from "./probes.ts";

setDefaultTimeout(30_000);

test("renamed shipped report hides failure details and keeps the invoked name", async () => {
  using f = reportFixture();
  f.configure({
    report: {
      source: { builtin: "forge/report" },
      rename: { report: "feedback" },
    },
  });
  writeFileSync(f.device, "Fixture blocked device");
  await f.withAssembly(async ({ cli }) => {
    const reply = await cli(["feedback", "create", summary]);
    expect(reply.envelope).toMatchObject({
      ok: false,
      op: "feedback.create",
      warnings: [],
      error: { message: "Could not file a device report." },
    });
    expect(reply.stdout).not.toContain(f.device);
  });
});
