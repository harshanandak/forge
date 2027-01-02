import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { localCall } from "../../../src/assembly/index.ts";
import { memoryProblem } from "../../../src/assembly/memory-secrets.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import { runCommand } from "../../../src/surface/command.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import {
  done,
  loadEntry,
  memoryState,
  openHarness,
  ownerApproval,
  type Harness,
} from "./lib.ts";

setDefaultTimeout(30_000);

const pair = { subject: "CI", predicate: "duration" };
const first = "pipeline takes 40 minutes";
const second = "pipeline takes 15 minutes";
const level = "device";
const scope = "tools";

function fixture(state = memoryState()) {
  const entry = loadEntry("memory");
  const crypto = {
    randomUUID,
    sha256: (text: string) => createHash("sha256").update(text).digest("hex"),
  };
  const call = async (op: string, input: object) =>
    await entry[op]!({ input, services: { state, levels: state, crypto } });
  const add = async (text: string, extra: object = {}) =>
    (await call("memory.add", { text, level, scope, ...pair, ...extra })) as {
      id: string;
      status: string;
    };
  const search = async () =>
    (await call("memory.search", { query: "pipeline" })) as {
      hits: { id: string }[];
    };
  return { state, call, add, search };
}

test("a local fact uses replacement history, even when the text changes back", async () => {
  const { state, call, add, search } = fixture();
  const old = await add(first);
  const current = await add(second);
  expect(await add(second)).toEqual({ status: "exists", id: current.id });
  expect(await search()).toMatchObject({ hits: [{ ...pair, id: current.id }] });
  expect((await search()).hits).toHaveLength(1);
  expect(await call("memory.show", { id: old.id })).toMatchObject({
    note: { replacedBy: [current.id] },
  });
  expect(await call("memory.show", { id: current.id })).toMatchObject({
    note: { ...pair, replaces: [old.id] },
  });
  expect(state.list("fact/")).toHaveLength(1);
  for (const { value } of state.list("note/")) {
    expect(value).not.toHaveProperty("subject");
    expect(value).not.toHaveProperty("predicate");
    const note = value as { tags: string[]; status?: string };
    expect(note.status === undefined && note.tags.includes("rule")).toBe(false);
  }
  const exported = (await call("memory.export", { level })) as {
    notes: object[];
  };
  expect(exported.notes.at(-1)).toMatchObject(pair);
  const again = await add(first);
  expect(again.id).not.toBe(old.id);
  expect((await search()).hits.map((hit) => hit.id)).toEqual([again.id]);
  const approval = { by: "agent", reason: "Undo measurement" };
  await call("memory.forget", { id: again.id, approval });
  expect((await search()).hits.map((hit) => hit.id)).toEqual([current.id]);
  await call("memory.forget", { id: again.id, undo: true, approval });
  expect((await search()).hits.map((hit) => hit.id)).toEqual([again.id]);
});

test("a keyed note has exactly the rollback fields of an ordinary note, including after a plain edit", async () => {
  const keyed = fixture();
  const ordinary = fixture();
  const { id } = await keyed.add(first);
  await ordinary.call("memory.add", { text: first, level, scope });
  const names = (state: ReturnType<typeof memoryState>) =>
    Object.keys(state.list("note/")[0]!.value as object).sort();
  expect(names(keyed.state)).toEqual(names(ordinary.state));
  for (const { call } of [keyed, ordinary])
    await call("memory.add", { id, expectRevision: 1, text: second });
  expect(names(keyed.state)).toEqual(names(ordinary.state));
  expect(await keyed.call("memory.show", { id })).not.toHaveProperty(
    "note.subject",
  );
  expect(await keyed.add("pipeline now takes ten minutes")).not.toHaveProperty(
    "note.replaces",
  );
});

test("a competitor landing between read and commit forces a fresh fact lookup", async () => {
  const winner = fixture();
  const old = await winner.add(first);
  const { state, add, search } = fixture(
    memoryState((records) => {
      for (const row of winner.state.list()) records.set(row.key, row);
    }),
  );
  const current = await add(second);
  expect(state.counts.putMany).toBe(2);
  expect(current).toMatchObject({ note: { replaces: [old.id] } });
  expect((await search()).hits.map((hit) => hit.id)).toEqual([current.id]);
});

test("a removed rollback record leaves no replacement target", async () => {
  const original = fixture();
  await original.add(first);
  const state = memoryState();
  for (const row of original.state.list()) {
    if (!row.key.startsWith("note/"))
      state.put(row.key, row.value, { expectRevision: 0 });
  }
  const { add, search } = fixture(state);
  const next = await add(second);
  expect(next).not.toHaveProperty("note.replaces");
  expect((await search()).hits.map((hit) => hit.id)).toEqual([next.id]);
});

test("the scope, subject and predicate each distinguish a fact", async () => {
  const { add, search } = fixture();
  await add(first);
  await add("pipeline in other scope", { scope: "app" });
  await add("pipeline new subject", { subject: "release" });
  await add("pipeline new predicate", { predicate: "cost" });
  expect((await search()).hits).toHaveLength(4);
});

test("a rollback edit, removal or rule change cannot be overwritten through a stale pointer", async () => {
  for (const patch of [
    { text: "pipeline manually edited" },
    { deleted: true },
    { tags: ["rule"] },
  ]) {
    const { add, state, call } = fixture();
    const { id } = await add(first);
    const row = state.list("note/")[0]!;
    state.put(
      row.key,
      { ...(row.value as object), ...patch },
      { expectRevision: row.revision },
    );
    expect(JSON.stringify(await call("memory.show", { id }))).not.toContain(
      '"predicate"',
    );
    const next = await add(second);
    expect(next.status).toBe("added");
    expect(next).not.toHaveProperty("note.replaces");
    expect(state.get(row.key)?.value).toMatchObject(patch);
  }
});

test("fact names are paired, nonblank, short, single-line and reserved for ordinary notes", async () => {
  const { add, state } = fixture();
  for (const field of ["subject", "predicate"])
    for (const name of [
      undefined,
      " ",
      "a\nb",
      "a\u0085b",
      "a\u2028b",
      "a\u0000b",
      "x".repeat(121),
    ])
      await expect(add(first, { [field]: name })).rejects.toThrow();
  await expect(add(first, { tags: ["rule"] })).rejects.toThrow(/ordinary/);
  expect(state.count("note/")).toBe(0);
  await add(first, { subject: "a".repeat(120) });
});

test("local CLI contracts return the pair and preserve it on a move", async () => {
  const h = await openHarness(["memory"]);
  try {
    const token = ["gh", "p_", "A".repeat(36)].join("");
    const input = { text: first, level, scope, ...pair };
    for (const field of ["subject", "predicate"]) {
      const result = await h.call("memory.add", { ...input, [field]: token });
      expect(result).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID" },
      });
      expect(JSON.stringify(result)).not.toContain(token);
    }
    const old = done(await h.call("memory.add", input)) as { id: string };
    const { id } = done(
      await h.call("memory.add", { ...input, text: second }),
    ) as { id: string };
    expect(done(await h.call("memory.show", { id: old.id }))).toMatchObject({
      note: { replacedBy: [id] },
    });
    expect(done(await h.call("memory.show", { id }))).toMatchObject({
      note: pair,
    });
    expect(
      done(await h.call("memory.search", { query: "pipeline" })),
    ).toMatchObject({ hits: [pair] });
    const moved = done(
      await h.call("memory.move", { id, to: "project", expectRevision: 1 }),
    ) as { to: string };
    expect(done(await h.call("memory.show", { id: moved.to }))).toMatchObject({
      note: pair,
    });
  } finally {
    await h.close();
  }
});

test("saving an expired fact again replaces it instead of returning exists", async () => {
  const past = "2020-01-01T00:00:00Z";
  const future = "2099-01-01T00:00:00Z";
  const otherFuture = "2098-01-01T00:00:00Z";
  const { call, add, search } = fixture();
  const expired = await add(first, { validTo: past });
  expect((await search()).hits).toHaveLength(0);
  const renewed = await add(first, { validTo: future });
  expect(renewed.status).toBe("added");
  expect(renewed.id).not.toBe(expired.id);
  expect(renewed).toMatchObject({
    note: { replaces: [expired.id], validTo: future },
  });
  expect(await call("memory.show", { id: renewed.id })).toMatchObject({
    note: { ...pair, replaces: [expired.id], validTo: future },
  });
  expect(await call("memory.show", { id: expired.id })).toMatchObject({
    note: { replacedBy: [renewed.id] },
  });
  expect((await search()).hits.map((hit) => hit.id)).toEqual([renewed.id]);
  expect(await add(first, { validTo: otherFuture })).toEqual({
    status: "exists",
    id: renewed.id,
  });
  expect(await call("memory.show", { id: renewed.id })).toMatchObject({
    note: { validTo: future },
  });
  const secondExpired = await add(second, { validTo: past });
  const openEnded = await add(second);
  expect(openEnded.status).toBe("added");
  expect(openEnded.id).not.toBe(secondExpired.id);
  expect(openEnded).toMatchObject({
    note: { replaces: [secondExpired.id] },
  });
  expect(openEnded).not.toHaveProperty("note.validTo");
  expect(await call("memory.show", { id: openEnded.id })).toMatchObject({
    note: { ...pair, replaces: [secondExpired.id] },
  });
  expect((await search()).hits.map((hit) => hit.id)).toEqual([openEnded.id]);
});

test("two writers saving an expired fact at once leave exactly one current note", async () => {
  const past = "2020-01-01T00:00:00Z";
  const future = "2099-01-01T00:00:00Z";
  const base = fixture();
  const expired = await base.add(first, { validTo: past });
  const winner = fixture();
  for (const row of base.state.list())
    winner.state.put(row.key, row.value, { expectRevision: 0 });
  const won = await winner.add(first, { validTo: future });
  const state = memoryState();
  for (const row of base.state.list())
    state.put(row.key, row.value, { expectRevision: 0 });
  const realPutMany = state.putMany.bind(state);
  let raced = false;
  state.putMany = (entries, options) => {
    if (!raced) {
      raced = true;
      for (const row of winner.state.list()) {
        const current = state.get(row.key);
        if (current?.revision === row.revision) continue;
        state.put(row.key, row.value, {
          expectRevision: current?.revision ?? 0,
        });
      }
    }
    return realPutMany(entries, options);
  };
  const { add, search } = fixture(state);
  const lost = await add(first, { validTo: future });
  expect(won.status).toBe("added");
  expect(won).toMatchObject({ note: { replaces: [expired.id] } });
  expect(lost).toEqual({ status: "exists", id: won.id });
  expect(state.counts.putMany).toBe(1);
  expect(state.list("fact/")).toHaveLength(1);
  expect(state.list("note/")).toHaveLength(2);
  expect((await search()).hits.map((hit) => hit.id)).toEqual([won.id]);
});

test.each([
  "replaced",
  "rejected",
  "withdrawn",
  "forgotten",
  "expired",
] as const)(
  "saving a %s fact again creates a new current note",
  async (kind) => {
    const { state, call, add, search } = fixture();
    const expired = kind === "expired";
    const old = await add(
      first,
      expired ? { validTo: "2020-01-01T00:00:00Z" } : {},
    );
    if (kind === "replaced")
      await call("memory.add", {
        level,
        scope,
        text: "superseded pipeline note",
        replaces: [old.id],
      });
    if (kind === "forgotten")
      await call("memory.forget", {
        id: old.id,
        approval: { by: "agent", reason: "Retire old fact" },
      });
    if (kind === "rejected" || kind === "withdrawn") {
      const row = state.list("note/")[0]!;
      state.put(
        row.key,
        { ...(row.value as object), status: kind },
        { expectRevision: row.revision },
      );
      const ptr = state.list("fact/")[0]!;
      state.put(
        ptr.key,
        { ...(ptr.value as object), revision: row.revision + 1 },
        { expectRevision: ptr.revision },
      );
    }
    const next = await add(
      first,
      expired ? { validTo: "2099-01-01T00:00:00Z" } : {},
    );
    expect(next.status).toBe("added");
    expect(next.id).not.toBe(old.id);
    if (kind === "replaced" || kind === "forgotten" || kind === "expired") {
      const ids = (await search()).hits.map((hit) => hit.id);
      expect(ids).toContain(next.id);
      expect(ids).not.toContain(old.id);
    }
  },
);

async function runCli(
  h: Harness,
  op: string,
  input: Record<string, unknown>,
): Promise<ResultEnvelope> {
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  let text = "";
  let errorText = "";
  output.on("data", (chunk: Buffer) => {
    text += chunk.toString();
  });
  errorOutput.on("data", (chunk: Buffer) => {
    errorText += chunk.toString();
  });
  const exitCode = await runCommand(
    [...op.split("."), "--input", JSON.stringify(input)],
    {
      catalog: h.assembly.catalog,
      version: "0.0.0",
      call: localCall(h.assembly),
      output,
      errorOutput,
    },
  );
  output.end();
  errorOutput.end();
  const envelope = JSON.parse(text) as ResultEnvelope;
  expect(exitCode, text + errorText).toBe(envelope.ok ? 0 : 6);
  return envelope;
}

async function seedOwnerTaggedFact(
  h: Harness,
  tags: string[],
  text = first,
): Promise<{ id: string; revision: number }> {
  const state = new LocalState(join(h.deviceRoot, "records.sqlite"));
  try {
    const owner = (await state.open(true))!;
    const createdAt = new Date().toISOString();
    const record = owner.put(
      "forge/memory",
      "note/000000001",
      {
        text,
        createdAt,
        changedAt: createdAt,
        textAt: createdAt,
        scope,
        tags,
        links: [],
        previous: [],
      },
      { kind: "human", id: "tester" },
      { expectRevision: 0 },
    );
    owner.put(
      "forge/memory",
      "meta/note-counter",
      { last: 1 },
      { kind: "human", id: "tester" },
      { expectRevision: 0 },
    );
    const factKey =
      "fact/" +
      createHash("sha256")
        .update(JSON.stringify([scope, pair.subject, pair.predicate]))
        .digest("hex");
    owner.put(
      "forge/memory",
      factKey,
      {
        subject: pair.subject,
        predicate: pair.predicate,
        number: 1,
        revision: record.revision,
      },
      { kind: "human", id: "tester" },
      { expectRevision: 0 },
    );
    owner.put(
      "forge/memory",
      "fact-index/000000001",
      factKey,
      { kind: "human", id: "tester" },
      { expectRevision: 0 },
    );
    return { id: "device/note-1", revision: record.revision };
  } finally {
    await state.close();
  }
}

async function storedCounts(h: Harness) {
  const state = new LocalState(join(h.deviceRoot, "records.sqlite"));
  try {
    const reader = (await state.open(false))!;
    return {
      notes: reader.list("forge/memory", "note/").length,
      facts: reader.list("forge/memory", "fact/").length,
    };
  } finally {
    await state.close();
  }
}

function channelSender(h: Harness, route: "cli" | "mcp") {
  const handlers =
    route === "mcp"
      ? createMcpHandlers(
          h.assembly.catalog,
          { budget: 100 },
          localCall(h.assembly),
        )
      : undefined;
  return (
    op: string,
    input: Record<string, unknown>,
  ): Promise<ResultEnvelope> =>
    route === "mcp"
      ? handlers!.callTool(op.replace(".", "_"), input).then((result) => {
          if (result === undefined)
            throw new Error(`Missing MCP operation ${op}`);
          return result;
        })
      : runCli(h, op, input);
}

for (const route of ["cli", "mcp"] as const) {
  test(`${route}: keyed add refuses default owner tags without storing anything`, async () => {
    const h = await openHarness(["memory"]);
    try {
      const send = channelSender(h, route);
      for (const tag of ["preference", "decision"]) {
        const refused = await send("memory.add", {
          text: first,
          level,
          scope,
          tags: [tag],
          ...pair,
        });
        expect(refused).toMatchObject({
          ok: false,
          error: { code: "INPUT_INVALID" },
        });
        if (!refused.ok) {
          expect(refused.error.message).toContain(tag);
          expect(refused.error.message).toContain("subject and predicate");
          expect(refused.error.message).toContain("tag");
        }
      }
      expect(await storedCounts(h)).toEqual({ notes: 0, facts: 0 });
    } finally {
      await h.close();
    }
  });

  test(`${route}: keyed add uses configured ownerTags rather than a fixed list`, async () => {
    const h = await openHarness(["memory"], {
      "/blocks/memory/config/approval/ownerTags": ["custom"],
    });
    try {
      const send = channelSender(h, route);
      const refused = await send("memory.add", {
        text: first,
        level,
        scope,
        tags: ["custom"],
        ...pair,
      });
      expect(refused).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID" },
      });
      if (!refused.ok) {
        expect(refused.error.message).toContain("custom");
        expect(refused.error.message).toContain("subject and predicate");
      }
      expect(await storedCounts(h)).toEqual({ notes: 0, facts: 0 });
      const saved = done(
        await send("memory.add", {
          text: first,
          level,
          scope,
          tags: ["preference"],
          ...pair,
        }),
      ) as { id: string; status: string };
      expect(saved.status).toBe("added");
      const replaced = done(
        await send("memory.add", {
          text: second,
          level,
          scope,
          tags: ["preference"],
          ...pair,
        }),
      ) as { id: string; note: { replaces: string[] } };
      expect(replaced.note.replaces).toEqual([saved.id]);
    } finally {
      await h.close();
    }
  });

  test(`${route}: old stored owner-tagged keyed note stays readable and gives actionable guidance`, async () => {
    const h = await openHarness(["memory"], {
      "/blocks/memory/config/approval/ownerTags": ["preference", "custom"],
    });
    try {
      const send = channelSender(h, route);
      const old = await seedOwnerTaggedFact(h, ["custom"]);
      expect(done(await send("memory.show", { id: old.id }))).toMatchObject({
        note: { ...pair, tags: ["custom"], text: { text: first } },
      });
      expect(
        done(await send("memory.search", { query: "pipeline" })),
      ).toMatchObject({
        hits: [{ ...pair, id: old.id }],
      });
      const refused = await send("memory.add", {
        text: second,
        level,
        scope,
        ...pair,
      });
      expect(refused).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID" },
      });
      if (!refused.ok) {
        expect(refused.error.message).toContain(old.id);
        expect(refused.error.message).toContain("custom");
        expect(refused.error.message).toContain("expectRevision");
        expect(refused.error.message).toContain("forget");
        expect(refused.error.message).toContain("subject and predicate");
      }
      expect(await storedCounts(h)).toEqual({ notes: 1, facts: 1 });
      const edited = done(
        await send("memory.add", {
          id: old.id,
          expectRevision: old.revision,
          text: second,
        }),
      ) as { status: string };
      expect(edited.status).toBe("updated");
      expect(
        done(await send("memory.show", { id: old.id })),
      ).not.toHaveProperty("note.subject");
      const fresh = done(
        await send("memory.add", {
          text: "pipeline takes 10 minutes",
          level,
          scope,
          ...pair,
        }),
      ) as { status: string; id: string };
      expect(fresh.status).toBe("added");
      expect(fresh.id).not.toBe(old.id);
    } finally {
      await h.close();
    }
  });

  test(`${route}: stale fact links to rules or owner-tagged notes create a fresh fact while fresh links stay refused`, async () => {
    const bumpStoredNote = async (
      h: Harness,
      tags: string[],
      syncPointer: boolean,
    ) => {
      const state = new LocalState(join(h.deviceRoot, "records.sqlite"));
      try {
        const owner = (await state.open(true))!;
        const row = owner.get("forge/memory", "note/000000001")!;
        const updated = owner.put(
          "forge/memory",
          row.key,
          { ...(row.value as object), tags },
          row.updatedBy,
          { expectRevision: row.revision },
        );
        if (syncPointer) {
          const ptr = owner.list("forge/memory", "fact/")[0]!;
          owner.put(
            "forge/memory",
            ptr.key,
            { ...(ptr.value as object), revision: updated.revision },
            ptr.updatedBy,
            { expectRevision: ptr.revision },
          );
        }
        return updated;
      } finally {
        await state.close();
      }
    };

    for (const tags of [["rule"], ["custom"]] as const) {
      const h = await openHarness(["memory"], {
        "/blocks/memory/config/approval/ownerTags": ["preference", "custom"],
      });
      try {
        const send = channelSender(h, route);
        const old = done(
          await send("memory.add", {
            text: first,
            level,
            scope,
            ...pair,
          }),
        ) as { id: string };
        const changed = await bumpStoredNote(h, [...tags], false);
        const fresh = done(
          await send("memory.add", {
            text: second,
            level,
            scope,
            ...pair,
          }),
        ) as { status: string; id: string; note: { replaces?: string[] } };
        expect(fresh.status).toBe("added");
        expect(fresh.id).not.toBe(old.id);
        expect(fresh.note.replaces).toBeUndefined();
        const kept = (
          done(await send("memory.show", { id: old.id })) as {
            note: { revision: number; tags: string[]; text: { text: string } };
          }
        ).note;
        expect(kept.revision).toBe(changed.revision);
        expect(kept.tags).toEqual([...tags]);
        expect(kept.text.text).toBe(first);
      } finally {
        await h.close();
      }
    }

    const h = await openHarness(["memory"]);
    try {
      const send = channelSender(h, route);
      await send("memory.add", {
        text: first,
        level,
        scope,
        ...pair,
      });
      await bumpStoredNote(h, ["rule"], true);
      const refused = await send("memory.add", {
        text: second,
        level,
        scope,
        ...pair,
      });
      expect(refused).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID" },
      });
      if (!refused.ok) expect(refused.error.message).toMatch(/rule/);
      expect(await storedCounts(h)).toEqual({ notes: 1, facts: 1 });
    } finally {
      await h.close();
    }
  });
}

test("restored facts replace through the local key and reject rule keys", async () => {
  const source = fixture();
  await source.add(first);
  const bundle = (await source.call("memory.export", { level })) as {
    notes: object[];
  };
  const target = fixture();
  const restore = (notes: object[]) =>
    target.call("memory.restore", {
      ...bundle,
      notes,
      approval: ownerApproval,
    });
  await expect(
    restore([{ ...bundle.notes[0], tags: ["rule"] }]),
  ).rejects.toThrow("ordinary");
  expect(target.state.count("fact/")).toBe(0);
  expect(await restore(bundle.notes)).toMatchObject({ added: 1 });
  const updated = await target.add(second);
  expect((await target.search()).hits.map((hit) => hit.id)).toEqual([
    updated.id,
  ]);
  expect(await target.call("memory.show", { id: updated.id })).toMatchObject({
    note: { ...pair, replaces: ["device/note-1"] },
  });
});

test("an older imported key cannot displace a newer local fact", async () => {
  const source = fixture();
  await source.add(first);
  const bundle = (await source.call("memory.export", { level })) as {
    notes: object[];
  };
  const target = fixture();
  const current = await target.add(second);
  await expect(
    target.call("memory.restore", {
      ...bundle,
      notes: [{ ...bundle.notes[0], id: "device/note-2" }],
      approval: ownerApproval,
    }),
  ).rejects.toThrow("conflicting fact");
  expect(await target.add(second)).toEqual({
    status: "exists",
    id: current.id,
  });
});

test("a newer incoming fact records its local predecessor", async () => {
  const target = fixture();
  const restore = (number: number, text: string, at: string) =>
    target.call("memory.restore", {
      format: "forge.memory.export/2",
      level,
      approval: ownerApproval,
      notes: [
        {
          ...pair,
          scope,
          id: "device/note-" + number,
          text: { text },
          tags: [],
          links: [],
          history: {
            createdAt: at,
            changedAt: at,
            textAt: at,
            versions: [{ revision: 1, at }],
          },
        },
      ],
    });
  const now = Date.now();
  await restore(1, first, new Date(now - 2000).toISOString());
  await restore(2, second, new Date(now - 1000).toISOString());
  expect((await target.search()).hits.map((hit) => hit.id)).toEqual([
    "device/note-2",
  ]);
  expect(await target.add(second)).toEqual({
    status: "exists",
    id: "device/note-2",
  });
  expect(
    await target.call("memory.show", { id: "device/note-1" }),
  ).toMatchObject({ note: { replacedBy: ["device/note-2"] } });
});

test("a retried single move marks the destination fact as replaced", async () => {
  const project = memoryState();
  const projectId = "0123456789abcdef";
  const { add, call } = fixture(
    memoryState(undefined, {
      inProject: true,
      defaultScope: scope,
      project: () =>
        Promise.resolve({
          identity: { id: projectId, name: scope },
          projectId,
          state: project,
        }),
    }),
  );
  const old = await add(first, { level: "project" });
  await Bun.sleep(5);
  const source = await add(second);
  const putMany = project.putMany.bind(project);
  let attempts = 0;
  project.putMany = (entries, options) => {
    if (++attempts === 1)
      return putMany(entries, {
        readSet: [{ key: "missing", expectRevision: 1 }],
      });
    return putMany(entries, options);
  };
  const moved = (await call("memory.move", {
    id: source.id,
    to: "project",
    expectRevision: 1,
  })) as { to: string };
  expect(attempts).toBe(2);
  expect(await call("memory.show", { id: old.id })).toMatchObject({
    note: { replacedBy: [moved.to] },
  });
});

test("memory.move refuses legacy facts with secrets in subject, predicate, or split fields before opening destination", async () => {
  const token = ["gh", "p_", "A".repeat(36)].join("");
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const cases = [
    { name: "subject", text: "clean text", subject: token, predicate: "pred" },
    {
      name: "predicate",
      text: "clean text",
      subject: "subj",
      predicate: token,
    },
    {
      name: "split",
      text: "clean text",
      subject: token.slice(0, 18),
      predicate: token.slice(18),
    },
  ];
  const setup = async (
    fact: { text: string; subject: string; predicate: string },
    target?: ReturnType<typeof memoryState>,
  ) => {
    const project = target ?? memoryState();
    const projectId = "0123456789abcdef";
    let opens = 0;
    const state = memoryState(undefined, {
      inProject: true,
      defaultScope: scope,
      project: () => {
        opens += 1;
        return Promise.resolve({
          identity: { id: projectId, name: scope },
          projectId,
          state: project,
        });
      },
    });
    Object.assign(state, { memoryProblem });
    const env = fixture(state);
    const added = await env.add(fact.text);
    const number = Number(added.id.split("-")[1]);
    const padded = String(number).padStart(9, "0");
    const noteKey = `note/${padded}`;
    const indexKey = `fact-index/${padded}`;
    const oldFactKey = state.get(indexKey)?.value as string;
    const newFactKey = `fact/${sha(JSON.stringify([scope, fact.subject, fact.predicate]))}`;
    if (newFactKey !== oldFactKey) {
      state.put(
        newFactKey,
        {
          number,
          revision: state.get(noteKey)!.revision,
          subject: fact.subject,
          predicate: fact.predicate,
        },
        { expectRevision: 0 },
      );
      state.put(indexKey, newFactKey, {
        expectRevision: state.get(indexKey)!.revision,
      });
    }
    const beforeNote = state.get(noteKey)!;
    return {
      ...env,
      id: added.id,
      noteKey,
      beforeNote,
      project,
      opens: () => opens,
    };
  };

  for (const item of cases) {
    const single = await setup(item);
    const refused = single.call("memory.move", {
      id: single.id,
      to: "project",
      expectRevision: single.beforeNote.revision,
    });
    await expect(refused).rejects.toThrow("variable name");
    await expect(refused).rejects.not.toThrow(token);
    expect(single.opens()).toBe(0);
    expect(single.project.count("note/")).toBe(0);
    expect(single.state.get(single.noteKey)).toEqual(single.beforeNote);

    const batched = await setup(item);
    const result = (await batched.call("memory.move", {
      scope,
      to: "project",
    })) as { moved: string[]; refused?: string[] };
    expect(result).toMatchObject({ moved: [], refused: [batched.id] });
    expect(JSON.stringify(result)).not.toContain(token);
    expect(batched.opens()).toBe(0);
    expect(batched.project.count("note/")).toBe(0);
    expect(batched.state.get(batched.noteKey)).toEqual(batched.beforeNote);
  }

  const cleanSingle = await setup({ text: first, ...pair });
  const movedSingle = (await cleanSingle.call("memory.move", {
    id: cleanSingle.id,
    to: "project",
    expectRevision: cleanSingle.beforeNote.revision,
  })) as { to: string };
  expect(cleanSingle.opens()).toBe(1);
  expect(
    await cleanSingle.call("memory.show", { id: movedSingle.to }),
  ).toMatchObject({
    note: pair,
  });

  const cleanScope = await setup({ text: first, ...pair });
  const movedScope = (await cleanScope.call("memory.move", {
    scope,
    to: "project",
  })) as { moved: { id: string; to: string }[] };
  expect(cleanScope.opens()).toBe(1);
  expect(movedScope.moved).toHaveLength(1);
  const movedProjectId = movedScope.moved[0]!.to;
  expect(
    await cleanScope.call("memory.show", { id: movedProjectId }),
  ).toMatchObject({
    note: pair,
  });
});
