import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { yamlConfigCodec as codec } from "../../../src/adapters/config-yaml/index.ts";
import { DEFAULT_PARSE_LIMITS } from "../../../src/contract/untrusted.ts";
import type { ConfigTextEdit } from "../../../src/ports/config-codec.ts";

setDefaultTimeout(30_000);
// Regression inputs from closed #89; Document may normalize style, but must report lost lines.
const inputs = [
  "values:\n  retries: 1\n  # Keep retries low\nblocks: {}\n",
  "values:\n  - 1\n  # Keep retries low\nblocks: {}\n",
  "values:\n  mode: |- # staging\n    auto\nblocks: {}\n",
  "a: old # retained\n",
  "a: { b: old }\n",
  "a: [ old ]\n",
  " \n\n",
  "a: |\n  old\nb: keep\n",
  "a: | # prose\n    old\nb: keep\n",
  "a: { x: 1, y: 'old', z: true } # flow\n",
  "a: { x: 1, y: 2, z: 3 }\n",
  "a: [ 'keep', 2, true ]\n",
  "a:\n  - 'keep' # item\n  - 2\n",
  "a: 1",
  "a:\n    x: 1\n",
  "a: 'old' # retained\n",
  "a: old\n",
  "a:\n",
  "a: # keep\n",
  "a:\n  - 'keep' # item\n",
  "a: [ 'keep' ]\n",
  "a: { x: 1, y: 2, }\n",
  "# header\n\na: 0x10\n\n# end",
  "blocks:\n  check:\n    reviewers:\n      - alice # primary",
  "a: 1 # unchanged\r\nb: 'old'\nc: 3\r\n",
];
for (const input of inputs)
  for (const nl of ["\n", "\r\n"]) {
    test(`Document preserves outside lines or warns: ${JSON.stringify(input)} ${JSON.stringify(nl)}`, () => {
      const before = input.replaceAll("\r\n", "\n").replaceAll("\n", nl);
      const ending = before.includes("\r\n") ? "\r\n" : "\n";
      const result = codec.edit!(before, [{ path: ["new"], value: 2 }]);
      expect(
        result.text.includes("\nnew: 2") || result.text.startsWith("new: 2"),
      ).toBe(true);
      expect(
        result.text.replace(`new: 2${ending}`, "") ===
          before + (before.endsWith(ending) ? "" : ending) ||
          result.formattingLost,
      ).toBe(true);
      expect(codec.decode(result.text, DEFAULT_PARSE_LIMITS).ok).toBe(true);
    });
  }
for (const [before, edits, after] of [
  [
    "a: 'old' # retained\n",
    [{ path: ["a"], value: "true" }],
    "a: 'true' # retained\n",
  ],
  [
    "a: |- # prose\n    old\nb: keep\n",
    [{ path: ["a"], value: false }],
    "a: false # prose\nb: keep\n",
  ],
  [
    "a:\n  - old\n  - kept # retained\n",
    [{ path: ["a", 0], value: "kept" }],
    "a:\n  - kept\n  - kept # retained\n",
  ],
  [
    "a:\n    x: 1\n",
    [{ path: ["a", "y"], value: { z: 2 } }],
    "a:\n    x: 1\n    y:\n        z: 2\n",
  ],
  [" \r\n\r\n", [{ path: ["a"], value: 1 }], " \r\n\r\na: 1\r\n"],
] satisfies Array<[string, ConfigTextEdit[], string]>) {
  test(`replacement metadata and indent: ${JSON.stringify(before)}`, () => {
    expect(codec.edit!(before, edits)).toEqual({
      text: after,
      formattingLost: false,
    });
  });
}
test("duplicate standalone comments are counted positionally", () => {
  const result = codec.edit!(
    "a:\n  b: 1\n  # same\nz:\n  b: 1\n  # same\nend: keep\n",
    [{ path: ["a"] }],
  );
  expect(result.formattingLost).toBe(true);
});
test("repeated list values do not consume protected lines", () => {
  const before =
    "blocks:\n  check:\n    config:\n      reviewers:\n        - a\n        - a\n        - a\n";
  expect(
    codec.edit!(before, [
      { path: ["blocks", "check", "config", "reviewers", 0], value: "b" },
      { path: ["blocks", "check", "config", "reviewers", 2], value: "b" },
    ]),
  ).toEqual({
    text: before.replace("- a", "- b").replace(/- a\n$/, "- b\n"),
    formattingLost: false,
  });
});
test("bare CR line endings survive edits with untouched comments and values", () => {
  const before = "# header\ra: old\rb: 'kept' # outside\r";
  expect(codec.edit!(before, [{ path: ["a"], value: "new" }])).toEqual({
    text: before.replace("a: old", "a: new"),
    formattingLost: false,
  });
});
test("batch range lookup bounds line splitting work by document size", () => {
  const count = 300;
  const before = Array.from(
    { length: count },
    (_, i) => `key${i}:\n  value: old\n`,
  ).join("");
  const edits = Array.from({ length: count }, (_, i) => ({
    path: [`key${i}`, "value"],
    value: "new",
  }));
  let splitUnits = 0;
  const split = Object.getOwnPropertyDescriptor(String.prototype, "split")!
    .value as string["split"];
  const probe = spyOn(String.prototype, "split").mockImplementation(function (
    this: string,
    separator:
      string | { [Symbol.split](value: string, limit?: number): string[] },
    limit?: number,
  ) {
    if (separator === "\n") splitUnits += this.length;
    return Reflect.apply(split, this, [separator, limit]) as string[];
  });
  let result;
  try {
    result = codec.edit!(before, edits);
  } finally {
    probe.mockRestore();
  }
  expect(result).toEqual({
    text: before.replaceAll("value: old", "value: new"),
    formattingLost: false,
  });
  expect(splitUnits).toBeLessThanOrEqual(before.length * 4);
});
for (const items of [
  ["alice", "carol"],
  ["bob", "carol"],
  ["bob", "alice"],
  ["carol", "bob", "alice"],
]) {
  test(`sequence replacement ${items.join(",")}`, () => {
    const lines = {
      alice: "  - 'alice' # primary\n",
      bob: "  - 'bob' # backup\n",
      carol: "  - 'carol' # last\n",
    };
    const wrap = (list: string) =>
      `# header\na:\n${list}b: 'unchanged' # outside\n`;
    const before = wrap(Object.values(lines).join(""));
    expect(codec.edit!(before, [{ path: ["a"], value: items }])).toEqual({
      text: wrap(items.map((i) => lines[i as keyof typeof lines]).join("")),
      formattingLost: false,
    });
  });
}
for (const [name, value, before, after] of [
  [
    "a removed list item takes its comments without a warning",
    ["kept"],
    "  - 'kept' # backup\n  # about old\n  - old # primary\n",
    "  - 'kept' # backup\n",
  ],
  [
    "equal list items keep their own comments in order",
    ["same", "same"],
    "  - same # first\n  - same # second\n  - gone # third\n",
    "  - same # first\n  - same # second\n",
  ],
  [
    "a removed item does not give its comment to a later equal item",
    ["other", "same"],
    "  - same # first\n  - other # middle\n  - same # second\n",
    "  - other # middle\n  - same # second\n",
  ],
  [
    "a list item map is equal whatever its key order",
    [{ n: 1, name: "x" }],
    "  - name: 'x' # note\n    n: 1\n  - gone # bye\n",
    "  - name: 'x' # note\n    n: 1\n",
  ],
  [
    "a new list item joins the kept ones",
    ["kept", "added"],
    "  - 'kept' # backup\n",
    "  - 'kept' # backup\n  - added\n",
  ],
  [
    "a replaced map keeps surviving keys and drops removed ones",
    { version: "2", inner: { y: "z" }, extra: true },
    "  # why\n  version: '1' # note\n  gone: 1 # bye\n  inner:\n    x: 1 # bye\n    y: 'z' # deep\n",
    "  # why\n  version: '2' # note\n  inner:\n    y: 'z' # deep\n  extra: true\n",
  ],
] as const)
  for (const nl of ["\n", "\r\n"])
    test(`${name} (${JSON.stringify(nl)})`, () => {
      const wrap = (body: string) =>
        `# header\na:\n${body}b: 'unchanged' # outside\n`.replaceAll("\n", nl);
      expect(codec.edit!(wrap(before), [{ path: ["a"], value }])).toEqual({
        text: wrap(after),
        formattingLost: false,
      });
    });
test("a flow list stays a flow list when an item is removed", () => {
  expect(
    codec.edit!("a: [ 'old', 'kept' ] # people\n", [
      { path: ["a"], value: ["kept"] },
    ]),
  ).toEqual({ text: "a: [ 'kept' ] # people\n", formattingLost: false });
});
for (const [name, before, value] of [
  [
    "an alias inside a replaced list",
    "base: &x 1\na:\n  - *x\n  - gone\n",
    [{ source: "x" }],
  ],
  [
    "a removed list item whose anchor is used elsewhere",
    "a:\n  - &x old\n  - kept\nb: *x\n",
    ["kept"],
  ],
  [
    "a shortened list whose anchor is used elsewhere",
    "a: &x\n  - old\n  - kept\nb: *x\n",
    ["kept"],
  ],
] as const)
  test(`${name} is refused, as decoding refuses it`, () => {
    expect(codec.decode(before, DEFAULT_PARSE_LIMITS).ok).toBe(false);
    expect(() => codec.edit!(before, [{ path: ["a"], value }])).toThrow();
  });
test("an anchor nothing uses does not stop a list edit", () => {
  expect(
    codec.edit!("a:\n  - &x old\n  - kept # backup\n", [
      { path: ["a"], value: ["kept"] },
    ]),
  ).toEqual({ text: "a:\n  - kept # backup\n", formattingLost: false });
});
for (const name of ["? [ k ]\n  ", "? { k: 1 }\n  ", "null", "1", "true"])
  test(`a kept map entry named ${JSON.stringify(name)} keeps its comment`, () => {
    const before = `a:\n  ${name}: 'kept' # note\n  gone: 1\n`;
    const decoded = codec.decode(before, DEFAULT_PARSE_LIMITS);
    if (!decoded.ok) throw new Error(decoded.error.message);
    const { gone: _gone, ...value } = (
      decoded.value as { a: Record<string, unknown> }
    ).a;
    expect(Object.values(value)).toEqual(["kept"]);
    const { text } = codec.edit!(before, [{ path: ["a"], value }]);
    expect(text).toContain("'kept' # note\n");
    expect(codec.decode(text, DEFAULT_PARSE_LIMITS)).toEqual({
      ok: true,
      value: { a: value },
    });
  });
for (const [written, key] of [
  ["1", "1"],
  ["true", "true"],
  ["false", "false"],
  ["null", ""],
] as const)
  for (const nl of ["\n", "\r\n"]) {
    test(`changing a ${written} key keeps its spelling, quotes and comments (${JSON.stringify(nl)})`, () => {
      const before =
        `# header\na:\n  # before\n  ${written}: 'old' # beside\n  keep: 'stay' # outside\n`.replaceAll(
          "\n",
          nl,
        );
      expect(codec.edit!(before, [{ path: ["a", key], value: "new" }])).toEqual(
        {
          text: before.replace("'old'", "'new'"),
          formattingLost: false,
        },
      );
    });
    test(`deleting a ${written} key removes it and keeps sibling comments (${JSON.stringify(nl)})`, () => {
      const before =
        `# header\na:\n  ${written}: 'old' # beside\n  # before keep\n  keep: 'stay' # outside\n`.replaceAll(
          "\n",
          nl,
        );
      expect(codec.edit!(before, [{ path: ["a", key] }])).toEqual({
        text: before.replace(`  ${written}: 'old' # beside${nl}`, ""),
        formattingLost: false,
      });
    });
    test(`renaming a ${written} key moves its quotes and inline comment (${JSON.stringify(nl)})`, () => {
      const before =
        `# header\na:\n  ${written}: 'old' # beside\n  # before keep\n  keep: 'stay' # outside\n`.replaceAll(
          "\n",
          nl,
        );
      expect(
        codec.edit!(before, [
          { from: ["a", key], path: ["a", "renamed"], value: "new" },
        ]),
      ).toEqual({
        text:
          before.replace(`  ${written}: 'old' # beside${nl}`, "") +
          `  renamed: 'new' # beside${nl}`,
        formattingLost: false,
      });
    });
  }
for (const nl of ["\n", "\r\n"])
  test(`nested path through a number key keeps ancestor spelling and comments (${JSON.stringify(nl)})`, () => {
    const before =
      "# header\n1:\n  # before\n  true: 'old' # beside\n  keep: 'stay' # outside\n".replaceAll(
        "\n",
        nl,
      );
    expect(
      codec.edit!(before, [{ path: ["1", "true"], value: "new" }]),
    ).toEqual({
      text: before.replace("'old'", "'new'"),
      formattingLost: false,
    });
  });
test("renaming onto an existing entry reports the comment it loses", () => {
  expect(
    codec.edit!("a:\n  1: old\n  2: kept # target\n", [
      { from: ["a", "1"], path: ["a", "2"], value: "new" },
    ]),
  ).toEqual({ text: "a:\n  2: new\n", formattingLost: true });
});
test("a new numeric entry with no existing match is written as text", () => {
  const before = "# header\n1:\n  keep: 'stay' # outside\n";
  expect(codec.edit!(before, [{ path: ["1", "2"], value: "added" }])).toEqual({
    text: `${before}  "2": added\n`,
    formattingLost: false,
  });
});
test("ambiguous entries that decode to the same name keep exact-key lookup", () => {
  const before = '# header\na:\n  1: first # num\n  "1": second # text\n';
  expect(codec.edit!(before, [{ path: ["a", "1"], value: "new" }])).toEqual({
    text: '# header\na:\n  1: first # num\n  "1": new # text\n',
    formattingLost: false,
  });
});
test("sequence index inside a number key works alongside non-text map lookup", () => {
  const before = "# header\n1:\n  - 2: 'old' # beside\n  - keep # outside\n";
  expect(codec.edit!(before, [{ path: ["1", 0, "2"], value: "new" }])).toEqual({
    text: before.replace("'old'", "'new'"),
    formattingLost: false,
  });
});
