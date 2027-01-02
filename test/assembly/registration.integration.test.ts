import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../bin/forge.ts", import.meta.url));

function inFolder(run: (cwd: string) => void) {
  const cwd = mkdtempSync(join(tmpdir(), "forge-discovery-"));
  try {
    run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("CLI lists check run with commands detected from package scripts", () => {
  inFolder((cwd) => {
    mkdirSync(join(cwd, ".forge"));
    writeFileSync(
      join(cwd, ".forge/config.yaml"),
      "schemaVersion: forge.config/1\nblocks:\n  check:\n    source: { builtin: forge/check }\n",
    );
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        packageManager: "npm@10.0.0",
        scripts: { test: "node --test" },
      }),
    );
    const hook = `
      const { blockCapture } = await import(${JSON.stringify(new URL("../../src/assembly/capture.ts", import.meta.url).href)});
      const open = blockCapture.open.bind(blockCapture);
      blockCapture.open = path => {
        const handle = open(path);
        return { ...handle, value: { ...handle.value, read: (name, budget) =>
          name === "entry.cjs" ? new TextEncoder().encode("module.exports={};") : handle.value.read(name, budget) } };
      };
    `;
    const output = execFileSync(
      "node",
      [
        "--import",
        "data:text/javascript," + encodeURIComponent(hook),
        cli,
        "catalog",
        "list",
        "--json",
      ],
      {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          FORGE_DAEMON: "0",
          FORGE_DEVICE_ROOT: join(cwd, "device"),
        },
      },
    );
    const catalog = JSON.parse(output) as { ok: boolean; result: unknown[] };
    expect(catalog.ok).toBe(true);
    expect(catalog.result).toContainEqual(
      expect.objectContaining({ op: "check.run" }),
    );
  });
}, 15_000);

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
  "work",
  "agent",
  "mesh",
  "routing",
  "agent-config",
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
    inFolder((cwd) =>
      execFileSync(
        "node",
        [
          "--import",
          "data:text/javascript," + encodeURIComponent(hook),
          cli,
          ...args,
        ],
        {
          cwd,
          env: {
            ...process.env,
            FORGE_DAEMON: "0",
            FORGE_DEVICE_ROOT: join(cwd, "device"),
          },
        },
      ),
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

test("missing work refuses claims and lane changes before device access", () => {
  withoutBlock("work", [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import { cloudRoute } from "./src/assembly/cloud-authority.ts";
    import { coordinateLane } from "./src/assembly/cloud-lane-coordinator.ts";
    const unavailable = error => error.error?.code === "UNAVAILABLE";
    for (const op of ["issue.claim", "issue.release", "lane.close", "lane.start", "lane.release", "lane.record", "lane.next"]) {
      assert.throws(() => cloudRoute("forge/work", op), unavailable);
      await assert.rejects(coordinateLane({operation:{declaredOp:op}}, {}, {open:assert.fail}, assert.fail, {}), unavailable);
    }
    `,
  ]);
}, 15_000);

test("missing work refuses preflight before collecting project data", () => {
  withoutBlock("work", [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import { runProjectPreflight } from "./src/assembly/project-preflight.ts";
    await assert.rejects(runProjectPreflight({decisionListOp:"decision.list", memoryListOp:"memory.list", invoke:assert.fail}),
      error => error.error?.code === "UNAVAILABLE" && error.error.message.includes("forge/work"));
    `,
  ]);
}, 15_000);

test("missing work cannot open a writer without record admission", () => {
  withoutBlock("work", [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import { LocalState } from "./src/assembly/state.ts";
    const state = new LocalState(":memory:", { open: assert.fail });
    try {
      await assert.rejects(state.open(true),
        error => error.error?.code === "UNAVAILABLE" && error.error.message.includes("forge/work"));
    } finally {
      await state.close();
    }
    `,
  ]);
}, 15_000);

test("missing adapter schema refuses derived observations", () => {
  withoutBlock("agent", [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import { agentAdapterObservation } from "./src/assembly/providers.ts";
    import { captureBlock } from "./src/core/catalog/index.ts";
    const files = new Map([
      ["block.json", JSON.stringify({
        schemaVersion: "forge.block/1",
        id: "forge/agent",
        version: "0.1.0",
        authorAbi: "forge.author/v2",
        profile: "trusted-action/v2",
        entry: "entry.cjs",
        docs: "docs.json",
        hostFeatures: ["adapter-defaults"],
        operations: {
          "sample.get": {
            input: "empty.json",
            output: "empty.json",
            context: "stateless",
            timeoutMs: 1000,
            effects: [],
            idempotent: true,
            callers: ["human"],
            stability: "experimental"
          }
        }
      })],
      ["entry.cjs", "module.exports = {};"],
      ["docs.json", JSON.stringify({ operations: { "sample.get": { title: "Sample", summary: "Sample." } } })],
      ["empty.json", JSON.stringify({ type: "object" })],
    ]);
    const block = captureBlock("./sample", {
      open: () => ({
        ownership: "borrowed",
        value: {
          read: (name) => {
            const text = files.get(name);
            if (text === undefined) throw new Error("missing " + name);
            return new TextEncoder().encode(text);
          }
        }
      })
    }, undefined, true);
    assert.throws(() => agentAdapterObservation("router", block),
      (error) => error.error.code === "UNAVAILABLE" && error.error.message === "The forge/agent block is unavailable.");
  `,
  ]);
}, 15_000);

test("missing routing refuses before reading applied policy", () => {
  withoutBlock("routing", [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import { routingSource } from "./src/assembly/agent-config/commands.ts";
    assert.throws(() => routingSource(".", ".", {}), error => error.error.code === "UNAVAILABLE");
    `,
  ]);
}, 15_000);

test("missing agent config refuses routing and preserves secret detection", () => {
  withoutBlock("agent-config", [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import { routingSource } from "./src/assembly/agent-config/commands.ts";
    import { secretShape } from "./src/contract/secrets.ts";
    assert.ok(secretShape("ghp_" + "a".repeat(32)));
    assert.throws(() => routingSource(".", ".", {}), error => error.error.code === "UNAVAILABLE");
    `,
  ]);
}, 15_000);

const compileSettings = `
    import assert from "node:assert/strict";
    import { requireBundle } from "./src/registration.ts";
    import { yamlConfigCodec } from "./src/adapters/config-yaml/index.ts";
    const { compileBundle } = requireBundle();
    const encode = value => new TextEncoder().encode(JSON.stringify(value));
    function compile(settings) {
      const profile = {name:"test", dataRule:"discount", harnesses:["codex"], ...settings};
      const files = new Map([["agent-config.yaml", encode({schemaVersion:"forge.agent-config/1", profile})]]);
      if (settings.routing) files.set(settings.routing, encode({
        schemaVersion:"forge.routing-policy/2",
        roles:{build:{provider:"opencode", model:"opencode/fast"}},
        providers:{default:"claude", disabled:["pi"]}
      }));
      return compileBundle(files, yamlConfigCodec);
    }
    const deniedProviders = ["pi"];
    const routingScope = {user:"owner", zoneOrOrg:"personal", project:"demo", placements:{}};
    const cases = [{deniedProviders}, {routingScope, deniedProviders}, {routing:"routing/policy.json"}];
    assert.equal(compile({}).ok, true);
`;

test("without routing only plain settings compile", () => {
  withoutBlock("routing", [
    "--input-type=module",
    "-e",
    compileSettings +
      `
    for (const settings of cases)
      assert.throws(() => compile(settings), error => error.error.code === "UNAVAILABLE" && error.error.message.includes("forge/routing"));
    `,
  ]);
}, 15_000);

test("routing accepts plain settings, provider limits, scoped limits and a policy", () => {
  execFileSync(
    "node",
    [
      "--input-type=module",
      "-e",
      compileSettings +
        `
    for (const settings of cases) assert.equal(compile(settings).ok, true);
  `,
    ],
    { timeout: 10_000 },
  );
}, 15_000);

test("without routing an admitted external route.get cannot start", () => {
  inFolder((root) => {
    withoutBlock("routing", [
      "--input-type=module",
      "-e",
      `
      import assert from "node:assert/strict";
      import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { createAssembly, localContext } from "./src/assembly/index.ts";
      import { relay } from "./test/fixtures/owner-approval.ts";
      const root = ${JSON.stringify(root)};
      const marker = join(root, "started");
      const block = join(root, "route");
      cpSync("examples/hello-block", block, {recursive:true});
      for (const file of ["forge.block.json", "docs.json"]) {
        const path = join(block, file);
        writeFileSync(path, readFileSync(path,"utf8").replaceAll("hello.say","route.get").replace("example.org/hello","example.org/route"));
      }
      import { nodeRunIsolation } from "./src/adapters/node-runtime/isolation.ts";
      const { handle } = await nodeRunIsolation.open();
      const run = handle.value.run.bind(handle.value);
      handle.value.run = options => run({...options, args:{...options.args, mark:() => writeFileSync(marker,"started")}});
      writeFileSync(join(block,"index.cjs"), 'module.exports = {"route.get": ({mark}) => { mark(); return {message:"ran"}; }};');
      mkdirSync(join(root,".forge"));
      writeFileSync(join(root,".forge/config.yaml"), JSON.stringify({
        schemaVersion:"forge.config/1", blocks:{route:{source:{path:"./route"}}}
      }));
      const assembly = await createAssembly({root, deviceRoot:join(root,"device"), providers:{env:{}}});
      try {
        const call = (op,input) => assembly.catalog.invoke({
          schemaVersion:"forge.invocation/1", requestId:op, op, input, caller:"human",
          context:localContext(assembly,{kind:"human",id:"test"})
        });
        const checked = await call("block.check",{path:"./route"});
        assert.equal(checked.ok,true,JSON.stringify(checked));
        const admitted = await relay(call,"block.admit",{digest:checked.result.digest});
        assert.equal(admitted.ok,true,JSON.stringify(admitted));
        const reply = await call("route.get",{name:"World"});
        assert.equal(existsSync(marker),false);
        assert.equal(reply.error?.code, "UNAVAILABLE", JSON.stringify(reply));
        assert.match(reply.error.message,/forge[/]routing/);
      } finally {
        await assembly.close();
      }
    `,
    ]);
  });
}, 15_000);

test("a dispatch requiring routing cannot obtain a restricted policy without routing", () => {
  withoutBlock("routing", [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import { restrictRouting } from "./src/assembly/agent-config/commands.ts";
    assert.throws(() => restrictRouting({}, {}, new Set()), error => error.error.code === "UNAVAILABLE" && error.error.message.includes("forge/routing"));
    `,
  ]);
}, 15_000);

test("without routing a renamed route.get cannot start", () => {
  inFolder((root) => {
    withoutBlock("routing", [
      "--input-type=module",
      "-e",
      `
      import assert from "node:assert/strict";
      import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { createAssembly, localContext } from "./src/assembly/index.ts";
      import { relay } from "./test/fixtures/owner-approval.ts";
      const root = ${JSON.stringify(root)};
      const marker = join(root, "started");
      const block = join(root, "route");
      cpSync("examples/hello-block", block, {recursive:true});
      for (const file of ["forge.block.json", "docs.json"]) {
        const path = join(block, file);
        writeFileSync(path, readFileSync(path,"utf8").replaceAll("hello.say","route.get").replace("example.org/hello","example.org/route"));
      }
      import { nodeRunIsolation } from "./src/adapters/node-runtime/isolation.ts";
      const { handle } = await nodeRunIsolation.open();
      const run = handle.value.run.bind(handle.value);
      handle.value.run = options => run({...options, args:{...options.args, mark:() => writeFileSync(marker,"started")}});
      writeFileSync(join(block,"index.cjs"), 'module.exports = {"route.get": ({mark}) => { mark(); return {message:"ran"}; }};');
      mkdirSync(join(root,".forge"));
      writeFileSync(join(root,".forge/config.yaml"), JSON.stringify({
        schemaVersion:"forge.config/1", blocks:{route:{source:{path:"./route"}, rename:{route:"dispatch"}}}
      }));
      const assembly = await createAssembly({root, deviceRoot:join(root,"device"), providers:{env:{}}});
      try {
        const call = (op,input) => assembly.catalog.invoke({
          schemaVersion:"forge.invocation/1", requestId:op, op, input, caller:"human",
          context:localContext(assembly,{kind:"human",id:"test"})
        });
        const checked = await call("block.check",{path:"./route"});
        assert.equal(checked.ok,true,JSON.stringify(checked));
        const admitted = await relay(call,"block.admit",{digest:checked.result.digest});
        assert.equal(admitted.ok,true,JSON.stringify(admitted));
        const reply = await call("dispatch.get",{name:"World"});
        assert.equal(existsSync(marker),false);
        assert.equal(reply.error?.code, "UNAVAILABLE", JSON.stringify(reply));
        assert.match(reply.error.message,/forge[/]routing/);
      } finally {
        await assembly.close();
      }
    `,
    ]);
  });
}, 15_000);

test("route.get refuses before dispatching to an external catalog without routing", () => {
  try {
    withoutBlock("routing", [
      "dist/bin/forge.js",
      "route",
      "get",
      "build",
      "--project",
      "forge",
      "--json",
    ]);
  } catch (error) {
    if (!(error instanceof Error) || !("stdout" in error)) throw error;
    expect(error.stdout).toContain("The forge/routing block is unavailable.");
    return;
  }
  throw new Error("Route dispatch succeeded without routing");
}, 15_000);
