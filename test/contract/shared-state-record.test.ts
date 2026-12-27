import { expect, test } from "bun:test";
import { validateSharedStateRecord } from "../../src/generated/validators.ts";

const base = {
  schemaVersion: "forge.shared-record/1",
  namespace: "example.org/notes",
  key: "note/1",
  revision: 1,
};
const reference = {
  digest: `sha256:${"a".repeat(64)}`,
  size: 0,
  holders: ["store-a", "store-b"],
};

test("a shared record holds an opaque inline body or an external reference", () => {
  for (const value of [
    { ...base, body: "" },
    { ...base, body: "not json {" },
    { ...base, external_ref: reference },
  ])
    expect(validateSharedStateRecord(value).ok).toBe(true);
}, 5_000);

const inline = { ...base, body: "x" };
const external = (change: object) => ({
  ...base,
  external_ref: { ...reference, ...change },
});
test.each<[string, unknown]>([
  ["both forms", { ...inline, external_ref: reference }],
  ["neither form", base],
  ["an unknown field", { ...inline, count: 1 }],
  ["another version", { ...inline, schemaVersion: "v2" }],
  ["a parsed body", { ...inline, body: { text: "x" } }],
  ["revision zero", { ...inline, revision: 0 }],
  ["an unknown reference field", external({ url: "x" })],
  ["a digest that is not sha256", external({ digest: "a".repeat(64) })],
  ["a negative size", external({ size: -1 })],
  ["an unsafe size", external({ size: 2 ** 53 })],
  ["no holders", external({ holders: [] })],
  ["a repeated holder", external({ holders: ["a", "a"] })],
  ["an empty holder name", external({ holders: [""] })],
])(
  "a shared record refuses %s",
  (_name, value) => {
    expect(validateSharedStateRecord(value).ok).toBe(false);
  },
  5_000,
);
