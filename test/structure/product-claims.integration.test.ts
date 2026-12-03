import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parseProductRegistry } from "../../tools/product/model.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const registry = parseProductRegistry(
  JSON.parse(readFileSync(join(root, "docs/product.json"), "utf8")) as unknown,
);
const approvedDefinition =
  "Forge is a vendor-agnostic authority layer for coding agents and their owners. It checks claims and leases, approvals, gates and merge receipts across harnesses.";
const approvedPositioning =
  "Forge is a vendor-agnostic authority layer for coding agents and their owners. It checks claims and leases, approvals, gates and merge receipts across harnesses. Its product record states the supported status of self-hosting, MCP and HTTP access, phone approvals and field reports. Chat transport is thin glue behind ChatPort.";

function verifyClaims(value: unknown, _checkout = root): void {
  parseProductRegistry(value);
}

test("the current registry preserves approved wording and status evidence", () => {
  expect(registry.definition.text).toBe(approvedDefinition);
  expect(registry.positioning.text).toBe(approvedPositioning);
  expect(() => verifyClaims(registry)).not.toThrow();
}, 5_000);

for (const claim of ["definition", "positioning"] as const)
  test(`the product registry rejects altered ${claim} wording`, () => {
    const changed = structuredClone(registry);
    changed[claim].text += " An additional product claim.";
    expect(() => verifyClaims(changed)).toThrow(`Unapproved ${claim} wording`);
  }, 5_000);

test("the product registry rejects a promotion without its release tag", () => {
  const beta = registry.features.find((feature) => feature.status === "beta")!;
  const { supportLimitation: _, ...evidence } = beta.evidence;
  const changed = {
    ...registry,
    features: [
      {
        ...beta,
        status: "shipped",
        evidence: {
          ...evidence,
          sinceVersion: "0.0.12",
          releaseTag: "v0.0.12",
        },
      },
    ],
  };
  const checkout = mkdtempSync(join(tmpdir(), "forge-product-tags-"));
  try {
    const init = spawnSync("git", ["init", "--quiet"], {
      cwd: checkout,
      timeout: 3_000,
      windowsHide: true,
    });
    expect(init.status).toBe(0);
    expect(() => verifyClaims(changed, checkout)).toThrow(
      "Missing release tag v0.0.12",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
}, 5_000);

test("the product registry rejects a planned row without a Forge issue id", () => {
  const planned = registry.features.find(
    (feature) => feature.status === "planned",
  )!;
  expect(() =>
    verifyClaims({ ...registry, features: [{ ...planned, issue: "later" }] }),
  ).toThrow("Expected a Forge issue ID");
}, 5_000);
