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
      mcpHttp: ["b.hub"],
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
      relatedFeatures: ["b.hub", "a.inspect"],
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
      id: "b.hub",
      title: "Hub",
      summary: "Serve tools over HTTP.",
      status: "beta",
      docs: [],
      operations: [
        {
          namespace: "hub",
          declaredOp: "hub_read",
          cli: null,
          mcp: { exposure: "conditional", name: "hub_read" },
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
  expect(markdown).toContain("- Related features `a.inspect`, `b.hub`");
  expect(markdown).toContain("- Since `1.0.0` · release `v1.0.0`");
  expect(markdown).toContain(
    `Main witness \`${witness.commit}\` · source \`src/a.ts\`, \`src/z.ts\` · tests \`test/a.test.ts\``,
  );
  expect(markdown).toContain(
    "CLI `forge review show` · MCP tool `review_show`",
  );
  expect(markdown).toContain("CLI `forge review approve` · MCP human-only");
  expect(markdown).toContain(
    "- `hub` / `hub_read` · MCP conditional `hub_read`",
  );
  expect(markdown).toContain("- Support limitation: Preview deployments only.");
  expect(markdown).toContain(
    "- Issue `forge-1`\n- Target release `R2`\n- Planned operations\n  - `phone` / `phone.approve` · CLI `forge phone approve` · MCP not-applicable",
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
