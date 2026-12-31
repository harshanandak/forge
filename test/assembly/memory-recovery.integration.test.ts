// [integration] Built CLI probes use synthetic configs and isolated device/project stores.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { runLocalCli } from "../local-cli.ts";

const bin = resolve(import.meta.dirname, "../../dist/bin/forge.js");
const inherited: Record<string, string> = { FORGE_DAEMON: "0" };
for (const name of ["PATH", "Path", "PATHEXT", "SystemRoot", "TEMP", "TMP"])
  if (process.env[name] !== undefined) inherited[name] = process.env[name]!;

let sharedFixture:
  { readonly work: string; readonly repository: string } | undefined;
beforeAll(() => {
  const work = mkdtempSync(join(tmpdir(), "forge-memory-recovery-"));
  try {
    const repository = join(work, "repository");
    mkdirSync(repository);
    const initialized = spawnSync("git", ["init", "--quiet"], {
      cwd: repository,
      env: inherited,
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
    });
    expect(initialized.status, initialized.stderr).toBe(0);
    sharedFixture = { work, repository };
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    throw error;
  }
}, 30_000);
afterAll(() => {
  if (sharedFixture !== undefined)
    rmSync(sharedFixture.work, { recursive: true, force: true });
  sharedFixture = undefined;
});
function shared() {
  if (sharedFixture === undefined)
    throw new Error("shared fixture unavailable");
  return sharedFixture;
}
let fixtureCount = 0;
function fixture() {
  const base = shared();
  const fixtureId = fixtureCount++;
  const root = join(base.work, `fixture-${fixtureId}`, "project");
  const nested = join(root, "nested");
  mkdirSync(join(root, ".forge"), { recursive: true });
  mkdirSync(nested);
  cpSync(join(base.repository, ".git"), join(root, ".git"), {
    recursive: true,
  });
  const deviceRoot = join(base.work, `device-${fixtureId}`);
  return {
    root,
    nested,
    deviceRoot,
    config(value: string) {
      writeFileSync(join(root, ".forge/config.yaml"), value);
    },
    call(args: string[], cwd = root) {
      const result = spawnSync("node", [bin, ...args], {
        cwd,
        env: { ...inherited, FORGE_DEVICE_ROOT: deviceRoot },
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000,
      });
      const diagnostics = `stdout: ${result.stdout}\nstderr: ${result.stderr}`;
      expect(result.error, diagnostics).toBeUndefined();
      try {
        return {
          ...result,
          diagnostics,
          envelope: JSON.parse(result.stdout) as ResultEnvelope,
        };
      } catch (cause) {
        throw new Error(diagnostics, { cause });
      }
    },
    async local(args: string[], cwd = root) {
      const result = await runLocalCli(cwd, deviceRoot, args, {
        ...inherited,
        FORGE_DEVICE_ROOT: deviceRoot,
      });
      expect(result.status, result.stdout).toBe(0);
      return {
        ...result,
        envelope: JSON.parse(result.stdout) as ResultEnvelope,
      };
    },
    close() {
      rmSync(join(root, ".."), { recursive: true, force: true });
      rmSync(deviceRoot, { recursive: true, force: true });
    },
  };
}
test("healthy child project uses its own scope and alias for rules and default device adds", async () => {
  for (const aliased of [false, true]) {
    const place = fixture();
    const app = join(place.root, "app");
    rmSync(app, { recursive: true, force: true });
    const scope = aliased ? "app-alias" : "app";
    const checkoutScope = aliased ? "repo-alias" : "project";
    try {
      mkdirSync(join(app, ".forge"), { recursive: true });
      writeFileSync(join(app, ".forge/config.yaml"), "blocks:\n  memory: {}\n");
      if (aliased) {
        mkdirSync(place.deviceRoot, { recursive: true });
        writeFileSync(
          join(place.deviceRoot, "memory-scopes.json"),
          JSON.stringify({ app: scope, project: checkoutScope }),
        );
      }
      const scoped = place.call(["memory", "scope"], app);
      expect(scoped.status, scoped.diagnostics).toBe(0);
      expect(scoped.envelope).toMatchObject({
        ok: true,
        result: { scope },
        warnings: [],
      });
      let index = 0;
      for (const noteScope of [
        "general",
        scope,
        checkoutScope,
        checkoutScope,
      ]) {
        const added = await place.local(
          [
            "memory",
            "add",
            "--input",
            JSON.stringify({
              text: `child project heron ${index++}`,
              level: "device",
              scope: noteScope,
            }),
          ],
          app,
        );
        expect(added.status).toBe(0);
      }
      const rules = place.call(["memory", "rules"], app);
      expect(rules.status, rules.diagnostics).toBe(0);
      expect(rules.envelope.warnings).toEqual([]);
      if (!rules.envelope.ok) throw Error("Expected memory rules");
      const pointer = rules.envelope.result as { text: { text: string } };
      expect(pointer.text.text).toContain(`general 1, ${scope} 1.`);
      expect(pointer.text.text).toContain(
        `prefer hits scoped ${scope} or general.`,
      );
      expect(pointer.text.text).not.toContain(checkoutScope);
      const added = place.call(
        [
          "memory",
          "add",
          "--input",
          JSON.stringify({
            text: "default child project heron",
            level: "device",
          }),
        ],
        app,
      );
      expect(added.status, added.diagnostics).toBe(0);
      expect(added.envelope).toMatchObject({
        ok: true,
        result: { status: "added", note: { level: "device", scope } },
        warnings: [],
      });
    } finally {
      place.close();
    }
  }
}, 120_000);

test("attach recovers only matching device notes when project config breaks", async () => {
  const place = fixture();
  try {
    place.config("blocks:\n  memory: {}\n");
    const ids: string[] = [];
    for (const [level, scope, text] of [
      ["device", "general", "shared heron"],
      ["device", "elsewhere", "foreign heron"],
      ["project", "general", "local heron"],
    ]) {
      const added = await place.local([
        "memory",
        "add",
        "--input",
        JSON.stringify({ level, scope, text, tags: ["on:bird"] }),
      ]);
      ids.push((added.envelope.result as { note: { id: string } }).note.id);
    }
    const input = { ids };
    const args = ["memory", "attach", "--input", JSON.stringify(input)];
    const healthy = await place.local(args);
    expect(healthy.stdout).toContain("local heron");
    expect(healthy.envelope.warnings).toEqual([]);
    place.config("blocks: [");
    const cli = await place.local(args);
    expect(cli.stdout).toContain("shared heron");
    expect(cli.stdout).not.toMatch(/foreign heron|local heron|project\/note-/);
    expect(cli.envelope).toMatchObject({
      warnings: [{ code: "PROJECT_CONFIG_UNAVAILABLE" }],
      result: { receipt: { selected: [{ scope: "general" }] } },
    });
    const { createAssembly, localCall } = await import("#built-assembly");
    const assembly = await createAssembly({
      root: place.root,
      deviceRoot: place.deviceRoot,
    });
    try {
      const mcp = createMcpHandlers(assembly.catalog, {}, localCall(assembly));
      expect(await mcp.callTool("memory_attach", input)).toEqual(cli.envelope);
    } finally {
      await assembly.close();
    }
  } finally {
    place.close();
  }
}, 30_000);

test("other device reads recover without granting project access", async () => {
  const place = fixture();
  try {
    place.config("blocks: [");
    for (const verb of ["list", "proposals", "projects"]) {
      const args = verb === "list" ? ["--level", "device"] : [];
      const result = await place.local(["memory", verb, ...args]);
      expect(result.envelope.warnings).toMatchObject([
        { code: "PROJECT_CONFIG_UNAVAILABLE" },
      ]);
      expect(result.status).toBe(0);
      if (verb === "list") {
        const project = place.call(["memory", verb, "--level", "project"]);
        expect(project.status, project.diagnostics).not.toBe(0);
      }
    }
  } finally {
    place.close();
  }
}, 30_000);

test("memory recovery warnings name the config and safe kind without exposing config values on either stream", () => {
  const place = fixture();
  const marker = "SYNTHETIC_NOT_SECRET_MARKER";
  try {
    for (const config of [
      `template: old\nadapters:\n  authToken: ${marker}\n`,
      `schemaVersion: forge.config/1\nblocks: {}\nadapters:\n  authToken: ${marker}\n`,
      `blocks: [${marker}\n`,
      `# ${marker}\n${"# padding\n".repeat(110_000)}`,
    ]) {
      place.config(config);
      for (const verb of ["scope", "rules"]) {
        const result = place.call(["memory", verb]);
        expect(result.status, result.diagnostics).toBe(0);
        expect(result.stdout).not.toContain(marker);
        expect(result.stderr).not.toContain(marker);
        expect(result.envelope.warnings).toHaveLength(1);
        expect(result.envelope.warnings[0]?.code).toBe(
          "PROJECT_CONFIG_UNAVAILABLE",
        );
        expect(result.envelope.warnings[0]?.message).toContain(
          ".forge/config.yaml",
        );
        expect(result.envelope.warnings[0]?.message).toMatch(
          /INPUT_INVALID|LIMIT_EXCEEDED|UNAVAILABLE/,
        );
      }
    }
  } finally {
    place.close();
  }
}, 120_000);

test("healthy full and short configs retain cwd discovery when an ancestor renames or omits memory", () => {
  const place = fixture();
  try {
    for (const full of [true, false]) {
      for (const rename of [true, false]) {
        place.config(
          JSON.stringify({
            ...(full ? { schemaVersion: "forge.config/1" } : {}),
            blocks: rename
              ? {
                  memory: {
                    ...(full ? { source: { builtin: "forge/memory" } } : {}),
                    rename: { memory: "notes" },
                    config: { scope: "repo:override" },
                  },
                }
              : {},
          }),
        );
        const canonical = place.call(["memory", "scope"], place.nested);
        expect(canonical.status, canonical.diagnostics).toBe(0);
        expect(canonical.envelope).toMatchObject({
          ok: true,
          result: { scope: "project" },
          warnings: [],
        });
        const renamed = place.call(["notes", "scope"], place.nested);
        expect(renamed.status, renamed.diagnostics).toBe(3);
        expect(renamed.envelope).toMatchObject({
          ok: false,
          error: { code: "UNKNOWN_COMMAND" },
        });
        if (rename) {
          const atRoot = place.call(["notes", "scope"]);
          expect(atRoot.status, atRoot.diagnostics).toBe(0);
          expect(atRoot.envelope).toMatchObject({
            result: { scope: "repo:override" },
            warnings: [],
          });
        }
      }
    }
  } finally {
    place.close();
  }
}, 120_000);

test("an unavailable unrelated block preserves healthy memory override project notes and discovery", async () => {
  for (const full of [true, false]) {
    const place = fixture();
    const memory = {
      source: { builtin: "forge/memory" },
      config: {
        scope: "repo:override",
        levels: { human: "device", agent: "required" },
      },
    };
    try {
      place.config(
        JSON.stringify({
          ...(full ? { schemaVersion: "forge.config/1" } : {}),
          blocks: { memory },
        }),
      );
      for (const level of ["device", "project"]) {
        const added = await place.local([
          "memory",
          "add",
          "--input",
          JSON.stringify({ text: `${level} heron`, level }),
        ]);
        expect(added.status).toBe(0);
        await Bun.sleep(5);
      }
      place.config(
        JSON.stringify({
          ...(full ? { schemaVersion: "forge.config/1" } : {}),
          blocks: {
            memory,
            unrelated: { source: { path: "./missing-block" } },
          },
        }),
      );
      const scoped = place.call(["memory", "scope"]);
      expect(scoped.status, scoped.diagnostics).toBe(0);
      expect(scoped.envelope).toMatchObject({
        result: { scope: "repo:override" },
        warnings: [],
      });
      const rules = place.call(["memory", "rules"]);
      expect(rules.status, rules.diagnostics).toBe(0);
      expect(rules.envelope.warnings).toEqual([]);
      if (!rules.envelope.ok) throw Error("Expected memory rules");
      const ruleText = rules.envelope.result as { text: { text: string } };
      expect(ruleText.text.text).toContain("repo:override 2.");
      const searched = place.call(["memory", "search", "heron"]);
      expect(searched.status, searched.diagnostics).toBe(0);
      expect(searched.envelope.warnings).toEqual([]);
      if (!searched.envelope.ok) throw Error("Expected memory search");
      const found = searched.envelope.result as {
        hits: { level: string; snippet: { text: string } }[];
      };
      expect(
        found.hits.map((hit) => ({ level: hit.level, text: hit.snippet.text })),
      ).toEqual([
        { level: "project", text: "project heron" },
        { level: "device", text: "device heron" },
      ]);
    } finally {
      place.close();
    }
  }
}, 120_000);

test("newer memory config keys warn without disabling healthy operations", () => {
  const place = fixture();
  try {
    place.config(
      "blocks:\n  memory:\n    scope: repo:override\n    typo: true\n  check:\n    commands: {}\n",
    );
    const recovered = place.call(["memory", "scope"]);
    expect(recovered.status, recovered.diagnostics).toBe(0);
    expect(recovered.envelope).toMatchObject({
      ok: true,
      result: { scope: "repo:override" },
      warnings: [{ code: "CONFIG_KEY_IGNORED" }],
    });
    expect(recovered.envelope.warnings).toHaveLength(1);
    expect(recovered.envelope.warnings[0]?.message).toContain(
      "blocks.memory.config.typo",
    );
    const unrelated = place.call(["check", "list"]);
    expect(unrelated.status, unrelated.diagnostics).toBe(0);
    expect(unrelated.envelope).toMatchObject({
      ok: true,
      result: { commands: [] },
      warnings: [{ code: "CONFIG_KEY_IGNORED" }],
    });
    expect(unrelated.envelope.warnings).toHaveLength(1);
    place.config("unexpected: true\nblocks:\n  memory: {}\n");
    const exported = place.call([
      "memory",
      "export",
      "--input",
      '{"level":"device"}',
    ]);
    expect(exported.status, exported.diagnostics).toBe(0);
    expect(exported.envelope).toMatchObject({ ok: true, warnings: [] });
  } finally {
    place.close();
  }
}, 60_000);
