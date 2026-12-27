import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { childStdoutSync } from "./child-stdout-fixture.ts";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalState } from "../../../src/assembly/state.ts";
import type { TrackerItem } from "../../../src/generated/types.ts";
const cli =
  process.env.FORGE_MAP_CLI ??
  resolve(import.meta.dirname, "../../../dist/bin/forge.js");
type TreeNode = {
  item: TrackerItem;
  children: TreeNode[];
  openChildren: number;
  closedChildren: number;
};
type Result<Op extends string> = Op extends "tree"
  ? {
      items: TreeNode[];
      parentless: { count: number; ids: string[] };
      closedParents: { count: number; ids: string[] };
    }
  : Op extends "list"
    ? { items: TrackerItem[] }
    : Op extends "lint"
      ? { problems: string[] }
      : TrackerItem;
setDefaultTimeout(30000);
const idPrefix = "demo";
const cliActor = { kind: "human", id: "local-cli" } as const;
const storedId = (id: string) => id.replace(`${idPrefix}-`, "work-");
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
function project() {
  const root = mkdtempSync(join(tmpdir(), "forge738-map-"));
  roots.push(root);
  mkdirSync(join(root, ".forge"));
  writeFileSync(join(root, "package.json"), "{}");
  const configure = (required = false) =>
    writeFileSync(
      join(root, ".forge/config.yaml"),
      `schemaVersion: forge.config/1\nblocks:\n  work:\n    source: { builtin: forge/work }\n    bind: { state: core }\n    config:\n      idPrefix: ${idPrefix}\n` +
        (required
          ? '      labels: { required: [{ prefix: "area:" }, { oneOf: [p0, p1, p2, p3] }] }\n'
          : ""),
    );
  configure();
  let spawnCount = 0;
  function call<Op extends string>(
    op: Op,
    input: Record<string, unknown> = {},
    expected = 0,
    flags?: string[],
  ) {
    spawnCount++;
    const result = childStdoutSync(
      Bun.which("node")!,
      [cli, "issue", op, ...(flags ?? ["--input", JSON.stringify(input)])],
      {
        cwd: root,
        env: {
          ...process.env,
          FORGE_DEVICE_ROOT: join(root, "device"),
          FORGE_SESSION: "map-test",
        },
        timeout: 10000,
      },
    );
    expect(result.error).toBeUndefined();
    if (op === "lint") expect(result.status).toBe(expected);
    if (expected === 0)
      expect(result.status, result.stdout + result.stderr).toBe(0);
    else expect(result.status, result.stdout + result.stderr).not.toBe(0);
    return JSON.parse(result.stdout) as {
      ok: boolean;
      result: Result<Op>;
      error: { code: string };
    };
  }
  return {
    root,
    call,
    configure,
    get spawnCount() {
      return spawnCount;
    },
  };
}
type Seed = {
  title: string;
  status?: "open" | "closed";
  kind?: string;
  labels?: string[];
  parent?: string;
};
const seedClock = Date.parse("2026-01-01T00:00:00.000Z");
async function seedIssues(root: string, seeds: readonly Seed[]) {
  const state = new LocalState(join(root, ".forge/state.sqlite"));
  const created: { id: string; createdAt: string }[] = [];
  try {
    const owner = (await state.open(true))!;
    for (const seed of seeds) {
      const opened = owner.putNext(
        "forge/work",
        "issue:work-",
        (_key, sequence) => {
          const createdAt = new Date(seedClock + sequence * 1000).toISOString();
          created.push({ id: `${idPrefix}-${sequence}`, createdAt });
          return {
            value: {
              id: `work-${sequence}`,
              prefix: idPrefix,
              title: seed.title,
              status: "open",
              labels: seed.labels ?? [],
              dependsOn: [],
              createdAt,
              ...(seed.kind === undefined ? {} : { kind: seed.kind }),
              ...(seed.parent === undefined
                ? {}
                : { parent: storedId(seed.parent) }),
            },
          };
        },
        cliActor,
      );
      if (seed.status === "closed")
        owner.put(
          "forge/work",
          opened.key,
          {
            ...(opened.value as object),
            status: "closed",
            withoutReceipt: "disposable acceptance fixture",
          },
          cliActor,
          { expectRevision: opened.revision },
        );
    }
  } finally {
    await state.close();
  }
  return created;
}
async function projectWithIssues() {
  const { root, call, configure } = project();
  const [epic] = await seedIssues(root, [
    { title: "epic", kind: "epic", labels: ["area:tracker", "p1"] },
  ]);
  const [one, two] = await seedIssues(root, [
    { title: "one", kind: "task", labels: ["p1"], parent: epic!.id },
    { title: "two", kind: "bug", labels: ["area:tracker", "p1", "p2"] },
  ]);
  return { root, call, configure, epic: epic!, one: one!, two: two! };
}
async function storedIssue(root: string, id: string) {
  const state = new LocalState(join(root, ".forge/state.sqlite"));
  try {
    const owner = (await state.open(false))!;
    return owner.get("forge/work", `issue:${storedId(id)}`)!;
  } finally {
    await state.close();
  }
}
test("a seeded issue is stored as the built CLI stores the same input", async () => {
  const { root, call } = project();
  const [epic] = await seedIssues(root, [{ title: "epic", kind: "epic" }]);
  const input = {
    title: "same input",
    kind: "task",
    labels: ["area:tracker", "p1"],
    parent: epic!.id,
  };
  const created = call("create", input).result;
  const [seeded] = await seedIssues(root, [input]);
  const comparable = async (id: string) => {
    const record = await storedIssue(root, id);
    return {
      ...record,
      key: "ignored",
      updatedAt: "ignored",
      value: {
        ...(record.value as object),
        id: "ignored",
        createdAt: "ignored",
      },
    };
  };
  expect(
    await comparable(seeded!.id),
    "ignoring only key, updatedAt, value.id and value.createdAt",
  ).toStrictEqual(await comparable(created.id));
});
test("built CLI updates parent with lease, revision, null, cycle and unknown-parent checks", async () => {
  const { call, epic, one, two } = await projectWithIssues();
  call("claim", { id: two.id });
  expect(
    call("update", { id: two.id, parent: epic.id, expectRevision: 1 }).result
      .parent,
  ).toBe(epic.id);
  expect(call("show", { id: two.id }).result.parent).toBe(epic.id);
  expect(
    call("update", { id: two.id, parent: null, expectRevision: 2 }).result,
  ).not.toHaveProperty("parent");
  expect(call("show", { id: two.id }).result).not.toHaveProperty("parent");
  expect(
    call(
      "update",
      { id: two.id, parent: `${idPrefix}-999`, expectRevision: 3 },
      1,
    ).error.code,
  ).toBe("NOT_FOUND");
  expect(
    call("update", { id: two.id, parent: epic.id, expectRevision: 1 }, 1).error
      .code,
  ).toBe("REVISION_CONFLICT");
  call("claim", { id: epic.id });
  expect(
    call("update", { id: epic.id, parent: one.id, expectRevision: 1 }, 1).error
      .code,
  ).toBe("INPUT_CONFLICT");
  expect(
    call("update", { id: one.id, parent: two.id, expectRevision: 1 }, 1).ok,
  ).toBe(false);
});
test("built CLI list returns exact ids for each filter and their AND combination", async () => {
  const { call, epic, one, two } = await projectWithIssues();
  for (const [input, ids] of [
    [{ parent: epic.id }, [one.id]],
    [{ parent: "none" }, [epic.id, two.id]],
    [{ kind: "bug" }, [two.id]],
    [{ label: ["area:tracker", "p2"] }, [two.id]],
    [{ parent: epic.id, kind: "bug", label: ["p1"] }, []],
    [
      {
        status: "open",
        parent: epic.id,
        kind: "task",
        label: ["p1"],
        createdSince: one.createdAt,
        limit: 1,
      },
      [one.id],
    ],
  ] as const)
    expect(
      call("list", input).result.items.map((i: TrackerItem) => i.id),
    ).toEqual([...ids]);
  expect(
    call("list", {}, 0, [
      "--parent",
      epic.id,
      "--kind",
      "task",
      "--label",
      JSON.stringify(["p1"]),
    ]).result.items.map((i: TrackerItem) => i.id),
  ).toEqual([one.id]);
});
test("built CLI tree shows counts, nesting, parentless and closed-parent issues", async () => {
  const { root, call, epic, one, two } = await projectWithIssues();
  const [, closedParent] = await seedIssues(root, [
    { title: "closed", status: "closed", parent: epic.id },
    { title: "closed parent", kind: "epic", status: "closed" },
  ]);
  const [orphan] = await seedIssues(root, [
    { title: "orphan", parent: closedParent!.id },
  ]);
  const result = call("tree").result;
  expect(result.items).toMatchObject([
    {
      item: { id: epic.id },
      openChildren: 1,
      closedChildren: 1,
      children: [{ item: { id: one.id } }],
    },
  ]);
  expect(result.parentless).toEqual({ count: 2, ids: [epic.id, two.id] });
  expect(result.closedParents).toEqual({ count: 1, ids: [orphan!.id] });
  expect(call("tree", {}, 0, [epic.id]).result.items[0]!.item.id).toBe(epic.id);
});
test("built CLI lint reads required groups and default config stays silent", async () => {
  const fixture = project();
  const { root, call, configure } = fixture;
  const [first, second] = await seedIssues(root, [
    { title: "one", labels: ["p1"] },
    { title: "two", labels: ["area:tracker", "p1", "p2"] },
  ]);
  const one = first!;
  const two = second!;
  expect(call("lint").result.problems).toEqual([]);
  configure(true);
  const lint = call("lint", {}, 1);
  expect(lint).toMatchObject({ ok: false, status: "FAIL" });
  const problems = lint.result.problems;
  expect(problems).toHaveLength(2);
  expect(
    problems.some(
      (p) => p.includes(one.id) && p.includes("area:") && p.includes("0"),
    ),
  ).toBe(true);
  expect(
    problems.some(
      (p) => p.includes(two.id) && p.includes("p0") && p.includes("2"),
    ),
  ).toBe(true);
  configure();
  expect(call("lint").result.problems).toEqual([]);
  expect(fixture.spawnCount).toBe(3);
});
