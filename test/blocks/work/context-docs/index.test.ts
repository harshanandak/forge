import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildContextIndex,
  buildOrientPacket,
  formatOrientPacket,
  scanContextDocs,
  type ContextDocReader,
  type ContextSource,
  type OrientPacket,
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

function scanReader(
  files: Readonly<Record<string, string>>,
  options: {
    readonly unreadable?: ReadonlySet<string>;
    readonly statFailures?: ReadonlySet<string>;
  } = {},
): {
  readonly reader: ContextDocReader;
  readonly readCalls: string[];
  readonly listCalls: string[];
} {
  const paths = Object.keys(files);
  const directories = new Set<string>();
  for (const path of paths) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      directories.add(parts.slice(0, i).join("/"));
    }
  }
  const readCalls: string[] = [];
  const listCalls: string[] = [];
  const reader: ContextDocReader = {
    list(directory) {
      listCalls.push(directory);
      const prefix = `${directory}/`;
      const names = new Set<string>();
      for (const path of [...paths, ...directories]) {
        if (!path.startsWith(prefix)) continue;
        const name = path.slice(prefix.length).split("/")[0];
        if (name !== undefined && name !== "") names.add(name);
      }
      return [...names].sort();
    },
    isDirectory(path) {
      if (options.statFailures?.has(path) === true) {
        throw new Error(`stat failed for ${path}`);
      }
      return directories.has(path);
    },
    read(path) {
      readCalls.push(path);
      if (options.unreadable?.has(path) === true) return undefined;
      return files[path];
    },
  };
  return { reader, readCalls, listCalls };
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

test("orient packet with a zero entry bound reports truncation without claiming no linked docs", () => {
  const index = buildContextIndex(packetSources);
  const packet = buildOrientPacket(index, "forge-1", { maxEntries: 0 });
  expect(packet.entries).toEqual([]);
  expect(packet.truncated).toBe(true);
  const rendered = formatOrientPacket(packet);
  expect(rendered).toContain("Truncated to 0 entries");
  expect(rendered).not.toContain("No linked context docs");
});

test("orient packet rendering escapes brackets and backslashes and strips newlines from titles", () => {
  const packet: OrientPacket = {
    issue: "forge-1",
    truncated: false,
    entries: [
      {
        uri: "forge-context://doc/escape-a",
        id: "escape-a",
        kind: "doc",
        title: "A [B] \\ C\nD\r\nE",
        status: "active",
        classification: "internal",
        updated: "2026-12-11",
        path: "escape.md",
        excerpt: "",
      },
    ],
  };
  expect(formatOrientPacket(packet)).toContain(
    "- [A \\[B\\] \\\\ C D E](forge-context://doc/escape-a)",
  );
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
  expect(index.docs.map((doc) => doc.id)).toEqual(["open-a"]);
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

test("scan diagnoses an entry whose isDirectory check throws instead of silently skipping it", () => {
  const { reader } = scanReader(
    {
      "docs/context/a.md": source("a.md", "scan-a", "doc", "forge-1").text,
      "docs/context/broken.md": source(
        "broken.md",
        "broken-a",
        "doc",
        "forge-1",
      ).text,
      "docs/context/z.md": source("z.md", "scan-z", "doc", "forge-1").text,
    },
    { statFailures: new Set(["docs/context/broken.md"]) },
  );
  const index = scanContextDocs(reader, "docs/context");
  expect(index.docs.map((doc) => doc.id)).toEqual(["scan-a", "scan-z"]);
  expect(index.diagnostics).toContainEqual({
    path: "broken.md",
    code: "unreadable",
    message: expect.stringContaining("docs/context/broken.md") as string,
  });
});

test("scan counts unreadable files toward maxFiles and stops reading further files", () => {
  const { reader, readCalls } = scanReader(
    {
      "docs/context/a.md": source("a.md", "count-a", "doc", "forge-1").text,
      "docs/context/b.md": source("b.md", "count-b", "doc", "forge-1").text,
      "docs/context/sub/c.md": source("sub/c.md", "count-c", "doc", "forge-1")
        .text,
    },
    { unreadable: new Set(["docs/context/a.md"]) },
  );
  const index = scanContextDocs(reader, "docs/context", { maxFiles: 1 });
  expect(index.docs).toEqual([]);
  expect(readCalls).toEqual(["docs/context/a.md"]);
  expect(index.diagnostics).toContainEqual({
    path: "a.md",
    code: "unreadable",
    message: expect.any(String) as string,
  });
  expect(index.diagnostics).toContainEqual({
    path: "docs/context",
    code: "scan-limit",
    message: expect.any(String) as string,
  });
});

test("scan counts oversized files toward maxFiles and stops reading further files", () => {
  const { reader, readCalls } = scanReader({
    "docs/context/a.md": source("a.md", "big-a", "doc", "forge-1").text,
    "docs/context/b.md": source("b.md", "big-b", "doc", "forge-1").text,
  });
  const index = scanContextDocs(reader, "docs/context", {
    maxFiles: 1,
    maxFileBytes: 10,
  });
  expect(index.docs).toEqual([]);
  expect(readCalls).toEqual(["docs/context/a.md"]);
  expect(index.diagnostics).toContainEqual({
    path: "a.md",
    code: "too-large",
    message: expect.any(String) as string,
  });
  expect(index.diagnostics).toContainEqual({
    path: "docs/context",
    code: "scan-limit",
    message: expect.any(String) as string,
  });
});

test("scan stops traversal instead of listing later directories once maxFiles is passed", () => {
  const { reader, readCalls, listCalls } = scanReader({
    "docs/context/a.md": source("a.md", "stop-a", "doc", "forge-1").text,
    "docs/context/b.md": source("b.md", "stop-b", "doc", "forge-1").text,
    "docs/context/sub/c.md": source("sub/c.md", "stop-c", "doc", "forge-1")
      .text,
  });
  const index = scanContextDocs(reader, "docs/context", { maxFiles: 1 });
  expect(index.docs.map((doc) => doc.id)).toEqual(["stop-a"]);
  expect(readCalls).toEqual(["docs/context/a.md"]);
  expect(listCalls).not.toContain("docs/context/sub");
  expect(index.diagnostics).toContainEqual({
    path: "docs/context",
    code: "scan-limit",
    message: expect.any(String) as string,
  });
});
