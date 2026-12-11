import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildContextIndex,
  buildOrientPacket,
  formatOrientPacket,
  scanContextDocs,
  type ContextSource,
} from "../../../../src/blocks/work/context-docs/index.ts";
import {
  createFolderFiles,
  createMemoryFiles,
} from "../../../../src/blocks/project/files.ts";

setDefaultTimeout(30_000);

function source(
  path: string,
  id: string,
  kind: string,
  links: string,
  extra = "",
): ContextSource {
  return {
    path,
    text: `---\nid: ${id}\nkind: ${kind}\ntitle: ${id} title\nstatus: active\n${extra}links: [${links}]\nupdated: 2026-12-11\n---\nBody of ${id}.\n`,
  };
}

const packetSources: ContextSource[] = [
  source("memory-note.md", "note-z", "memory", "forge-1"),
  source("guide.md", "guide-a", "doc", "forge-1"),
  source("choice-b.md", "choice-b", "decision", "forge-1"),
  source("choice-a.md", "choice-a", "decision", "forge-1"),
  source("howto.md", "howto-a", "runbook", "forge-1"),
  source("contract.md", "contract-a", "spec", "forge-1"),
  source("other.md", "other-a", "doc", "forge-2"),
];

test("orient packet orders decisions, runbooks, specs, docs then memory by id", () => {
  const index = buildContextIndex(packetSources);
  const packet = buildOrientPacket(index, "forge-1");
  expect(packet.entries.map((entry) => entry.id)).toEqual([
    "choice-a",
    "choice-b",
    "howto-a",
    "contract-a",
    "guide-a",
    "note-z",
  ]);
  expect(packet.entries[0]?.uri).toBe("forge-context://decision/choice-a");
  expect(packet.truncated).toBe(false);
});

test("orient packet rendering is deterministic across index builds", () => {
  const first = formatOrientPacket(
    buildOrientPacket(buildContextIndex(packetSources), "forge-1"),
  );
  const second = formatOrientPacket(
    buildOrientPacket(
      buildContextIndex([...packetSources].reverse()),
      "forge-1",
    ),
  );
  expect(second).toBe(first);
  expect(first).toContain("## Decisions");
  expect(first).toContain(
    "[choice-a title](forge-context://decision/choice-a)",
  );
});

test("orient packet honours the entry bound and reports truncation", () => {
  const index = buildContextIndex(packetSources);
  const packet = buildOrientPacket(index, "forge-1", { maxEntries: 2 });
  expect(packet.entries.map((entry) => entry.id)).toEqual([
    "choice-a",
    "choice-b",
  ]);
  expect(packet.truncated).toBe(true);
  expect(formatOrientPacket(packet)).toContain("Truncated to 2 entries");
});

test("orient packet for an unlinked item is empty, not an error", () => {
  const index = buildContextIndex(packetSources);
  const packet = buildOrientPacket(index, "forge-404");
  expect(packet.entries).toEqual([]);
  expect(packet.truncated).toBe(false);
  expect(formatOrientPacket(packet)).toContain("No linked context docs");
});

test("index excludes secret-denied docs and reports the exclusion", () => {
  const index = buildContextIndex([
    source("open.md", "open-a", "doc", "forge-1"),
    source(
      "closed.md",
      "closed-a",
      "decision",
      "forge-1",
      "classification: secret-denied\n",
    ),
  ]);
  expect(index.byId.has("closed-a")).toBe(false);
  expect(index.diagnostics).toContainEqual({
    path: "closed.md",
    code: "secret-denied",
    message: expect.stringContaining("closed-a") as string,
  });
  const packet = buildOrientPacket(index, "forge-1");
  expect(packet.entries.map((entry) => entry.id)).toEqual(["open-a"]);
});

test("index keeps the first duplicate id in path order and diagnoses the rest", () => {
  const index = buildContextIndex([
    source("b/second.md", "dup-a", "doc", "forge-1"),
    source("a/first.md", "dup-a", "doc", "forge-1"),
  ]);
  expect(index.docs).toHaveLength(1);
  expect(index.byId.get("dup-a")?.path).toBe("a/first.md");
  expect(index.diagnostics).toContainEqual({
    path: "b/second.md",
    code: "duplicate-id",
    message: expect.stringContaining("a/first.md") as string,
  });
});

test("index skips invalid docs with a diagnostic instead of throwing", () => {
  const index = buildContextIndex([
    source("ok.md", "ok-a", "doc", "forge-1"),
    { path: "bad.md", text: "no frontmatter here\n" },
  ]);
  expect(index.docs.map((doc) => doc.id)).toEqual(["ok-a"]);
  expect(index.diagnostics).toContainEqual({
    path: "bad.md",
    code: "missing-frontmatter",
    message: expect.any(String) as string,
  });
});

test("scan respects the depth bound, ignores non-Markdown and never throws", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-context-docs-"));
  try {
    const context = join(root, "docs", "context");
    mkdirSync(join(context, "sub", "deep"), { recursive: true });
    writeFileSync(
      join(context, "top.md"),
      source("top.md", "top-a", "doc", "forge-1").text,
    );
    writeFileSync(
      join(context, "sub", "deep", "nested.md"),
      source("nested", "nested-a", "doc", "forge-1").text,
    );
    writeFileSync(join(context, "notes.txt"), "plain text\n");
    writeFileSync(join(context, "sub", "broken.md"), "no frontmatter\n");
    const reader = createFolderFiles(root);
    const shallow = scanContextDocs(reader, "docs/context", { maxDepth: 0 });
    expect(shallow.docs.map((doc) => doc.id)).toEqual(["top-a"]);
    const deep = scanContextDocs(reader, "docs/context", { maxDepth: 2 });
    expect(deep.docs.map((doc) => doc.id)).toEqual(["nested-a", "top-a"]);
    expect(deep.diagnostics).toContainEqual({
      path: "sub/broken.md",
      code: "missing-frontmatter",
      message: expect.any(String) as string,
    });
    const missing = scanContextDocs(reader, "docs/absent");
    expect(missing.docs).toEqual([]);
    expect(missing.diagnostics).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scan runs unchanged over an in-memory reader", () => {
  const reader = createMemoryFiles({
    "docs/context/top.md": source("top.md", "top-a", "doc", "forge-1").text,
    "docs/context/sub/deep/nested.md": source(
      "nested",
      "nested-a",
      "doc",
      "forge-1",
    ).text,
  });
  const index = scanContextDocs(reader, "docs/context", { maxDepth: 2 });
  expect(index.docs.map((doc) => doc.id)).toEqual(["nested-a", "top-a"]);
  expect(index.docs[0]?.path).toBe("sub/deep/nested.md");
});
