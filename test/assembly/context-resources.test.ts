import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createContextDocReader,
  createContextResources,
  createProjectContextResources,
} from "../../src/assembly/context-resources.ts";
import { createMemoryFiles } from "../../src/blocks/project/files.ts";
import {
  buildContextIndex,
  buildOrientPacket,
  formatOrientPacket,
  type ContextDocReader,
  type ContextSource,
} from "../../src/blocks/work/context-docs/index.ts";

setDefaultTimeout(30_000);

function docText(id: string, kind: string, links: string, extra = ""): string {
  return `---\nid: ${id}\nkind: ${kind}\ntitle: ${id} title\nstatus: active\n${extra}links: [${links}]\nupdated: 2026-12-11\n---\nBody of ${id}.\n`;
}

const guideText = docText("guide-a", "doc", "forge-1");
const choiceText = docText("choice-a", "decision", "forge-1");
const closedText = docText(
  "closed-a",
  "decision",
  "forge-1",
  "classification: secret-denied\n",
);
const otherText = docText("other-a", "doc", "forge-2");

const sources: ContextSource[] = [
  { path: "guide.md", text: guideText },
  { path: "choice.md", text: choiceText },
  { path: "closed.md", text: closedText },
  { path: "other.md", text: otherText },
];

function memoryReader(
  tree: Readonly<Record<string, string>>,
): ContextDocReader {
  return { ...createMemoryFiles(tree), isSymlink: () => false };
}

function providerTree(): Record<string, string> {
  return {
    "docs/context/guide.md": guideText,
    "docs/context/choice.md": choiceText,
    "docs/context/closed.md": closedText,
    "docs/context/other.md": otherText,
  };
}

test("context resource list includes every indexed doc uri and excludes secret-denied docs", async () => {
  const provider = createContextResources(memoryReader(providerTree()));
  expect(await provider.list()).toEqual([
    {
      uri: "forge-context://decision/choice-a",
      name: "choice-a title",
      mimeType: "text/markdown",
    },
    {
      uri: "forge-context://doc/guide-a",
      name: "guide-a title",
      mimeType: "text/markdown",
    },
    {
      uri: "forge-context://doc/other-a",
      name: "other-a title",
      mimeType: "text/markdown",
    },
  ]);
});

test("context resource read returns the full Markdown of an indexed doc", async () => {
  const provider = createContextResources(memoryReader(providerTree()));
  expect(await provider.read("forge-context://doc/guide-a")).toBe(guideText);
  expect(await provider.read("forge-context://decision/choice-a")).toBe(
    choiceText,
  );
});

test("context resource read returns not-found for secret-denied, unknown and kind-mismatched docs", async () => {
  const provider = createContextResources(memoryReader(providerTree()));
  expect(
    await provider.read("forge-context://decision/closed-a"),
  ).toBeUndefined();
  expect(await provider.read("forge-context://doc/missing-a")).toBeUndefined();
  expect(
    await provider.read("forge-context://decision/guide-a"),
  ).toBeUndefined();
  expect(await provider.read("forge-context://orient")).toBeUndefined();
  expect(await provider.read("skill://review/SKILL.md")).toBeUndefined();
});

test("context orient read returns the formatted packet for linked docs without secret-denied entries", async () => {
  const provider = createContextResources(memoryReader(providerTree()));
  const expected = formatOrientPacket(
    buildOrientPacket(buildContextIndex(sources), "forge-1"),
  );
  const actual = await provider.read("forge-context://orient/forge-1");
  expect(actual).toBe(expected);
  expect(actual).not.toContain("closed-a");
});

test("context orient read for an item with no linked docs returns the empty packet, not not-found", async () => {
  const provider = createContextResources(memoryReader(providerTree()));
  const actual = await provider.read("forge-context://orient/forge-404");
  expect(actual).toContain("No linked context docs");
  expect(actual).toContain("# Orient packet for forge-404");
});

test("context orient read returns not-found for malformed orient uris", async () => {
  const provider = createContextResources(memoryReader(providerTree()));
  expect(await provider.read("forge-context://orient/")).toBeUndefined();
  expect(
    await provider.read("forge-context://orient/forge-1/extra"),
  ).toBeUndefined();
  expect(
    await provider.read("forge-context://orient/forge-1?x=1"),
  ).toBeUndefined();
  expect(
    await provider.read("forge-context://orient/forge-1#part"),
  ).toBeUndefined();
});

test("context resources over a missing docs directory list nothing and still answer orient reads", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-context-resources-"));
  try {
    const provider = createProjectContextResources(root);
    expect(await provider.list()).toEqual([]);
    expect(await provider.read("forge-context://doc/guide-a")).toBeUndefined();
    expect(await provider.read("forge-context://orient/forge-1")).toContain(
      "No linked context docs",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("context resources over a real folder serve docs and drop a doc rewritten as secret-denied", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-context-resources-"));
  try {
    const folder = join(root, "docs", "context");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "guide.md"), guideText);
    const provider = createProjectContextResources(root);
    expect((await provider.list()).map((entry) => entry.uri)).toEqual([
      "forge-context://doc/guide-a",
    ]);
    expect(await provider.read("forge-context://doc/guide-a")).toBe(guideText);
    writeFileSync(
      join(folder, "guide.md"),
      docText("guide-a", "doc", "forge-1", "classification: secret-denied\n"),
    );
    expect(await provider.list()).toEqual([]);
    expect(await provider.read("forge-context://doc/guide-a")).toBeUndefined();
    expect(await provider.read("forge-context://orient/forge-1")).not.toContain(
      "guide-a",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("context resources exclude symlinked docs under the scan root", async () => {
  const linkedText = docText("linked-a", "doc", "forge-1");
  const reader: ContextDocReader = {
    ...memoryReader({
      "docs/context/guide.md": guideText,
      "docs/context/linked.md": linkedText,
    }),
    isSymlink(path) {
      return path === "docs/context/linked.md";
    },
  };
  const provider = createContextResources(reader);
  expect((await provider.list()).map((entry) => entry.uri)).toEqual([
    "forge-context://doc/guide-a",
  ]);
  expect(await provider.read("forge-context://doc/linked-a")).toBeUndefined();
});

test("context orient read rejects targets outside the issue-id character set", async () => {
  const provider = createContextResources(memoryReader(providerTree()));
  for (const uri of [
    "forge-context://orient/forge%2D1",
    "forge-context://orient/forge 1",
    "forge-context://orient/forge-1#part",
    `forge-context://orient/${"a".repeat(129)}`,
  ])
    expect(await provider.read(uri), uri).toBeUndefined();
  const longest = "a".repeat(128);
  expect(await provider.read(`forge-context://orient/${longest}`)).toContain(
    `# Orient packet for ${longest}`,
  );
});

test("context resources exclude an oversized doc from list, read and orient", async () => {
  const oversizedText = `${docText("oversized-a", "doc", "forge-1")}${"x".repeat(1_048_577)}\n`;
  const provider = createContextResources(
    memoryReader({
      "docs/context/guide.md": guideText,
      "docs/context/oversized.md": oversizedText,
    }),
  );
  expect((await provider.list()).map((entry) => entry.uri)).toEqual([
    "forge-context://doc/guide-a",
  ]);
  expect(
    await provider.read("forge-context://doc/oversized-a"),
  ).toBeUndefined();
  expect(await provider.read("forge-context://orient/forge-1")).not.toContain(
    "oversized-a",
  );
});

test("context resources recheck symlink status on the read path before reading", async () => {
  let inspections = 0;
  const reader: ContextDocReader = {
    ...memoryReader({ "docs/context/guide.md": guideText }),
    isSymlink(path) {
      if (path !== "docs/context/guide.md") return false;
      inspections += 1;
      return inspections > 1;
    },
  };
  const provider = createContextResources(reader);
  expect(await provider.read("forge-context://doc/guide-a")).toBeUndefined();
  expect(inspections).toBeGreaterThan(1);
});

test("context doc reader fails closed when lstat errors", () => {
  const reader = createContextDocReader("/nonexistent-forge-context-root");
  expect(reader.isSymlink("docs/context/missing.md")).toBe(true);
});

test("context resources exclude docs whose symlink inspection throws", async () => {
  const reader: ContextDocReader = {
    ...memoryReader({
      "docs/context/guide.md": guideText,
      "docs/context/linked.md": docText("linked-a", "doc", "forge-1"),
    }),
    isSymlink(path) {
      if (path === "docs/context/linked.md") throw new Error("lstat failed");
      return false;
    },
  };
  const provider = createContextResources(reader);
  expect((await provider.list()).map((entry) => entry.uri)).toEqual([
    "forge-context://doc/guide-a",
  ]);
  expect(await provider.read("forge-context://doc/linked-a")).toBeUndefined();
});
