import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { runCli } from "../../../src/surface/cli.ts";
import { failure } from "../../../src/surface/result.ts";
import { candidate, fakeCatalog } from "../../surface/fixtures/catalog.ts";
import { reportFixture } from "./fixtures.ts";

setDefaultTimeout(30_000);

test("capture_never_creates_device_home", async () => {
  using f = reportFixture();
  const answer = failure("INTERNAL", "Device home capture fixture");
  await f.withAssembly(async ({ options }) => {
    const response = await runCli(
      fakeCatalog([candidate()], answer),
      ["sample.echo", "x"],
      options,
    );
    expect(response.exitCode).toBe(1);
  });
  expect(existsSync(f.device)).toBe(false);
});
