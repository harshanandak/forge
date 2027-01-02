import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssembly, localCall } from "../../src/assembly/index.ts";
import { runCli } from "../../src/surface/cli.ts";
import { dispatch, record } from "../../src/surface/dispatch.ts";
import { failure } from "../../src/surface/result.ts";
import { validateResultEnvelope } from "../../src/generated/validators.ts";
import { candidate, fakeCatalog } from "./fixtures/catalog.ts";
import { blockCapture } from "../../src/assembly/capture.ts";
import { shippedTemplates } from "../../src/assembly/templates.ts";
import { validateBlockManifest } from "../../src/generated/validators.ts";

test("inactive bundled operations and nouns name the import that enables them", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-inactive-"));
  const assembly = await createAssembly({
    root,
    deviceRoot: join(root, "device"),
  });
  try {
    const options = localCall(assembly);
    for (const op of ["issue.list", "issue.show"]) {
      const result = await dispatch(assembly.catalog, op, {}, options);
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: "UNKNOWN_COMMAND",
          retry: "reconcile_first",
          hint: {
            template: "delivery",
            command: "forge template import delivery",
          },
        },
      });
      if (result.ok) throw new Error("Expected inactive operation refusal");
      expect(result.error.message).toBe("Unknown command");
      expect(validateResultEnvelope(result).ok).toBe(true);
    }
    const bare = await runCli(assembly.catalog, ["issue", "--json"], options);
    expect(bare.envelope).toMatchObject({
      ok: false,
      error: {
        code: "UNKNOWN_COMMAND",
        retry: "reconcile_first",
        hint: {
          template: "delivery",
          command: "forge template import delivery",
        },
      },
    });
    const unknown = failure("UNKNOWN_COMMAND", "Unknown command");
    const disabled = {
      ...unknown,
      error: {
        ...unknown.error,
        disposition: { retry: "unsafe" as const },
        hint: "Enable the forge/work block in .forge/config.yaml to use issue.",
      },
    };
    expect(await dispatch(assembly.catalog, "issue.lsit", {}, options)).toEqual(
      disabled,
    );
    for (const op of [
      "serve.up",
      "serve.start",
      "serve.",
      "remote.connect",
      "remote.",
    ]) {
      const result = await dispatch(assembly.catalog, op, {}, options);
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: "UNKNOWN_COMMAND",
          retry: "reconcile_first",
          hint: {
            template: "home",
            command: "forge up --template home",
          },
        },
      });
    }
    const deviceMint = await runCli(
      assembly.catalog,
      ["serve", "device", "mint", "--json"],
      options,
    );
    expect(deviceMint.envelope).toMatchObject({
      ok: false,
      error: {
        code: "UNKNOWN_COMMAND",
        retry: "reconcile_first",
        hint: {
          template: "home",
          command: "forge up --template home",
        },
      },
    });
    for (const op of ["serve.bogus", "remote.bogus"]) {
      const result = await dispatch(assembly.catalog, op, {}, options);
      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(result.error).not.toMatchObject({ hint: { template: "home" } });
    }
    const provider = shippedTemplates().get("delivery");
    if (provider === undefined)
      throw new Error("Expected bundled delivery template");
    mkdirSync(join(root, ".forge"));
    writeFileSync(
      join(root, ".forge/config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: {},
        templates: [
          {
            template: `${provider.id}@${provider.version}`,
            digest: `sha256:${"0".repeat(64)}`,
          },
        ],
      }),
    );
    const shown = await dispatch(assembly.catalog, "config.show", {}, options);
    const revision = String(
      record(shown.ok ? shown.result : undefined)?.revision,
    );
    for (const op of ["serve.up", "remote.connect"]) {
      expect(await dispatch(assembly.catalog, op, {}, options)).toMatchObject({
        ok: false,
        error: {
          code: "UNKNOWN_COMMAND",
          retry: "reconcile_first",
          hint: {
            template: "home",
            command: `forge template import home --expect-revision ${revision}`,
          },
        },
      });
    }
    for (const op of ["issue.list", "issue.show", "issue."]) {
      expect(await dispatch(assembly.catalog, op, {}, options)).toEqual(
        disabled,
      );
    }
  } finally {
    await assembly.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("bundled hints obey declaration callers and read-only effects", () => {
  const open = blockCapture.open.bind(blockCapture);
  const capture = spyOn(blockCapture, "open").mockImplementation((root) => {
    const handle = open(root);
    const read = handle.value.read.bind(handle.value);
    return {
      ...handle,
      value: {
        ...handle.value,
        read(name, budget) {
          const bytes = read(name, budget);
          const checked = validateBlockManifest(
            JSON.parse(new TextDecoder().decode(bytes)) as unknown,
          );
          if (!checked.ok)
            throw new Error("Expected bundled block declaration");
          return new TextEncoder().encode(
            JSON.stringify({
              ...checked.value,
              operations: Object.fromEntries(
                Object.entries(checked.value.operations).map(
                  ([op, declaration]) => [
                    op,
                    { ...declaration, callers: ["human"] },
                  ],
                ),
              ),
            }),
          );
        },
      },
    };
  });
  try {
    const templates = shippedTemplates();
    expect(templates.hint("issue.list", "agent")).toBeUndefined();
    expect(templates.hint("issue.", "agent")).toBeUndefined();
    expect(templates.hint("issue.list", "human")).toMatchObject({
      template: "delivery",
    });
    expect(templates.hint("issue.create", "human", true)).toBeUndefined();
  } finally {
    capture.mockRestore();
  }
}, 30_000);

test("a bare noun lists each visible verb and summary without invoking it", async () => {
  const entries = [candidate("sample.echo"), candidate("sample.show")];
  const catalog = fakeCatalog([
    ...entries,
    candidate("sample.secret", { callers: ["human"] }),
    candidate("sample.write", { effects: ["sample:write"] }),
  ]);
  const options = { caller: "agent", readOnly: true } as const;
  const response = await runCli(catalog, ["sample", "--json"], options);
  expect(response.exitCode).toBe(0);
  expect(JSON.parse(response.stdout)).toMatchObject({ ok: true });
  const operations = record(
    response.envelope.ok ? response.envelope.result : undefined,
  )?.operations;
  expect(operations).toEqual(entries);
  const text = await runCli(catalog, ["sample", "--text"], options);
  for (const entry of entries) {
    expect(text.stdout).toContain(entry.op);
    expect(text.stdout).toContain(entry.docs.summary);
  }
  expect(text.stdout).not.toContain("sample.secret");
  expect(text.stdout).not.toContain("sample.write");
  expect(catalog.calls).toHaveLength(0);
}, 30_000);

test("hidden operations stay unknown and typos retain their exact suggestions", async () => {
  const catalog = fakeCatalog([
    candidate("sample.echo", { callers: ["human"] }),
    candidate("sample.write", { effects: ["sample:write"] }),
    candidate("issue.list"),
  ]);
  for (const op of ["sample.echo", "sample.write"]) {
    const result = await dispatch(
      catalog,
      op,
      {},
      { caller: "agent", readOnly: true },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("UNKNOWN_COMMAND");
      expect(result.error.hint).toBeUndefined();
      expect(result.error.retry).toBe("never");
    }
  }
  const typo = failure("UNKNOWN_COMMAND", "Unknown issue command", [
    "issue.list",
  ]);
  expect(
    await dispatch(catalog, "issue.lsit", {}, { caller: "agent" }),
  ).toEqual({
    ...typo,
    error: {
      ...typo.error,
      disposition: { retry: "unsafe" as const },
      hint: "Run forge --help to list commands.",
    },
  });
  expect(catalog.calls).toHaveLength(0);
}, 30_000);
