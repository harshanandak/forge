import { expect, setDefaultTimeout, test } from "bun:test";
import {
  buildContextIndex,
  buildOrientPacket,
  formatOrientPacket,
  CONTEXT_DOC_KINDS,
  type ContextSource,
} from "../../../../src/blocks/work/context-docs/index.ts";

setDefaultTimeout(30_000);

test("orient packet from a warm 500-doc index renders in under 5 ms at p95", () => {
  const sources: ContextSource[] = [];
  for (let i = 0; i < 500; i += 1) {
    const kind = CONTEXT_DOC_KINDS[i % CONTEXT_DOC_KINDS.length] ?? "doc";
    const linked = i % 7 === 0;
    sources.push({
      path: `group-${i % 10}/doc-${i}.md`,
      text: [
        "---",
        `id: doc-${i}`,
        `kind: ${kind}`,
        `title: Generated doc ${i}`,
        "status: active",
        `links: [forge-${i % 10}${linked ? ", forge-2728" : ""}]`,
        "updated: 2026-12-11",
        "---",
        `# Heading ${i}`,
        "",
        `Generated body for doc ${i} with enough words to excerpt.`,
        "",
      ].join("\n"),
    });
  }
  const index = buildContextIndex(sources);
  expect(index.docs).toHaveLength(500);
  expect(index.diagnostics).toEqual([]);
  const expected = buildOrientPacket(index, "forge-2728");
  expect(expected.truncated).toBe(true);
  expect(expected.entries).toHaveLength(20);
  for (let i = 0; i < 25; i += 1) {
    formatOrientPacket(buildOrientPacket(index, "forge-2728"));
  }
  const iterations = 300;
  const durations: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    const rendered = formatOrientPacket(buildOrientPacket(index, "forge-2728"));
    durations.push(performance.now() - start);
    expect(rendered.length).toBeGreaterThan(0);
  }
  durations.sort((a, b) => a - b);
  const p95 = durations[Math.floor(iterations * 0.95) - 1] ?? 0;
  expect(p95).toBeLessThan(5);
});
