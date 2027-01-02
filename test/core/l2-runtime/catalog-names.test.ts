import { ForgeFailure } from "../../../src/contract/failure.ts";
import { expect, test } from "bun:test";
import { CapturedBlock, Catalog } from "../../../src/core/catalog/index.ts";
import { firstPartyManifests } from "../../contract/lib/fixtures.ts";

function assemble(version: string, former?: string) {
  const work = firstPartyManifests().get("work")!;
  const operations = Object.fromEntries(
    Object.entries(work.operations).map(([name, declaration]) => [
      name,
      former === undefined ||
      (former !== "issue.old" && name !== "issue.create")
        ? declaration
        : { ...declaration, formerly: [former] },
    ]),
  );
  if (former === "sample.token")
    operations["sample.token-list"] = {
      ...operations["issue.claim"]!,
      cli: "sample.token.list",
    };
  const block = new CapturedBlock(
    new Map(
      Object.values(operations).flatMap((d) =>
        [d.input, d.output].map((path) => [path, "{}"] as const),
      ),
    ),
    {
      ...work,
      operations,
      provides: [{ interface: `forge.tracker@${version}`, noun: "issue" }],
    },
  );
  return new Catalog(
    {
      schemaVersion: "forge.config/1",
      blocks: { work: { source: { path: "./work" } } },
    },
    new Map([["work", block]]),
  );
}

test("catalog accepts the documented provider version", () => {
  expect(assemble("1.0.0").list()).toContain("issue.claim");
}, 5000);

test("catalog refuses unsupported provider versions with supported choices", () => {
  for (const version of ["1.0.1", "2.0.0"]) {
    try {
      assemble(version);
      throw new Error("Unsupported version accepted");
    } catch (error) {
      if (!(error instanceof ForgeFailure)) throw error;
      expect(error.error.code).toBe("INTERFACE_INCOMPATIBLE");
      expect(error.error.message).toContain("1.0.0");
      expect(error.error.message).toContain(version);
    }
  }
}, 5000);

test("catalog refuses current and multiply claimed former names", () => {
  for (const former of ["issue.claim", "issue.old"]) {
    expect(() => assemble("1.0.0", former)).toThrow(/collision/i);
  }
}, 5000);

for (const former of ["project.init", "owner.policy", "sample.token"]) {
  test(`catalog refuses former name ${former} overlapping a command path`, () => {
    expect(() => assemble("1.0.0", former)).toThrow(
      former === "sample.token" ? "sample.token.list" : former,
    );
  }, 5000);
}
