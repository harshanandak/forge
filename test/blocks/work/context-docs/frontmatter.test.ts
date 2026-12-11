import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseContextFrontmatter } from "../../../../src/blocks/work/context-docs/frontmatter.ts";
import {
  CONTEXT_CLASSIFICATIONS,
  CONTEXT_DOC_KINDS,
  CONTEXT_ID_PATTERN,
} from "../../../../src/blocks/work/context-docs/types.ts";

setDefaultTimeout(30_000);

function docText(frontmatter: string, body = "Body text."): string {
  return `---\n${frontmatter}\n---\n${body}\n`;
}

const complete = [
  "id: queue-retry",
  "kind: decision",
  "title: Retry the queue drain once",
  "status: active",
  "links: [forge-2728, queue-overview]",
  "updated: 2026-12-11",
].join("\n");

test("frontmatter parses a complete doc and defaults classification to internal", () => {
  const result = parseContextFrontmatter(docText(complete));
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.id).toBe("queue-retry");
  expect(result.value.kind).toBe("decision");
  expect(result.value.title).toBe("Retry the queue drain once");
  expect(result.value.classification).toBe("internal");
  expect(result.value.links).toEqual(["forge-2728", "queue-overview"]);
  expect(result.value.updated).toBe("2026-12-11");
  expect(result.value.body).toContain("Body text.");
});

test("frontmatter parses CRLF files and block lists", () => {
  const lines = [
    "---",
    "id: crlf-doc",
    "kind: runbook",
    'title: "Ship it: safely"',
    "status: active",
    "classification: public",
    "links:",
    "  - forge-2728",
    "  - other-doc",
    "updated: 2026-12-11T09:30:00Z",
    "---",
    "# Heading",
    "",
    "First paragraph stays.",
  ];
  const result = parseContextFrontmatter(lines.join("\r\n") + "\r\n");
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.title).toBe("Ship it: safely");
  expect(result.value.classification).toBe("public");
  expect(result.value.links).toEqual(["forge-2728", "other-doc"]);
});

test("frontmatter keeps a block list open across a blank line", () => {
  const lines = [
    "id: blank-line-doc",
    "kind: doc",
    "title: Blank lines inside lists",
    "status: active",
    "links:",
    "  - forge-2728",
    "",
    "  - other-doc",
    "updated: 2026-12-11",
  ];
  const result = parseContextFrontmatter(docText(lines.join("\n")));
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.links).toEqual(["forge-2728", "other-doc"]);
});

test("frontmatter rejects a title over the schema max length", () => {
  const result = parseContextFrontmatter(
    docText(
      complete.replace(
        "title: Retry the queue drain once",
        `title: ${"x".repeat(201)}`,
      ),
    ),
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.message).toContain("title");
  expect(result.message).toContain("200");
});

test("frontmatter rejects a status over the schema max length", () => {
  const result = parseContextFrontmatter(
    docText(complete.replace("status: active", `status: ${"a".repeat(65)}`)),
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.message).toContain("status");
  expect(result.message).toContain("64");
});

test("frontmatter rejects an updated value over the schema max length", () => {
  const result = parseContextFrontmatter(
    docText(
      complete.replace(
        "updated: 2026-12-11",
        `updated: 2026-12-11T09:30:00.${"0".repeat(50)}Z`,
      ),
    ),
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.message).toContain("updated");
  expect(result.message).toContain("64");
});

test("frontmatter rejects duplicate links instead of deduplicating them", () => {
  const result = parseContextFrontmatter(
    docText(
      complete.replace(
        "links: [forge-2728, queue-overview]",
        "links: [forge-2728, queue-overview, forge-2728]",
      ),
    ),
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.message).toContain("links");
  expect(result.message).toContain("duplicate");
});

test("frontmatter rejects links over the schema maxItems bound of 64", () => {
  const atBound = Array.from({ length: 64 }, (_, i) => `link-${i}`).join(", ");
  const overBound = Array.from({ length: 65 }, (_, i) => `link-${i}`).join(
    ", ",
  );
  const accepted = parseContextFrontmatter(
    docText(
      complete.replace(
        "links: [forge-2728, queue-overview]",
        `links: [${atBound}]`,
      ),
    ),
  );
  expect(accepted.ok).toBe(true);
  const result = parseContextFrontmatter(
    docText(
      complete.replace(
        "links: [forge-2728, queue-overview]",
        `links: [${overBound}]`,
      ),
    ),
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.message).toContain("links");
  expect(result.message).toContain("64");
});

test("frontmatter without a fence is missing-frontmatter, never a throw", () => {
  const result = parseContextFrontmatter("# Just a heading\n");
  expect(result).toEqual({
    ok: false,
    code: "missing-frontmatter",
    message: expect.any(String) as string,
  });
});

test("frontmatter with an unclosed fence is invalid-frontmatter", () => {
  const result = parseContextFrontmatter("---\nid: x\n");
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.code).toBe("invalid-frontmatter");
});

test("frontmatter rejects an unknown kind and names the allowed kinds", () => {
  const result = parseContextFrontmatter(
    docText(complete.replace("kind: decision", "kind: poster")),
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.message).toContain("kind");
  expect(result.message).toContain("decision");
});

test("frontmatter rejects a missing title", () => {
  const result = parseContextFrontmatter(
    docText(complete.replace("title: Retry the queue drain once\n", "")),
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.message).toContain("title");
});

test("frontmatter rejects scalar links because links is a list", () => {
  const result = parseContextFrontmatter(
    docText(
      complete.replace(
        "links: [forge-2728, queue-overview]",
        "links: forge-2728",
      ),
    ),
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.message).toContain("links");
});

test("frontmatter rejects a duplicated key", () => {
  const result = parseContextFrontmatter(docText(`${complete}\ntitle: Again`));
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.message).toContain("duplicate");
});

test("frontmatter rejects a non-ISO updated value", () => {
  const result = parseContextFrontmatter(
    docText(complete.replace("updated: 2026-12-11", "updated: yesterday")),
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.message).toContain("updated");
});

test("frontmatter ignores unknown fields so docs can carry extra metadata", () => {
  const result = parseContextFrontmatter(
    docText(`${complete}\nowner: queue-team`),
  );
  expect(result.ok).toBe(true);
});

test("the context-doc schema enums match the library constants", () => {
  const schema = JSON.parse(
    readFileSync(
      new URL("../../../../schemas/context-doc.json", import.meta.url),
      "utf8",
    ),
  ) as {
    properties: Record<
      string,
      { enum?: string[]; default?: unknown; pattern?: string }
    >;
    required: string[];
  };
  expect(schema.properties.kind?.enum).toEqual([...CONTEXT_DOC_KINDS]);
  expect(schema.properties.classification?.enum).toEqual([
    ...CONTEXT_CLASSIFICATIONS,
  ]);
  expect(schema.properties.classification?.default).toBe("internal");
  expect(schema.properties.id?.pattern).toBe(CONTEXT_ID_PATTERN.source);
  for (const field of ["id", "kind", "title", "status", "updated"]) {
    expect(schema.required).toContain(field);
  }
});
