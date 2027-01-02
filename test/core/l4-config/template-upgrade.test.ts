import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TemplateDocument } from "../../../src/contract/index.ts";
import { digestValue } from "../../../src/core/config/pointer.ts";
import {
  failureOf,
  type Fixture,
  makeProject,
  starter,
} from "./lib/project.ts";

setDefaultTimeout(30_000);

const open: Fixture[] = [];
function project(countWrites = false): {
  p: Fixture;
  writes: () => number;
  resetWrites: () => void;
} {
  let writeCount = 0;
  const made = makeProject(
    countWrites
      ? {
          files: (real) => ({
            ...real,
            write: (path, bytes, ...expected) => {
              writeCount += 1;
              return real.write(path, bytes, ...expected);
            },
          }),
        }
      : {},
  );
  open.push(made);
  return {
    p: made,
    writes: () => writeCount,
    resetWrites: () => {
      writeCount = 0;
    },
  };
}
afterEach(() => {
  for (const made of open.splice(0)) made.cleanup();
});

function makeTemplate(
  id: string,
  version: string,
  blocks: Record<string, unknown>,
): TemplateDocument {
  return {
    schemaVersion: "forge.template/1",
    id,
    version,
    summary: `${id} ${version}`,
    config: { schemaVersion: "forge.config/1", blocks },
  } as unknown as TemplateDocument;
}

function starterV2(): TemplateDocument {
  const next = structuredClone(starter()) as {
    version: string;
    config: { blocks: Record<string, unknown> };
  };
  next.version = "0.2.0";
  next.config.blocks.check = {
    source: { builtin: "forge/check" },
    config: { timeoutSeconds: 600 },
  };
  delete next.config.blocks.context;
  next.config.blocks.memory = {
    source: { builtin: "forge/memory" },
    config: { scope: "project" },
  };
  return next as unknown as TemplateDocument;
}

describe("template.upgrade", () => {
  test("updates unchanged keys, removes dropped unedited keys, and adds new keys in a single write", () => {
    const { p, writes, resetWrites } = project(true);
    const v1 = makeTemplate("acme/app", "1.0.0", {
      check: {
        source: { builtin: "forge/check" },
        config: { timeoutSeconds: 100 },
      },
      context: { source: { builtin: "forge/context" } },
      work: { source: { builtin: "forge/work" } },
    });
    const v2 = makeTemplate("acme/app", "2.0.0", {
      check: {
        source: { builtin: "forge/check" },
        config: { timeoutSeconds: 600 },
      },
      memory: {
        source: { builtin: "forge/memory" },
        config: { scope: "project" },
      },
      work: { source: { builtin: "forge/work" } },
    });
    p.installed.set("acme/app", v1);
    const imported = p.templates.importTemplate({ template: "acme/app" });
    p.installed.set("acme/app", v2);
    resetWrites();

    const upgraded = p.templates.upgrade({
      template: "acme/app",
      expectRevision: imported.revision,
      verbose: true,
    });

    expect(writes()).toBe(1);
    expect(upgraded.dryRun).toBe(false);
    expect(upgraded.previousTemplate).toBe("acme/app@1.0.0");
    expect(upgraded.template).toBe("acme/app@2.0.0");
    expect(upgraded.updated).toEqual(["/blocks/check/config/timeoutSeconds"]);
    expect(upgraded.removed).toEqual(["/blocks/context/source"]);
    expect(upgraded.added).toEqual([
      "/blocks/memory/config/scope",
      "/blocks/memory/source",
    ]);
    expect(upgraded.shared).toEqual([]);
    expect(upgraded.kept).toEqual([]);
    expect(upgraded.changes?.length).toBeGreaterThan(0);

    const shown = p.templates.show({ template: "acme/app" });
    expect(shown.imported?.template).toBe("acme/app@2.0.0");
    expect(shown.owned.every((entry) => !entry.edited)).toBe(true);
    expect(shown.owned.map((entry) => entry.pointer).sort()).toEqual([
      "/blocks/check/config/timeoutSeconds",
      "/blocks/check/source",
      "/blocks/memory/config/scope",
      "/blocks/memory/source",
      "/blocks/work/source",
    ]);
    expect(p.config.explain({ path: "check.timeoutSeconds" }).value).toBe(600);
    expect(p.config.explain({ path: "memory.scope" }).value).toBe("project");
  });

  test("keeps project-edited keys and keeps dropped edited instances with their source", () => {
    const { p } = project();
    const v1 = makeTemplate("acme/app", "1.0.0", {
      check: {
        source: { builtin: "forge/check" },
        config: { timeoutSeconds: 100 },
      },
      context: {
        source: { builtin: "forge/context" },
        config: { maxFiles: 5 },
      },
    });
    const v2 = makeTemplate("acme/app", "2.0.0", {
      check: {
        source: { builtin: "forge/check" },
        config: { timeoutSeconds: 200 },
      },
    });
    p.installed.set("acme/app", v1);
    const imported = p.templates.importTemplate({ template: "acme/app" });
    const edited = p.config.apply({
      patch: [
        { op: "set", path: "check.timeoutSeconds", value: 999 },
        { op: "set", path: "context.maxFiles", value: 42 },
      ],
      expectRevision: imported.revision,
    });
    p.installed.set("acme/app", v2);

    const upgraded = p.templates.upgrade({
      template: "acme/app",
      expectRevision: edited.revision,
    });

    expect(upgraded.updated).toEqual([]);
    expect(upgraded.removed).toEqual([]);
    expect(upgraded.kept).toEqual([
      {
        pointer: "/blocks/check/config/timeoutSeconds",
        reason: "edited since import",
      },
      {
        pointer: "/blocks/context/config/maxFiles",
        reason: "edited since import",
      },
      {
        pointer: "/blocks/context/source",
        reason: "other keys of this instance stay, so its source stays",
      },
    ]);
    expect(p.config.explain({ path: "check.timeoutSeconds" }).value).toBe(999);
    expect(p.config.explain({ path: "context.maxFiles" }).value).toBe(42);
    const shown = p.templates.show({ template: "acme/app" });
    expect(
      shown.owned.find(
        (entry) => entry.pointer === "/blocks/check/config/timeoutSeconds",
      )?.edited,
    ).toBe(true);
  });

  test("keeps a key deleted by the project instead of re-adding it", () => {
    const { p } = project();
    const v1 = makeTemplate("acme/app", "1.0.0", {
      check: {
        source: { builtin: "forge/check" },
        config: { timeoutSeconds: 100 },
      },
    });
    const v2 = makeTemplate("acme/app", "2.0.0", {
      check: {
        source: { builtin: "forge/check" },
        config: { timeoutSeconds: 200 },
      },
    });
    p.installed.set("acme/app", v1);
    const imported = p.templates.importTemplate({ template: "acme/app" });
    const deleted = p.config.apply({
      patch: [{ op: "remove", path: "check.timeoutSeconds" }],
      expectRevision: imported.revision,
    });
    p.installed.set("acme/app", v2);

    const upgraded = p.templates.upgrade({
      template: "acme/app",
      expectRevision: deleted.revision,
    });

    expect(upgraded.updated).toEqual([]);
    expect(upgraded.kept).toEqual([
      {
        pointer: "/blocks/check/config/timeoutSeconds",
        reason: "edited since import",
      },
    ]);
    expect(p.config.explain({ path: "check.timeoutSeconds" }).set).toBe(false);
  });

  test("refuses the whole upgrade when a new key conflicts with a project value and leaves bytes unchanged", () => {
    const { p, writes, resetWrites } = project(true);
    const v1 = makeTemplate("acme/app", "1.0.0", {
      check: {
        source: { builtin: "forge/check" },
        config: { timeoutSeconds: 100 },
      },
    });
    const v2 = makeTemplate("acme/app", "2.0.0", {
      check: {
        source: { builtin: "forge/check" },
        config: { timeoutSeconds: 200 },
      },
      memory: {
        source: { builtin: "forge/memory" },
        config: { scope: "project", retentionDays: 30 },
      },
    });
    p.installed.set("acme/app", v1);
    const imported = p.templates.importTemplate({ template: "acme/app" });
    const withProjectKeys = p.config.apply({
      patch: [
        {
          op: "set",
          path: "/blocks/memory/source",
          value: { builtin: "forge/memory" },
        },
        { op: "set", path: "memory.scope", value: "device" },
        { op: "set", path: "memory.retentionDays", value: 90 },
      ],
      expectRevision: imported.revision,
    });
    const bytesBefore = p.read();
    p.installed.set("acme/app", v2);
    resetWrites();

    const failure = failureOf(() =>
      p.templates.upgrade({
        template: "acme/app",
        expectRevision: withProjectKeys.revision,
      }),
    );

    expect(failure?.code).toBe("INPUT_CONFLICT");
    expect(failure?.message).toContain("/blocks/memory/config/retentionDays");
    expect(failure?.message).toContain("/blocks/memory/config/scope");
    expect(writes()).toBe(0);
    expect(p.read()).toBe(bytesBefore);
  });

  test("keeps shared ownership rule across two templates", () => {
    const { p } = project();
    const first = makeTemplate("acme/first", "1.0.0", {
      check: {
        source: { builtin: "forge/check" },
        config: { timeoutSeconds: 100 },
      },
    });
    const secondV1 = makeTemplate("acme/second", "1.0.0", {
      context: { source: { builtin: "forge/context" } },
    });
    const secondV2Same = makeTemplate("acme/second", "2.0.0", {
      context: { source: { builtin: "forge/context" } },
      check: {
        source: { builtin: "forge/check" },
        config: { timeoutSeconds: 100 },
      },
    });
    const secondV3Diff = makeTemplate("acme/second", "3.0.0", {
      context: { source: { builtin: "forge/context" } },
      check: {
        source: { builtin: "forge/check" },
        config: { timeoutSeconds: 500 },
      },
    });
    p.installed.set("acme/first", first);
    p.installed.set("acme/second", secondV1);
    const r1 = p.templates.importTemplate({ template: "acme/first" });
    const r2 = p.templates.importTemplate({
      template: "acme/second",
      expectRevision: r1.revision,
    });

    p.installed.set("acme/second", secondV2Same);
    const upgraded = p.templates.upgrade({
      template: "acme/second",
      expectRevision: r2.revision,
    });
    expect(upgraded.shared).toEqual([
      "/blocks/check/config/timeoutSeconds",
      "/blocks/check/source",
    ]);
    expect(upgraded.added).toEqual([]);
    expect(
      p.templates
        .show({ template: "acme/second" })
        .owned.map((entry) => entry.pointer),
    ).toEqual(["/blocks/context/source"]);
    expect(
      p.templates
        .show({ template: "acme/first" })
        .owned.map((entry) => entry.pointer)
        .sort(),
    ).toEqual(["/blocks/check/config/timeoutSeconds", "/blocks/check/source"]);

    const bytesBefore = p.read();
    p.installed.set("acme/second", secondV3Diff);
    const conflict = failureOf(() =>
      p.templates.upgrade({
        template: "acme/second",
        expectRevision: upgraded.revision,
      }),
    );
    expect(conflict?.code).toBe("INPUT_CONFLICT");
    expect(conflict?.message).toContain("/blocks/check/config/timeoutSeconds");
    expect(p.read()).toBe(bytesBefore);
  });

  test("refuses a stale or missing revision and leaves config bytes unchanged", () => {
    const { p, writes, resetWrites } = project(true);
    const imported = p.templates.importTemplate({ template: "forge/starter" });
    const bytesBefore = p.read();
    p.installed.set("forge/starter", starterV2());
    resetWrites();

    const stale = failureOf(() =>
      p.templates.upgrade({
        template: "forge/starter",
        expectRevision: digestValue("stale"),
      }),
    );
    expect(stale?.code).toBe("REVISION_CONFLICT");
    const staleDryRun = failureOf(() =>
      p.templates.upgrade({
        template: "forge/starter",
        expectRevision: digestValue("stale"),
        dryRun: true,
      }),
    );
    expect(staleDryRun?.code).toBe("REVISION_CONFLICT");
    const missing = failureOf(() =>
      p.templates.upgrade({ template: "forge/starter" }),
    );
    expect(missing?.code).toBe("REVISION_CONFLICT");
    expect(writes()).toBe(0);
    expect(p.read()).toBe(bytesBefore);

    const preview = p.templates.upgrade({
      template: "forge/starter",
      expectRevision: imported.revision,
      dryRun: true,
      verbose: true,
    });
    expect(preview.dryRun).toBe(true);
    expect(preview.previousRevision).toBe(imported.revision);
    expect(preview.revision).not.toBe(imported.revision);
    expect(preview.updated).toEqual([]);
    expect(preview.removed).toEqual(["/blocks/context/source"]);
    expect(preview.added).toEqual([
      "/blocks/check/config/timeoutSeconds",
      "/blocks/memory/config/scope",
    ]);
    expect(writes()).toBe(0);
    expect(p.read()).toBe(bytesBefore);
  });

  test("a second run with the same template changes nothing and writes nothing", () => {
    const { p, writes, resetWrites } = project(true);
    const imported = p.templates.importTemplate({ template: "forge/starter" });
    p.installed.set("forge/starter", starterV2());
    const first = p.templates.upgrade({
      template: "forge/starter",
      expectRevision: imported.revision,
    });
    const bytesAfterFirst = p.read();
    p.clock.advance(60_000);
    resetWrites();

    const second = p.templates.upgrade({
      template: "forge/starter",
      expectRevision: first.revision,
      verbose: true,
    });

    expect(writes()).toBe(0);
    expect(second.previousRevision).toBe(first.revision);
    expect(second.revision).toBe(first.revision);
    expect(second.added).toEqual([]);
    expect(second.updated).toEqual([]);
    expect(second.removed).toEqual([]);
    expect(second.shared).toEqual([]);
    expect(second.kept).toEqual([]);
    expect(second.changes).toEqual([]);
    expect(p.read()).toBe(bytesAfterFirst);
  });

  test("handles scalar-to-object change when unedited and refuses when edited", () => {
    const { p } = project();
    const v1 = makeTemplate("acme/shape", "1.0.0", {
      check: {
        source: { builtin: "forge/check" },
        config: { mode: "fast" },
      },
    });
    const v2 = makeTemplate("acme/shape", "2.0.0", {
      check: {
        source: { builtin: "forge/check" },
        config: { mode: { level: "deep" } },
      },
    });
    p.installed.set("acme/shape", v1);
    const imported = p.templates.importTemplate({ template: "acme/shape" });
    p.installed.set("acme/shape", v2);

    const upgraded = p.templates.upgrade({
      template: "acme/shape",
      expectRevision: imported.revision,
    });
    expect(upgraded.removed).toEqual(["/blocks/check/config/mode"]);
    expect(upgraded.added).toEqual(["/blocks/check/config/mode/level"]);
    expect(p.config.explain({ path: "check.mode.level" }).value).toBe("deep");

    const editedProject = project().p;
    editedProject.installed.set("acme/shape", v1);
    const imp2 = editedProject.templates.importTemplate({
      template: "acme/shape",
    });
    const ed2 = editedProject.config.apply({
      patch: [{ op: "set", path: "check.mode", value: "custom" }],
      expectRevision: imp2.revision,
    });
    const bytesBefore = editedProject.read();
    editedProject.installed.set("acme/shape", v2);
    const conflict = failureOf(() =>
      editedProject.templates.upgrade({
        template: "acme/shape",
        expectRevision: ed2.revision,
      }),
    );
    expect(conflict?.code).toBe("INPUT_CONFLICT");
    expect(conflict?.message).toContain("/blocks/check/config/mode/level");
    expect(editedProject.read()).toBe(bytesBefore);
  });

  test("refuses an unimported template and upgrades from a template file", () => {
    const { p } = project();
    const unimported = failureOf(() =>
      p.templates.upgrade({ template: "forge/starter" }),
    );
    expect(unimported?.code).toBe("INPUT_INVALID");
    expect(unimported?.message).toContain("is not imported");

    const v1 = makeTemplate("acme/file", "1.0.0", {
      check: {
        source: { builtin: "forge/check" },
        config: { timeoutSeconds: 100 },
      },
    });
    const v2 = makeTemplate("acme/file", "2.0.0", {
      check: {
        source: { builtin: "forge/check" },
        config: { timeoutSeconds: 250 },
      },
    });
    writeFileSync(join(p.root, "v1.json"), JSON.stringify(v1));
    writeFileSync(join(p.root, "v2.json"), JSON.stringify(v2));
    const imported = p.templates.importTemplate({ template: "./v1.json" });
    const upgraded = p.templates.upgrade({
      template: "./v2.json",
      expectRevision: imported.revision,
    });
    expect(upgraded.template).toBe("acme/file@2.0.0");
    expect(upgraded.updated).toEqual(["/blocks/check/config/timeoutSeconds"]);
    expect(p.templates.show({ template: "acme/file" }).imported?.source).toBe(
      "v2.json",
    );
  });
});
