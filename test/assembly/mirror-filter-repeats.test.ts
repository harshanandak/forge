import { expect, test } from "bun:test";
import {
  collectStrings,
  joinedLabels,
  extractRepeatValues,
  scanLong,
  views,
} from "../../src/assembly/mirror-filter-repeats.ts";
import { MAX_CLASSIFY_INPUT_LENGTH } from "../../src/core/classify/classify.ts";

test("views returns raw, unescaped and normalized forms without duplicates", () => {
  expect(views("plain")).toEqual(["plain"]);
  expect(views('a\\"b\\/c')).toEqual(['a\\"b\\/c', 'a"b/c']);
  expect(views("a%20b")).toEqual(["a%20b", "a b"]);
  expect(views("a\u034fb")).toEqual(["a\u034fb", "ab"]);
}, 5000);

test("extractRepeatValues extracts runs, skips safe identifiers and decodes Basic passwords", () => {
  const basic = Buffer.from("user:sec9RetPass42", "utf8").toString("base64");
  expect(
    extractRepeatValues("forge/basic-credentials", `Basic ${basic}`),
  ).toContain("sec9RetPass42");
  const runs = extractRepeatValues(
    "forge/named-secret",
    "work-123 2026-01-01 12345 xk9mP2qR7vL4",
  );
  expect(runs).toContain("xk9mP2qR7vL4");
  expect(runs).not.toContain("work-123");
  expect(runs).not.toContain("2026-01-01");
  expect(runs).not.toContain("12345");
}, 5000);

test("scanLong covers input beyond max length with overlap", () => {
  const marker = "ENDMARKER_99";
  const text = "a".repeat(MAX_CLASSIFY_INPUT_LENGTH + 500) + marker;
  const chunks: string[] = [];
  scanLong(text, (chunk) => chunks.push(chunk));
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.some((c) => c.includes(marker))).toBe(true);
}, 5000);

test("collectStrings gathers keys, values and rejects non-finite numbers", () => {
  const keys: string[] = [];
  const values: string[] = [];
  const all: string[] = [];
  collectStrings({ title: "hello", tags: ["a"] }, keys, values, all);
  expect(keys).toEqual(["title", "tags"]);
  expect(values).toEqual(["hello", "a"]);
  expect(all).toEqual(["title", "hello", "tags", "a"]);
  expect(() => collectStrings({ bad: Number.NaN }, [], [], [])).toThrow(
    "Invalid record",
  );
}, 5000);

test("decoded short symbolic values survive without alphanumeric runs", () => {
  const basic = Buffer.from("user:Ab!c").toString("base64");
  expect(extractRepeatValues("forge/basic-credentials", basic)).toContain(
    "Ab!c",
  );
  expect(extractRepeatValues("forge/named-secret", "Ab%21c")).toContain("Ab!c");
}, 5000);

test("adjacent labels supply both compact and spaced forms", () => {
  expect(joinedLabels(["Ab", "Cd7Q"])).toEqual(["AbCd7Q", "Ab Cd7Q"]);
}, 5000);

test("an invisible character cannot hide a repeated value on either side", () => {
  expect(views("xk9mP%3\u034f2qR7vL4")).toContain("xk9mP2qR7vL4");
  const split = "ab12\u034fcd34";
  expect(extractRepeatValues("forge/named-secret", split)).toContain(
    "ab12cd34",
  );
  const basic = Buffer.from(`user:${split}`).toString("base64");
  expect(extractRepeatValues("forge/basic-credentials", basic)).toContain(
    "ab12cd34",
  );
}, 5000);
