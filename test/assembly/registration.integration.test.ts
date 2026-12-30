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

for (const block of ["check", "policy", "memory", "project", "cloud"]) {
  test(`catalog commands work without ${block}`, () => {
    expect(
      JSON.parse(
        withoutBlock(block, ["bin/forge.ts", "catalog", "list", "--json"]),
      ),
    ).toMatchObject({ ok: true, op: "catalog.list" });
  }, 15_000);
}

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
