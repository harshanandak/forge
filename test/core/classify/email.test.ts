import { expect, test } from "bun:test";
import {
  compileRule,
  DETECTOR_RULES,
} from "../../../src/core/classify/index.ts";

const email = compileRule(
  DETECTOR_RULES.find((rule) => rule.id === "pii/EMAIL_ADDRESS")!,
  "gd",
).pattern;

function elapsed(size: number): number {
  const text = "a".repeat(size);
  const samples = Array.from({ length: 5 }, () => {
    const start = performance.now();
    expect([...text.matchAll(email)]).toHaveLength(0);
    return performance.now() - start;
  });
  return samples.sort((a, b) => a - b)[2]!;
}

test("email scanning grows roughly linearly on unbroken local parts", () => {
  elapsed(512);
  const small = elapsed(2000);
  const large = elapsed(8000);
  expect(large / small).toBeLessThan(9);
}, 5000);

test("email spans agree with the original expression across 10000 seeded inputs", () => {
  const original =
    /[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.[A-Za-z]{2,}/gu;
  const parts = [
    "a@b.com+x@c.org",
    "@",
    ".",
    "+",
    "-",
    "x",
    "42",
    "ä",
    "𐐀",
    " ",
    "!",
    "@c.org",
    "@@",
    "@b.",
    "@a.b",
    "_",
    "a".repeat(128),
  ];
  let seed = 3117;
  for (let i = 0; i < 10000; i++) {
    let text = "";
    for (let j = 0; j < 10; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      text += parts[seed % parts.length];
    }
    const spans = (pattern: RegExp) =>
      Array.from(text.matchAll(pattern), (m) => [m.index, m[0]]);
    expect(spans(email)).toEqual(spans(original));
  }
}, 5000);
