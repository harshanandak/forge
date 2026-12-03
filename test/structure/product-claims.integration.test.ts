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

function verifyClaims(value: unknown, checkout = root): void {
  const product = parseProductRegistry(value);
  if (product.definition.text !== approvedDefinition)
    throw new Error("Unapproved definition wording");
  if (product.positioning.text !== approvedPositioning)
    throw new Error("Unapproved positioning wording");
  for (const feature of product.features) {
    if (
      feature.status === "planned" &&
      !/^forge-[1-9][0-9]*$/.test(feature.issue)
    )
      throw new Error(`Expected a Forge issue ID for ${feature.id}`);
    if (feature.status !== "shipped") continue;
    const tag = feature.evidence.releaseTag;
    const resolved = spawnSync(
      "git",
      [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `refs/tags/${tag}^{commit}`,
      ],
      { cwd: checkout, timeout: 3_000, windowsHide: true },
    );
    if (resolved.error)
      throw new Error("Could not resolve release tag", {
        cause: resolved.error,
      });
    if (resolved.status !== 0) throw new Error(`Missing release tag ${tag}`);
  }
}

test("the current registry preserves approved wording and status evidence", () => {
  const changed = structuredClone(registry);
  const oldDefinitionLiteral = "Deliberately changed product definition.";
  changed.definition.text = oldDefinitionLiteral;
  expect(changed.definition.text).toBe(oldDefinitionLiteral);
  expect(changed.definition.text).toBe(
    `${approvedPositioning.split(". ", 2).join(". ")}.`,
  );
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

test("beta limitations and planned targets are required by the registry parser", () => {
  const beta = registry.features.find((feature) => feature.status === "beta")!;
  const planned = registry.features.find(
    (feature) => feature.status === "planned",
  )!;
  const { supportLimitation: _limitation, ...betaEvidence } = beta.evidence;
  const { targetRelease: _target, ...plannedEvidence } = planned.evidence;
  expect(() =>
    verifyClaims({
      ...registry,
      features: [{ ...beta, evidence: betaEvidence }],
    }),
  ).toThrow("supportLimitation");
  expect(() =>
    verifyClaims({
      ...registry,
      features: [{ ...planned, evidence: plannedEvidence }],
    }),
  ).toThrow("targetRelease");
}, 5_000);
