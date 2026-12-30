import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TemplateDocument } from "../../../src/contract/index.ts";
import { MAX_TEMPLATE_FILE_BYTES } from "../../../src/core/config/files.ts";
import { digestValue } from "../../../src/core/config/pointer.ts";
import {
  failureOf,
  type Fixture,
  makeProject,
  starter,
} from "./lib/project.ts";

setDefaultTimeout(30_000);

const open: Fixture[] = [];
function project(): Fixture {
  const made = makeProject();
  open.push(made);
  return made;
}
afterEach(() => {
  for (const made of open.splice(0)) made.cleanup();
});

/** starter 0.2.0: changes check, drops context, adds a memory setting. */
function starterNext(): TemplateDocument {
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

describe("template lifecycle", () => {
  test("a detected script without a package manager explains how to finish importing", () => {
    const p = makeProject({
      detections: () => [
        {
          key: "/blocks/project/detected/node/scripts",
          value: { test: "node --test" },
          origin: {
            detector: "project.detect",
            file: "package.json",
            pointer: "/scripts",
          },
        },
      ],
      configSchema: (name) =>
        name === "check"
          ? {
              type: "object",
              properties: { commands: { type: "object" } },
              required: ["commands"],
            }
          : undefined,
    });
    open.push(p);
    const failure = failureOf(() =>
      p.templates.importTemplate({ template: "forge/starter" }),
    );
    expect(failure?.message).toContain("packageManager");
    expect(failure?.message).toContain("lockfile");
    expect(failure).toHaveProperty(
      "repair",
      expect.stringContaining(
        "forge template import forge/starter --expect-revision <revision>",
      ),
    );
    expect(p.read()).toBeUndefined();
  });
  test("build identifiers survive file import and distinguish exact references", () => {
    const p = project();
    const doc = { ...starter(), version: "1.0.0+build.json" };
    const template = "forge/starter@1.0.0+build.json";
    const other = "forge/starter@1.0.0+build.1";
    p.installed.set(doc.id, doc);
    const file = "starter@1.0.0+build.json.yaml";
    writeFileSync(join(p.root, file), JSON.stringify(doc));
    const imported = p.templates.importTemplate({ template: file });
    expect(imported.template).toBe(template);
    expect(p.templates.show({ template }).imported?.template).toBe(template);
    expect(
      p.templates
        .list()
        .templates.find(({ imported }) => imported === template),
    ).toMatchObject({ id: doc.id, version: doc.version, imported: template });
    expect(failureOf(() => p.templates.show({ template: other }))?.code).toBe(
      "INPUT_INVALID",
    );
    const expectRevision = imported.revision;
    expect(
      failureOf(() => p.templates.remove({ template: other, expectRevision }))
        ?.code,
    ).toBe("INPUT_INVALID");
    expect(p.templates.remove({ template, expectRevision }).template).toBe(
      template,
    );
  }, 5000);

  test("show refuses an unavailable exact version instead of showing the installed content", () => {
    const p = project();
    p.installed.set("forge/starter", starterNext());
    const before = p.read();
    const failure = failureOf(() =>
      p.templates.show({ template: "forge/starter@0.1.0" }),
    );
    expect(failure).toMatchObject({ code: "INPUT_INVALID" });
    expect(failure?.message).toContain("forge/starter");
    expect(failure?.message).toContain("0.1.0");
    expect(failure?.message).toContain("0.2.0");
    expect(p.read()).toBe(before);
  });

  test("show returns the installed content for its exact version or a bare id", () => {
    const p = project();
    const installed = starterNext();
    p.installed.set("forge/starter", installed);
    const before = p.read();
    for (const template of ["forge/starter@0.2.0", "forge/starter"]) {
      expect(p.templates.show({ template })).toEqual({
        template: installed,
        imported: null,
        owned: [],
      });
    }
    expect(p.read()).toBe(before);
  });

  test("show keeps a missing bare id empty and refuses a missing exact ref", () => {
    const p = project();
    p.installed.delete("forge/starter");
    expect(p.templates.show({ template: "forge/starter" })).toEqual({
      template: null,
      imported: null,
      owned: [],
    });
    expect(
      failureOf(() => p.templates.show({ template: "forge/starter@0.1.0" })),
    ).toMatchObject({ code: "INPUT_INVALID" });
  });

  test("an oversized project template is refused before decoding", () => {
    const p = project();
    writeFileSync(
      join(p.root, "large.yaml"),
      "x".repeat(MAX_TEMPLATE_FILE_BYTES + 1),
    );
    const failure = failureOf(() =>
      p.templates.show({ template: "large.yaml" }),
    );
    expect(failure).toMatchObject({ code: "LIMIT_EXCEEDED" });
  });

  test("a project template with malformed UTF-8 is refused with INPUT_INVALID naming the file", () => {
    const p = project();
    writeFileSync(
      join(p.root, "broken.yaml"),
      new Uint8Array([0xff, 0xfe, 0x80]),
    );
    const before = p.read();
    const shown = failureOf(() =>
      p.templates.show({ template: "broken.yaml" }),
    );
    expect(shown).toMatchObject({ code: "INPUT_INVALID" });
    expect(shown?.message).toContain("broken.yaml");
    expect(shown?.message).toContain("UTF-8");
    const imported = failureOf(() =>
      p.templates.importTemplate({
        template: "broken.yaml",
        expectRevision: p.config.show().revision,
      }),
    );
    expect(imported).toMatchObject({ code: "INPUT_INVALID" });
    expect(imported?.message).toContain("broken.yaml");
    expect(imported?.message).toContain("UTF-8");
    expect(p.read()).toBe(before);
  });
  test("import refuses invalid existing owner records without rewriting the config", () => {
    const p = project();
    const invalid =
      "schemaVersion: forge.config/1\nblocks: {}\nowners: invalid\n";
    mkdirSync(join(p.root, ".forge"), { recursive: true });
    writeFileSync(join(p.root, ".forge/config.yaml"), invalid);
    const failure = failureOf(() =>
      p.templates.importTemplate({
        template: "forge/starter",
        expectRevision: p.config.show().revision,
      }),
    );
    expect(failure?.code).toBe("INPUT_INVALID");
    expect(failure?.pointer).toBe("/owners");
    expect(p.read()).toBe(invalid);
  });

  test("import gives a separate config apply repair for a block without a source", () => {
    const p = project();
    const invalid = "schemaVersion: forge.config/1\nblocks:\n  custom: {}\n";
    mkdirSync(join(p.root, ".forge"), { recursive: true });
    writeFileSync(join(p.root, ".forge/config.yaml"), invalid);
    const failure = failureOf(() =>
      p.templates.importTemplate({
        template: "forge/starter",
        expectRevision: p.config.show().revision,
      }),
    );
    expect(failure).toMatchObject({
      code: "INPUT_INVALID",
      pointer: "/blocks/custom/source",
    });
    expect(failure).toHaveProperty(
      "repair",
      expect.stringContaining("forge config apply"),
    );
    expect(failure).toHaveProperty(
      "repair",
      expect.stringContaining("Then retry template import"),
    );
    expect(failure).toHaveProperty(
      "repair",
      expect.stringContaining("builtin"),
    );
    expect(failure).toHaveProperty(
      "repair",
      expect.stringContaining("package"),
    );
    expect(p.read()).toBe(invalid);
  });

  test("config apply keeps the same-edit repair for a block without a source", () => {
    const p = project();
    const invalid = "schemaVersion: forge.config/1\nblocks:\n  custom: {}\n";
    mkdirSync(join(p.root, ".forge"), { recursive: true });
    writeFileSync(join(p.root, ".forge/config.yaml"), invalid);
    const failure = failureOf(() =>
      p.config.apply({
        patch: [
          { op: "set", path: "/blocks/custom/config/enabled", value: true },
        ],
        expectRevision: p.config.show().revision,
      }),
    );
    expect(failure).toMatchObject({
      code: "INPUT_INVALID",
      pointer: "/blocks/custom/source",
      repair:
        'say where the block comes from in the same edit: set /blocks/custom/source to {"builtin": "<publisher>/<name>"}, {"path": "<dir>"} or {"package": "<name>"}',
    });
    expect(p.read()).toBe(invalid);
  });

  test("template metadata cannot claim a user key or replace provenance", () => {
    const p = project();
    const userValue = { path: "blocks/my-custom" };
    const mine = p.config.apply({
      patch: [{ op: "set", path: "/blocks/custom/source", value: userValue }],
      expectRevision: p.config.show().revision,
    });
    const existing = p.templates.importTemplate({
      template: "forge/delivery",
      expectRevision: mine.revision,
    });
    const priorProvenance = p.config.show().templates;
    const forged: TemplateDocument = {
      ...starter(),
      config: {
        ...starter().config,
        templates: [
          {
            template: "forge/forged@0.1.0",
            digest: `sha256:${"0".repeat(64)}`,
          },
        ],
        owners: {
          "/blocks/custom/source": {
            from: "forge/starter@0.1.0",
            baseline: digestValue(userValue),
          },
        },
      },
    };
    p.installed.set("forge/starter", forged);

    const imported = p.templates.importTemplate({
      template: "forge/starter",
      expectRevision: existing.revision,
    });
    expect(
      imported.added.every(
        (pointer) =>
          !pointer.startsWith("/owners") && !pointer.startsWith("/templates"),
      ),
    ).toBe(true);
    expect(p.config.show().templates).toEqual([
      ...priorProvenance,
      expect.objectContaining({ template: "forge/starter@0.1.0" }),
    ]);
    expect(
      p.config
        .show()
        .values.find((value) => value.pointer === "/blocks/custom/source")
        ?.owner,
    ).toBeUndefined();

    p.templates.remove({
      template: "forge/starter",
      expectRevision: imported.revision,
    });
    expect(p.config.explain({ path: "/blocks/custom/source" }).value).toEqual(
      userValue,
    );
    expect(p.config.show().templates).toEqual(priorProvenance);
  });

  test("import copies plain config and records per-key ownership and provenance", () => {
    const p = project();
    const imported = p.templates.importTemplate({
      template: "forge/starter",
      expectRevision: p.config.show().revision,
    });
    expect(imported.template).toBe("forge/starter@0.1.0");
    expect([...imported.added].sort()).toEqual([
      "/blocks/check/source",
      "/blocks/context/source",
      "/blocks/memory/source",
      "/blocks/work/source",
    ]);
    const text = p.read() ?? "";
    expect(text).toContain("builtin: forge/work");
    expect(text).toContain("owners:");
    const shown = p.config.show();
    expect(shown.templates).toEqual([
      expect.objectContaining({
        template: "forge/starter@0.1.0",
        importedAt: "2026-10-18T09:00:00.000Z",
      }),
    ]);
    const work = shown.values.find((v) => v.pointer === "/blocks/work/source");
    expect(work?.owner).toMatchObject({
      from: "forge/starter@0.1.0",
      edited: false,
    });
  });

  test("a first import needs no revision; once the file exists, one is required", () => {
    const p = project();
    const first = p.templates.importTemplate({ template: "forge/starter" });
    expect(first.revision).toBe(p.config.show().revision);
    const failure = failureOf(() =>
      p.templates.remove({ template: "forge/starter" }),
    );
    expect(failure).toMatchObject({ code: "REVISION_CONFLICT" });
    expect(failure?.message).toContain("needs expectRevision");
    expect(p.config.show().revision).toBe(first.revision);
  });

  test("importing the same template twice is refused", () => {
    const p = project();
    const first = p.templates.importTemplate({
      template: "forge/starter",
      expectRevision: p.config.show().revision,
    });
    expect(
      failureOf(() =>
        p.templates.importTemplate({
          template: "forge/starter",
          expectRevision: first.revision,
        }),
      )?.code,
    ).toBe("INPUT_CONFLICT");
  });

  test("import refuses a key the project sets to a different value, naming it, and writes nothing", () => {
    const p = project();
    const mine = p.config.apply({
      patch: [
        {
          op: "set",
          path: "/blocks/work/source",
          value: { path: "blocks/my-work" },
        },
      ],
      expectRevision: p.config.show().revision,
    });
    const before = p.read();
    const refused = failureOf(() =>
      p.templates.importTemplate({
        template: "forge/starter",
        expectRevision: mine.revision,
      }),
    );
    expect(refused?.code).toBe("INPUT_CONFLICT");
    expect(refused?.message).toContain("/blocks/work/source");
    expect(refused?.message).not.toContain("/blocks/check/source");
    expect(p.read()).toBe(before);
  });

  test("remove takes out only the imported keys that still hold the imported value", () => {
    const p = project();
    p.installed.set("forge/starter", starterNext());
    const imported = p.templates.importTemplate({
      template: "forge/starter",
      expectRevision: p.config.show().revision,
    });
    const edited = p.config.apply({
      patch: [
        { op: "set", path: "/blocks/check/config/timeoutSeconds", value: 900 },
      ],
      expectRevision: imported.revision,
    });
    const removed = p.templates.remove({
      template: "forge/starter",
      expectRevision: edited.revision,
    });
    expect(removed.removed).toEqual([
      "/blocks/memory/config/scope",
      "/blocks/memory/source",
      "/blocks/work/source",
    ]);
    expect(removed.kept).toEqual([
      {
        pointer: "/blocks/check/config/timeoutSeconds",
        reason: "edited since import",
      },
      expect.objectContaining({ pointer: "/blocks/check/source" }),
    ]);
    const shown = p.config.show();
    expect(shown.instances.map((i) => i.name)).toEqual(["check"]);
    expect(shown.templates).toEqual([]);
    expect(p.read()).not.toContain("owners:");
    expect(
      p.config.explain({ path: "/blocks/check/config/timeoutSeconds" }).value,
    ).toBe(900);
  });

  test("removing an imported template by its id or version does not read the installed catalog", () => {
    for (const name of [
      "forge/starter",
      `forge/starter@${starter().version}`,
    ]) {
      const p = project();
      const imported = p.templates.importTemplate({
        template: "forge/starter",
        expectRevision: p.config.show().revision,
      });
      const unreadable = () => {
        throw new Error("installed catalog unreadable");
      };
      Object.assign(p.env.templates, { get: unreadable, list: unreadable });
      const removed = p.templates.remove({
        template: name,
        expectRevision: imported.revision,
      });
      expect(removed.removed).toEqual(imported.added);
      expect(p.config.show().templates).toEqual([]);
    }
  });

  test("removing a template keeps an edited source and removes its unchanged siblings", () => {
    const p = project();
    p.installed.set("forge/starter", starterNext());
    const imported = p.templates.importTemplate({
      template: "forge/starter",
      expectRevision: p.config.show().revision,
    });
    const edited = p.config.apply({
      patch: [
        {
          op: "set",
          path: "/blocks/check/source",
          value: { path: "blocks/my-check" },
        },
      ],
      expectRevision: imported.revision,
    });
    const removed = p.templates.remove({
      template: "forge/starter",
      expectRevision: edited.revision,
    });
    expect(removed.removed).toContain("/blocks/check/config/timeoutSeconds");
    expect(removed.kept).toEqual([
      { pointer: "/blocks/check/source", reason: "edited since import" },
    ]);
    expect(p.config.explain({ path: "/blocks/check/source" }).value).toEqual({
      path: "blocks/my-check",
    });
  });

  test("short-form template imports like long form and removes cleanly", () => {
    const short = project();
    const long = project();
    const template = {
      schemaVersion: "forge.template/1",
      id: "fixture/short",
      version: "1.0.0",
      summary: "fixture",
      config: { schemaVersion: "forge.config/1", blocks: { work: {} } },
    };
    writeFileSync(join(short.root, "short.json"), JSON.stringify(template));
    template.config.blocks.work = {
      source: { builtin: "forge/work" },
    };
    writeFileSync(join(long.root, "long.json"), JSON.stringify(template));
    const before = short.read();
    const a = short.templates.importTemplate({
      template: "short.json",
      expectRevision: short.config.show().revision,
    });
    const b = long.templates.importTemplate({
      template: "long.json",
      expectRevision: long.config.show().revision,
    });
    expect(a.added).toEqual(b.added);
    expect(short.config.explain({ path: "/blocks/work/source" }).value).toEqual(
      long.config.explain({ path: "/blocks/work/source" }).value,
    );
    expect(
      short.templates.show({ template: "fixture/short" }).imported?.digest,
    ).toBe(long.templates.show({ template: "fixture/short" }).imported?.digest);
    expect(short.templates.show({ template: "fixture/short" }).owned).toEqual(
      long.templates.show({ template: "fixture/short" }).owned,
    );
    const removed = short.templates.remove({
      template: "fixture/short",
      expectRevision: a.revision,
    });
    expect(removed.removed).toEqual(a.added);
    expect(short.read()).toBe(before);
  });

  test("unexpandable short form is refused at its pointer", () => {
    const p = project();
    writeFileSync(
      join(p.root, "invalid.json"),
      JSON.stringify({
        schemaVersion: "forge.template/1",
        id: "fixture/invalid",
        version: "1.0.0",
        summary: "fixture",
        config: {
          blocks: { work: { source: { builtin: "forge/work" }, use: "other" } },
        },
      }),
    );
    const failure = failureOf(() =>
      p.templates.importTemplate({
        template: "invalid.json",
        expectRevision: p.config.show().revision,
      }),
    );
    expect(failure?.code).toBe("INPUT_INVALID");
    expect(failure?.message).toContain("/config/blocks/work/use");
  });

  function shownCustomBlock(custom: Record<string, unknown>) {
    const p = project();
    writeFileSync(
      join(p.root, "custom.json"),
      JSON.stringify({
        schemaVersion: "forge.template/1",
        id: "fixture/custom",
        version: "1.0.0",
        summary: "fixture",
        config: { blocks: { custom } },
      }),
    );
    return p.templates.show({ template: "custom.json" });
  }

  test.each(["C:/outside", "/outside", "~/outside"])(
    "a template block with the absolute use %s is refused at its use",
    (use) => {
      const failure = failureOf(() => shownCustomBlock({ use }));
      expect(failure?.code).toBe("INPUT_INVALID");
      expect(failure?.message).toBe(
        "custom.json is not a forge.template/1 document: /config/blocks/custom/use must be a path relative to the project, like ./blocks/custom",
      );
    },
  );

  test("a template block with a relative use becomes a path source", () => {
    const shown = shownCustomBlock({ use: "./blocks/custom" });
    expect(shown.template?.config.blocks?.custom).toEqual({
      source: { path: "./blocks/custom" },
    });
  });

  test("a template block with no use and no source is refused at its source", () => {
    const failure = failureOf(() => shownCustomBlock({}));
    expect(failure?.code).toBe("INPUT_INVALID");
    expect(failure?.message).toBe(
      'custom.json is not a forge.template/1 document: /config/blocks/custom/source missing required property "source"',
    );
  });

  test("inline and project-file imports record the template id for list and removal", () => {
    const inline = project();
    const fromFile = project();
    const template = { ...starterNext(), id: "fixture/team" };
    const ref = `${template.id}@${template.version}`;
    inline.installed.set(template.id, template);
    writeFileSync(
      join(fromFile.root, "team-template.json"),
      JSON.stringify(template),
    );

    const inlineImport = inline.templates.importTemplate({
      template: template.id,
      expectRevision: inline.config.show().revision,
    });
    const fileImport = fromFile.templates.importTemplate({
      template: "./team-template.json",
      expectRevision: fromFile.config.show().revision,
    });
    expect(inlineImport.template).toBe(ref);
    expect(fileImport.template).toBe(ref);
    expect(inline.config.show().templates).toEqual([
      expect.objectContaining({ template: ref }),
    ]);
    expect(fromFile.config.show().templates).toEqual([
      expect.objectContaining({ template: ref, source: "team-template.json" }),
    ]);
    expect(
      fromFile.templates
        .list()
        .templates.filter((entry) => entry.imported)
        .map(({ id, version, imported }) => ({ id, version, imported })),
    ).toEqual([
      {
        id: template.id,
        version: template.version,
        imported: ref,
      },
    ]);

    const removed = fromFile.templates.remove({
      template: template.id,
      expectRevision: fileImport.revision,
    });
    expect(removed.template).toBe(ref);
    expect(removed.removed).toEqual(fileImport.added);
    expect(fromFile.config.show().templates).toEqual([]);
  });

  test("a template file in the project imports like an installed one", () => {
    const p = project();
    writeFileSync(
      join(p.root, "team-template.json"),
      JSON.stringify(starterNext()),
    );
    const imported = p.templates.importTemplate({
      template: "./team-template.json",
      expectRevision: p.config.show().revision,
    });
    expect(imported.template).toBe("forge/starter@0.2.0");
    expect(
      failureOf(() =>
        p.templates.importTemplate({
          template: "../outside.json",
          expectRevision: imported.revision,
        }),
      )?.code,
    ).toBe("INPUT_INVALID");
  });

  test("template list shows installed templates and what is imported; an uninstalled import is still listed", () => {
    const p = project();
    const imported = p.templates.importTemplate({
      template: "forge/starter",
      verbose: true,
      expectRevision: p.config.show().revision,
    });
    expect(p.templates.list().templates).toEqual([
      expect.objectContaining({ id: "forge/delivery", imported: null }),
      expect.objectContaining({
        id: "forge/starter",
        imported: "forge/starter@0.1.0",
      }),
    ]);
    p.installed.delete("forge/starter");
    expect(p.templates.list().templates.at(-1)).toMatchObject({
      id: "forge/starter",
      imported: "forge/starter@0.1.0",
    });
    expect(imported.changes!.length).toBeGreaterThan(0);
  });

  test("removal by another exact ref is refused; the imported ref removes", () => {
    const p = project();
    const imported = p.templates.importTemplate({
      template: "forge/starter",
      expectRevision: p.config.show().revision,
    });
    const before = p.read();
    const stale = failureOf(() =>
      p.templates.remove({
        template: "forge/starter@9.9.9",
        expectRevision: imported.revision,
      }),
    );
    expect(stale?.code).toBe("INPUT_INVALID");
    expect(stale?.message).toContain("forge/starter@0.1.0");
    // refused: the import and its keys are untouched
    expect(p.read()).toBe(before);
    expect(p.config.show().templates).toEqual([
      expect.objectContaining({ template: "forge/starter@0.1.0" }),
    ]);
    expect(p.config.show().instances.map((i) => i.name)).toContain("memory");

    const removed = p.templates.remove({
      template: "forge/starter@0.1.0",
      expectRevision: imported.revision,
    });
    expect(removed.template).toBe("forge/starter@0.1.0");
    expect(p.config.show().templates).toEqual([]);
  });

  test("an unknown template names what is installed", () => {
    const p = project();
    const missing = failureOf(() =>
      p.templates.importTemplate({
        template: "io.github.alice/nope",
        expectRevision: p.config.show().revision,
      }),
    );
    expect(missing?.code).toBe("INPUT_INVALID");
    expect(missing?.message).toContain("io.github.alice/nope");
  });
});

test("installed JSON-suffixed references omit file provenance", () => {
  const p = project();
  const doc = { ...starter(), version: "1.0.0+build.json" };
  p.installed.set(doc.id, doc);
  const template = doc.id + "@" + doc.version;
  p.templates.importTemplate({ template });
  expect(p.templates.show({ template }).imported).not.toHaveProperty("source");
});
