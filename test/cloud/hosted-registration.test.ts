import type { SqlDatabase } from "../../src/ports/store.ts";
import type { V3Image } from "../../cloud/src/v3-store.ts";
import { inventoryPageV3 } from "../../cloud/src/v3-inventory.ts";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  hostedMcpTools,
  reservedToolNames,
} from "../../cloud/src/clerk-mcp.ts";
import { registerHosted, hosted } from "../../cloud/src/hosted-registration.ts";
import {
  LIST_PROJECTS_TOOL,
  withProjectParameter,
} from "../../cloud/src/mcp-project.ts";
import { failed, parseCommand } from "../../cloud/src/issue-commands.ts";
import { pinnedTools } from "../../cloud/src/mcp-pinned-tools.ts";
import { mcpRpc } from "../../cloud/src/mcp-rpc.ts";

test("shipped pinned and unified descriptors match the pre-registration bytes", () => {
  expect(
    createHash("sha256")
      .update(
        JSON.stringify([
          hosted.records("block").operations,
          hosted.records("memory").operations,
        ]),
      )
      .digest("hex"),
  ).toBe("3d8a468c933c39f56697e083babb6ca58c9310898fc3cfbb59311eb72e4ecd89");
  expect(
    createHash("sha256")
      .update(JSON.stringify(hosted.records("work").operations))
      .digest("hex"),
  ).toBe("79af8ec8bf71f0e689f1f238ce2353db533ac3ed5b7f31870fadd61d907683db");
  const hash = (surface: "pinned" | "unified") =>
    createHash("sha256")
      .update(JSON.stringify(hostedMcpTools(surface)))
      .digest("hex");
  expect(hash("pinned")).toBe(
    "89ddf40e0d59abf97ec8ab741a6e6e9e131a86cad5f191d40cce0432f52335a8",
  );
  expect(hash("unified")).toBe(
    "90bc771e4ef383eade6015be9e94d444ab15de46cfbdecfa585bc0097065eb1a",
  );
}, 5000);

for (const surface of ["pinned", "unified"] as const) {
  test(
    surface + " keeps omitted feedback unavailable to custom blocks",
    async () => {
      const registration = registerHosted({ routing: true, feedback: false });
      const builtins = [...pinnedTools(registration), ...registration.tools];
      const reserved = reservedToolNames(registration);
      expect(reserved.has("feedback.submit")).toBe(true);
      const custom = registration.records("block").customTools(
        [
          {
            id: "submit",
            version: "1.0.0",
            digest: "test",
            registeredAt: "",
            updatedAt: "",
            operations: ["feedback", "other"].map((name) => ({
              name,
              description: name,
              inputSchema: { type: "object" },
              readOnly: true,
            })),
          },
        ],
        reserved,
      );
      const tools =
        surface === "pinned"
          ? [...builtins, ...custom.tools]
          : [LIST_PROJECTS_TOOL, ...builtins.map(withProjectParameter)];
      const rpc = async (method: string, name?: string) =>
        (
          await mcpRpc(
            new Request("https://forge.test/mcp", {
              method: "POST",
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method,
                params: { name, arguments: {} },
              }),
            }),
            () => {
              throw new Error("unexpected dispatch");
            },
            undefined,
            { tools },
          )
        ).text();
      expect([...custom.targets.keys()]).toEqual(["submit_other"]);
      expect(await rpc("tools/list")).not.toContain("submit_feedback");
      const unknown = await rpc("tools/call", "unknown");
      expect(unknown).toContain("Unknown tool");
      expect(await rpc("tools/call", "submit_feedback")).toBe(unknown);
    },
    5000,
  );
}

for (const omitted of [
  "routing",
  "feedback",
  "blocks",
  "memory",
  "work",
] as const) {
  test(
    "server without " + omitted + " rejects absent tools before dispatch",
    async () => {
      const registration = registerHosted({
        work: omitted !== "work",
        memory: omitted !== "memory",
        blocks: omitted !== "blocks",
        routing: omitted !== "routing",
        feedback: omitted !== "feedback",
      });
      const tools = [...pinnedTools(registration), ...registration.tools];
      expect(registration.routing === undefined).toBe(omitted === "routing");
      expect(tools.some((t) => t.name === "submit_feedback")).toBe(
        omitted !== "feedback",
      );
      const call = async (name: string) =>
        (
          await mcpRpc(
            new Request("https://forge.test/mcp", {
              method: "POST",
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: {} },
              }),
            }),
            () => {
              throw new Error("unexpected dispatch");
            },
            undefined,
            { tools },
          )
        ).text();
      const unknown = await call("unknown");
      if (omitted === "work") {
        const records = registration.records("work");
        const stored = {
          id: "work-1",
          prefix: "old",
          title: "Stored",
          status: "open",
          labels: [],
          dependsOn: [],
          createdAt: "2026-01-01T00:00:00.000Z",
        };
        expect(records.slotValid("issue:work-1", stored)).toBe(true);
        expect(records.slotValid("issue:work-2", stored)).toBe(false);
        expect(
          records.project(
            { revision: 1, updatedAt: stored.createdAt },
            stored,
            stored.id,
            "new",
            undefined,
          )?.id,
        ).toBe("new-1");

        for (const tool of [...hosted.workTools, ...hosted.preflightTools]) {
          expect(await call(tool.name)).toBe(unknown);
          expectUnknown(tool.op, registration);
        }
        for (const op of [
          "lane.control",
          "lane.stop",
          "lane.resume",
          "lane.dispatch",
          "issue.close",
          "issue.preflight",
          "issue.apply",
          "issue.links",
          "issue.comments",
          "issue.dep",
          "issue.link",
          "issue.renew",
          "issue.ready",
          "issue.blocked",
          "issue.stale",
        ])
          expectUnknown(op, registration);
      }
      if (omitted === "memory") {
        for (const name of [
          "memory_list",
          "memory_add",
          "memory_show",
          "memory_search",
          "memory_propose-forget",
          "decision_propose",
          "decision_list",
          "decision_show",
        ])
          expect(await call(name)).toBe(unknown);
        for (const op of [
          "cloud.memory-list",
          "cloud.decision-show",
          "memory.add",
          "memory.show",
          "memory.search",
          "memory.propose-forget",
          "decision.list",
          "decision.propose",
        ])
          expectUnknown(op, registration);
        const note = hosted.records("memory").actions["memory.add"].effect({
          kind: "note",
          text: "stored",
          tags: [],
          links: [],
          number: 1,
          time: 1,
        });
        const decision = hosted
          .records("memory")
          .actions["decision.propose"].effect({
            title: "Stored",
            text: "A decision",
            number: 1,
            time: 1,
          });
        for (const record of [note, decision]) {
          const operation = registration.outcomeOperation(record.result);
          expect(operation).toBe(
            record === note ? "memory.add" : "decision.propose",
          );
          expect(registration.outcomeCheck(operation)?.(record.result)).toBe(
            true,
          );
          expect(registration.outcomeCheck(operation)?.({})).toBe(false);
        }
        for (const { key, value } of [...note.writes, ...decision.writes])
          expect(
            registration
              .records("memory")
              .slotValid(key, JSON.parse(JSON.stringify(value))),
          ).toBe(true);
        expect(registration.records("memory").slotValid("note-1", {})).toBe(
          false,
        );
      }
      if (omitted === "blocks") {
        for (const name of ["block_list", "block_register", "block_show"])
          expect(await call(name)).toBe(unknown);
        for (const op of [
          "cloud.block-list",
          "cloud.block-register",
          "cloud.block-show",
          "cloud.block-invoke",
        ])
          expectUnknown(op, registration);
      }
      expect(unknown).toContain("Unknown tool");
      expect(
        await call(omitted === "feedback" ? "submit_feedback" : "route_get"),
      ).toBe(unknown);
    },
    5000,
  );
}

test("registered feedback preserves success and refusal response bytes", async () => {
  const submission = registerHosted({
    routing: false,
    feedback: true,
  }).submission!;
  const request = {
    secretKey: "test",
    labels: [],
    takeBucket: () => Promise.resolve(true),
    fetchFn: ((..._args: Parameters<typeof fetch>) =>
      Promise.resolve(Response.json({ id: "fbk_test" }))) as typeof fetch,
  };
  const valid = { kind: "idea", task: "task", description: "example" };
  expect(await (await submission.run(valid, request)).text()).toBe(
    '{"ok":true,"result":{"feedback_id":"fbk_test"}}',
  );
  expect(
    await (
      await submission.run(valid, {
        ...request,
        takeBucket: () => Promise.resolve(false),
      })
    ).text(),
  ).toBe(
    '{"ok":false,"error":{"code":"rate_limited","message":"rate_limited"},"result":{"status":"rate_limited","reason":"local_rate_limit"}}',
  );
}, 5000);

function expectUnknown(
  op: string,
  registration: ReturnType<typeof registerHosted>,
) {
  const parse = (name: string) =>
    parseCommand(
      JSON.stringify({
        requestId: "fixture",
        op: name,
        input: {},
        context: { actor: { kind: "agent", id: "fixture" } },
      }),
      { device: "laptop", project: "a" },
      registration,
    );
  expect(() => parse("unknown.command")).toThrow("No such command");
  expect(() => parse(op)).toThrow("No such command");
}

test("omitted blocks still reserves block_list", () => {
  const registration = registerHosted({
    routing: true,
    feedback: true,
    blocks: false,
  });
  const reserved = reservedToolNames(registration);
  expect(registration.reserved).toContain("block_list");
  const custom = registration.records("block").customTools(
    [
      {
        id: "block",
        version: "1.0.0",
        digest: "test",
        registeredAt: "",
        updatedAt: "",
        operations: ["list", "other"].map((name) => ({
          name,
          description: name,
          inputSchema: { type: "object" },
          readOnly: true,
        })),
      },
    ],
    reserved,
  );
  expect([...custom.targets.keys()]).toEqual(["block_other"]);
}, 5000);

test("omitted memory still reserves memory_list", () => {
  const registration = registerHosted({
    routing: true,
    feedback: true,
    blocks: true,
    memory: false,
  });
  const reserved = reservedToolNames(registration);
  expect(registration.reserved).toContain("memory_list");
  const custom = registration.records("block").customTools(
    [
      {
        id: "memory",
        version: "1.0.0",
        digest: "test",
        registeredAt: "",
        updatedAt: "",
        operations: ["list", "other"].map((name) => ({
          name,
          description: name,
          inputSchema: { type: "object" },
          readOnly: true,
        })),
      },
    ],
    reserved,
  );
  expect([...custom.targets.keys()]).toEqual(["memory_other"]);
}, 5000);

test("omitted work still reserves project_preflight", () => {
  const registration = registerHosted({
    routing: true,
    feedback: true,
    blocks: true,
    work: false,
  });
  const reserved = reservedToolNames(registration);
  expect(registration.reserved).toContain("project_preflight");
  const custom = registration.records("block").customTools(
    [
      {
        id: "project",
        version: "1.0.0",
        digest: "test",
        registeredAt: "",
        updatedAt: "",
        operations: ["preflight", "other"].map((name) => ({
          name,
          description: name,
          inputSchema: { type: "object" },
          readOnly: true,
        })),
      },
    ],
    reserved,
  );
  expect([...custom.targets.keys()]).toEqual(["project_other"]);
}, 5000);

test("direct hosted lease decisions preserve dependency revisions and reject malformed grants", () => {
  const leases = hosted.records("work").leases;
  expect(
    leases.readSet("issue:work-7", 4, [
      ["work-2", { revision: 8 }],
      ["work-3", undefined],
    ]),
  ).toEqual([
    { key: "issue:work-7", expectRevision: 4 },
    { key: "issue:work-2", expectRevision: 8 },
    { key: "issue:work-3", expectRevision: 0 },
  ]);
  const expiresAt = "2026-12-31T10:00:00.000Z";
  expect(leases.grant("forge-7", { generation: 0, expiresAt })).toBeUndefined();
  expect(
    leases.grant("forge-7", { generation: 1, expiresAt: "bad" }),
  ).toBeUndefined();
  expect(leases.release({ id: "forge-7" })).toEqual({
    id: "forge-7",
    ttlMs: 0,
  });
}, 5000);

test("only lane.stop accepts stop operations", () => {
  const lanes = hosted.records("work").lanes;
  for (const input of [{ all: true }, { id: "work-1" }]) {
    expect(lanes.inputValid("lane.stop", input)).toBe(true);
    for (const op of ["", "lane.Stop", "lane.stop.extra", "stop"])
      expect(lanes.inputValid(op, input)).toBe(false);
  }
}, 5000);

import {
  configured,
  storedId,
  shownItem,
  checkedValue,
  shownId,
} from "../../cloud/src/issue-read.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";

function withoutWork() {
  const original = { ...hosted };
  hosted.workRecords = undefined;

  return {
    [Symbol.dispose]() {
      Object.assign(hosted, original);
    },
  };
}

function outcome(read: () => unknown) {
  try {
    return read();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error;
    throw error;
  }
}

type Row = Record<string, unknown>;
function variants(row: Row, damaged: unknown[] = [null, false]): Row[] {
  const rows = [row, { ...row, extra: true }];
  for (const key of Object.keys(row)) {
    const missing = { ...row };
    delete missing[key];
    rows.push(missing, ...damaged.map((value) => ({ ...row, [key]: value })));
  }
  return rows;
}

const storedIssue = {
  id: "work-1",
  title: "Task",
  status: "open",
  labels: ["ci"],
  dependsOn: ["work-2"],
  parent: "work-3",
  createdAt: "2026-01-01T00:00:00Z",
};

test("stored preflight issues agree with work during replay", () => {
  const record = {
    namespace: "forge/work",
    key: "issue:work-1",
    revision: 1,
    updatedAt: storedIssue.createdAt,
    value: storedIssue,
  };
  const rows = [
    ...variants(record),
    ...[
      ...variants({
        ...storedIssue,
        prefix: "old",
        closeReason: "done",
        lease: "forged",
      }),
      ...[[], [1], Array.from({ length: 257 }, (_, i) => "work-" + i)].map(
        (dependsOn) => ({ ...storedIssue, dependsOn }),
      ),
    ].map((value) => ({ ...record, value })),
  ];
  const read = () => [
    ...rows.map((row) => [
      outcome(() => checkedValue(row, "work-1")),
      outcome(() => shownItem(row, "work-1", undefined, 0, "app")),
    ]),
    ...[
      "app",
      "a-b",
      "A",
      "a--b",
      "",
      "é",
      "a".repeat(32),
      "a".repeat(33),
      null,
    ].map((prefix) => outcome(() => configured(prefix))),
    ...[
      "app-1",
      "APP-02",
      "old-3",
      "a-b-4",
      "app-",
      "é-1",
      "work-1",
      "work-x",
    ].map((id) => [
      outcome(() => storedId(id, "app", (p) => p === "old")),
      shownId(id, "app"),
    ]),
  ];
  expect(shownItem(record, "work-1", undefined, 0, "app")).toMatchObject({
    id: "app-1",
    parent: "app-3",
    dependsOn: ["app-2"],
  });
  expect(() => configured("a".repeat(33))).toThrow(ForgeFailure);
  expect(storedId("APP-02", "app", () => false)).toBe("work-02");
  expect(() =>
    checkedValue(
      { ...record, value: { ...storedIssue, dependsOn: [1] } },
      "work-1",
    ),
  ).toThrow(ForgeFailure);
  const expected = read();
  using _work = withoutWork();
  expect(read()).toEqual(expected);
}, 5000);

import { fixture, now } from "./merge-evidence.fixture.ts";
import { evaluateMergeEvidence } from "../../cloud/src/merge-evidence.ts";
import {
  decodeEvidence,
  evidenceReceiptId,
} from "../../cloud/src/v3-evidence.ts";

function nestedDamage(value: unknown): unknown[] {
  if (Array.isArray(value))
    return value.flatMap((item: unknown, index) =>
      nestedDamage(item).map((damaged) =>
        (value as unknown[]).with(index, damaged),
      ),
    );
  if (!value || typeof value !== "object") return [];
  const row = value as Row;
  return [
    ...variants(row, [false]).slice(1),
    ...Object.entries(row).flatMap(([key, item]) =>
      nestedDamage(item).map((damaged) => ({ ...row, [key]: damaged })),
    ),
  ];
}

test("stored receipts agree with work for nested evidence and digest damage", () => {
  const f = fixture();
  const evaluated = evaluateMergeEvidence(
    f.policy,
    f.expected,
    f.observation,
    now,
  );
  if (!evaluated.eligible) throw new Error("Invalid evidence fixture");
  const work = hosted.records("work").evidence;
  const id = work.id("app", "work-1", "result");
  expect(id).toBe("3cc12b2b-3a36-8d54-6b7b-1953d5caf2b9");
  const candidate = evaluated.candidate;
  const receipt = {
    format: "forge.cloud-evidence-receipt/1",
    id,
    origin: "verified",
    subjectKind: "merge-commit",
    candidate,
    policy: f.policy,
    repository: { host: "github.com", owner: "owner", repo: "app" },
    actor: "builder",
    device: "pc",
    verifierVersion: "1",
  };
  const rows = [
    receipt,
    { ...receipt, origin: "imported" },
    { ...receipt, actor: "é".repeat(256) },
    ...nestedDamage(receipt),
    { ...receipt, actor: "" },
    { ...receipt, actor: "x".repeat(257) },
    { ...receipt, id: id.toUpperCase() },
    ...["a".repeat(63), "G".repeat(64), "0".repeat(65)].map((policyDigest) => ({
      ...receipt,
      candidate: { ...candidate, policyDigest },
    })),
  ];
  const expected = rows.map((row) => work.valid(row));
  expect(expected).toEqual(rows.map((_, i) => i < 3));
  using _work = withoutWork();
  expect(evidenceReceiptId("app", "work-1", "result")).toBe(id);
  for (const [i, row] of rows.entries()) {
    const read = () => decodeEvidence(JSON.stringify(row));
    if (expected[i]) expect<unknown>(read()).toEqual(row);
    else expect(read).toThrow("RECEIPT_INVALID");
  }
  expect(() =>
    decodeEvidence(
      JSON.stringify({
        ...receipt,
        candidate: { ...candidate, policyDigest: "0".repeat(64) },
      }),
    ),
  ).toThrow("RECEIPT_INVALID");
}, 5000);

import {
  normalizeFileDeclarations,
  FILE_DECLARATION_REFUSALS as messages,
  overFileDeclarationBudget,
} from "../../src/hosted/file-declarations.ts";
import { INPUT_REFUSALS } from "../../cloud/src/v3-refusals.ts";
import { validateUpdateItemInput } from "../../src/generated/validators.ts";

const update = {
  id: "work-1",
  expectRevision: 1,
  expectedFiles: ["./src//a"],
  actualFiles: ["lib/b"],
  filesAt: "a".repeat(40),
};
const paths = (n: number) => Array.from({ length: n }, (_, i) => "p" + i);
const declarations = [
  ...variants(update),
  ...[
    "..",
    "a/../b",
    "a\\b",
    "C:/a",
    "!a",
    "/a",
    "a/",
    "a/.",
    "a***",
    "a\0b",
    "a[b]",
    "./a//b",
    "中文/é",
    "x".repeat(1024),
    "x".repeat(1025),
  ].map((path) => ({ ...update, expectedFiles: [path] })),
  ...[256, 257].map((n) => ({ ...update, expectedFiles: paths(n) })),
  ...[1024, 1025].map((n) => ({ ...update, actualFiles: paths(n) })),
  ...["A".repeat(40), "g".repeat(40), "a".repeat(39), "a".repeat(41)].map(
    (filesAt) => ({ ...update, filesAt }),
  ),
  { ...update, body: "é".repeat(41000) },
];

test("stored file declarations retain work normalization, budgets and refusal messages", () => {
  const writes = hosted.records("work").writes;
  const expected = declarations.map((row) => writes.update(row));
  const budgets = [81919, 81920, 81921].map((bytes) => {
    const base = { actualFiles: [], body: "" };
    return { ...base, body: "x".repeat(bytes - JSON.stringify(base).length) };
  });
  const errors = budgets.map((row) => writes.fileError(row));
  using _work = withoutWork();
  expect(normalizeFileDeclarations(update)).toEqual({
    ok: true,
    patch: {
      expectedFiles: ["src/a"],
      actualFiles: ["lib/b"],
      filesAt: update.filesAt,
    },
  });
  for (const path of ["a/../b", "a\\b", "x".repeat(1025)])
    expect(normalizeFileDeclarations({ expectedFiles: [path] })).toEqual({
      ok: false,
      message: messages.paths,
    });
  for (const row of [
    { expectedFiles: paths(257) },
    { actualFiles: paths(1025) },
  ])
    expect(normalizeFileDeclarations(row)).toEqual({
      ok: false,
      message: messages.paths,
    });
  expect(normalizeFileDeclarations({ filesAt: "A".repeat(40) })).toEqual({
    ok: false,
    message: messages.filesAt,
  });
  expect(errors).toEqual([undefined, undefined, messages.size]);
  expect(
    budgets.map((row) =>
      overFileDeclarationBudget(row) ? messages.size : undefined,
    ),
  ).toEqual(errors);
  for (const message of Object.values(messages))
    expect(INPUT_REFUSALS["issue.update"]).toContainEqual({
      code: "INPUT_INVALID",
      message,
      retry: "never",
    });
  expect(
    declarations.map((row) => {
      const checked = validateUpdateItemInput(row);
      if (!checked.ok) return undefined;
      const result = normalizeFileDeclarations(checked.value);
      return result.ok ? { ...checked.value, ...result.patch } : result.message;
    }),
  ).toEqual(expected);
}, 5000);

import { checkedDepInput } from "../../cloud/src/issue-dep.ts";
import { checkedUpdateInput } from "../../cloud/src/issue-update.ts";
import { applyEffect } from "../../cloud/src/v3-record-transitions.ts";
import { digestValue } from "../../src/core/config/pointer.ts";
import { fromFailure } from "../../src/serve/errors.ts";

test("stored dependency and update inputs agree with work during replay", () => {
  const dep = {
    id: "work-1",
    target: "work-2",
    action: "add" as const,
    expectRevision: 1,
  };
  const deps = [
    ...variants(dep),
    { ...dep, action: "remove" },
    { ...dep, action: "ADD" },
    ...[0, 1.5].map((expectRevision) => ({ ...dep, expectRevision })),
    ...["", "a".repeat(200), "é".repeat(201)].flatMap((id) => [
      { ...dep, id },
      { ...dep, target: id },
    ]),
  ];
  const edits = [
    ...declarations,
    ...variants({ ...update, title: "Title", labels: ["one"], body: "body" }),
    { ...update, kind: "bug" },
    { ...update, dependsOn: [] },
    { ...update, parent: null },
  ];
  const read = () => [
    ...deps.map((row) => outcome(() => checkedDepInput(row))),
    ...edits.map((row) => outcome(() => checkedUpdateInput(row))),
  ];
  const expected = read();
  expect(checkedDepInput(dep)).toEqual(dep);
  expect(checkedUpdateInput(update)).toMatchObject({
    expectedFiles: ["src/a"],
  });
  using _work = withoutWork();
  expect(read()).toEqual(expected);
}, 5000);

test("stored sync replay requires canonical issue values and the full record digest", () => {
  const { parent: _parent, ...base } = storedIssue;
  const value = {
    ...base,
    prefix: "app",
    dependsOn: [],
    body: "body",
    kind: "bug",
    expectedFiles: ["a"],
    actualFiles: ["b"],
    filesAt: update.filesAt,
    updatedAt: base.createdAt,
  };
  const sync = hosted.records("work").sync;
  const event = {
    key: "r1",
    op: "put",
    prefix: "app",
    revision: 1,
    value,
    digest: digestValue(value),
  };
  expect(sync.recordDigest(value, "app")).toBe(event.digest);
  const closed = sync.project(
    { ...value, status: "closed", receipt: "proof" },
    "app",
  );
  expect(closed).toMatchObject({
    withoutReceipt: "Imported: closed with receipt proof",
  });
  const put = (item: Row) => ({
    ...event,
    value: item,
    digest: digestValue(item),
  });
  const batches = [
    ...variants(event).map((row) => [row]),
    ...variants(value).map((row) => [put(row)]),
    [put(closed)],
    ...[
      event.digest.slice(1),
      event.digest.toUpperCase(),
      sync.digest(value, "app"),
      digestValue({ ...value, body: "changed" }),
    ].map((digest) => [{ ...event, digest }]),
    [],
    Array.from({ length: 101 }, (_, i) =>
      put({ ...value, id: "work-" + (i + 1) }),
    ).map((row, i) => ({ ...row, key: "r" + (i + 1) })),
  ];
  const replay = (events: unknown[]) =>
    outcome(() =>
      applyEffect(
        events,
        0,
        0,
        () => undefined,
        () =>
          new ForgeFailure({
            code: "INPUT_INVALID",
            message: "refused",
            retry: "never",
          }),
      ),
    );
  const expected = batches.map(replay);
  const hundred = batches.at(-1)!.slice(0, 100);
  expect(replay(hundred)).toMatchObject({ floor: 100 });
  expect(expected[0]).toMatchObject({ floor: 1 });
  expect(replay([put(closed)])).toMatchObject({ floor: 1 });
  for (const result of expected.slice(-6))
    expect(result).toMatchObject({ message: "refused" });
  using _work = withoutWork();
  expect(replay(hundred)).toMatchObject({ floor: 100 });
  expect(batches.map(replay)).toEqual(expected);
}, 5000);

test("stored refusals expose only reason ids known to work", () => {
  const reasons = [
    "guard.epoch_changed",
    "guard.deadline_passed",
    "claim.reopen_disabled",
    "claim.ttl_exceeds_token",
    "intent.conflict",
    "intent.expired",
    "lane.stop_unsupported",
    "lane.dispatch_unsupported",
    "lane.resume_unsupported",
    "receipt.delivery_mismatch",
    "receipt.pr_open",
    "receipt.pr_closed_unmerged",
    "store.unregistered_table",
    "unknown",
    "receipt.PR_OPEN",
    "toString",
    "__proto__",
    "",
  ];
  const error = {
    code: "INPUT_INVALID",
    message: "bad",
    retry: "never" as const,
  };
  const work = hosted.records("work").refusals;
  const expected = reasons.map((reasonId) =>
    work.known(reasonId) ? { ...error, reasonId } : error,
  );
  expect(expected).toEqual(
    reasons.map((reasonId, i) => (i < 13 ? { ...error, reasonId } : error)),
  );
  using _work = withoutWork();
  for (const [i, id] of reasons.entries()) {
    expect(fromFailure(new ForgeFailure(error, id)).body).toEqual({
      ok: false,
      error: expected[i],
    });
    expect(failed(error, id)).toMatchObject({ error: expected[i] });
    if (i >= 13) expect(failed(error, id)).not.toHaveProperty("error.reasonId");
  }
}, 5000);

test("listing issues without a tracker names the missing tracker", () => {
  using _work = withoutWork();
  expect(() =>
    inventoryPageV3(
      {} as SqlDatabase,
      {} as V3Image,
      "forge",
      new URLSearchParams(),
    ),
  ).toThrow("The issue tracker is unavailable on this server.");
}, 5000);

import config from "../../src/blocks/work/schemas/config.json" with { type: "json" };
import { prefixRule } from "../../src/hosted/issues.ts";
import {
  globalFields,
  issueFields,
} from "../../src/blocks/work/lane-control.ts";
import { globalKeys, issueKeys } from "../../cloud/src/v3-control-record.ts";

test("stored prefix constraints match every tracker validation field", () => {
  const {
    description: _description,
    default: _default,
    ...rule
  } = config.properties.idPrefix;
  expect(rule).toStrictEqual(prefixRule);
}, 5000);

test("stored lane stops cover required and optional tracker fields", () => {
  expect(globalFields.flat().sort().join(",")).toBe(globalKeys);
  expect(issueFields.flat().sort().join(",")).toBe(issueKeys);
}, 5000);
