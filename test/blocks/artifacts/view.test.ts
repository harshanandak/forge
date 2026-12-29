import { ASSEMBLY_PROVIDES } from "../../../src/assembly/providers.ts";
import { blockCapture } from "../../../src/assembly/capture.ts";
import { nodeRunIsolation } from "../../../src/adapters/node-runtime/isolation.ts";
import { Catalog, captureBlock } from "../../../src/core/catalog/index.ts";
import { proveAttendance } from "../../../src/core/runtime/attendance.ts";
import { TrustStore, admit, grant } from "../../fixtures/owner-approval.ts";
import { runCli } from "../../../src/surface/cli.ts";
import { dispatch } from "../../../src/surface/dispatch.ts";
import { candidate, fakeCatalog } from "../../surface/fixtures/catalog.ts";
import type { SchemaObject } from "../../../src/contract/schema.ts";
import { expect, spyOn, test, setDefaultTimeout } from "bun:test";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { htmlText } from "../../../src/adapters/html-text/index.ts";
import * as folder from "../../../src/assembly/artifact-folder.ts";
import { createArtifactStoreService } from "../../../src/assembly/artifact-store-service.ts";
import { firstPartyBlocks } from "../../../src/assembly/first-party.ts";
import { isAgentCallable } from "../../../src/contract/mcp.ts";
import { Runtime, type ServiceScope } from "../../../src/core/runtime/index.ts";
import { refuse } from "../../../src/core/trust/index.ts";
import type { OperationDeclaration } from "../../../src/generated/types.ts";
import {
  BlobError,
  checkedBody,
  type ArtifactStore,
} from "../../../src/ports/artifact-store.ts";
import type { HtmlTextPort } from "../../../src/ports/html-text.ts";

setDefaultTimeout(5000);
const file = (name: string) =>
  Bun.file(
    new URL("../../../blocks/artifacts/" + name, import.meta.url),
  ).text();
const manifest = JSON.parse(await file("forge.block.json")) as {
  id: string;
  operations: { "artifact.view": OperationDeclaration };
};
const declaration: OperationDeclaration = manifest.operations["artifact.view"];
const moduleRecord = {
  exports: {} as Record<string, (call: unknown) => Promise<string>>,
};
runInNewContext(await file("index.cjs"), {
  module: moduleRecord,
  fail: refuse,
});
const view = moduleRecord.exports["artifact.view"]!;
const id = "art-0123456789ab";
const key = "internal";
const unexpected = (): never => {
  throw Error("unexpected I/O");
};

function fixture(
  source: string | Buffer,
  scope: Partial<ServiceScope> = {},
  project = "one",
) {
  const bytes = Buffer.from(source);
  const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  let reads = 0;
  const store: ArtifactStore = {
    async get(name, options) {
      await Promise.resolve();
      if (name !== key) throw new BlobError("BLOB_MISSING");
      if (bytes.length > options.maxBytes)
        throw new BlobError("BLOB_TOO_LARGE");
      reads++;
      return checkedBody(bytes, options);
    },
    put: unexpected,
    delete: unexpected,
    stat: unexpected,
    batchStat: unexpected,
  };
  const opened = spyOn(folder, "privateArtifactStore").mockReturnValue(store);
  const service = createArtifactStoreService(
    {
      attended: true,
      op: "artifact.view",
      effects: ["artifact-store:read"],
      signal: new AbortController().signal,
      deadline: Date.now() + 10000,
      processContainment: "supervised",
      ...scope,
    },
    {
      deviceRoot: "unused",
      namespace: "local",
      project,
      state: { acquire: unexpected },
      openFiles: unexpected,
      connect: unexpected,
    },
  );
  const services = (changes: Record<string, unknown> = {}) => {
    const value = {
      id,
      key,
      digest,
      size: bytes.length,
      state: "verified",
      mediaType: "text/html",
      ...changes,
    };
    const state = {
      get: (row: string) =>
        project === "one" && row === "artifact:" + id ? { value } : undefined,
    };
    return { state, store: service };
  };
  const run = async (changes: Record<string, unknown> = {}) => {
    try {
      return await view({ input: { id }, services: services(changes) });
    } finally {
      opened.mockRestore();
    }
  };
  return {
    run,
    services,
    restore: () => opened.mockRestore(),
    reads: () => reads,
  };
}

test("HTML fragments preserve text around inline elements", () => {
  expect(htmlText("Hello <b>there</b> friend")).toMatchObject({
    text: "Hello there friend",
    omitted: 0,
  });
}, 5000);

test("the block needs explicit installation and the operation needs a foreground human outside MCP", async () => {
  expect(firstPartyBlocks[manifest.id]).toBeUndefined();
  expect(declaration.callers).toEqual(["human"]);
  expect(declaration.foregroundOnly).toBe(true);
  expect(isAgentCallable(declaration)).toBe(false);
  const schema = JSON.parse(await file(declaration.input)) as {
    additionalProperties: boolean;
    properties: { id: { pattern: string } };
  };
  expect(schema.additionalProperties).toBe(false);
  const pattern = new RegExp(schema.properties.id.pattern);
  expect(pattern.test(id)).toBe(true);
  for (const bad of [
    key,
    "./" + id,
    "https://example.invalid/" + id,
    "one:" + id,
  ])
    expect(pattern.test(bad)).toBe(false);
}, 5000);

test("agent, background, denied, wrong type and cross-project requests read zero bytes", async () => {
  for (const [scope, project, changes, code] of [
    [{ attended: false }, "one", {}, "GRANT_REQUIRED"],
    [{ op: "artifact.get" }, "one", {}, "GRANT_REQUIRED"],
    [{ effects: [] }, "one", {}, "EFFECT_UNDECLARED"],
    [{}, "two", {}, "NOT_FOUND"],
    [{}, "one", { mediaType: "text/plain" }, "INPUT_INVALID"],
    [{}, "one", { state: "pending" }, "NOT_FOUND"],
  ] as const) {
    const f = fixture("<p>private</p>", scope, project);
    await expect(f.run(changes)).rejects.toMatchObject({ error: { code } });
    expect(f.reads()).toBe(0);
  }
}, 5000);

const example =
  '<h2>Title</h2><p>Hello <em>world</em> <a href="https://example.invalid/">here</a></p><ul><li>item</li></ul><pre><code>a  b</code></pre>';
const expected = {
  text: "Title\nHello world here\n- item\na  b",
  omitted: 0,
};
const fake: HtmlTextPort = (html) => {
  if (html === example) return expected;
  throw new RangeError();
};
for (const parse of [htmlText, fake]) {
  test("the text port preserves readable structure and rejects excess depth", () => {
    expect(parse(example)).toEqual(expected);
    expect(() => parse("<div>".repeat(65))).toThrow(RangeError);
  }, 5000);
}

test("div reports preserve direct and nested text with inline spans and links", () => {
  expect(
    htmlText(
      '<div>Report</div><div>See <span>this <a href="/private">link</a></span><div>Details</div>End</div>',
    ),
  ).toMatchObject({
    text: "Report\nSee this link\nDetails\nEnd",
    omitted: 0,
  });
}, 5000);

test("container boundaries discard indentation between blocks and preserve preformatted text", () => {
  expect(
    htmlText(
      "<html>Top<body> body<main>One</main> \n  <article>Two<section>Three</section></article>\n <pre>  a  b\n  \n c  </pre></body></html>",
    ).text,
  ).toBe("Top body\nOne\nTwo\nThree\n  a  b\n  \n c  ");
}, 5000);

test("only the roots of discarded subtrees count as omitted", () => {
  expect(
    htmlText(
      "<body>Visible<script>x</script><style>x</style><div hidden><div><span>x</span></div></div><table><tr><td>x</td></tr></table></body>",
    ),
  ).toMatchObject({
    text: "Visible\nx",
    omitted: 3,
    stylesIgnored: true,
  });
}, 5000);

test("view removes hidden and active content, counts discarded elements, escapes terminal controls and performs no external I/O", async () => {
  const f = fixture(
    '<p>safe&#27;[31m\u009b\u202e</p><!--gone--><script>gone</script><style>gone</style><form><p>gone</p></form><p hidden>gone</p><p aria-hidden="true">shown</p><p style="display:none">gone</p><img src="https://example.invalid">',
  );
  const network = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(unexpected, { preconnect: unexpected }),
  );
  try {
    expect(await f.run({ personalData: true })).toBe(
      "Simplified HTML view\nNotice: this artifact contains personal data.\nStyles are ignored except for inline hiding rules. Hidden text may be shown.\n| safe\\u001b[31m\\u009b\\u202e\n| [left out]\n| shown\n| [left out]\nElements left out: 6\nHidden elements and unsupported content such as scripts, styles, forms and images are skipped.",
    );
    expect(f.reads()).toBe(1);
    expect(network).not.toHaveBeenCalled();
  } finally {
    network.mockRestore();
  }
}, 5000);

test("every failed view rejects without returning the safe prefix", async () => {
  const prefix = "<p>safe</p>";
  const cases: [string | Buffer, Record<string, unknown>, string][] = [
    [prefix, { digest: "sha256:" + "0".repeat(64) }, "VERIFY_FAILED"],
    [
      Buffer.concat([Buffer.from(prefix), Buffer.from([255])]),
      {},
      "INPUT_INVALID",
    ],
    [prefix + " ".repeat(262144), { size: 1 }, "LIMIT_EXCEEDED"],
    [prefix + "<div>".repeat(65), {}, "LIMIT_EXCEEDED"],
    [prefix + "<br>".repeat(8193), {}, "LIMIT_EXCEEDED"],
    [
      prefix + "<!-- token " + ["gh", "p_", "a1B2".repeat(9)].join("") + " -->",
      {},
      "SECRET_FOUND",
    ],
  ];
  for (const [source, changes, code] of cases)
    await expect(fixture(source).run(changes)).rejects.toMatchObject({
      error: { code },
    });
  const controller = new AbortController();
  const pending = fixture(prefix, { signal: controller.signal }).run();
  await Promise.resolve();
  controller.abort();
  await expect(pending).rejects.toMatchObject({
    error: { code: "SERVICE_EXPIRED" },
  });
}, 5000);

test("hostile 256 KiB input stops at the node budget", async () => {
  const f = fixture("<br>".repeat(65536));
  await expect(f.run()).rejects.toMatchObject({
    error: { code: "LIMIT_EXCEEDED" },
  });
}, 10000);

test("CLI prints the complete foreground result while agents and background calls never reach storage", async () => {
  const op = "artifact.view";
  const entry = {
    ...candidate(op, declaration),
    inputSchema: JSON.parse(await file(declaration.input)) as SchemaObject,
    outputSchema: JSON.parse(await file(declaration.output)) as SchemaObject,
  };
  const args = ["artifact", "view", id];
  const human = { caller: "human" } as const;
  expect((await runCli(fakeCatalog([]), args, human)).exitCode).not.toBe(0);
  let f = fixture("<p>hello</p>");
  const catalog = {
    list: () => [entry],
    invoke: async () => ({
      ok: true as const,
      status: "OK" as const,
      op,
      warnings: [],
      result: await f.run(),
    }),
  };
  expect((await runCli(catalog, args, { caller: "agent" })).exitCode).not.toBe(
    0,
  );
  expect((await dispatch(catalog, op, { id }, human)).ok).toBe(false);
  expect(f.reads()).toBe(0);
  expect((await runCli(catalog, args, human)).stdout).toBe(
    "Simplified HTML view\n| hello\nElements left out: 0\n",
  );
  expect(f.reads()).toBe(1);
  f = fixture("<p>hello</p>");
  const json = await runCli(catalog, [...args, "--json"], human);
  const ordinary = {
    ...entry,
    declaration: { ...entry.declaration, foregroundOnly: false },
  };
  f = fixture("<p>hello</p>");
  const wrapped = await runCli(
    { ...catalog, list: () => [ordinary] },
    args,
    human,
  );
  expect(JSON.parse(wrapped.stdout)).toMatchObject({
    ok: true,
    result: "Simplified HTML view\n| hello\nElements left out: 0",
  });
  expect(JSON.parse(json.stdout)).toMatchObject({
    ok: true,
    result: "Simplified HTML view\n| hello\nElements left out: 0",
  });
}, 5000);

test("decoded and rejoined secrets refuse the entire report", async () => {
  for (const middle of [
    "<mark><small>p</small></mark>",
    "<b>p</b>",
    "&#112;",
    "<span>p</span>",
    "<!--gap-->p",
  ]) {
    const source = ["<p>safe </p>gh", middle, "_", "a1B2".repeat(9)].join("");
    await expect(fixture(source).run()).rejects.toMatchObject({
      error: { code: "SECRET_FOUND" },
    });
  }
}, 10_000);

test("decoded personal data adds a notice", async () => {
  expect(await fixture("someone&#64;example.com").run()).toContain(
    "Notice: this artifact contains personal data.",
  );
}, 10_000);

test("styled reports retain readable rows and mark hidden cells", () => {
  expect(
    htmlText(
      '<body style="font-family:sans-serif"><header><h1>Report</h1></header><table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>42</td><td style="color:red; visibility: Hidden !important">gone</td><td>43</td></tr></tbody></table><footer><blockquote>End<br>Notes</blockquote></footer></body>',
    ),
  ).toMatchObject({
    text: "Report\nA B\n42 [left out] 43\nEnd\nNotes",
    omitted: 1,
    stylesIgnored: true,
  });
}, 10_000);

test("inline, embedded and linked styles warn once", async () => {
  const link = '<link rel="alternate StyleSheet" href="/ignored">';
  for (const markup of [
    "<head>" + link + "</head>",
    "<head><style>p{display:none}</style>" + link + "</head>",
    '<p style="color:red">one</p><p style="font:bold">two</p>',
  ]) {
    const result = await fixture(markup + "<p>visible</p>").run();
    expect(
      result.split(
        "Styles are ignored except for inline hiding rules. Hidden text may be shown.",
      ),
    ).toHaveLength(2);
  }
}, 10_000);

test("attributes exhaust the event budget even on one tag", async () => {
  await expect(
    fixture("<p" + " a".repeat(20000) + ">safe</p>").run(),
  ).rejects.toMatchObject({ error: { code: "LIMIT_EXCEEDED" } });
}, 10_000);

test("large preformatted reports keep tabs as spaces and retain newlines", async () => {
  const result = await fixture(
    "<pre>start\n" + "\t".repeat(50_000) + "end</pre>",
  ).run();
  expect(result).toContain("start\n| " + " ".repeat(200_000) + "end");
  expect(result.length).toBeLessThanOrEqual(262_144);
}, 30_000);

const token = ["gh", "p_", "a1B2".repeat(9)].join("");
test("page text is checked after separators and tab expansion", async () => {
  for (const source of [
    token,
    [...token].map((c) => "&#" + c.charCodeAt(0) + ";").join(""),
    ...[
      "<p>Key</p>",
      "<td>Key</td>",
      "Key<i hidden>x</i>",
      "Key<img>",
      "Key<template>x</template>",
    ].map((prefix) => prefix + "gh&#112;" + token.slice(3)),
    "<pre>-----BEGIN\tPRIVATE KEY-----</pre>",
  ])
    await expect(fixture(source).run()).rejects.toMatchObject({
      error: { code: "SECRET_FOUND" },
    });
}, 10000);
test("deleted letters interrupt the printed token", async () => {
  expect(await fixture("gh<del>p</del>" + token.slice(3)).run()).toContain(
    "gh[deleted: p]" + token.slice(3),
  );
}, 5000);
test("inline labels can join tokens without a word boundary", async () => {
  expect(
    await fixture(
      "<span>Key</span><span>gh&#112;" + token.slice(3) + "</span>",
    ).run(),
  ).toContain("Key" + token);
}, 5000);
test("expanded text above the limit refuses the whole page", async () => {
  await expect(
    fixture("<pre>" + "\t".repeat(65536) + "x</pre>").run(),
  ).rejects.toMatchObject({
    error: {
      code: "LIMIT_EXCEEDED",
      message:
        "Page text is 262145 characters. The limit is 262144 characters. " +
        get,
    },
  });
}, 30000);
test("media stays inline and omitted cells keep their place", () => {
  expect(htmlText("<td><img> ok</td><td>43</td>").text).toBe(
    "[left out] ok 43",
  );
  expect(htmlText("Click <img> to save").text).toBe("Click [left out] to save");
  expect(
    htmlText(
      "<td hidden>x</td><th style='display:none'>y</th><noscript>fallback</noscript>",
    ).text,
  ).toBe("[left out] [left out] fallback");
}, 5000);
test("visible annotations and disclosure sections keep their meaning", () => {
  expect(htmlText("This is <mark>not</mark> approved")).toMatchObject({
    text: "This is not approved",
    omitted: 0,
  });
  expect(
    htmlText(
      "<details><summary>Status</summary><dl><dt>Review</dt><dd>pending</dd></dl></details>",
    ),
  ).toMatchObject({ text: "Status\nReview\npending", omitted: 0 });
  expect(htmlText("<del>old</del> <s>wrong</s> new")).toMatchObject({
    text: "[deleted: old] [deleted: wrong] new",
    omitted: 0,
  });
}, 5000);
test("empty leading, middle and trailing cells retain their columns", () => {
  expect(
    htmlText(
      "<table><tr><th>A</th><th>B</th><th>C</th></tr><tr><td></td><td>2</td><td> </td></tr><tr><td>1</td><td></td><td>3</td></tr></table>",
    ).text,
  ).toBe("A B C\n[empty] 2 [empty]\n1 [empty] 3");
}, 5000);
test("text, comments and processing instructions each consume parser events", () => {
  for (const source of [
    "<br>x".repeat(4097),
    "<!--x-->".repeat(8193),
    "<?x?>".repeat(8193),
  ])
    expect(() => htmlText(source)).toThrow(RangeError);
}, 5000);
async function invoke(
  source: string,
  op = "artifact.view",
  caller = "human",
  foregroundAgent = false,
) {
  const root = new URL("../../../blocks/artifacts/", import.meta.url);
  const block = captureBlock(Bun.fileURLToPath(root), blockCapture);
  class TestCatalog extends Catalog {
    override resolve(name: string) {
      const resolved = super.resolve(name);
      if (!foregroundAgent || name !== "artifact.list") return resolved;
      const { operation } = resolved;
      return {
        ...resolved,
        operation: {
          ...operation,
          declaration: { ...operation.declaration, foregroundOnly: true },
        },
      };
    }
  }
  const catalog = new TestCatalog(
    {
      schemaVersion: "forge.config/1",
      blocks: { artifact: { source: { path: "./artifacts" } } },
    },
    new Map([["artifact", block]]),
    undefined,
    ASSEMBLY_PROVIDES,
  );
  const trust = new TrustStore();
  admit(trust, block.digest);
  grant(trust, block.digest, declaration.effects);
  const request = {
    schemaVersion: "forge.invocation/1",
    requestId: "view-1",
    op,
    caller,
    input: op === "artifact.view" ? { id } : {},
    context: {
      actor: { kind: caller, id: "reader" },
      project: { id: "one", root: process.cwd() },
    },
  };
  const scopes: ServiceScope[] = [];
  let f: ReturnType<typeof fixture> | undefined;
  const runtime = new Runtime(catalog, trust, {
    isolation: nodeRunIsolation,
    attendance: proveAttendance(request),
    services: (_instance, _context, scope) => {
      if (!scope) return unexpected();
      scopes.push(scope);
      f = fixture(source, scope);
      return Promise.resolve({
        ownership: "borrowed" as const,
        value:
          op === "artifact.view" ? f.services() : { state: { list: () => [] } },
      });
    },
  });
  try {
    return { result: await runtime.invoke(request), scopes };
  } finally {
    f?.restore();
  }
}

test("ordinary human and agent operations have no attended flag", async () => {
  for (const caller of ["human", "agent"]) {
    const { scopes, result } = await invoke("", "artifact.list", caller);
    expect(result).toMatchObject({ ok: true });
    expect(scopes).toHaveLength(1);
    expect(scopes[0]).not.toHaveProperty("attended");
  }
}, 10000);

test("a foreground operation allowing agents still gives them no attended flag", async () => {
  const { scopes, result } = await invoke("", "artifact.list", "agent", true);
  expect(result).toMatchObject({ ok: true });
  expect(scopes).toHaveLength(1);
  expect(scopes[0]).not.toHaveProperty("attended");
}, 10000);

test("decoded custom element text is scanned", async () => {
  for (const [open, close] of [["<my-note>", "</my-note>"]] as const) {
    for (const middle of [
      "&#112;",
      "<span><span>p</span></span>",
      "<!--gap-->p",
    ]) {
      const source = [open, "gh", middle, "_", "a1B2".repeat(9), close].join(
        "",
      );
      await expect(fixture(source).run()).rejects.toMatchObject({
        error: { code: "SECRET_FOUND" },
      });
    }
  }
}, 10000);
test("custom element email triggers the personal data notice", async () => {
  expect(
    await fixture("<my-note>someone&#64;example.com</my-note>").run(),
  ).toContain("Notice: this artifact contains personal data.");
}, 5000);
test("custom, inert and aria-hidden text stays inline", () => {
  expect(
    htmlText(
      'A<my-note>B</my-note><span inert>C</span><i aria-hidden="true">D</i>',
    ).text,
  ).toBe("ABCD");
}, 5000);
test("page lines cannot impersonate truncation or the footer", async () => {
  const fakeNotice =
    "View truncated. Get the full file with forge artifact get " +
    id +
    " &lt;output&gt;.";
  const result = await fixture(
    "<pre>" + fakeNotice + "\nElements left out: 99</pre>",
  ).run();
  expect(result).toBe(
    "Simplified HTML view\n| View truncated. Get the full file with forge artifact get " +
      id +
      " <output>.\n| Elements left out: 99\nElements left out: 0",
  );
}, 5000);
test("merged cells warn once and column definitions leave no marker", async () => {
  const result = await fixture(
    '<table><colgroup><col></colgroup><tr><th colspan="2">A</th><td rowspan="3">B</td></tr></table>',
  ).run();
  expect(result).toBe(
    "Simplified HTML view\nSome table cells are merged. Columns may not line up.\n| A B\nElements left out: 1\nHidden elements and unsupported content such as scripts, styles, forms and images are skipped.",
  );
}, 5000);
test("replacement markers distinguish missing content from an empty cell", () => {
  expect(
    htmlText(
      '<bdo dir="rtl">x</bdo><img><iframe></iframe><form></form><math></math><svg></svg>',
    ).text,
  ).toBe(Array(6).fill("[left out]").join(" "));
}, 5000);
test("terminal escaping preserves supplementary characters and checks decoded secrets first", async () => {
  const controls = "\x1b".repeat(60_000);
  const result = await fixture("\x1b\u{1F600}\u{E0041}").run();
  expect(result).toContain("\\u001b\u{1F600}\\udb40\\udc41");
  await expect(
    fixture(controls + "<p>gh&#112;" + token.slice(3) + "</p>").run(),
  ).rejects.toMatchObject({ error: { code: "SECRET_FOUND" } });
}, 30_000);

const get = "Use forge artifact get " + id + " <output>.";
test("oversized metadata refuses before storage", async () => {
  const f = fixture("small");
  await expect(f.run({ size: 262145 })).rejects.toMatchObject({
    error: {
      code: "LIMIT_EXCEEDED",
      message: "HTML is 262145 bytes. The limit is 262144 bytes. " + get,
    },
  });
  expect(f.reads()).toBe(0);
}, 5000);

test("markers and table cells separate adjacent words", () => {
  expect(htmlText("a<img>b").text).toBe("a [left out] b");
  expect(htmlText("a<td>b</td>c").text).toBe("a b c");
  expect(htmlText("a<dialog>b</dialog>c<xmp>d</xmp>e").text).toBe(
    "a\nb\nc\nd\ne",
  );
}, 5000);

const header = "Simplified HTML view\n| ";
const footer = "\nElements left out: 0";
const omittedNotice =
  "\nHidden elements and unsupported content such as scripts, styles, forms and images are skipped.";
const room = 262144 - header.length - footer.length;
test("an attended runtime returns the complete view at the limit", async () => {
  const body = "x".repeat(room);
  const { result, scopes } = await invoke(body);
  expect(scopes.map((scope) => scope.attended)).toEqual([true]);
  expect(result).toMatchObject({ ok: true, result: header + body + footer });
}, 30000);

for (const [reason, body] of [
  [
    "notices",
    "x".repeat(room + 1 - omittedNotice.length) + "<script></script>",
  ],
  ["line prefixes", "x\n".repeat(100) + "y".repeat(room + 1 - 400)],
  ["terminal escapes", "\x1b".repeat(40000) + "y".repeat(room + 1 - 240000)],
  ["tabs", "\t".repeat(65000) + "y".repeat(room + 1 - 260000)],
] as const) {
  test(
    "runtime refuses a view one character over the limit after " + reason,
    async () => {
      const { result } = await invoke("<pre>" + body + "</pre>");
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: "LIMIT_EXCEEDED",
          message:
            "Page text is 262145 characters. The limit is 262144 characters. " +
            get,
        },
      });
    },
    30000,
  );
}
