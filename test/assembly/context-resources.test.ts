import { expect, setDefaultTimeout, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildProjectOrientPacket,
  CONTEXT_DOCS_ROOT,
  createContextDocReader,
  createContextResources,
  createProjectContextResources,
  type IssueSpelling,
} from "../../src/assembly/context-resources.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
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

function fileLinkProbe():
  { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const probe = mkdtempSync(join(tmpdir(), "forge-context-file-link-probe-"));
  try {
    writeFileSync(join(probe, "target.md"), guideText);
    symlinkSync(join(probe, "target.md"), join(probe, "link.md"), "file");
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM") throw error;
    return { ok: false, reason: "file symlink creation denied with EPERM" };
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const fileLinkProbeResult = fileLinkProbe();
const fileLinkTest = fileLinkProbeResult.ok ? test : test.skip;

fileLinkTest(
  fileLinkProbeResult.ok
    ? "context doc reader refuses a file swapped for a symlink between validation and open"
    : `context doc reader refuses a file swapped for a symlink between validation and open (skipped: ${fileLinkProbeResult.reason})`,
  () => {
    const sandbox = mkdtempSync(join(tmpdir(), "forge-context-swap-link-"));
    try {
      const projectRoot = join(sandbox, "project");
      const folder = join(projectRoot, "docs", "context");
      mkdirSync(folder, { recursive: true });
      const guidePath = join(folder, "guide.md");
      writeFileSync(guidePath, guideText);
      const secretPath = join(sandbox, "secret.md");
      writeFileSync(secretPath, docText("secret-a", "doc", "forge-1"));
      let swapped = false;
      const reader = createContextDocReader(projectRoot, {
        beforeOpen() {
          if (swapped) return;
          swapped = true;
          rmSync(guidePath);
          symlinkSync(secretPath, guidePath, "file");
        },
      });
      expect(reader.isSymlink("docs/context/guide.md")).toBe(false);
      expect(reader.read("docs/context/guide.md")).toBeUndefined();
      expect(swapped).toBe(true);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  },
  30_000,
);

test("context doc reader refuses a file swapped for a hard link to another file between validation and open", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-context-swap-hardlink-"));
  try {
    const projectRoot = join(sandbox, "project");
    const folder = join(projectRoot, "docs", "context");
    mkdirSync(folder, { recursive: true });
    const guidePath = join(folder, "guide.md");
    writeFileSync(guidePath, guideText);
    const secretPath = join(sandbox, "secret.md");
    writeFileSync(
      secretPath,
      docText("secret-a", "doc", "forge-1", "classification: secret-denied\n"),
    );
    let swapped = false;
    const reader = createContextDocReader(projectRoot, {
      beforeOpen() {
        if (swapped) return;
        swapped = true;
        rmSync(guidePath);
        linkSync(secretPath, guidePath);
      },
    });
    expect(reader.isSymlink("docs/context/guide.md")).toBe(false);
    expect(reader.read("docs/context/guide.md")).toBeUndefined();
    expect(swapped).toBe(true);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("context doc reader fails closed when lstat errors", () => {
  const reader = createContextDocReader("/nonexistent-forge-context-root");
  expect(reader.isSymlink("docs/context/missing.md")).toBe(true);
});

function folderLinkProbe():
  { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const probe = mkdtempSync(join(tmpdir(), "forge-context-link-probe-"));
  try {
    mkdirSync(join(probe, "target"));
    symlinkSync(
      join(probe, "target"),
      join(probe, "link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM") throw error;
    return { ok: false, reason: "folder symlink creation denied with EPERM" };
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const ancestorLinkProbe = folderLinkProbe();
const ancestorLinkTest = ancestorLinkProbe.ok ? test : test.skip;

ancestorLinkTest(
  ancestorLinkProbe.ok
    ? "context resources do not serve docs reached through an ancestor folder link outside the project root"
    : `context resources do not serve docs reached through an ancestor folder link outside the project root (skipped: ${ancestorLinkProbe.reason})`,
  async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "forge-context-ancestor-link-"));
    try {
      const projectRoot = join(sandbox, "project");
      const outside = join(sandbox, "outside");
      mkdirSync(projectRoot);
      mkdirSync(join(outside, "context"), { recursive: true });
      writeFileSync(join(outside, "context", "guide.md"), guideText);
      symlinkSync(
        outside,
        join(projectRoot, "docs"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const provider = createProjectContextResources(projectRoot);
      expect(await provider.list()).toEqual([]);
      expect(
        await provider.read("forge-context://doc/guide-a"),
      ).toBeUndefined();
      const packet = await provider.read("forge-context://orient/forge-1");
      expect(packet).toContain("No linked context docs");
      expect(packet).not.toContain("guide-a");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  },
  30_000,
);

test("context resources still serve a normal doc inside the project root", async () => {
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
    expect(await provider.read("forge-context://orient/forge-1")).toContain(
      "guide-a",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("context orient read revalidates linked docs and drops a doc flipped to secret-denied after the scan", async () => {
  let reads = 0;
  const base = memoryReader({ "docs/context/guide.md": guideText });
  const reader: ContextDocReader = {
    ...base,
    read(path) {
      if (path !== "docs/context/guide.md") return base.read(path);
      reads += 1;
      return reads === 1
        ? guideText
        : docText(
            "guide-a",
            "doc",
            "forge-1",
            "classification: secret-denied\n",
          );
    },
  };
  const provider = createContextResources(reader);
  const packet = await provider.read("forge-context://orient/forge-1");
  expect(packet).not.toContain("guide-a");
  expect(packet).toContain("No linked context docs");
  expect(reads).toBeGreaterThan(1);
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

test("context resource list revalidates frontmatter after the scan and drops or updates rewritten docs", async () => {
  const cases = [
    {
      label: "secret-denied",
      after: docText(
        "guide-a",
        "doc",
        "forge-1",
        "classification: secret-denied\n",
      ),
      expected: [] as { uri: string; name: string; mimeType: string }[],
    },
    {
      label: "id change",
      after: docText("renamed-a", "doc", "forge-1"),
      expected: [] as { uri: string; name: string; mimeType: string }[],
    },
    {
      label: "kind change",
      after: docText("guide-a", "decision", "forge-1"),
      expected: [] as { uri: string; name: string; mimeType: string }[],
    },
    {
      label: "title change",
      after: docText("guide-a", "doc", "forge-1").replace(
        "guide-a title",
        "Renamed Guide",
      ),
      expected: [
        {
          uri: "forge-context://doc/guide-a",
          name: "Renamed Guide",
          mimeType: "text/markdown",
        },
      ],
    },
  ];
  for (const { label, after, expected } of cases) {
    let reads = 0;
    const base = memoryReader({ "docs/context/guide.md": guideText });
    const reader: ContextDocReader = {
      ...base,
      read(path) {
        if (path !== "docs/context/guide.md") return base.read(path);
        reads += 1;
        return reads === 1 ? guideText : after;
      },
    };
    const provider = createContextResources(reader);
    expect(await provider.list(), label).toEqual(expected);
    expect(reads, label).toBeGreaterThan(1);
  }
});

test("buildProjectOrientPacket formats to the same text as the orient resource", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-orient-packet-"));
  try {
    const folder = join(root, "docs", "context");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "guide.md"), guideText);
    writeFileSync(join(folder, "closed.md"), closedText);
    const packet = buildProjectOrientPacket(root, "forge-1");
    expect(packet.entries.map((entry) => entry.id)).toEqual(["guide-a"]);
    const resource = await createProjectContextResources(root).read(
      "forge-context://orient/forge-1",
    );
    expect(resource).toBe(formatOrientPacket(packet));
    expect(buildProjectOrientPacket(root, "forge-404").entries).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function issueSpellings(
  current: Readonly<Record<string, string>>,
  asked: string[] = [],
): IssueSpelling {
  return (spelling) => {
    asked.push(spelling);
    return Promise.resolve(current[spelling]);
  };
}

const denied = (): Promise<string | undefined> =>
  Promise.reject(
    new ForgeFailure({
      code: "ADMISSION_REQUIRED",
      message: "issue.show is not admitted",
      retry: "never",
    }),
  );

function aliasTree(): Record<string, string> {
  return {
    "docs/context/old-doc.md": docText("old-doc", "doc", "old-1"),
    "docs/context/both-doc.md": docText("both-doc", "doc", "old-1, new-1"),
    "docs/context/new-doc.md": docText("new-doc", "doc", "new-1"),
    "docs/context/other-doc.md": docText("other-doc", "doc", "other-1"),
    "docs/context/closed-doc.md": docText(
      "closed-doc",
      "doc",
      "old-1",
      "classification: secret-denied\n",
    ),
  };
}

const aliases = { "old-1": "new-1", "new-1": "new-1" };

test("orient resource finds a doc linked under an earlier spelling, whichever spelling is read", async () => {
  const tree = aliasTree();
  const current = createContextResources(
    memoryReader(tree),
    CONTEXT_DOCS_ROOT,
    issueSpellings(aliases),
  );
  const former = createContextResources(
    memoryReader(tree),
    CONTEXT_DOCS_ROOT,
    issueSpellings(aliases),
  );
  const fromCurrent = await current.read("forge-context://orient/new-1");
  const fromFormer = await former.read("forge-context://orient/old-1");
  expect(fromCurrent).toContain("forge-context://doc/old-doc");
  expect(fromFormer).toContain("forge-context://doc/old-doc");
  expect(fromCurrent).not.toContain("other-doc");
  expect(fromFormer).not.toContain("other-doc");
});

test("orient resource lists a doc linked under both spellings exactly once", async () => {
  const provider = createContextResources(
    memoryReader(aliasTree()),
    CONTEXT_DOCS_ROOT,
    issueSpellings(aliases),
  );
  const packet = await provider.read("forge-context://orient/old-1");
  expect(packet?.split("forge-context://doc/both-doc").length).toBe(2);
});

test("orient resource does not match a same-number id from another prefix", async () => {
  const provider = createContextResources(
    memoryReader(aliasTree()),
    CONTEXT_DOCS_ROOT,
    issueSpellings(aliases),
  );
  expect(await provider.read("forge-context://orient/new-1")).not.toContain(
    "other-doc",
  );
});

test("a denied issue lookup grants no aliases and keeps exact links only", async () => {
  const asked: string[] = [];
  const provider = createContextResources(
    memoryReader(aliasTree()),
    CONTEXT_DOCS_ROOT,
    (spelling) => {
      asked.push(spelling);
      return denied();
    },
  );
  const packet = await provider.read("forge-context://orient/old-1");
  expect(packet).not.toContain("old-doc");
  expect(packet).not.toContain("new-doc");
  expect(packet).not.toContain("both-doc");
  expect(packet).not.toContain("closed-doc");
  expect(asked.sort()).toEqual(["new-1", "old-1", "other-1"]);
});

test("a missing issue still answers with its exact-link docs", async () => {
  const provider = createContextResources(
    memoryReader(aliasTree()),
    CONTEXT_DOCS_ROOT,
    issueSpellings({}),
  );
  expect(await provider.read("forge-context://orient/new-1")).toContain(
    "new-doc",
  );
});

test("an aliased doc that is secret-denied on disk stays out of the packet", async () => {
  const provider = createContextResources(
    memoryReader(aliasTree()),
    CONTEXT_DOCS_ROOT,
    issueSpellings(aliases),
  );
  const packet = await provider.read("forge-context://orient/new-1");
  expect(packet).not.toContain("closed-doc");
  expect(packet).toContain("old-doc");
});

test("list, invalid orient targets and doc reads never ask the issue lookup", async () => {
  const asked: string[] = [];
  const provider = createContextResources(
    memoryReader(aliasTree()),
    CONTEXT_DOCS_ROOT,
    issueSpellings(aliases, asked),
  );
  await provider.list();
  await provider.read("forge-context://doc/old-doc");
  expect(await provider.read("forge-context://orient/bad id")).toBeUndefined();
  expect(
    await provider.read("forge-context://orient/new-1?x=1"),
  ).toBeUndefined();
  expect(asked).toEqual([]);
});
