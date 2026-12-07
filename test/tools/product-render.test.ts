import { expect, setDefaultTimeout, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseProductRegistry,
  type ProductRegistry,
} from "../../tools/product/model.ts";
import { writeGenerated } from "../../tools/gen/write.ts";
import { main, renderProduct } from "../../tools/product/render.ts";

setDefaultTimeout(1000);

const witness = {
  commit: "0123456789abcdef0123456789abcdef01234567",
  sourcePaths: ["src/z.ts", "src/a.ts"],
  testPaths: ["test/a.test.ts"],
};
const registry: ProductRegistry = {
  schemaVersion: "forge.product/1",
  definition: {
    id: "forge.authority",
    text: "Review changes before granting authority.",
  },
  positioning: {
    id: "forge.positioning",
    text: "Use the tools your project already has.",
    references: {
      vendorChoice: ["z.review", "a.inspect"],
      selfHosting: ["a.inspect"],
      mcpHttp: ["b.serve"],
      phoneApproval: ["p.phone"],
      mergeReceipts: ["z.review"],
    },
  },
  release: { version: "1.0.0", support: "Supports Node 24." },
  features: [
    {
      id: "z.review",
      title: "Review",
      summary: "Review a proposed change.",
      status: "shipped",
      docs: ["docs/z.md", "docs/a.md"],
      relatedFeatures: ["b.serve", "a.inspect"],
      operations: [
        {
          blockId: "review",
          declaredOp: "review.show",
          cli: "forge review show",
          mcp: { exposure: "tool", name: "review_show" },
        },
        {
          blockId: "review",
          declaredOp: "review.approve",
          cli: "forge review approve",
          mcp: { exposure: "human-only" },
        },
      ],
      evidence: { ...witness, sinceVersion: "1.0.0", releaseTag: "v1.0.0" },
    },
    {
      id: "b.serve",
      title: "Serve",
      summary: "Serve tools over HTTP.",
      status: "beta",
      docs: [],
      operations: [
        {
          blockId: "serve",
          declaredOp: "serve.read",
          cli: "forge serve read",
          mcp: { exposure: "conditional", name: "serve_read" },
        },
      ],
      evidence: { ...witness, supportLimitation: "Preview deployments only." },
    },
    {
      id: "p.phone",
      title: "Phone approval",
      summary: "Approve from a phone.",
      status: "planned",
      docs: [],
      operations: [],
      issue: "forge-1",
      plannedOperations: [
        {
          blockId: "phone",
          declaredOp: "phone.approve",
          cli: "forge phone approve",
          mcp: { exposure: "not-applicable" },
        },
      ],
      evidence: { targetRelease: "R2" },
    },
    {
      id: "c.old",
      title: "Old approval",
      summary: "Old approval flow.",
      status: "cut",
      docs: [],
      operations: [],
      retiredOperations: ["forge old approve"],
      evidence: { reason: "Superseded.", decision: "ADR-001" },
    },
    {
      id: "a.inspect",
      title: "Inspect",
      summary: "Inspect the project.",
      status: "shipped",
      docs: [],
      operations: [],
      evidence: { ...witness, sinceVersion: "1.0.0", releaseTag: "v1.0.0" },
    },
  ],
};

test("renders product claims and status evidence from a valid registry", () => {
  const markdown = renderProduct(parseProductRegistry(registry));
  expect(markdown).toContain(registry.definition.text);
  expect(markdown).toContain(registry.positioning.text);
  expect(markdown).toContain("- Vendor choice: `a.inspect`, `z.review`");
  expect(markdown).toContain(registry.release.support);
  expect(markdown.match(/^## .*$/gm)).toEqual([
    "## Definition",
    "## Positioning",
    "## Release and support",
    "## Shipped",
    "## Beta",
    "## Planned",
    "## Cut",
  ]);
  expect(markdown.indexOf("### Inspect")).toBeLessThan(
    markdown.indexOf("### Review"),
  );
  expect(markdown).toContain("- Docs `docs/a.md`, `docs/z.md`");
  expect(markdown).toContain("- Related features `a.inspect`, `b.serve`");
  expect(markdown).toContain("- Since `1.0.0` · release `v1.0.0`");
  expect(markdown).toContain(
    `Main witness \`${witness.commit}\` · source \`src/a.ts\`, \`src/z.ts\` · tests \`test/a.test.ts\``,
  );
  expect(markdown).toContain(
    "CLI `forge review show` · MCP tool `review_show`",
  );
  expect(markdown).toContain("CLI `forge review approve` · MCP human-only");
  expect(markdown).toContain(
    "- `serve` / `serve.read` · CLI `forge serve read` · MCP conditional `serve_read`",
  );
  expect(markdown).toContain("- Support limitation: Preview deployments only.");
  expect(markdown).toContain(
    "- Issue `forge-1`\n- Target release `R2`\n- Planned operations (unavailable)\n  - `phone` / `phone.approve` · CLI `forge phone approve` · MCP not-applicable",
  );
  expect(markdown).toContain(
    "- Reason: Superseded. · decision `ADR-001`\n- Retired operations `forge old approve`\n",
  );
});

test("equivalent orderings produce identical Markdown without changing the input", () => {
  const input = parseProductRegistry(registry);
  const before = JSON.stringify(input);
  const reordered = structuredClone(input);
  reordered.features.reverse();
  for (const references of Object.values(reordered.positioning.references))
    references.reverse();
  for (const feature of reordered.features) {
    feature.docs.reverse();
    feature.relatedFeatures?.reverse();
    feature.operations.reverse();
    if ("commit" in feature.evidence) feature.evidence.sourcePaths.reverse();
  }
  expect(renderProduct(reordered)).toBe(renderProduct(input));
  expect(JSON.stringify(input)).toBe(before);
});

function withRegistry(run: (root: string, output: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "forge-product-render-"));
  try {
    const docs = join(root, "docs");
    mkdirSync(docs);
    writeFileSync(join(docs, "product.json"), JSON.stringify(registry));
    run(root, join(docs, "product.md"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("generation writes the parsed registry's Markdown", () => {
  withRegistry((root, output) => {
    expect(main([], root)).toBe(0);
    expect(readFileSync(output, "utf8")).toBe(
      renderProduct(parseProductRegistry(registry)),
    );
  });
});

test("compare fails on missing or stale output without writing and passes on exact output", () => {
  withRegistry((root, output) => {
    const messages: string[] = [];
    const report = (message: string) => messages.push(message);
    expect(main(["--compare"], root, report)).toBe(1);
    expect(() => readFileSync(output)).toThrow();
    expect(messages).toEqual([
      "docs/product.md is missing or out of date. Run bun tools/product/render.ts.",
    ]);
    expect(main([], root)).toBe(0);
    expect(main(["--compare"], root, report)).toBe(0);
    const stale = readFileSync(output, "utf8") + "\n";
    writeFileSync(output, stale);
    expect(main(["--compare"], root, report)).toBe(1);
    expect(readFileSync(output, "utf8")).toBe(stale);
  });
});

test("refuses_a_positioning_reference_to_an_unknown_feature", () => {
  const changed = structuredClone(registry);
  changed.positioning.references.vendorChoice = ["forge.gone"];
  expect(() => parseProductRegistry(changed)).toThrow(/unknown feature/);
});

test("refuses_an_operation_claimed_by_two_features", () => {
  const changed = structuredClone(registry);
  const operation = {
    blockId: "forge/core",
    declaredOp: "catalog.list",
    cli: "forge catalog list",
    mcp: { exposure: "tool", name: "catalog_list" } as const,
  };
  changed.features = changed.features.map((feature, index) =>
    index < 2 && (feature.status === "shipped" || feature.status === "beta")
      ? { ...feature, operations: [...feature.operations, operation] }
      : feature,
  );
  expect(() => parseProductRegistry(changed)).toThrow(/z\.review.*b\.serve/);
});

test("renders_a_registry_with_no_features", () => {
  const empty = {
    ...registry,
    positioning: {
      ...registry.positioning,
      references: Object.fromEntries(
        Object.keys(registry.positioning.references).map((key) => [key, []]),
      ),
    },
    features: [],
  };
  expect(renderProduct(parseProductRegistry(empty)).match(/^## .*$/gm)).toEqual(
    ["## Definition", "## Positioning", "## Release and support"],
  );
});

test("rejects_text_that_would_forge_a_section_heading", () => {
  const changed = structuredClone(registry);
  const payload = "ok\n\n## Shipped\n\n### Forged";
  for (const field of ["summary", "title"] as const) {
    const feature = { ...changed.features[0]!, [field]: payload };
    expect(() =>
      renderProduct(
        parseProductRegistry({
          ...changed,
          features: [feature, ...changed.features.slice(1)],
        }),
      ),
    ).toThrow();
  }
  changed.definition.text = payload;
  expect(() => renderProduct(parseProductRegistry(changed))).toThrow();
});

test("compare_accepts_crlf_output_on_windows", () => {
  withRegistry((root, output) => {
    expect(main([], root)).toBe(0);
    const crlf = readFileSync(output, "utf8").replaceAll("\n", "\r\n");
    writeFileSync(output, crlf);
    expect(main(["--compare"], root, () => {})).toBe(0);
    expect(readFileSync(output, "utf8")).toBe(crlf);
  });
});

test("compare_does_not_report_io_failure_during_concurrent_write", () => {
  withRegistry((root, output) => {
    expect(main([], root)).toBe(0);
    for (const [code, expected] of [
      ["EACCES", 0],
      ["EBUSY", 1],
      ["EPERM", 0],
    ] as const) {
      let reads = 0;
      const result = main(
        ["--compare"],
        root,
        () => {},
        () => {
          if (++reads === 1)
            throw Object.assign(new Error("File is busy"), { code });
          return expected === 0
            ? readFileSync(output)
            : Buffer.from("Stale content");
        },
      );
      expect(result).toBe(expected);
      expect(reads).toBe(2);
    }
  });
});

test("compare_reports_persistent_busy_output_as_an_io_error", () => {
  withRegistry((root) => {
    let reads = 0;
    const messages: string[] = [];
    const result = main(
      ["--compare"],
      root,
      (message: string) => messages.push(message),
      () => {
        reads++;
        throw Object.assign(new Error("File is busy"), { code: "EPERM" });
      },
    );
    expect(result).toBe(2);
    expect(reads).toBeGreaterThan(1);
    expect(messages).toEqual(["Could not read docs/product.md (EPERM)."]);
  });
}, 5_000);

test("crash_before_rename_leaves_the_previous_page", () => {
  withRegistry((root, output) => {
    expect(main([], root)).toBe(0);
    const previous = readFileSync(output, "utf8");
    expect(() =>
      writeGenerated(output, "Replacement", {
        read: (file) => readFileSync(file, "utf8"),
        rename: (from) => {
          expect(readFileSync(from, "utf8")).toBe("Replacement");
          throw new Error("Interrupted before rename");
        },
      }),
    ).toThrow("Interrupted before rename");
    expect(readFileSync(output, "utf8")).toBe(previous);
  });
});

test("exit_codes_are_distinct", () => {
  withRegistry((root) => {
    const silent = () => {};
    expect(main(["--compare"], root, silent)).toBe(1);
    expect(main(["--unknown"], root, silent)).toBe(2);
    const input = join(root, "docs", "product.json");
    writeFileSync(input, "{}");
    expect(main(["--compare"], root, silent)).toBe(2);
    rmSync(input);
    expect(main(["--compare"], root, silent)).toBe(2);
  });
});

test("editing the registry makes compare stale and the regenerated page different", () => {
  withRegistry((root, output) => {
    const silent = () => {};
    expect(main([], root, silent)).toBe(0);
    const previous = readFileSync(output);
    expect(main([], root, silent)).toBe(0);
    expect(readFileSync(output).equals(previous)).toBe(true);
    const changed = structuredClone(registry);
    changed.definition.text = "Review changes before approval.";
    writeFileSync(join(root, "docs", "product.json"), JSON.stringify(changed));
    expect(main(["--compare"], root, silent)).toBe(1);
    expect(readFileSync(output).equals(previous)).toBe(true);
    expect(main([], root, silent)).toBe(0);
    expect(readFileSync(output).equals(previous)).toBe(false);
    expect(main(["--compare"], root, silent)).toBe(0);
  });
});

test("rejects_text_that_would_open_a_code_fence", () => {
  const starters = [
    "```",
    "~~~ text",
    "    code",
    " \tcode",
    "<h2>heading</h2>",
    "===",
    "---",
    "| a | b |",
  ];
  const accepted: string[] = [];
  for (const text of starters) {
    const changed = structuredClone(registry);
    const cases = [
      { ...changed, definition: { ...changed.definition, text } },
      { ...changed, positioning: { ...changed.positioning, text } },
      { ...changed, release: { ...changed.release, support: text } },
      {
        ...changed,
        features: changed.features.map((feature) => ({
          ...feature,
          summary: text,
        })),
      },
    ];
    for (const [index, value] of cases.entries()) {
      try {
        parseProductRegistry(value);
      } catch {
        continue;
      }
      accepted.push(`${index}: ${JSON.stringify(text)}`);
    }
  }
  expect(accepted).toEqual([]);
});

test("rejects_inline_html_that_would_forge_headings", () => {
  const text = "Preview. <h2>Shipped</h2><h3>Phone approval</h3>";
  const samples = [
    { ...registry, definition: { ...registry.definition, text } },
    { ...registry, positioning: { ...registry.positioning, text } },
    { ...registry, release: { ...registry.release, support: text } },
    {
      ...registry,
      features: registry.features.map((feature) => ({
        ...feature,
        summary: text,
      })),
    },
    {
      ...registry,
      features: registry.features.map((feature) =>
        feature.status === "cut"
          ? { ...feature, evidence: { ...feature.evidence, reason: text } }
          : feature,
      ),
    },
  ];
  for (const value of samples)
    expect(() => parseProductRegistry(value)).toThrow();
});
