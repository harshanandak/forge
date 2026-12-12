import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const tagline =
  "local-first toolkit for coding agents to coordinate tasks, save decisions and verify changes";

test("the first-run demo runs the built CLI in an isolated checkout", () => {
  const node = Bun.which("node");
  if (!node) throw new Error("Node runtime required");
  const result = spawnSync(node, [join(root, "examples/first-run/run.mjs")], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120_000,
  });
  expect(result.stderr, result.stdout).toBe("");
  expect(result.status, result.stdout).toBe(0);
  expect(result.stdout).toContain("issue id (result.id): demo-1");
  expect(result.stdout).toContain('"status":"PASS"');
  expect(result.stdout).toContain(
    "first-run demo complete: demo-1 closed after a PASS check",
  );
}, 180_000);

test("an unbuilt copy reports the relative build path without leaking checkout or temp paths", () => {
  const node = Bun.which("node");
  if (!node) throw new Error("Node runtime required");
  const copyRoot = mkdtempSync(join(tmpdir(), "forge-first-run-unbuilt-"));
  try {
    const exampleDir = join(copyRoot, "examples", "first-run");
    mkdirSync(exampleDir, { recursive: true });
    cpSync(
      join(root, "examples/first-run/run.mjs"),
      join(exampleDir, "run.mjs"),
    );
    const result = spawnSync(node, [join(exampleDir, "run.mjs")], {
      cwd: copyRoot,
      encoding: "utf8",
      windowsHide: true,
      timeout: 120_000,
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain("dist/bin/forge.js");
    expect(`${result.stdout}\n${result.stderr}`).toContain("bun run build");
    expect(result.stdout).not.toContain(root);
    expect(result.stderr).not.toContain(root);
    expect(result.stdout).not.toContain(copyRoot);
    expect(result.stderr).not.toContain(copyRoot);
    expect(result.stdout).not.toContain("    at ");
    expect(result.stderr).not.toContain("    at ");
  } finally {
    rmSync(copyRoot, { recursive: true, force: true });
  }
}, 180_000);

test("the README, package and product record carry the same onboarding facts", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    description: string;
    keywords: string[];
    version: string;
  };
  const product = JSON.parse(
    readFileSync(join(root, "docs/product.json"), "utf8"),
  ) as { release: { version: string; support: string } };
  const flattened = readme.replace(/\s+/g, " ");
  expect(flattened).toContain(tagline);
  expect(pkg.description).toBe(tagline);
  expect(pkg.keywords).toContain("local-first");
  expect(pkg.keywords).toContain("verify changes");
  expect(flattened).toContain("v0.0.17 (npm latest)");
  expect(flattened).toContain("unreleased on main");
  expect(readme).toContain("examples/first-run");
  expect(flattened).toContain("about 94 generated files");
  expect(readme).toContain("result.id");
  expect(product.release.version).toBe(pkg.version);
  expect(product.release.support).toContain("v0.0.17 (npm latest)");
  expect(product.release.support).not.toContain("release candidate");
}, 30_000);
