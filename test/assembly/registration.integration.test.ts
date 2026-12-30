import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";

function withoutBlock(block: string, args: string[]) {
  const hook = `
    import { registerHooks } from "node:module";
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier.replaceAll("\\\\", "/").includes("/blocks/${block}/"))
          throw Object.assign(new Error("omitted"), {code:"MODULE_NOT_FOUND"});
        return next(specifier, context);
      }
    });
  `;
  return execFileSync(
    "node",
    ["--import", "data:text/javascript," + encodeURIComponent(hook), ...args],
    {
      cwd: new URL("../../", import.meta.url),
      encoding: "utf8",
      timeout: 10_000,
    },
  );
}

const registeredBlocks = [
  "check",
  "policy",
  "memory",
  "project",
  "cloud",
  "report",
];

for (const block of registeredBlocks) {
  test(`catalog commands work without ${block}`, () => {
    expect(
      JSON.parse(
        withoutBlock(block, ["bin/forge.ts", "catalog", "list", "--json"]),
      ),
    ).toMatchObject({ ok: true, op: "catalog.list" });
  }, 15_000);
}

for (const args of [["--help"], ["--version"], ["catalog", "list"]]) {
  test(`${args.join(" ")} loads no registered block`, () => {
    const hook = `
      import { registerHooks } from "node:module";
      registerHooks({
        load(url, context, next) {
          if (${JSON.stringify(registeredBlocks)}.some(block => url.includes("/blocks/" + block + "/")) && url.endsWith(".ts")) {
            console.error(url);
            process.exit(1);
          }
          return next(url, context);
        }
      });
    `;
    execFileSync(
      "node",
      [
        "--import",
        "data:text/javascript," + encodeURIComponent(hook),
        "bin/forge.ts",
        ...args,
      ],
      { env: { ...process.env, FORGE_DAEMON: "0" } },
    );
  }, 15_000);
}

test("creating the package manager and reading supplied files need no project block", () => {
  withoutBlock("project", [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import { createPackageManagerPort } from "./src/assembly/index.ts";
    createPackageManagerPort({});
    const manager = createPackageManagerPort({
      files: () => ({ read: () => JSON.stringify({ scripts: { start: "node ." } }) }),
    });
    assert.deepEqual({ ...await manager.scripts(".") }, { start: "node ." });
    `,
  ]);
}, 15_000);

test("missing check refuses even a passing gate or merged result", () => {
  withoutBlock("check", [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import { checkResult } from "./src/assembly/check-result.ts";
    for (const declaredOp of ["check.gate", "pr.merge"]) {
      const catalog = { resolve: () => ({ block: { manifest: { id: "forge/check" } }, operation: {declaredOp} }) };
      assert.throws(() => checkResult(catalog, declaredOp, {ok:true, result:{verdict:"PASS", outcome:"MERGED"}}),
        (error) => error.error.code === "UNAVAILABLE");
    }
  `,
  ]);
}, 15_000);

test("a missing dependency inside check retains its own error", () => {
  execFileSync("node", [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";
    import { requireCheck } from "./src/registration.ts";
    const defect = Object.assign(new Error("missing budget"), { code: "MODULE_NOT_FOUND" });
    registerHooks({ resolve(name, context, next) {
      if (name === "./budget.ts") throw defect;
      return next(name, context);
    } });
    assert.throws(requireCheck, (error) => error === defect);
    `,
  ]);
}, 15_000);

test("without report, capture and frozen dispatch stop before state or transport", () => {
  withoutBlock("report", [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import { createReportCapture } from "./src/assembly/report-capture.ts";
    import { dispatchFrozenReport } from "./src/assembly/report-dispatch.ts";
    import { LocalState } from "./src/assembly/state.ts";
    let accesses = 0;
    LocalState.deviceRecords = () => ({
      open() { accesses++; },
      async close() {},
    });
    const capture = createReportCapture({});
    capture.capture({kind:"bug", code:"INTERNAL", op:"demo.run", message:"secret"}, "cli");
    await capture.close();
    let released = false;
    const outcome = await dispatchFrozenReport(
      { withoutBusyWait() { accesses++; } },
      { release() { released = true; } },
      { post() { accesses++; } },
    );
    assert.equal(outcome.kind, "stale");
    assert.equal(released, true);
    assert.equal(accesses, 0);
    `,
  ]);
}, 15_000);
