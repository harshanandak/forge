import { expect, test } from "bun:test";
import { parseJsonWithUniqueNames } from "../../src/contract/json-unique-names.ts";

test("rejects a repeated decoded name inside a nested object", () => {
  expect(() => parseJsonWithUniqueNames('{"items":[{"a":1,"a":2}]}')).toThrow(
    "Duplicate member name",
  );
}, 5_000);

test("rejects literal and escaped spellings of the same member name", () => {
  expect(() =>
    parseJsonWithUniqueNames(String.raw`{"a":1,"\u0061":2}`),
  ).toThrow("Duplicate member name");
}, 5_000);

test("accepts equal names in sibling objects and JSON punctuation inside strings", () => {
  const text = '{"items":[{"a":"[{]"},{"a":2}]}';
  expect(parseJsonWithUniqueNames(text)).toEqual({
    items: [{ a: "[{]" }, { a: 2 }],
  });
}, 5_000);
