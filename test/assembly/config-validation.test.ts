import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssembly, localCall } from "../../src/assembly/index.ts";
import { runCli } from "../../src/surface/cli.ts";
import { blockCapture } from "../../src/assembly/capture.ts";

for (const npm of [false, true]) {
  test(`config show preserves detection across CLI listing in an unconfigured ${npm ? "npm" : "empty"} folder`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-list-config-"));
    if (npm) {
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ scripts: { test: "vitest run" } }),
      );
      writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}');
    }
    const open = blockCapture.open.bind(blockCapture);
    const capture = spyOn(blockCapture, "open").mockImplementation((path) => {
      const handle = open(path);
      return {
        ...handle,
        value: {
          ...handle.value,
          read: (name, budget) =>
            name === "index.cjs"
              ? new TextEncoder().encode("module.exports={};")
              : handle.value.read(name, budget),
        },
      };
    });
    const assembly = await createAssembly({
      root,
      deviceRoot: join(root, "device"),
      singleFlight: true,
    });
    try {
      const show = async () =>
        (
          await runCli(
            assembly.catalog,
            ["config", "show", "--json"],
            localCall(assembly),
          )
        ).envelope;
      const before = await show();
      expect(before).toMatchObject({ ok: true, result: { configured: false } });
      if (npm) {
        const result = before.result as { values: { pointer: string }[] };
        expect(
          result.values.find(
            (entry) => entry.pointer === "/blocks/check/config/commands/test",
          ),
        ).toMatchObject({
          pointer: "/blocks/check/config/commands/test",
          value: "npm test",
          layer: "derived",
          origin: { file: "package.json", pointer: "/scripts/test" },
        });
      }
      assembly.catalog.list();
      expect(await show()).toEqual(before);
    } finally {
      await assembly.close();
      capture.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
}

setDefaultTimeout(30_000);

for (const record of [{}, null]) {
  test(`show diagnoses invalid template record ${JSON.stringify(record)} and explain excludes it`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-invalid-template-"));
    mkdirSync(join(root, ".forge"));
    const file = join(root, ".forge/config.yaml");
    const text = JSON.stringify({ blocks: {}, templates: [record] });
    writeFileSync(file, text);
    const assembly = await createAssembly({
      root,
      deviceRoot: join(root, "device"),
      providers: { env: {} },
    });
    try {
      const shown = await runCli(
        assembly.catalog,
        ["config", "show"],
        localCall(assembly),
      );
      expect(shown.envelope).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID" },
      });
      if (shown.envelope.ok) throw new Error("Expected invalid config");
      expect(shown.envelope.error.message).toContain("templates.0");
      const explained = await runCli(
        assembly.catalog,
        ["config", "explain", "--input", '{"path":"/templates/0"}'],
        localCall(assembly),
      );
      expect(explained.envelope).toMatchObject({
        ok: true,
        result: { set: false, value: null, entries: [] },
      });
      expect(readFileSync(file, "utf8")).toBe(text);
    } finally {
      await assembly.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("show refuses invocation removes at op while sets and patch removes still work", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-invocation-ops-"));
  mkdirSync(join(root, ".forge"));
  const file = join(root, ".forge/config.yaml");
  const text = JSON.stringify({
    blocks: {},
    values: { greeting: "saved", retained: "keep" },
  });
  writeFileSync(file, text);
  const assembly = await createAssembly({
    root,
    deviceRoot: join(root, "device"),
    providers: { env: {} },
  });
  const call = async (verb: string, input: unknown) =>
    (
      await runCli(
        assembly.catalog,
        ["config", verb, "--input", JSON.stringify(input)],
        localCall(assembly),
      )
    ).envelope;
  try {
    const refused = await call("show", {
      invocation: [{ op: "remove", path: "/blocks/check" }],
    });
    expect(refused).toMatchObject({
      ok: false,
      error: {
        code: "INPUT_INVALID",
      },
    });
    if (refused.ok) throw new Error("Expected invalid invocation op");
    expect(refused.error.observed).toHaveProperty(
      "problems.0.pointer",
      "/invocation/0/op",
    );
    expect(refused.error.message).toContain("invocation[0].op");
    expect(readFileSync(file, "utf8")).toBe(text);

    expect(await call("show", { unexpected: true })).toMatchObject({
      ok: false,
      error: {
        code: "INPUT_INVALID",
        observed: { problems: [{ pointer: "/unexpected" }] },
      },
    });

    const shown = await call("show", {
      invocation: [{ op: "set", path: "/values/greeting", value: "temporary" }],
    });
    expect(shown).toMatchObject({
      ok: true,
      result: { valid: true, effective: { values: { greeting: "temporary" } } },
    });
    expect(readFileSync(file, "utf8")).toBe(text);
    const revision = (shown.result as { revision: string }).revision;
    const applied = await call("apply", {
      patch: [{ op: "set", path: "/values/greeting", value: "updated" }],
      expectRevision: revision,
    });
    expect(applied.ok).toBe(true);
    const patch = [{ op: "remove", path: "/values/greeting" }];
    expect(await call("preview", { patch })).toMatchObject({
      ok: true,
      result: { valid: true },
    });
    expect(
      await call("apply", {
        patch,
        expectRevision: (applied.result as { revision: string }).revision,
      }),
    ).toMatchObject({ ok: true, result: { fileRemoved: false } });
    const after = await call("show", {});
    expect(after.ok).toBe(true);
    expect(after.result).toMatchObject({
      valid: true,
      configured: true,
      effective: { values: { retained: "keep" } },
    });
    expect(after.result).not.toHaveProperty("effective.values.greeting");
  } finally {
    await assembly.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a CLI call uses settings saved after lookup", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-lookup-"));
  mkdirSync(join(root, ".forge"));
  const file = join(root, ".forge/config.yaml");
  cpSync(
    join(import.meta.dirname, "../../examples/hello-block"),
    join(root, "hello"),
    { recursive: true },
  );
  const save = (enabled: boolean) =>
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: { hello: { source: { path: "./hello" }, enabled } },
      }),
    );
  save(true);
  const assembly = await createAssembly({
    root,
    deviceRoot: join(root, "device"),
    singleFlight: true,
  });
  try {
    let lists = 0;
    const catalog = {
      ...assembly.catalog,
      list(op?: string) {
        const entries = assembly.catalog.list(op);
        if (++lists === 1) {
          expect(entries.some((entry) => entry.op === "hello.say")).toBe(true);
          save(false);
        }
        return entries.map((entry) => ({ ...entry, admitted: true }));
      },
    };
    const result = await assembly.warmCall(() =>
      runCli(
        catalog,
        ["catalog", "describe", "hello.say"],
        localCall(assembly),
      ),
    );
    expect(lists).toBe(2);
    expect(result.envelope).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_COMMAND" },
    });
  } finally {
    await assembly.close();
    rmSync(root, { recursive: true, force: true });
  }
});
