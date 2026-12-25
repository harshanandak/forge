import { expect, test } from "bun:test";
import {
  captureStreams,
  StreamCapture,
} from "../../../src/adapters/process/capture.ts";
import type { SpawnOptions } from "../../../src/ports/process.ts";

interface CaptureCase {
  readonly name: string;
  readonly limit: number;
  readonly capture: NonNullable<SpawnOptions["capture"]>;
  readonly chunks: readonly string[];
  readonly expectedText: string;
  readonly expectedTruncated: boolean;
}

function runCapture(scenario: CaptureCase, observe?: (chunk: Buffer) => void) {
  const stream = new StreamCapture(scenario.limit, scenario.capture, observe);
  for (const text of scenario.chunks) stream.push(Buffer.from(text));
  return {
    text: stream.text(),
    truncated: stream.truncated,
    evidence: stream.evidence(true),
  };
}

const zeroingCases: readonly CaptureCase[] = [
  {
    name: "head only (truncated)",
    limit: 10,
    capture: { headBytes: 10, tailBytes: 0 },
    chunks: ["hello", "world", "extra"],
    expectedText: "helloworld",
    expectedTruncated: true,
  },
  {
    name: "head only (untruncated)",
    limit: 10,
    capture: { headBytes: 10, tailBytes: 0 },
    chunks: ["hi", "there"],
    expectedText: "hithere",
    expectedTruncated: false,
  },
  {
    name: "head and tail",
    limit: 8,
    capture: { headBytes: 4, tailBytes: 4 },
    chunks: ["aaaa", "bbbb", "cc", "dd"],
    expectedText: "aaaaccdd",
    expectedTruncated: true,
  },
  {
    name: "chunk spanning head and tail",
    limit: 8,
    capture: { headBytes: 4, tailBytes: 4 },
    chunks: ["ab", "cd1234", "56"],
    expectedText: "abcd3456",
    expectedTruncated: true,
  },
  {
    name: "last chunk larger than tail limit",
    limit: 7,
    capture: { headBytes: 3, tailBytes: 4 },
    chunks: ["abc", "def", "ghijklmnop"],
    expectedText: "abcmnop",
    expectedTruncated: true,
  },
];

for (const scenario of zeroingCases) {
  test(`zeroing observer leaves ${scenario.name} equal to an unobserved run`, () => {
    const seen: string[] = [];
    const baseline = runCapture(scenario);
    const observed = runCapture(scenario, (chunk) => {
      seen.push(chunk.toString("utf8"));
      chunk.fill(0);
    });
    expect(observed).toEqual(baseline);
    expect(seen).toEqual([...scenario.chunks]);
    expect(observed.text).toBe(scenario.expectedText);
    expect(observed.truncated).toBe(scenario.expectedTruncated);
  }, 5_000);
}

test("an observer that keeps buffers and mutates them later cannot alter saved bytes", () => {
  const kept: Uint8Array[] = [];
  const seen: string[] = [];
  const options: SpawnOptions = {
    cwd: ".",
    env: {},
    timeoutMs: 1_000,
    maxOutputBytes: 8,
    capture: { headBytes: 4, tailBytes: 4 },
  };
  const baseline = captureStreams(options);
  const observed = captureStreams({
    ...options,
    observer: {
      push: (stream, chunk) => {
        for (const previous of kept) previous.fill(0x58);
        seen.push(`${stream}:${Buffer.from(chunk).toString("utf8")}`);
        kept.push(chunk);
      },
    },
  });
  const writes: readonly (readonly ["stdout" | "stderr", string])[] = [
    ["stdout", "ab"],
    ["stderr", "wx"],
    ["stdout", "cd1234"],
    ["stderr", "yz0123456789"],
    ["stdout", "56"],
  ];
  for (const [stream, text] of writes) {
    baseline[stream].push(Buffer.from(text));
    observed[stream].push(Buffer.from(text));
  }
  for (const chunk of kept) chunk.fill(0);
  expect(seen).toEqual(writes.map(([stream, text]) => `${stream}:${text}`));
  for (const name of ["stdout", "stderr"] as const) {
    expect(observed[name].text()).toBe(baseline[name].text());
    expect(observed[name].truncated).toBe(baseline[name].truncated);
    expect(observed[name].evidence(true)).toEqual(
      baseline[name].evidence(true),
    );
  }
}, 5_000);

test("a throwing observer propagates its error to the caller", () => {
  const seen: string[] = [];
  const stream = new StreamCapture(
    8,
    { headBytes: 4, tailBytes: 4 },
    (chunk) => {
      seen.push(chunk.toString("utf8"));
      if (seen.length === 2) throw new Error("observer fault");
    },
  );
  stream.push(Buffer.from("abcd"));
  expect(() => stream.push(Buffer.from("efgh"))).toThrow("observer fault");
  expect(seen).toEqual(["abcd", "efgh"]);
}, 5_000);
