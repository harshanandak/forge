import { Database } from "bun:sqlite";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  memoryProblem,
  checkMemoryInput,
  checkedRestore,
} from "../../../src/assembly/memory-secrets.ts";
import {
  approvalRows,
  done,
  loadEntry,
  memoryState,
  openHarness,
  ownerApproval,
} from "./lib.ts";

const token = ["gh", "p_", "A".repeat(36)].join("");

test("all memory operations are accounted for when adding a new writer", () => {
  const manifest = JSON.parse(
    readFileSync(
      new URL("../../../src/blocks/memory/forge.block.json", import.meta.url),
      "utf8",
    ),
  ) as { operations: Record<string, unknown> };
  const writers = [
    "memory.add",
    "memory.convert",
    "memory.move",
    "memory.forget",
    "memory.accept",
    "memory.reject",
    "memory.withdraw",
    "decision.propose",
    "decision.adopt",
    "decision.supersede",
  ];
  const others = [
    "memory.projects",
    "memory.scope",
    "memory.rules",
    "memory.attach",
    "memory.search",
    "memory.list",
    "memory.show",
    "memory.diff",
    "memory.blame",
    "memory.propose-forget",
    "memory.export",
    "memory.proposals",
    "decision.doc-sync",
    "decision.show",
    "decision.list",
  ];
  expect(Object.keys(manifest.operations).sort()).toEqual(
    [...writers, ...others, "memory.restore"].sort(),
  );
  for (const op of writers)
    expect(() => checkMemoryInput(op, { text: token })).toThrow(
      "variable name",
    );
}, 5000);

test("checks note fields, encoded values, split tokens and the classifier limit", () => {
  for (const field of [
    "text",
    "scope",
    "subject",
    "predicate",
    "tags",
    "links",
    "rawTrail",
  ]) {
    const problem = memoryProblem({ [field]: [token] });
    expect(problem).toContain(field);
    expect(problem).not.toContain(token);
  }
  expect(
    memoryProblem({ text: Buffer.from(token).toString("base64") }),
  ).toContain("text");
  expect(
    memoryProblem({ text: token.slice(0, 3), scope: token.slice(3) }),
  ).toContain("text, scope");
  expect(memoryProblem({ text: "a".repeat(100001) })).toContain("too large");
  expect(memoryProblem({ proposal: { text: { text: token } } })).toContain(
    "text",
  );
  for (const text of [
    "GITHUB_TOKEN",
    "4e28663f18315f3fbb980ec974996e2d7285354e",
    "bf1cc77b-c03a-4c2d-a556-520a11fc87a5",
    "forge-3342",
    "person@example.org",
    "+1 202 555 0100",
    "src/assembly/index.ts",
  ])
    expect(memoryProblem({ text })).toBeUndefined();
}, 5000);

test("refused notes leave no note or approval and restore keeps the two clean notes", async () => {
  const h = await openHarness(["memory"]);
  try {
    const before = await approvalRows(h);
    for (const level of ["device", "project"]) {
      const result = await h.call("memory.add", {
        level,
        text: token,
        tags: ["rule"],
      });
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: "INPUT_INVALID",
        },
      });
      expect(!result.ok && result.error.message).toContain("variable name");
      expect(JSON.stringify(result)).not.toContain(token);
      expect(done(await h.call("memory.list", { level }))).toMatchObject({
        notes: [],
      });
    }
    expect(await approvalRows(h)).toEqual(before);
    for (const field of ["reason", "quote"]) {
      const refused = await h.call("memory.restore", {
        format: "forge.memory.export/2",
        level: "device",
        approval: { ...ownerApproval, [field]: token },
        notes: [
          {
            id: "device/note-1",
            tags: [],
            links: [],
            text: { kind: "untrusted", source: "export", text: "clean" },
          },
        ],
      });
      expect(refused).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID" },
      });
      expect(!refused.ok && refused.error.message).toContain("memory approval");
      expect(JSON.stringify(refused)).not.toContain(token);
      expect(await approvalRows(h)).toEqual(before);
      expect(
        done(await h.call("memory.list", { level: "device" })),
      ).toMatchObject({ notes: [] });
    }
    const result = await h.call("memory.restore", {
      format: "forge.memory.export/2",
      level: "device",
      approval: ownerApproval,
      notes: ["first", token, "third"].map((text, index) => ({
        id: `device/note-${index + 1}`,
        tags: [],
        links: [],
        text: { kind: "untrusted", source: "export", text },
      })),
    });
    expect(done(result)).toMatchObject({ added: 2 });
    expect(result.warnings.map((row) => row.message).join(" ")).toMatch(
      /Refused 1 .*device\/note-2/,
    );
    expect(JSON.stringify([result, await approvalRows(h)])).not.toContain(
      token,
    );
    expect(
      done(await h.call("memory.show", { id: "device/note-2" })),
    ).toMatchObject({ status: "not_found" });
  } finally {
    await h.close();
  }
}, 30000);

test("legacy text must be cleaned before changing its expiry", async () => {
  const entry = loadEntry("memory");
  const state = memoryState();
  Object.assign(state, { memoryProblem });
  const services = { state, levels: state };
  const key = "note/000000001";
  state.put(
    key,
    { text: token, tags: [], links: [], previous: [] },
    { expectRevision: 0 },
  );
  const edit = async (input: object) =>
    await entry["memory.add"]!({
      services,
      input: {
        id: "device/note-1",
        expectRevision: state.get(key)!.revision,
        ...input,
      },
    });
  const validTo = "2031-01-01T00:00:00.000Z";
  await expect(edit({ scope: "new", validTo })).rejects.toThrow(
    "variable name",
  );
  expect(state.get(key)?.revision).toBe(1);
  expect(
    await edit({ validTo }).then(
      () => "written",
      () => "refused",
    ),
  ).toBe("refused");
  expect(state.get(key)?.revision).toBe(1);
  await edit({ text: "GITHUB_TOKEN", validTo });
  expect(state.get(key)?.value).toMatchObject({
    text: "GITHUB_TOKEN",
    validTo,
  });
}, 5000);

function legacyMoves(values: object[], inProject = true) {
  const project = memoryState();
  const identity = { id: "fedcba9876543210", name: "alpha" };
  let opens = 0;
  const state = memoryState(undefined, {
    inProject,
    project: () => {
      opens++;
      return Promise.resolve({
        identity,
        projectId: identity.id,
        state: project,
      });
    },
  });
  Object.assign(state, { memoryProblem });
  const entry = loadEntry("memory");
  const key = (n: number) => "note/" + String(n).padStart(9, "0");
  for (const [i, value] of values.entries())
    state.put(
      key(i + 1),
      {
        text: "clean " + i,
        scope: "alpha",
        tags: [],
        links: [],
        previous: [],
        ...value,
      },
      { expectRevision: 0 },
    );
  const call = async (input: object, op = "memory.move") =>
    await entry[op]!({ services: { state, levels: state }, input });
  return {
    call,
    project,
    opens: () => opens,
    read: (n: number) => state.get(key(n)),
  };
}

const single = { id: "device/note-1", to: "project", expectRevision: 1 };
const scopeMove = { scope: "alpha", to: "project" };

const legacyApproval = { ...ownerApproval, quote: token };

test("accept replaces stale approval quotes", async () => {
  const f = legacyMoves([
    {
      status: "proposed",
      tags: ["preference"],
      approval: legacyApproval,
      versionApproval: legacyApproval,
    },
  ]);
  const result = await f.call(
    {
      items: [{ id: single.id, revision: 1, text: "clean 0" }],
      approval: ownerApproval,
    },
    "memory.accept",
  );
  expect(f.read(1)?.value).toMatchObject({
    approval: ownerApproval,
    versionApproval: ownerApproval,
  });
  expect(JSON.stringify(result)).not.toContain(token);
}, 5000);

test("plain edits retain private approvals without echoing them and reject new secret quotes", async () => {
  const f = legacyMoves([
    { approval: legacyApproval, versionApproval: legacyApproval },
  ]);
  const input = {
    id: single.id,
    expectRevision: 1,
    scope: "beta",
    validTo: "2031-01-01T00:00:00.000Z",
  };
  const result = await f.call(input, "memory.add");
  expect(result).toMatchObject({ status: "updated" });
  expect(JSON.stringify(result)).not.toContain(token);
  expect(f.read(1)?.value).toMatchObject({
    scope: input.scope,
    approval: legacyApproval,
    versionApproval: legacyApproval,
  });
  await expect(
    f.call(
      { ...input, expectRevision: 2, approval: legacyApproval },
      "memory.add",
    ),
  ).rejects.toThrow("variable name");
  expect(f.read(1)?.revision).toBe(2);
  const edited = await f.call(
    { id: single.id, expectRevision: 2, text: "clean replacement" },
    "memory.add",
  );
  expect(edited).toMatchObject({ status: "updated" });
  expect(JSON.stringify(edited)).not.toContain(token);
  expect(f.read(1)?.value).toMatchObject({
    text: "clean replacement",
    previous: [{ approval: legacyApproval }],
  });
}, 5000);

test("undo replaces the forgotten approval before checking restored content", async () => {
  const f = legacyMoves([
    {
      deleted: true,
      forgotten: {
        text: "clean",
        tags: [],
        links: [],
        previous: [],
        approval: legacyApproval,
      },
    },
  ]);
  const result = await f.call(
    { id: single.id, undo: true, approval: ownerApproval },
    "memory.forget",
  );
  expect(result).toMatchObject({ status: "restored" });
  expect(JSON.stringify(result)).not.toContain(token);
  expect(f.read(1)?.value).toMatchObject({ approval: ownerApproval });
}, 5000);

test("scope moves require a project even for empty batches and never open it for refused notes", async () => {
  const absent = legacyMoves([], false);
  await expect(absent.call(scopeMove)).rejects.toMatchObject({
    error: { code: "LEVEL_UNAVAILABLE" },
  });
  expect(absent.opens()).toBe(0);
  const refused = legacyMoves([{ text: token }]);
  expect(await refused.call(scopeMove)).toMatchObject({ moved: [] });
  expect(refused.opens()).toBe(0);
}, 5000);

test("owner edits can replace legacy secrets without echoing them", async () => {
  for (const tag of ["rule", "preference", "decision"]) {
    const f = legacyMoves([{ tags: [tag], text: token }]);
    const edit = (text: string) =>
      f.call({ id: single.id, expectRevision: 1, text }, "memory.add");
    const refused = edit(`Use ${token}`);
    await expect(refused).rejects.toThrow("variable name");
    await expect(refused).rejects.not.toThrow(token);
    expect(f.read(1)?.revision).toBe(1);
    const result = await edit("Use GITHUB_TOKEN");
    expect(result).toMatchObject({ status: "updated" });
    expect(JSON.stringify(result)).not.toContain(token);
    if (tag === "rule")
      expect(f.read(1)?.value).toMatchObject({
        proposal: { text: "Use GITHUB_TOKEN" },
      });
    else {
      expect(f.read(1)?.value).toMatchObject({ text: "Use GITHUB_TOKEN" });
      expect(f.read(1)?.value).not.toHaveProperty("proposal");
    }
  }
}, 5000);

test("rejected legacy proposals do not block or leak through clean edits", async () => {
  const f = legacyMoves([
    { rejectedProposals: [{ text: token, tags: [], links: [] }] },
  ]);
  const result = await f.call(
    { id: single.id, expectRevision: 1, text: "clean replacement" },
    "memory.add",
  );
  expect(result).toMatchObject({ status: "updated" });
  expect(JSON.stringify(result)).not.toContain(token);
  expect(f.read(1)?.value).toMatchObject({ text: "clean replacement" });
}, 5000);

test("edits check the proposal that will remain on the note", async () => {
  const proposal = { text: token, tags: ["rule"], links: [] };
  const rule = legacyMoves([{ tags: ["rule"], proposal }]);
  const edit = { id: single.id, expectRevision: 1 };
  await expect(
    rule.call({ ...edit, text: token }, "memory.add"),
  ).rejects.toThrow("variable name");
  expect(rule.read(1)?.revision).toBe(1);
  await rule.call({ ...edit, text: "Use GITHUB_TOKEN" }, "memory.add");
  expect(rule.read(1)?.value).toMatchObject({
    proposal: { text: "Use GITHUB_TOKEN" },
  });
  const kept = legacyMoves([{ proposal }]);
  await expect(
    kept.call({ ...edit, text: "New note" }, "memory.add"),
  ).rejects.toThrow("variable name");
  expect(kept.read(1)?.revision).toBe(1);
}, 5000);

test("single moves refuse legacy fields, history and proposals before opening the destination", async () => {
  for (const value of [
    { text: token, tags: ["rule"] },
    { previous: [{ text: token, revision: 1 }] },
    { proposal: { text: token } },
    { rejectedProposals: [{ reason: token }] },
    { rawTrail: [token] },
    { tags: [token] },
    { links: [token] },
    { scope: token },
  ]) {
    const f = legacyMoves([value]);
    await expect(f.call(single)).rejects.toThrow(
      /device\/note-1.*variable name/,
    );
    expect(f.opens()).toBe(0);
    expect(f.read(1)?.revision).toBe(1);
  }
}, 10000);

test("scope move skips the flagged note and retires both clean sources", async () => {
  const f = legacyMoves([{}, { text: token }, {}]);
  expect(await f.call(scopeMove)).toMatchObject({
    skipped: 1,
    refused: ["device/note-2"],
    moved: [{ id: "device/note-1" }, { id: "device/note-3" }],
  });
  expect(f.read(2)?.revision).toBe(1);
  expect(f.project.count("note/")).toBe(2);
  expect(await f.call(scopeMove)).toMatchObject({
    complete: true,
    moved: [],
    refused: ["device/note-2"],
  });
}, 10000);

test("a full refused page advances to the clean tail and terminates", async () => {
  const f = legacyMoves([
    ...Array.from({ length: 200 }, () => ({ text: token })),
    {},
  ]);
  expect(await f.call(scopeMove)).toMatchObject({
    skipped: 200,
    moved: [{ id: "device/note-201" }],
  });
  expect(await f.call(scopeMove)).toMatchObject({
    complete: true,
    skipped: 200,
    moved: [],
  });
  expect(f.project.count("note/")).toBe(1);
}, 30000);

test("resuming a limited move still checks the remaining batch", async () => {
  const f = legacyMoves([
    {},
    {},
    { previous: [{ revision: 1, text: token }] },
    {},
    {},
  ]);
  expect(await f.call({ ...scopeMove, limit: 1 })).toMatchObject({
    complete: false,
    moved: [{ id: "device/note-1" }],
  });
  expect(await f.call(scopeMove)).toMatchObject({
    refused: ["device/note-3"],
    moved: [
      { id: "device/note-2" },
      { id: "device/note-4" },
      { id: "device/note-5" },
    ],
  });
  expect(f.read(3)?.revision).toBe(1);
  expect(f.project.count("note/")).toBe(4);
}, 10000);

test("export and undo refuse stored secrets without changing the note", async () => {
  const f = legacyMoves([{ text: token }]);
  await expect(f.call({ level: "device" }, "memory.export")).rejects.toThrow(
    "variable name",
  );
  const forgotten = legacyMoves([
    {
      deleted: true,
      forgotten: { text: token, tags: [], links: [], previous: [] },
    },
  ]);
  await expect(
    forgotten.call(
      { id: single.id, undo: true, approval: ownerApproval },
      "memory.forget",
    ),
  ).rejects.toThrow("variable name");
  expect(forgotten.read(1)?.revision).toBe(1);
}, 5000);
test("accept checks corrected content independently of retained history", async () => {
  const f = legacyMoves([
    {
      status: "proposed",
      tags: ["rule"],
      previous: [{ revision: 1, text: token }],
      rejectedProposals: [{ text: token, tags: [], links: [] }],
    },
  ]);
  await f.call(
    {
      items: [{ id: single.id, revision: 1, text: "clean 0" }],
      approval: ownerApproval,
    },
    "memory.accept",
  );
  expect(f.read(1)?.revision).toBe(2);
}, 5000);

test("export excludes private approval fields from the secret check", async () => {
  const f = legacyMoves([
    { approval: { reason: token }, versionApproval: { quote: token } },
  ]);
  const bundle = await f.call({ level: "device" }, "memory.export");
  expect(bundle).toMatchObject({ count: 1 });
  expect(JSON.stringify(bundle)).not.toContain(token);
}, 5000);

test("runtime encodes a clean edit without rejected secret history", async () => {
  const h = await openHarness(["memory"]);
  try {
    done(await h.call("memory.add", { level: "device", text: "original" }));
    const db = new Database(join(h.deviceRoot, "records.sqlite"));
    try {
      db.run(
        "UPDATE state_records SET body = json_set(body, '$.value.rejectedProposals', json(?)) WHERE namespace='forge/memory' AND key='note/000000001'",
        [JSON.stringify([{ text: token, tags: [], links: [] }])],
      );
    } finally {
      db.close();
    }
    const result = done(
      await h.call("memory.add", {
        id: single.id,
        expectRevision: 1,
        text: "clean replacement",
      }),
    );
    expect(result).toMatchObject({ status: "updated", id: single.id });
    expect(result).not.toHaveProperty("note");
    expect(JSON.stringify(result)).not.toContain(token);
  } finally {
    await h.close();
  }
}, 30000);

for (const status of [undefined, "rejected", "withdrawn"]) {
  test(`expiry alone cannot propose saved private text from a ${status ?? "live"} owner note`, async () => {
    const f = legacyMoves([{ tags: ["rule"], text: token, status }]);
    const result = await f
      .call(
        {
          id: "device/note-1",
          expectRevision: 1,
          validTo: "2099-01-01T00:00:00.000Z",
        },
        "memory.add",
      )
      .then(
        () => "written",
        (error: unknown) =>
          error instanceof Error &&
          error.message.includes("variable name") &&
          !error.message.includes(token),
      );
    expect(result).toBe(true);
    expect(f.read(1)?.revision).toBe(1);
  }, 5000);
}

test("forgetting a legacy rule holding a secret masks the prompt and still forgets", async () => {
  const asks: string[] = [];
  const state = memoryState();
  state.put(
    "note/000000001",
    { text: token, tags: ["rule"], links: [], previous: [] },
    { expectRevision: 0 },
  );
  const levels = {
    ...state,
    memoryProblem,
    confirmRule: (ask: string) => {
      asks.push(ask);
      return Promise.resolve(true);
    },
  };
  const result = await loadEntry("memory")["memory.forget"]!({
    services: { state, levels },
    input: { id: "device/note-1", approval: ownerApproval },
  });
  expect(result).toEqual({ status: "forgotten", id: "device/note-1" });
  expect(asks).toHaveLength(1);
  expect(asks[0]).toContain("(possible secret)");
  expect(asks[0]).not.toContain(token);
}, 5000);

test("refuses non-ISO proposal.at so a secret cannot hide in a timestamp", () => {
  for (const at of [token, "2026-02-30T00:00:00Z", "not-a-date"]) {
    const problem = memoryProblem({
      proposal: { text: "clean", tags: [], links: [], at },
    });
    expect(problem).toContain("ISO");
    expect(problem).not.toContain(token);
  }
  expect(
    memoryProblem({
      proposal: {
        text: "clean",
        tags: [],
        links: [],
        at: "2026-10-18T00:00:00.123Z",
      },
    }),
  ).toBeUndefined();
  expect(() =>
    checkedRestore({
      notes: [
        {
          id: "device/note-1",
          proposal: { text: "clean", tags: [], links: [], at: token },
        },
      ],
    }),
  ).toThrow(/ISO/);
}, 5000);
