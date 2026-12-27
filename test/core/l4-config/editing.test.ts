import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readProject } from "../../../src/core/config/store.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  failureOf,
  type Fixture,
  makeProject,
  npmDetections,
} from "./lib/project.ts";

setDefaultTimeout(30_000);

const BROKEN = "blocks: [unclosed\n";

const open: Fixture[] = [];
function project(options: Parameters<typeof makeProject>[0] = {}): Fixture {
  const made = makeProject(options);
  open.push(made);
  return made;
}
afterEach(() => {
  for (const made of open.splice(0)) made.cleanup();
});

for (const existing of [false, true]) {
  test(`publish preserves a concurrent edit (existing=${existing})`, () => {
    const p = project({
      files: (real) => ({
        ...real,
        write(path, bytes, ...expected) {
          writeFileSync(join(p.root, path), "# manual");
          real.write(path, bytes, ...expected);
        },
      }),
    });
    if (existing)
      p.env.files.createExclusive(
        ".forge/config.yaml",
        new TextEncoder().encode("# initial"),
      );
    const expectRevision = p.config.show().revision;
    const failure = failureOf(() =>
      p.config.apply({
        patch: [{ op: "set", path: "check.commands.test", value: "make test" }],
        expectRevision,
      }),
    );
    expect(failure?.code).toBe("REVISION_CONFLICT");
    expect(p.read()).toBe("# manual");
  }, 30000);
}

test("config read errors omit the project root", () => {
  const p = project();
  p.env.files.write(".forge/config.yaml", new TextEncoder().encode(BROKEN));
  const error = readProject({ ...p.env, projectRoot: p.root }).unreadable;
  expect(error?.message).toContain(".forge/config.yaml");
  expect(error?.message).not.toContain(p.root);
}, 30000);

describe("sparse edits (behaviours kept from the old config writer)", () => {
  for (const value of ["invalid", [], null]) {
    test(`apply rejects ${JSON.stringify(value)} at /blocks without changing the file`, () => {
      const p = project();
      const initial = p.config.apply({
        patch: [{ op: "set", path: "check.commands.test", value: "make test" }],
        expectRevision: p.config.show().revision,
      });
      const before = p.read();
      const failure = failureOf(() =>
        p.config.apply({
          patch: [{ op: "set", path: "/blocks", value }],
          expectRevision: initial.revision,
        }),
      );
      expect(failure?.code).toBe("INPUT_INVALID");
      expect(failure?.pointer).toBe("/blocks");
      expect(p.read()).toBe(before);
      expect(p.config.show().revision).toBe(initial.revision);
    });
  }

  test("a key containing dots stays one key when addressed by pointer", () => {
    const p = project();
    p.config.apply({
      patch: [
        {
          op: "set",
          path: "/blocks/check/config/commands/test.unit",
          value: "make unit",
        },
      ],
      expectRevision: p.config.show().revision,
    });
    expect(p.config.show().effective).toMatchObject({
      blocks: { check: { config: { commands: { "test.unit": "make unit" } } } },
    });
  });

  test("an edit keeps every sibling key", () => {
    const p = project();
    let revision = p.config.apply({
      patch: [{ op: "set", path: "check.commands.test", value: "a" }],
      expectRevision: p.config.show().revision,
    }).revision;
    revision = p.config.apply({
      patch: [{ op: "set", path: "check.commands.lint", value: "b" }],
      expectRevision: revision,
    }).revision;
    p.config.apply({
      patch: [{ op: "set", path: "git.base", value: "main" }],
      expectRevision: revision,
    });
    expect(p.config.show().effective).toMatchObject({
      blocks: {
        check: { config: { commands: { test: "a", lint: "b" } } },
        git: { config: { base: "main" } },
      },
    });
  });

  test("removing a key prunes the objects it leaves empty, and nothing configured removes the file", () => {
    const p = project();
    const set = p.config.apply({
      patch: [{ op: "set", path: "check.commands.test", value: "a" }],
      expectRevision: p.config.show().revision,
    });
    const pruned = p.config.apply({
      patch: [{ op: "remove", path: "check.commands.test" }],
      expectRevision: set.revision,
    });
    expect(p.config.show().effective).toEqual({
      blocks: { check: { source: { builtin: "forge/check" } } },
    });
    const gone = p.config.apply({
      patch: [{ op: "remove", path: "/blocks/check" }],
      expectRevision: pruned.revision,
    });
    expect(gone.fileRemoved).toBe(true);
    expect(p.read()).toBeUndefined();
  });

  test("a malformed path, an empty patch and edits to provenance records are refused", () => {
    const p = project();
    const { revision } = p.config.show();
    expect(
      failureOf(() =>
        p.config.apply({
          patch: [{ op: "set", path: "check", value: 1 }],
          expectRevision: revision,
        }),
      )?.code,
    ).toBe("INPUT_INVALID");
    expect(
      failureOf(() =>
        p.config.apply({
          patch: [{ op: "set", path: "a..b", value: 1 }],
          expectRevision: revision,
        }),
      )?.code,
    ).toBe("INPUT_INVALID");
    expect(
      failureOf(() => p.config.apply({ patch: [], expectRevision: revision }))
        ?.code,
    ).toBe("INPUT_INVALID");
    expect(
      failureOf(() =>
        p.config.apply({
          patch: [{ op: "set", path: "/owners", value: {} }],
          expectRevision: revision,
        }),
      )?.message,
    ).toContain("managed by Forge");
    expect(
      failureOf(() =>
        p.config.apply({
          patch: [{ op: "set", path: "", value: {} }],
          expectRevision: revision,
        }),
      )?.code,
    ).toBe("INPUT_INVALID");
  });

  test("two first writers racing to create the config: exactly one wins", () => {
    const p = project();
    const { revision } = p.config.show();
    const results = ["first", "second"].map(
      (value) =>
        failureOf(() =>
          p.config.apply({
            patch: [{ op: "set", path: "check.commands.test", value: value }],
            expectRevision: revision,
          }),
        )?.code ?? "OK",
    );
    expect(results).toEqual(["OK", "REVISION_CONFLICT"]);
    expect(p.config.explain({ path: "check.commands.test" }).value).toBe(
      "first",
    );
  });

  test("a whole patch applies as one edit", () => {
    const p = project();
    const written = p.config.apply({
      patch: [
        {
          op: "set",
          path: "/blocks/mine/source",
          value: { path: "blocks/mine" },
        },
        { op: "set", path: "mine.level", value: 3 },
        { op: "set", path: "/mcp/budget", value: 12 },
      ],
      expectRevision: p.config.show().revision,
    });
    expect(written.changes.map((c) => c.pointer)).toEqual([
      "/blocks/mine/config/level",
      "/blocks/mine/source",
      "/mcp/budget",
    ]);
  });
});

describe("preview and a broken file", () => {
  test("preview shows the exact text and changes without writing; an invalid patch is reported, not thrown", () => {
    const p = project();
    const preview = p.config.preview({
      patch: [{ op: "set", path: "check.commands.test", value: "make test" }],
    });
    expect(preview.valid).toBe(true);
    expect(preview.text).toContain("make test");
    expect(preview.changes).toEqual([
      { pointer: "/blocks/check/config/commands/test", after: "make test" },
      { pointer: "/blocks/check/source", after: { builtin: "forge/check" } },
    ]);
    const bad = p.config.preview({
      patch: [{ op: "set", path: "/nope", value: 1 }],
    });
    expect(bad.valid).toBe(false);
    expect(bad.error?.code).toBe("INPUT_INVALID");
    expect(p.read()).toBeUndefined();
    // applying what preview showed writes exactly that text
    p.config.apply({
      patch: [{ op: "set", path: "check.commands.test", value: "make test" }],
      expectRevision: preview.revision,
    });
    expect(p.read()).toBe(preview.text ?? "");
  });

  test("applying the derived values writes them into the project so they stop depending on detection", () => {
    let detections = npmDetections();
    const p = project({ detections: () => detections });
    const mine = p.config.apply({
      patch: [{ op: "set", path: "check.commands.test", value: "pnpm test" }],
      expectRevision: p.config.show().revision,
    });
    p.config.apply({
      patch: [
        { op: "set", path: "check.commands.lint", value: "npm run lint" },
        { op: "set", path: "check.packageManager", value: "npm" },
        { op: "set", path: "git.hookManager", value: "pre-commit" },
      ],
      expectRevision: mine.revision,
    });
    detections = [];
    const shown = p.config.show();
    expect(shown.values.every((v) => v.layer === "project")).toBe(true);
    expect(shown.effective).toMatchObject({
      blocks: {
        check: {
          config: { commands: { test: "pnpm test", lint: "npm run lint" } },
        },
        git: { config: { hookManager: "pre-commit" } },
      },
    });
  });

  test("apply refuses a value for an instance nobody can name a source for", () => {
    const p = project();
    const failure = failureOf(() =>
      p.config.apply({
        patch: [{ op: "set", path: "/blocks/thirdparty/config/x", value: 1 }],
        expectRevision: p.config.show().revision,
      }),
    );
    expect(failure?.code).toBe("INPUT_INVALID");
    expect(p.read()).toBeUndefined();
  });

  test("a hand-broken file is reported by show and refuses edits with a repair", () => {
    const p = project();
    p.config.apply({
      patch: [{ op: "set", path: "check.commands.test", value: "a" }],
      expectRevision: p.config.show().revision,
    });
    writeFileSync(join(p.root, ".forge/config.yaml"), BROKEN);
    const shown = p.config.show();
    expect(shown.configured).toBe(true);
    expect(shown.problems[0]).toContain("not valid strict YAML");
    const refused = failureOf(() =>
      p.config.apply({
        patch: [{ op: "set", path: "check.commands.test", value: "b" }],
        expectRevision: shown.revision,
      }),
    );
    expect(refused?.code).toBe("INPUT_INVALID");
    expect(p.read()).toBe(BROKEN);
  });
});
