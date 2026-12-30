import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { supportsNode, version } from "../../src/version.ts";

test("only stable versions in the package engine range run commands", () => {
  for (const value of ["24.15.0", "24.99.0", "26.0.0", "27.1.0"])
    expect(supportsNode(value)).toBe(true);
  for (const value of [
    "22.15.0",
    "24.14.9",
    "25.9.0",
    "26.0.0-rc.1",
    "24.15.0-pre",
  ])
    expect(supportsNode(value)).toBe(false);
}, 5_000);

const entry = "dist/bin/forge.js";
test("the built entry parses as ES2022", () => {
  const result = spawnSync(
    "node",
    [
      "--expose-internals",
      "--input-type=commonjs",
      "-e",
      `require("internal/deps/acorn/acorn/dist/acorn").parse(require("node:fs").readFileSync(process.argv[1],"utf8"), {ecmaVersion:2022,sourceType:"module",allowHashBang:true})`,
      entry,
    ],
    { encoding: "utf8" },
  );
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
}, 5_000);

test("unsupported Node keeps inspection available and separates protocol output", () => {
  const home = mkdtempSync(join(tmpdir(), "forge-node-"));
  try {
    const run = (...args: string[]) =>
      spawnSync(
        "node",
        [
          "--import",
          "data:text/javascript,Object.defineProperty(process.versions,'node',{value:'24.2.0'})",
          join(process.cwd(), entry),
          ...args,
        ],
        {
          cwd: home,
          env: {
            ...process.env,
            HOME: home,
            FORGE_DEVICE_ROOT: join(home, "device"),
          },
          encoding: "utf8",
          timeout: 15000,
        },
      );
    const plain = run("--help");
    expect(plain.status).toBe(1);
    expect(plain.stderr).toMatch(
      /^Running Node 24\.2\.0\. Install Node 24\.15 .*nodejs\.org.*\n$/,
    );
    expect(plain.stdout).toBe("");
    const json = run("issue", "list", "--json");
    expect(json.status).toBe(1);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: false,
      status: "FAIL",
      error: { code: "UNAVAILABLE", message: plain.stderr.trim() },
    });
    const mcp = run("--mcp", "--json");
    expect(mcp.stdout).toBe("");
    expect(mcp.stderr).toBe(plain.stderr);
    expect(run("--version").stdout.trim()).toBe(version);
    expect(JSON.parse(run("doctor", "--json").stdout)).toMatchObject({
      op: "doctor.run",
      result: { checks: { mcp: {} } },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
