import { LocalState } from "../../../src/assembly/state.ts";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { projectFolders } from "../../support/project-temp.ts";
import { join } from "node:path";
import { createAssembly } from "../../../src/assembly/index.ts";
import { memoryFtsPath } from "../../../src/adapters/store-sqlite/memory-fts.ts";
import { serveShipped } from "../../support/shipped-blocks.ts";
import {
  stageBlock,
  done,
  openCopyHarness,
  openHarness,
  ownerApproval,
  type Harness,
} from "./lib.ts";

const open: Harness[] = [];
const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const harness of open.splice(0).reverse()) await harness.close();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function seedPendingEdit(
  h: Harness,
  id: string,
  text: string,
  scope?: string,
) {
  const state = new LocalState(join(h.deviceRoot, "records.sqlite"));
  try {
    const owner = (await state.open(true))!;
    const key = "note/" + id.split("-").at(-1)!.padStart(9, "0");
    const row = owner.get("forge/memory", key)!;
    const note = row.value as { scope?: string; tags: string[] };
    owner.put(
      "forge/memory",
      key,
      {
        ...note,
        proposal: {
          text,
          scope: scope ?? note.scope,
          tags: note.tags,
          links: [],
          at: row.updatedAt,
        },
      },
      row.updatedBy,
      { expectRevision: row.revision },
    );
  } finally {
    await state.close();
  }
}

const agent = { caller: "agent" as const };

async function harness(
  place: { readonly deviceRoot?: string; readonly project?: string } = {},
): Promise<Harness> {
  const h = await openHarness(["memory"], {}, place);
  open.push(h);
  return h;
}

function sidecarBytes(path: string): Buffer {
  return Buffer.concat(
    ["", "-wal", "-shm", "-journal"]
      .map((s) => path + s)
      .filter((p) => existsSync(p))
      .map((p) => readFileSync(p)),
  );
}

test("integration: device memory search uses the device store key matching source.prefix", async () => {
  const h = await harness();
  done(
    await h.call(
      "memory.add",
      { level: "device", text: "deviceprefixkey check", tags: ["fact"] },
      agent,
    ),
  );
  const found = done(
    await h.call("memory.search", { query: "deviceprefixkey" }, agent),
  ) as { hits: { id: string }[] };
  expect(found.hits).toHaveLength(1);
  expect(found.hits[0]?.id.startsWith("device/")).toBe(true);
  const sidecar = memoryFtsPath(h.deviceRoot, "device");
  expect(existsSync(sidecar)).toBe(true);
  const db = new Database(sidecar, { readonly: true });
  const count = db.query("SELECT COUNT(*) AS c FROM notes_fts").get() as {
    c: number;
  };
  db.close();
  expect(Number(count.c)).toBe(1);
}, 60_000);

test("integration: FTS5 search finds a note beyond the 1000-record window on page 1 and pages without gaps or repeats", async () => {
  const h = await harness();
  for (let start = 0; start < 1200; start += 25) {
    const notes = Array.from({ length: 25 }, (_, offset) => {
      const number = start + offset + 1;
      return {
        id: `device/note-${number}`,
        tags: ["fact"],
        links: [],
        text: {
          kind: "untrusted",
          source: "seed",
          text:
            number === 1
              ? "needlebeyondwindow ancient record"
              : `commonterm record item${number}`,
        },
      };
    });
    done(
      await h.call("memory.restore", {
        approval: ownerApproval,
        format: "forge.memory.export/2",
        level: "device",
        notes,
      }),
    );
  }
  const needle = done(
    await h.call("memory.search", { query: "needlebeyondwindow" }, agent),
  ) as { hits: { id: string }[]; matched: number };
  expect(needle.matched).toBe(1);
  expect(needle.hits.map((hit) => hit.id)).toEqual(["device/note-1"]);

  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < 40; pageIndex += 1) {
    const page = done(
      await h.call(
        "memory.search",
        {
          query: "commonterm",
          limit: 50,
          ...(cursor === undefined ? {} : { cursor }),
        },
        agent,
      ),
    ) as { hits: { id: string }[]; next?: string; truncated: boolean };
    for (const hit of page.hits) {
      expect(seen.has(hit.id)).toBe(false);
      seen.add(hit.id);
    }
    if (!page.truncated) {
      cursor = undefined;
      break;
    }
    cursor = page.next;
  }
  expect(cursor).toBeUndefined();
  expect(seen.size).toBe(1199);
  expect(seen.has("device/note-1")).toBe(false);
  expect(seen.has("device/note-2")).toBe(true);
  expect(seen.has("device/note-1200")).toBe(true);
}, 180_000);

test("integration: forgetting a note immediately purges the sidecar so neither search nor raw sidecar bytes contain its text", async () => {
  const h = await harness();
  const secret = "vanishcanary9944";
  const added = done(
    await h.call(
      "memory.add",
      { level: "device", text: `keep secret ${secret}`, tags: ["fact"] },
      agent,
    ),
  ) as { id: string };
  const found = done(
    await h.call("memory.search", { query: secret }, agent),
  ) as { hits: { id: string }[] };
  expect(found.hits.map((hit) => hit.id)).toEqual([added.id]);
  const sidecar = memoryFtsPath(h.deviceRoot, "device");
  expect(sidecarBytes(sidecar).toString("utf8")).toContain(secret);

  done(
    await h.call("memory.forget", {
      id: added.id,
      approval: ownerApproval,
    }),
  );
  for (const suffix of ["", "-wal", "-shm", "-journal"])
    expect(existsSync(sidecar + suffix)).toBe(false);
  const after = done(
    await h.call("memory.search", { query: secret }, agent),
  ) as { hits: { id: string }[]; matched: number };
  expect(after.matched).toBe(0);
  expect(after.hits).toEqual([]);
  expect(sidecarBytes(sidecar).toString("utf8")).not.toContain(secret);
}, 60_000);

test("integration: memory.forget and memory.move succeed with MEMORY_INDEX_PURGE_FAILED warning when removing the index fails", async () => {
  const h = await harness();
  const sidecar = memoryFtsPath(h.deviceRoot, "device");
  const blocker = `${sidecar}-journal`;
  const forgetNote = done(
    await h.call(
      "memory.add",
      { level: "device", text: "purgewarnforget alpha", tags: ["fact"] },
      agent,
    ),
  ) as { id: string };
  done(await h.call("memory.search", { query: "purgewarnforget" }, agent));
  expect(existsSync(sidecar)).toBe(true);
  mkdirSync(blocker);
  const forgot = await h.call("memory.forget", {
    id: forgetNote.id,
    approval: ownerApproval,
  });
  expect(forgot.ok).toBe(true);
  expect((forgot as { result?: { status?: string } }).result?.status).toBe(
    "forgotten",
  );
  expect(
    forgot.warnings.some((w) => w.code === "MEMORY_INDEX_PURGE_FAILED"),
  ).toBe(true);
  rmdirSync(blocker);

  const moveNote = done(
    await h.call(
      "memory.add",
      { level: "device", text: "purgewarnmove beta", tags: ["fact"] },
      agent,
    ),
  ) as { id: string; note: { revision: number } };
  done(await h.call("memory.search", { query: "purgewarnmove" }, agent));
  mkdirSync(blocker);
  const moved = await h.call("memory.move", {
    id: moveNote.id,
    to: "project",
    expectRevision: moveNote.note.revision,
  });
  expect(moved.ok).toBe(true);
  expect((moved as { result?: { status?: string } }).result?.status).toBe(
    "moved",
  );
  expect(
    moved.warnings.some((w) => w.code === "MEMORY_INDEX_PURGE_FAILED"),
  ).toBe(true);
  rmdirSync(blocker);
}, 60_000);

test("integration: search after out-of-band forget detects stale generation, returns zero hits for forgotten note and purges sidecar", async () => {
  const h = await harness();
  const keep = "livekeepalpha";
  const forgotten = "oobsecretomega";
  const first = done(
    await h.call(
      "memory.add",
      { level: "device", text: `note ${keep}`, tags: ["fact"] },
      agent,
    ),
  ) as { id: string };
  done(
    await h.call(
      "memory.add",
      { level: "device", text: `note ${forgotten}`, tags: ["fact"] },
      agent,
    ),
  );
  const before = done(
    await h.call("memory.search", { query: forgotten }, agent),
  ) as { matched: number };
  expect(before.matched).toBe(1);
  const sidecar = memoryFtsPath(h.deviceRoot, "device");
  expect(sidecarBytes(sidecar).toString("utf8")).toContain(forgotten);

  const db = new Database(join(h.deviceRoot, "records.sqlite"));
  const maxSeq = db
    .query("SELECT COALESCE(MAX(sequence), 0) AS s FROM state_events")
    .get() as { s: number };
  db.query(
    "UPDATE state_records SET revision = revision + 1, body = json_set(body,'$.revision',revision+1,'$.value',json_extract(?,'$.value')) WHERE namespace='forge/memory' AND key='note/000000002'",
  ).run(
    JSON.stringify({
      value: {
        text: "",
        tags: [],
        links: [],
        previous: [],
        deleted: true,
        forgotten: {
          text: `note ${forgotten}`,
          tags: ["fact"],
          links: [],
          previous: [],
        },
      },
      updatedAt: "2026-10-02T00:00:00Z",
    }),
  );
  db.query(
    "INSERT INTO state_events (sequence, namespace, key, body) VALUES (?, 'forge/memory', 'note/000000002', '{}')",
  ).run(Number(maxSeq.s) + 1);
  db.close();

  const after = done(
    await h.call("memory.search", { query: forgotten }, agent),
  ) as { hits: { id: string }[]; matched: number };
  expect(after.matched).toBe(0);
  expect(after.hits).toEqual([]);
  expect(sidecarBytes(sidecar).toString("utf8")).not.toContain(forgotten);

  const live = done(await h.call("memory.search", { query: keep }, agent)) as {
    hits: { id: string }[];
  };
  expect(live.hits.map((hit) => hit.id)).toEqual([first.id]);
}, 60_000);

test("integration: search on an empty non-existent project creates no store and no cache directory", async () => {
  const { work, deviceRoot, cleanup } = projectFolders("forge-fts-empty-");
  cleanups.push(cleanup);
  const root = join(work, "project");
  mkdirSync(root);
  const release = serveShipped({
    "forge/memory": stageBlock("memory", join(work, "builtins")),
  });
  const assembly = await createAssembly({ root, deviceRoot });
  try {
    const res = await assembly.catalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: "empty-1",
      op: "memory.search",
      input: { query: "missingword" },
      caller: "agent",
      context: {
        actor: { kind: "agent", id: "agent-one" },
        project: { id: root, root },
        device: { id: deviceRoot },
      },
    });
    expect(res.ok ? undefined : res.error).toBeUndefined();
    expect(res.ok).toBe(true);
    expect(existsSync(join(root, ".forge", "state.sqlite"))).toBe(false);
    expect(existsSync(join(deviceRoot, "records.sqlite"))).toBe(false);
    expect(existsSync(join(deviceRoot, "cache", "memory-fts"))).toBe(false);
  } finally {
    release();
    await assembly.close();
  }
}, 60_000);

test("integration: searching a peer project stores the sidecar under the caller device root and never writes to the peer folder", async () => {
  const peer = await harness({ project: "peer-one" });
  const caller = await harness({
    project: "caller-one",
    deviceRoot: peer.deviceRoot,
  });
  const added = done(
    await peer.call(
      "memory.add",
      { level: "project", text: "peeronlybeacon alpha", tags: ["fact"] },
      agent,
    ),
  ) as { id: string };
  const projectId = added.id.split("/")[1]!;
  const found = done(
    await caller.call(
      "memory.search",
      { query: "peeronlybeacon", projects: [projectId] },
      agent,
    ),
  ) as { hits: { id: string }[] };
  expect(found.hits.map((hit) => hit.id)).toEqual([added.id]);
  expect(existsSync(join(peer.root, ".forge", "cache"))).toBe(false);
  expect(
    existsSync(memoryFtsPath(caller.deviceRoot, `project/${projectId}`)),
  ).toBe(true);
}, 60_000);

test("integration: an indexed match on accepted text still says a pending edit is waiting", async () => {
  const h = await harness();
  const added = done(
    await h.call(
      "memory.add",
      { level: "device", text: "accepted quartz", tags: ["preference"] },
      agent,
    ),
  ) as { id: string };
  const id = added.id;
  await seedPendingEdit(h, id, "pending topaz");
  const search = async (query: string) =>
    (
      done(await h.call("memory.search", { query }, agent)) as {
        hits: { snippet: { text: string }; pendingProposal?: true }[];
      }
    ).hits;
  const [quartz] = await search("quartz");
  expect(quartz?.pendingProposal).toBe(true);
  expect(JSON.stringify(quartz)).not.toContain("topaz");
  const sidecar = memoryFtsPath(h.deviceRoot, "device");
  expect(existsSync(sidecar)).toBe(true);
}, 60_000);

test("an admitted copy of the memory block cannot use the device index", async () => {
  const h = await openCopyHarness();
  open.push(h);
  done(
    await h.call(
      "memory.add",
      { level: "device", text: "copyword", tags: ["fact"] },
      agent,
    ),
  );
  done(await h.call("memory.search", { query: "copyword" }, agent));
  expect(existsSync(memoryFtsPath(h.deviceRoot, "device"))).toBe(false);
}, 60_000);

test("indexed cursors distinguish boss from bos", async () => {
  const h = await harness();
  for (const text of ["boss one", "boss two"])
    done(
      await h.call(
        "memory.add",
        { level: "device", text, tags: ["fact"] },
        agent,
      ),
    );
  const { next } = done(
    await h.call("memory.search", { query: "boss", limit: 1 }, agent),
  ) as { next: string };
  expect(next).toEndWith("i");
  expect(
    await h.call("memory.search", { query: "bos", cursor: next }, agent),
  ).toMatchObject({ ok: false, error: { code: "INPUT_INVALID" } });
}, 60_000);

test("two indexed sources page past a full window and rank rare older matches first", async () => {
  const h = await harness();
  for (const level of ["device", "project"]) {
    const source = level === "device" ? level : "project/aaaaaaaaaaaaaaaa";
    done(
      await h.call("memory.restore", {
        approval: ownerApproval,
        format: "forge.memory.export/2",
        level,
        notes: [
          {
            id: source + "/note-1",
            tags: ["fact"],
            links: [],
            text: {
              kind: "untrusted",
              source: "seed",
              text: "rareword commonword",
            },
          },
        ],
      }),
    );
    const state = new LocalState(
      level === "device"
        ? join(h.deviceRoot, "records.sqlite")
        : join(h.root, ".forge", "state.sqlite"),
    );
    try {
      const owner = (await state.open(true))!;
      const seed = owner.get("forge/memory", "note/000000001")!;
      const note = seed.value as { restored: { sourceId: string } };
      const counter = owner.get("forge/memory", "meta/note-counter")!;
      owner.putMany(
        "forge/memory",
        [
          ...Array.from({ length: 500 }, (_, i) => ({
            key: "note/" + String(i + 2).padStart(9, "0"),
            value: {
              ...note,
              text: "commonword item" + (i + 1),
              restored: {
                ...note.restored,
                sourceId: source + "/note-" + (i + 2),
              },
            },
            expectRevision: 0,
          })),
          {
            key: counter.key,
            value: { last: 501 },
            expectRevision: counter.revision,
          },
        ],
        seed.updatedBy,
      );
    } finally {
      await state.close();
    }
  }
  const ids = new Set<string>();
  let cursor: string | undefined;
  for (let n = 0; n < 25; n++) {
    const page = done(
      await h.call(
        "memory.search",
        {
          query: "rareword commonword",
          limit: 50,
          ...(cursor ? { cursor } : {}),
        },
        agent,
      ),
    ) as { hits: { id: string }[]; next?: string };
    if (!n)
      expect(
        page.hits.filter((hit) => hit.id.endsWith("/note-1")),
      ).toHaveLength(2);
    for (const hit of page.hits) {
      expect(ids.has(hit.id)).toBe(false);
      ids.add(hit.id);
    }
    cursor = page.next;
    if (!cursor) break;
  }
  expect(cursor).toBeUndefined();
  expect(ids.size).toBe(1002);
}, 60_000);
test("integration: scope changes retain the notice but exclude pending text", async () => {
  const h = await harness();
  const added = done(
    await h.call(
      "memory.add",
      {
        level: "device",
        scope: "old",
        text: "accepted quartz",
        tags: ["preference"],
      },
      agent,
    ),
  ) as { id: string };
  const id = added.id;
  const search = async (query: string) =>
    (
      done(await h.call("memory.search", { query, scope: "old" }, agent)) as {
        hits: {
          score: number;
          snippet: { text: string };
          pendingProposal?: true;
        }[];
      }
    ).hits;
  const [before] = await search("quartz");
  await seedPendingEdit(h, id, "pending topaz quartz quartz", "new");
  expect(await search("topaz")).toEqual([]);
  const [quartz] = await search("quartz");
  expect(quartz?.score).toBe(before?.score);
  expect(quartz?.pendingProposal).toBe(true);
  expect(JSON.stringify(quartz)).not.toContain("topaz");
  const sidecar = memoryFtsPath(h.deviceRoot, "device");
  expect(existsSync(sidecar)).toBe(true);
}, 60_000);

test("indexed search puts phrases before reordered terms and partial hits", async () => {
  const h = await harness();
  const ids = [];
  for (const text of [
    "Incident log covering slack broke failed during the morning shift",
    "failed slack broke",
    "slack broke",
    "checkout failed failed failed",
  ]) {
    const added = done(
      await h.call(
        "memory.add",
        { level: "device", text, tags: ["fact"] },
        agent,
      ),
    ) as { id: string };
    ids.push(added.id);
  }
  const found = done(
    await h.call("memory.search", { query: "slack broke failed" }, agent),
  ) as { hits: { id: string }[] };
  expect(found.hits.map((hit) => hit.id)).toEqual(ids);
  expect(existsSync(memoryFtsPath(h.deviceRoot, "device"))).toBe(true);
}, 60_000);
