import { expect, test, setDefaultTimeout, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createV3Host } from "../../cloud/src/serve-bridge.ts";
import { createCloudHttp } from "../../src/adapters/http/index.ts";
import { cloudCommandPolicy } from "../../src/assembly/cloud-state-client.ts";
import { openCommandOutbox } from "../../src/assembly/command-outbox.ts";
import { drainCommands } from "../../src/assembly/command-drain.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { fromFailure } from "../../src/serve/errors.ts";
import { makeDatabase } from "./support.ts";

setDefaultTimeout(30000);
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await cleanup.pop()?.();
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "forge-drain-"));
  const box = await openCommandOutbox(root);
  const db = makeDatabase();
  const host = createV3Host();
  cleanup.push(async () => {
    await box.close();
    await host.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const key = {
    origin: "https://home.example",
    project: "proj",
    identity: "local",
  };
  const seal = "A".repeat(43);
  const now = Date.now();
  const token = await host.tokens.issue(
    db,
    seal,
    { device: "laptop", session: "s1", ttlMs: 3600000 },
    now,
  );
  const { tokenId, device, session, expiresAt } = token;
  const epoch = host.sync.info(db, seal)!.epoch;
  const control = {
    time: now,
    drop: false,
    old: false,
    restore: false,
    cancel: false,
    posts: 0,
    valid: true,
  };
  const abort = new AbortController();
  const http = createCloudHttp({
    ...key,
    commandPolicy: cloudCommandPolicy,
    fetch: async (_, init) => {
      const write = init.method === "POST";
      if (control.old) return new Response(null, { status: 404 });
      if (write) {
        control.posts++;
        if (control.restore) host.sync.rotateEpoch(db);
      }
      try {
        const reply = await host.handler({
          db,
          seal,
          now: control.time,
          project: key.project,
          route: write ? "command" : "capabilities",
          method: write ? "POST" : "GET",
          body: init.body ?? "",
          state: false,
          search: "",
          presented: token.token,
          auth: { kind: "device", tokenId, device, session, expiresAt },
        });
        if (write && control.cancel) abort.abort();
        if (write && control.drop) throw new Error("lost");
        return Response.json(reply.body, { status: reply.status });
      } catch (error) {
        if (!(error instanceof ForgeFailure)) throw error;
        const reply = fromFailure(error);
        return Response.json(reply.body, { status: reply.status });
      }
    },
  });
  let seq = 0;
  const enqueue = (id?: string, credential = tokenId) =>
    box.enqueue(
      {
        ...key,
        epoch,
        tokenId: credential,
        savedAt: now,
        actor: { kind: "agent", id: "agent-1" },
        session: { id: session!, device },
        requestId: "request-" + ++seq,
        op: id ? "issue.comment" : "issue.create",
        input: id ? { id, body: "private text" } : { title: "private title" },
      },
      () => true,
    );
  const note = () =>
    box.enqueue(
      {
        ...key,
        epoch,
        tokenId,
        savedAt: now,
        actor: { kind: "agent", id: "agent-1" },
        session: { id: session!, device },
        requestId: "note-request",
        op: "memory.add",
        input: { kind: "note", text: "private note", tags: [], links: [] },
      },
      () => true,
    );
  const run = () =>
    drainCommands({
      box,
      key,
      http,
      signal: abort.signal,
      now: () => now,
      credentials: {
        lookup: () => ({ id: tokenId, device, token: token.token }),
      },
      validate: (_op, side) => side === "input" || control.valid,
    });
  const head = () => host.sync.info(db, seal)!.head;
  async function seed() {
    const ref = enqueue();
    await run();
    const entry = box.get(ref);
    if (entry?.state !== "sent")
      throw new Error("seed failed: " + entry?.state);
    return entry.permanentId;
  }
  return { box, run, control, head, enqueue, seed, now, expiresAt, note };
}

for (const fault of ["drop", "sent", "invalid", "before"]) {
  test("comment survives " + fault + " with one Home append", async () => {
    const { box, run, control, head, enqueue, seed, now, expiresAt } =
      await fixture();
    const ref = enqueue(await seed());
    const start = head();
    const save = box.sent.bind(box);
    if (fault === "before") box.attempt(ref, now, expiresAt);
    else {
      control.drop = fault === "drop";
      control.valid = fault !== "invalid";
      if (fault === "sent")
        box.sent = () => {
          throw new Error("disk");
        };
      const first = await run();
      if (fault === "sent")
        expect(first).toMatchObject({
          state: "storage_error",
          entries: [
            { ref, state: "attempting", permanentId: "comment:work-1:1" },
          ],
        });
      expect(box.get(ref)).toMatchObject({
        state: "attempting",
        replayDeadline: expiresAt,
      });
      expect(head()).toBe(start + 1);
      box.sent = save;
      control.drop = false;
      control.valid = true;
    }
    const result = await run();
    expect(result).toMatchObject({ state: "complete", sent: 1 });
    expect(JSON.stringify(result)).not.toContain("private text");
    expect(box.get(ref)).toMatchObject({
      state: "sent",
      permanentId: "comment:work-1:1",
    });
    expect(head()).toBe(start + 1);
  });
}
test("create recovers its permanent id after a lost answer", async () => {
  const { box, run, control, head, enqueue } = await fixture();
  const start = head();
  const ref = enqueue();
  control.drop = true;
  await run();
  control.drop = false;
  const result = await run();
  expect(result.entries[0]?.permanentId).toBeTruthy();
  expect(box.get(ref)).toMatchObject({
    state: "sent",
    permanentId: result.entries[0]?.permanentId,
  });
  expect(head()).toBe(start + 1);
});
test("expired attempts still ask Home and changed credentials never send", async () => {
  const { box, run, control, enqueue, now } = await fixture();
  const late = enqueue();
  box.attempt(late, now - 100, now - 1);
  const changed = enqueue(undefined, "other");
  expect((await run()).blocked).toBe(2);
  expect(box.get(late)).toMatchObject({ reason: "not delivered in time" });
  expect(box.get(changed)?.state).toBe("blocked");
  expect(control.posts).toBe(1);
});
test("restore between probe and append stops the destination", async () => {
  const { box, run, control, enqueue } = await fixture();
  const first = enqueue(),
    next = enqueue();
  control.restore = true;
  expect((await run()).state).toBe("epoch_changed");
  expect(box.get(first)?.state).toBe("blocked");
  expect(box.get(next)?.state).toBe("waiting");
  await run();
  expect(box.get(next)?.state).toBe("blocked");
  expect(control.posts).toBe(1);
});
test("only one sender can enter", async () => {
  const { run, control, enqueue } = await fixture();
  enqueue();
  expect((await Promise.all([run(), run()])).map((r) => r.state)).toContain(
    "busy",
  );
  expect(control.posts).toBe(1);
});
test("cancellation leaves the next entry waiting", async () => {
  const { box, run, control, enqueue } = await fixture();
  enqueue();
  const next = enqueue();
  control.cancel = true;
  await run();
  expect(box.get(next)?.state).toBe("waiting");
  expect(control.posts).toBe(1);
});
test("a refusal does not stop unrelated edits", async () => {
  const { run, enqueue } = await fixture();
  enqueue();
  enqueue("work-999");
  enqueue();
  expect(await run()).toMatchObject({ sent: 2, blocked: 1 });
});
test("unsupported Home and failed attempt storage leave waiting unchanged", async () => {
  const { box, run, control, enqueue } = await fixture();
  const ref = enqueue();
  control.old = true;
  expect((await run()).state).toBe("unsupported");
  control.old = false;
  box.attempt = () => {
    throw new Error("disk");
  };
  expect((await run()).state).toBe("storage_error");
  expect(box.get(ref)?.state).toBe("waiting");
  expect(control.posts).toBe(0);
});

test("one batch stops at 25 and the next pass skips blocked rows", async () => {
  const { run, enqueue, control } = await fixture();
  for (let i = 0; i < 25; i++) enqueue(undefined, "other");
  enqueue();
  expect(await run()).toMatchObject({ state: "limit", blocked: 25, sent: 0 });
  expect(await run()).toMatchObject({ state: "complete", blocked: 0, sent: 1 });
  expect(control.posts).toBe(1);
});

test("Home returns an existing note receipt after its guard expired", async () => {
  const { box, run, control, head, note, now } = await fixture();
  const ref = note();
  const start = head();
  box.attempt(ref, now, now + 60000);
  control.drop = true;
  await run();
  expect(head()).toBe(start + 1);
  control.drop = false;
  control.time = now + 61000;
  expect(await run()).toMatchObject({
    sent: 1,
    entries: [{ ref, state: "sent", permanentId: "note-1" }],
  });
  expect(head()).toBe(start + 1);
});
