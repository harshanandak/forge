import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reportFixture } from "./fixtures.ts";

test("default filing recovers from absent and malformed configuration without editing it", async () => {
  using f = reportFixture();
  for (const config of [undefined, "not: [valid"]) {
    if (config !== undefined) writeFileSync(f.config, config);
    await f.withAssembly(async ({ cli }) => {
      const result = await cli(["report", "create", "Fixture recovery"]);
      expect(result.envelope).toMatchObject({ ok: true, warnings: [] });
    });
    expect(
      existsSync(f.config) ? readFileSync(f.config, "utf8") : undefined,
    ).toBe(config);
    expect(existsSync(join(f.root, ".forge/state.sqlite"))).toBe(false);
  }
}, 30_000);
