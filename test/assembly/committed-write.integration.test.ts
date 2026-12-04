import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { createLocalAsyncStateClient } from "../../src/assembly/async-state-client.ts";
import { createAsyncLevels, openLevels } from "../../src/assembly/levels.ts";
import { createStateClient } from "../../src/assembly/state-client.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import type { BoundContext } from "../../src/generated/types.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { candidate, fakeCatalog } from "../surface/fixtures/catalog.ts";

const namespace = "forge/test";
const actor = { kind: "human", id: "committed" } as const;
const project = { id: "test", root: "/test" };
const session = { id: "session" };

function client(
  owner: StateOwner,
  context: BoundContext,
  onCommitted: () => void,
) {
  const options = {
    owner,
    context,
    namespace,
    write: true,
    requestId: "request",
    onCommitted,
  };
  return createStateClient(options);
}

test("committed_write_signal_is_local_to_the_call_and_follows_commit", async () => {
  const opened = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  try {
    const db = opened.handle.value;
    let inTransaction = false;
    const owner = new StateOwner(
      {
        ...db,
        transaction(work) {
          inTransaction = true;
          try {
            return db.transaction(work);
          } finally {
            inTransaction = false;
          }
        },
      },
      { now: () => 1000 },
    );
    owner.initialize();
    const observed: { inTransaction: boolean; events: number }[] = [];
    const onCommitted = () => {
      observed.push({ inTransaction, events: owner.events(namespace).length });
      throw new Error("observer unavailable");
    };
    const state = client(
      owner,
      { variant: "project", actor, project },
      onCommitted,
    );
    const acquiring = client(
      owner,
      { variant: "leased", leaseMode: "acquire", actor, project, session },
      onCommitted,
    );
    const subject = "issue:work-1";
    const landing = { id: "work-1", pr: 1, receipt: "proof", generation: 1 };
    const next = { expectRevision: 0 };
    const check = (signals: number) => {
      expect(observed).toHaveLength(signals);
      expect(observed.at(-1)).toEqual({
        inTransaction: false,
        events: owner.events(namespace).length,
      });
    };
    const written = await createLocalAsyncStateClient(state).put(
      "row",
      1,
      next,
    );
    expect(state.get("row")).toEqual(written);
    check(1);
    state.delete("row", { expectRevision: 1 });
    expect(state.get("row")).toBeUndefined();
    check(2);
    state.putNext("items/", (key) => ({ value: key }));
    check(3);
    state.putMany([
      {
        key: subject,
        value: { status: "closed", receipt: landing.receipt },
        ...next,
      },
      {
        key: "landing:work-1:1",
        value: { ...landing, note: "landed" },
        ...next,
      },
    ]);
    expect(state.putMany([])).toEqual([]);
    check(4);
    const lease = acquiring.acquire(subject, 1000);
    expect(acquiring.acquire(subject, 1000)).toEqual(lease);
    check(5);
    const held = acquiring.withOwnLease(subject);
    held.renew(subject, 2000);
    check(6);
    const comment = held.appendLandingComment(landing);
    expect(held.appendLandingComment(landing)).toEqual(comment);
    check(7);
    held.release(subject);
    check(8);
    expect(state.list()).toHaveLength(6);
    expect(state.events()).toHaveLength(observed.at(-1)!.events);
    check(8);
  } finally {
    await opened.handle.close();
  }
}, 30_000);

test("overlapping MCP invocations observe only their own async project commits", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-committed-project-"));
  const memory = () => new LocalState(":memory:", createSqliteStore(root));
  const device = memory();
  const own = memory();
  const peerRoot = join(root, "peer");
  const peer = new LocalState(join(peerRoot, ".forge", "state.sqlite"));
  const opened: ReturnType<typeof openLevels>[] = [];
  const open = (
    onCommitted: () => void,
    write = true,
    state = own,
    path = root,
  ) => {
    const options = {
      root: path,
      stateRoot: path,
      projectState: state,
      deviceState: device,
      namespace,
      actor,
      servesProject: true,
      caller: "agent" as const,
      write,
      requestId: "invocation",
      onCommitted,
    };
    const handle = openLevels(options);
    opened.push(handle);
    return createAsyncLevels(handle.levels);
  };
  const counts = { write: 0, read: 0, peer: 0 };
  const waitForRead = Promise.withResolvers<void>();
  const writerReady = Promise.withResolvers<void>();
  try {
    const peerProject = (await open(
      () => {
        counts.peer++;
      },
      true,
      peer,
      peerRoot,
    ).project())!;
    await peerProject.state.put("shared", "peer", { expectRevision: 0 });
    const peerIdentity = peerProject.identity.id;
    const entry = candidate("sample.echo");
    const base = fakeCatalog([entry]);
    const handlers = createMcpHandlers({
      ...base,
      async invoke(request) {
        const input = request.input as { value: "write" | "read" };
        const mode = input.value;
        const levels = open(() => {
          counts[mode]++;
        });
        const current = (await levels.project())!;
        if (mode === "write") {
          writerReady.resolve();
          await waitForRead.promise;
          await current.state.put("own", "written", { expectRevision: 0 });
        } else {
          await writerReady.promise;
          try {
            expect(await current.state.get("own")).toBeUndefined();
            const found = await levels.peer(peerIdentity);
            if (found.status !== "found") throw new Error("Peer missing");
            expect((await found.state.get("shared"))?.value).toBe("peer");
            await expect(
              found.state.put("shared", 0, { expectRevision: 1 }),
            ).rejects.toThrow();
          } finally {
            waitForRead.resolve();
          }
        }
        return base.invoke(request);
      },
    });
    const replies = await Promise.all([
      handlers.callTool("sample_echo", { value: "write" }),
      handlers.callTool("sample_echo", { value: "read" }),
    ]);
    expect(replies.map((reply) => reply?.ok)).toEqual([true, true]);
    const readonly = (await open(() => {
      counts.read++;
    }, false).project())!;
    expect((await readonly.state.get("own"))?.value).toBe("written");
    expect(counts).toEqual({ write: 1, read: 0, peer: 1 });
  } finally {
    for (const handle of opened.reverse()) await handle.close();
    for (const state of [peer, own, device]) await state.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
