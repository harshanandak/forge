import { expect, setDefaultTimeout, test } from "bun:test";
import { SchemaRegistry } from "../../../../src/contract/schema.ts";
import schema from "../../../../schemas/context-doc.json" with { type: "json" };
import {
  excerptFromBody,
  parseContextFrontmatter,
  scanContextDocs,
  type ContextDocReader,
} from "../../../../src/blocks/work/context-docs/index.ts";

setDefaultTimeout(30_000);

const fields = { id: "x", kind: "doc", title: "X", status: "active" };
function doc(updated: string): string {
  return `---\nid: x\nkind: doc\ntitle: X\nstatus: active\nupdated: ${updated}\n---\nBody`;
}

const reader: ContextDocReader = {
  list: () => ["x.md"],
  isDirectory: () => false,
  isSymlink: () => false,
  read: () => doc("2026-01-01"),
};

for (const root of ["/", "C:/"]) {
  test(`preserves absolute scan root ${root}`, () => {
    const paths: string[] = [];
    const index = scanContextDocs(
      {
        ...reader,
        list(path) {
          paths.push(path);
          return ["x.md"];
        },
        read(path) {
          paths.push(path);
          return doc("2026-01-01");
        },
      },
      root,
    );
    expect(paths).toEqual([root, root + "x.md"]);
    expect(index.docs[0]?.path).toBe("x.md");
  });
}

const registry = new SchemaRegistry([schema]);
for (const updated of [
  "2026-99-99",
  "1900-02-29",
  "2026-04-31T12:00Z",
  "2026-01-01T25:00",
  "2000-02-29",
  "2024-02-29T23:59:59.1+05:30",
]) {
  test(`parser and schema validate ${updated}`, () => {
    const valid = updated.startsWith("2000") || updated.startsWith("2024");
    expect([
      parseContextFrontmatter(doc(updated)).ok,
      registry.validate(schema.$id, { ...fields, updated }).length === 0,
    ]).toEqual([valid, valid]);
  });
}

test("rejects a nested required key", () => {
  expect(
    parseContextFrontmatter(
      doc("2026-01-01").replace("title:", "parent:\n  title:"),
    ).ok,
  ).toBe(false);
});

test("excerpt counts Unicode code points", () => {
  expect(excerptFromBody("a🚀bc", 3)).toBe("a🚀…");
});

test("non-Markdown entries consume the traversal budget", () => {
  const index = scanContextDocs(
    { ...reader, list: () => ["a.txt", "x.md"] },
    "/",
    { maxFiles: 1 },
  );
  expect(index.docs).toHaveLength(0);
  expect(index.diagnostics[0]?.code).toBe("scan-limit");
});

test("passes the byte budget to the reader before reading", () => {
  const limits: unknown[] = [];
  scanContextDocs(
    {
      ...reader,
      read(...args) {
        limits.push(args.at(1));
        return undefined;
      },
    },
    "/",
    { maxFileBytes: 17 },
  );
  expect(limits).toEqual([17]);
});
