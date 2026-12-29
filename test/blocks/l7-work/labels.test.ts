import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type SchemaObject,
  SchemaRegistry,
  validateWithSchema,
} from "../../../src/contract/schema.ts";
import {
  validateListItemsInput,
  validateListItemsOutput,
} from "../../../src/generated/validators.ts";
import type { TrackerVerbs } from "../../../src/ports/tracker.ts";

setDefaultTimeout(30_000);

type Item = {
  id: string;
  labels: string[];
  dependsOn: string[];
  createdAt?: string;
  status?: string;
};
type Handler = (call: {
  input: Record<string, unknown>;
  config?: unknown;
  services: unknown;
}) => {
  items: { id: string }[];
  truncated: boolean;
  next?: string;
  skipped?: string[];
};

const root = resolve(import.meta.dirname, "../../../src/blocks/work");
let operations: Record<string, Handler>;
const globals = globalThis as Record<string, unknown>;
const hadFail = "fail" in globals;
const previousFail = globals.fail;
beforeAll(() => {
  globals.fail = (code: string) => {
    throw new Error(code);
  };
  operations = require(resolve(root, "entry.cts")) as typeof operations;
});
afterAll(() => {
  if (hadFail) globals.fail = previousFail;
  else delete globals.fail;
});

function services(
  items: readonly Item[],
  leases: Readonly<
    Record<string, { expiresAt: string; releasedAt?: string }>
  > = {},
) {
  const records = items.map((item) => ({
    key: `issue:${item.id}`,
    revision: 1,
    updatedAt: "2026-10-20T00:00:00Z",
    value: {
      ...item,
      title: item.id,
      status: item.status ?? "open",
      createdAt: item.createdAt ?? "2026-10-20T00:00:00Z",
    },
  }));
  return {
    crypto: {
      sha256: (s: string) =>
        new Bun.CryptoHasher("sha256").update(s).digest("hex"),
    },
    state: {
      count: (prefix: string) =>
        records.filter((row) => row.key.startsWith(prefix)).length,
      maxNumber: (prefix: string) =>
        records
          .filter((row) => row.key.startsWith(prefix))
          .reduce(
            (max, row) => Math.max(max, Number(/\d+$/.exec(row.key)?.[0] ?? 0)),
            0,
          ),
      list: (prefix = "") =>
        records.filter((row) => row.key.startsWith(prefix)),
      get: (key: string) => records.find((record) => record.key === key),
      lease: (key: string) => leases[key.slice("issue:".length)],
      acquire: () => undefined,
      now: () => 0,
    },
  };
}
const backlog: readonly Item[] = [
  { id: "a", labels: ["p3"], dependsOn: [] },
  { id: "b", labels: ["p1", "bug"], dependsOn: [] },
  { id: "c", labels: [], dependsOn: [] },
  { id: "d", labels: ["p0"], dependsOn: [] },
  { id: "e", labels: ["p1"], dependsOn: [] },
  { id: "f", labels: ["bug", "p0"], dependsOn: ["a"] },
];
function ids(op: string, input: Record<string, unknown>, config?: unknown) {
  return operations[op]!({
    input,
    config,
    services: services(backlog),
  }).items.map((item) => item.id);
}

test("issue.ready with labels returns only items carrying every label", () => {
  expect(ids("issue.ready", { labels: ["p1"] })).toEqual(["b", "e"]);
  expect(ids("issue.ready", { labels: ["p1", "bug"] })).toEqual(["b"]);
  expect(ids("issue.ready", { labels: ["p9"] })).toEqual([]);
});

test("issue.list with labels filters and keeps blocked items", () => {
  expect(ids("issue.list", { labels: ["p0"] })).toEqual(["d", "f"]);
  expect(ids("issue.list", { labels: ["p0"], limit: 1 })).toEqual(["d"]);
  expect(ids("issue.list", {})).toHaveLength(backlog.length);
});

const dated = Array.from({ length: 1005 }, (_, i) => ({
  id: `dated-${i}`,
  labels: [i % 2 ? "odd" : "even"],
  dependsOn: [],
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
}));
function listed(items: readonly Item[], input: Record<string, unknown> = {}) {
  return operations["issue.list"]!({ input, services: services(items) });
}
test("issue.list reports truncation after 1000 of 1005 matches", () => {
  const result = listed(dated);
  expect(result.items).toHaveLength(1000);
  expect(result.truncated).toBe(true);
});
test("issue lists stop at a page the runtime can return and report the rest", () => {
  const runtimeBytes = 1_048_576;
  const bodies = Array.from({ length: 60 }, (_, i) => ({
    id: `big-${i}`,
    labels: [i === 59 ? "p0" : "p1"],
    dependsOn: [],
    body: "é".repeat(20_000),
  }));
  for (const op of ["issue.list", "issue.ready"]) {
    const result = operations[op]!({
      input: {},
      config: { labelOrder: ["p0", "p1"] },
      services: services(bodies),
    });
    const size = Buffer.byteLength(JSON.stringify(result));
    expect(size).toBeLessThan(runtimeBytes);
    expect(size).toBeGreaterThan(runtimeBytes / 2);
    expect(result.truncated).toBe(true);
    expect(result.items[0]?.id).toBe(op === "issue.ready" ? "big-59" : "big-0");
  }
  const one = listed([{ ...bodies[0]!, id: "only" }, ...bodies], { limit: 1 });
  expect(one.items.map((item) => item.id)).toEqual(["only"]);
});
test("issue.list filters createdSince inclusively before limiting", () => {
  const result = listed(dated, { createdSince: dated[1000]!.createdAt });
  expect(result.items.map((item) => item.id)).toEqual(
    dated.slice(1000).map((item) => item.id),
  );
  expect(result.truncated).toBe(false);
});
test("issue.list reports complete small and exactly full lists", () => {
  for (const count of [3, 1000]) {
    const result = listed(dated.slice(0, count));
    expect(result.items).toHaveLength(count);
    expect(result.truncated).toBe(false);
  }
});
test("issue.list counts matches after all filters and compares timestamps", () => {
  const result = listed(dated, {
    createdSince: "2026-01-01T01:16:40+01:00",
    labels: ["even"],
    limit: 2,
  });
  expect(result.items.map((item) => item.id)).toEqual([
    "dated-1000",
    "dated-1002",
  ]);
  expect(result.truncated).toBe(true);
  expect(listed(dated, { createdSince: "2027-01-01T00:00:00Z" })).toEqual({
    items: [],
    truncated: false,
  });
});

test("tracker list accepts full timestamp filters and legacy inputs and outputs", () => {
  const input: TrackerVerbs["list"][0] = {
    createdSince: "2026-01-01T00:16:40Z",
    limit: 2,
  };
  expect(validateListItemsInput(input).ok).toBe(true);
  expect(validateListItemsInput({}).ok).toBe(true);
  expect(
    validateListItemsInput({ status: "open", ready: true, limit: 1 }).ok,
  ).toBe(true);
  for (const createdSince of ["2026-01-02", "2026-01-02T00:00:00", "invalid"])
    expect(validateListItemsInput({ createdSince }).ok).toBe(false);
  const legacy: TrackerVerbs["list"][1] = { items: [] };
  const page: TrackerVerbs["list"][1] = { ...legacy, truncated: false };
  expect(validateListItemsOutput(legacy).ok).toBe(true);
  expect(validateListItemsOutput(page).ok).toBe(true);
  expect(validateListItemsOutput({ items: [], truncated: "false" }).ok).toBe(
    false,
  );
});

test("ordinary issue.list complete and truncated results satisfy the tracker contract", () => {
  for (const limit of [1, 2]) {
    const result = listed(dated.slice(1000, 1002), {
      createdSince: dated[1000]!.createdAt,
      limit,
    });
    expect(result.items).toHaveLength(limit);
    expect(result.truncated).toBe(limit === 1);
    expect(validateListItemsOutput(result)).toMatchObject({ ok: true });
    expect(validateListItemsOutput({ items: result.items })).toMatchObject({
      ok: true,
    });
  }
});

test("issue.ready orders by the first configured label, then stored order", () => {
  const labelOrder = ["p0", "p1", "p2", "p3", "p4"];
  expect(ids("issue.ready", {}, { labelOrder })).toEqual([
    "d",
    "b",
    "e",
    "a",
    "c",
  ]);
  expect(ids("issue.ready", { limit: 2 }, { labelOrder })).toEqual(["d", "b"]);
  expect(ids("issue.ready", { labels: ["p1"] }, { labelOrder })).toEqual([
    "b",
    "e",
  ]);
});

test("a missing or empty labelOrder leaves the stored order", () => {
  const stored = ["a", "b", "c", "d", "e"];
  expect(ids("issue.ready", {})).toEqual(stored);
  expect(ids("issue.ready", {}, {})).toEqual(stored);
  expect(ids("issue.ready", {}, { labelOrder: [] })).toEqual(stored);
});

test("only ready work is reordered", () => {
  const labelOrder = ["p0", "p1", "p2", "p3", "p4"];
  expect(ids("issue.list", {}, { labelOrder })).toEqual(
    backlog.map((item) => item.id),
  );
});

test("issue.list ready predicate matches issue.ready items but keeps stored order", () => {
  const labelOrder = ["p0", "p1", "p2", "p3", "p4"];
  expect(ids("issue.list", { ready: true })).toEqual(ids("issue.ready", {}));
  expect(ids("issue.list", { ready: true }, { labelOrder })).toEqual([
    "a",
    "b",
    "c",
    "d",
    "e",
  ]);
  expect(ids("issue.ready", {}, { labelOrder })).toEqual([
    "d",
    "b",
    "e",
    "a",
    "c",
  ]);
  expect(ids("issue.list", { ready: true, labels: ["p1"] })).toEqual([
    "b",
    "e",
  ]);
  expect(ids("issue.list", { ready: false })).toEqual(
    backlog.map((item) => item.id),
  );
});

test("issue.list blocked predicate matches issue.blocked", () => {
  expect(ids("issue.blocked", {})).toEqual(["f"]);
  expect(ids("issue.list", { blocked: true })).toEqual(["f"]);
  expect(ids("issue.list", { blocked: true, labels: ["p0"] })).toEqual(["f"]);
  expect(ids("issue.list", { blocked: true, labels: ["p1"] })).toEqual([]);
  expect(ids("issue.list", { blocked: false })).toEqual(
    backlog.map((item) => item.id),
  );
  expect(ids("issue.list", { ready: true, blocked: true })).toEqual([]);
  expect(ids("issue.list", { status: "closed", blocked: true })).toEqual([]);
  const paged = listed(
    [
      { id: "dep", labels: [], dependsOn: [] },
      { id: "blocked-a", labels: [], dependsOn: ["dep"] },
      { id: "blocked-b", labels: [], dependsOn: ["dep"] },
    ],
    { blocked: true, limit: 1 },
  );
  expect(paged.items.map((item) => item.id)).toEqual(["blocked-a"]);
  expect(paged.truncated).toBe(true);
});

test("issue.list stale predicate matches issue.stale under expired, live and released leases", () => {
  const leases = {
    a: { expiresAt: "1970-01-01T00:00:00Z" },
    b: { expiresAt: "1970-01-01T01:00:00Z" },
    c: {
      expiresAt: "1970-01-01T00:00:00Z",
      releasedAt: "1970-01-01T00:00:00Z",
    },
  };
  const leased = (op: string, input: Record<string, unknown>) =>
    operations[op]!({ input, services: services(backlog, leases) }).items.map(
      (item) => item.id,
    );
  expect(leased("issue.stale", {})).toEqual(["a"]);
  expect(leased("issue.list", { stale: true })).toEqual(["a"]);
  expect(leased("issue.list", { stale: false })).toEqual(
    backlog.map((item) => item.id),
  );
  expect(leased("issue.ready", {})).toEqual(["a", "c", "d", "e"]);
  expect(leased("issue.list", { ready: true })).toEqual(["a", "c", "d", "e"]);
  expect(leased("issue.list", { stale: true, ready: true })).toEqual(["a"]);
  expect(leased("issue.list", { status: "closed", stale: true })).toEqual([]);
});

test("issue.list blocked and stale predicates exclude closed items that would otherwise match", () => {
  const closedItems: Item[] = [
    { id: "dep", labels: [], dependsOn: [] },
    {
      id: "closed-blocked",
      labels: [],
      dependsOn: ["dep"],
      status: "closed",
    },
    { id: "closed-stale", labels: [], dependsOn: [], status: "closed" },
    { id: "open-blocked", labels: [], dependsOn: ["dep"] },
    { id: "open-stale", labels: [], dependsOn: [] },
  ];
  const leases = {
    "closed-stale": { expiresAt: "1970-01-01T00:00:00Z" },
    "open-stale": { expiresAt: "1970-01-01T00:00:00Z" },
  };
  const closedListed = (input: Record<string, unknown>) =>
    operations["issue.list"]!({
      input,
      services: services(closedItems, leases),
    }).items.map((item) => item.id);
  expect(closedListed({ status: "closed" })).toEqual([
    "closed-blocked",
    "closed-stale",
  ]);
  expect(closedListed({ blocked: true })).toEqual(["open-blocked"]);
  expect(closedListed({ stale: true })).toEqual(["open-stale"]);
  expect(closedListed({ status: "closed", blocked: true })).toEqual([]);
  expect(closedListed({ status: "closed", stale: true })).toEqual([]);
});

test("the tracker list input accepts blocked and stale predicates and refuses non-booleans", () => {
  expect(validateListItemsInput({ blocked: true }).ok).toBe(true);
  expect(validateListItemsInput({ blocked: false }).ok).toBe(true);
  expect(validateListItemsInput({ stale: true }).ok).toBe(true);
  expect(validateListItemsInput({ stale: false }).ok).toBe(true);
  expect(validateListItemsInput({ blocked: "yes" }).ok).toBe(false);
  expect(validateListItemsInput({ stale: 1 }).ok).toBe(false);
});

test("the config schema declares labelOrder with an empty default and refuses other keys", () => {
  const schema = JSON.parse(
    readFileSync(resolve(root, "schemas/config.json"), "utf8"),
  ) as { properties: { labelOrder: { default: unknown } } };
  expect(schema.properties.labelOrder.default).toEqual([]);
  expect(validateWithSchema(schema, { labelOrder: ["p0", "p1"] })).toEqual([]);
  expect(validateWithSchema(schema, { labelOrder: ["p0", "p0"] })).not.toEqual(
    [],
  );
  expect(validateWithSchema(schema, { other: 1 })).not.toEqual([]);
});

test("issue.lint has its own input schema that refuses labels", () => {
  const manifest = JSON.parse(
    readFileSync(resolve(root, "forge.block.json"), "utf8"),
  ) as { operations: Record<string, { input: string }> };
  const read = (path: string) =>
    JSON.parse(readFileSync(path, "utf8")) as SchemaObject;
  const lint = {
    ...read(resolve(root, manifest.operations["issue.lint"]!.input)),
    $id: "urn:forge:test:lint-input",
  };
  const schemas = resolve(root, "../../../schemas");
  const contract = readdirSync(schemas)
    .filter((name) => name.endsWith(".json"))
    .map((name) => read(resolve(schemas, name)));
  const registry = new SchemaRegistry([...contract, lint]);
  const validate = (value: unknown) =>
    registry.validate("urn:forge:test:lint-input", value);
  expect(validate({})).toEqual([]);
  expect(validate({ status: "open", limit: 5 })).toEqual([]);
  expect(validate({ labels: ["p0"] })).not.toEqual([]);
});

test("issue.list continues byte and count pages and binds after to the filters", () => {
  const rows = dated.slice(1, 4).map((row) => ({
    ...row,
    actualFiles: Array.from({ length: 743 }, (_, i) =>
      String(i).padStart(1000, "é").slice(-500),
    ),
  }));
  const first = listed(rows, { status: "open" });
  expect(first.items).toHaveLength(1);
  expect(validateListItemsOutput(first).ok).toBe(true);
  expect(first.next).toBeString();
  expect(() => listed(rows, { after: first.next })).toThrow("INPUT_INVALID");
  expect(() => listed(rows, { after: "bad" })).toThrow("INPUT_INVALID");
  const second = listed(rows, { after: first.next, status: "open", limit: 1 });
  expect(second.items[0]?.id).toBe(rows[1]!.id);
  expect(Buffer.byteLength(JSON.stringify(second))).toBeLessThanOrEqual(
    1048576,
  );
  const last = listed(rows, { status: "open", after: second.next });
  expect(last.items.map((row) => row.id)).toEqual([rows[2]!.id]);
  expect(last.next).toBeUndefined();
  expect(last.truncated).toBe(false);
}, 5000);

test("issue.list walks filtered stored order across count pages", () => {
  const input = { labels: ["odd"], ready: true, limit: 150 };
  const ids: string[] = [];
  let after: string | undefined;
  do {
    const page = listed(dated, { ...input, after });
    ids.push(...page.items.map((row) => row.id));
    after = page.next;
  } while (after && ids.length < dated.length);
  expect(ids).toEqual(
    dated.filter((row) => row.labels.includes("odd")).map((row) => row.id),
  );
}, 5000);

test("an oversized first record cannot strand the next issue", () => {
  const rows = [{ ...dated[1]!, body: "é".repeat(524288) }, dated[2]!];
  const page = listed(rows);
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1048576);
  expect(page.items.map((row) => row.id)).toEqual([rows[1]!.id]);
  expect(page.skipped).toEqual([rows[0]!.id]);
  expect(validateListItemsOutput(page).ok).toBe(true);
}, 5000);

test("issue.list reserves space for next even when both items alone fit", () => {
  const rows = dated.slice(1, 4).map((row) => ({ ...row, body: "" }));
  const empty = listed(rows, { limit: 2 });
  const size =
    Math.floor((1048577 - Buffer.byteLength(JSON.stringify(empty))) / 2) + 1;
  for (const row of rows) row.body = "x".repeat(size);
  const page = listed(rows);
  expect(page.items).toHaveLength(1);
  expect(page.next).toBeString();
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1048576);
}, 5000);

test("issue.list pages dense path arrays before the runtime node limit", () => {
  const actualFiles = Array.from({ length: 120 }, (_, i) => String(i));
  const rows = dated.slice(0, 1000).map((row) => ({ ...row, actualFiles }));
  const first = listed(rows);
  expect(first.truncated).toBe(true);
  expect(first.items.length * actualFiles.length).toBeLessThan(100000);
  expect(
    listed(rows, { after: first.next }).items.length + first.items.length,
  ).toBe(1000);
}, 5000);

test("oversized issues are named once across bounded pages", () => {
  const rows = dated
    .slice(1, 6)
    .map((row) => ({ ...row, body: "é".repeat(524288) }));
  const seen: string[] = [];
  let after: string | undefined;
  do {
    const page = listed(rows, { limit: 2, after });
    expect(page.items).toEqual([]);
    expect(page.skipped!.length).toBeLessThanOrEqual(2);
    seen.push(...page.skipped!);
    expect(seen.length).toBeLessThanOrEqual(rows.length);
    expect(page.truncated).toBe(Boolean(page.next));
    after = page.next;
  } while (after);
  expect(seen).toEqual(rows.map((row) => row.id));
}, 5000);
