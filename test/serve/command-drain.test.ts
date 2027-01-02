import { Database } from "bun:sqlite";
import { expect, spyOn, test, setDefaultTimeout, afterEach } from "bun:test";
import {
  admitEdit,
  destination,
} from "../../src/assembly/comment-admission.ts";
import { openCloudFiles } from "../../src/assembly/cloud-profile.ts";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createV3Host } from "../../cloud/src/serve-bridge.ts";
import { sealOf, signToken } from "../../cloud/src/v3-seal.ts";
import { createCloudHttp } from "../../src/adapters/http/index.ts";
import { cloudCommandPolicy } from "../../src/assembly/cloud-state-client.ts";
import { openCommandOutbox } from "../../src/assembly/command-outbox.ts";
import { remoteEdits } from "../../src/assembly/remote-edits.ts";
import * as capture from "../../src/assembly/capture.ts";
import * as drain from "../../src/assembly/command-drain.ts";
import { drainCommands } from "../../src/assembly/command-drain.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { fromFailure } from "../../src/serve/errors.ts";
import { makeDatabase } from "./support.ts";

setDefaultTimeout(30000);
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await cleanup.pop()?.();
});

async function fixture(ttlMs = 3600000) {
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
    { device: "laptop", session: "s1", ttlMs },
    now,
  );
  const { tokenId, device, session, expiresAt } = token;
  const epoch = host.sync.info(db, seal)!.epoch;
  const control = {
    time: now,
    drop: false,
    late: false,
    old: false,
    offline: false,
    denied: false,
    denySend: false,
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
      if (control.offline) throw new Error("offline");
      if (control.denied || (control.denySend && init.method === "POST"))
        return Response.json(
          {
            ok: false,
            error: { code: control.denySend ? "AUTH_REVOKED" : "AUTH_INVALID" },
          },
          { status: 401 },
        );
      const write = init.method === "POST";
      if (control.old) return new Response(null, { status: 404 });
      if (write) {
        control.posts++;
        if (control.late) control.time = now + 86400000 + 60000;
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
  const credentials = {
    lookup: () => ({ id: tokenId, device, token: token.token }),
  };
  const run = (
    override?: typeof credentials,
    background = false,
    enabled = () => true,
    saved: NonNullable<Parameters<typeof drainCommands>[0]["saved"]> = () =>
      false,
  ) =>
    drainCommands({
      box,
      key,
      http,
      background,
      enabled,
      saved,
      signal: abort.signal,
      now: () => now,
      credentials: override ?? credentials,
      validate: (_op, side) => side === "input" || control.valid,
    });
  const head = () => host.sync.info(db, seal)!.head;
  function extendToken(to: number) {
    const row = db.get("SELECT * FROM cloud_v3_tokens WHERE id=?", [tokenId]);
    if (!row) throw new Error("token missing");
    const scope = createHash("sha256").update(seal, "utf8").digest("hex");
    const sealed = sealOf({ V3_SEAL_KEY: seal }, { toString: () => scope });
    const fields = {
      id: tokenId,
      hash: String(row.hash),
      device: String(row.device),
      session: String(row.session),
      agent: row.agent === null ? null : String(row.agent),
      harness: row.harness === null ? null : String(row.harness),
      expiresAt: to,
      revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
      approver: row.approver === null ? null : String(row.approver),
    };
    db.run("UPDATE cloud_v3_tokens SET expires_at=?, mac=? WHERE id=?", [
      to,
      signToken(sealed, fields),
      tokenId,
    ]);
  }
  async function seed() {
    const ref = enqueue();
    await run();
    const entry = box.get(ref);
    if (entry?.state !== "sent")
      throw new Error("seed failed: " + entry?.state);
    return entry.permanentId;
  }
  const credential = { id: tokenId, device, token: token.token };
  const signal = abort.signal;
  const probe = () =>
    destination(openCloudFiles({ deviceRoot: root }), http, credential, signal);
  async function comment(id: string) {
    const target = await probe();
    if (!target) throw new Error("no guarded Home");
    const request = {
      schemaVersion: "forge.invocation/1",
      requestId: "saved-request",
      op: "issue.comment",
      input: { id, body: "admitted" },
      caller: "agent",
      context: {
        actor: { id: "agent-1", kind: "agent" },
        session: { id: session!, device },
      },
    } as const;
    const edit = await admitEdit(
      root,
      target,
      http,
      credential,
      request,
      now,
      signal,
      () => true,
    );
    try {
      const { op, input, requestId } = request;
      const answer = await http
        .command(
          token.token,
          {
            op,
            input,
            requestId,
            context: { ...edit.context, project: { id: key.project } },
            guard: edit.guard,
          },
          signal,
        )
        .catch(() => undefined);
      edit.finish(!answer);
    } finally {
      await edit.close();
    }
  }
  return {
    root,
    credential,
    box,
    run,
    control,
    head,
    enqueue,
    seed,
    now,
    expiresAt,
    note,
    extendToken,
    probe,
    comment,
  };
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
test("a comment on another issue stays behind a creation with a lost answer", async () => {
  const { box, run, control, seed, enqueue } = await fixture();
  const id = await seed();
  const creation = enqueue();
  const comment = enqueue(id);
  control.drop = true;
  await run();
  control.drop = false;
  const posts = control.posts;
  expect(await run(undefined, true)).toMatchObject({
    state: "unknown",
    paused: true,
  });
  expect(control.posts).toBe(posts);
  expect(box.get(comment)?.state).toBe("waiting");
  expect((await run()).entries.map((row) => row.ref)).toEqual([
    creation,
    comment,
  ]);
}, 30000);

test("an unreadable sign-in's uncertain creation lets another sign-in comment", async () => {
  const { box, run, control, seed, enqueue, now } = await fixture();
  const id = await seed();
  const creation = enqueue(undefined, "other");
  box.attempt(creation, now, now + 60000);
  const comment = enqueue(id);
  const posts = control.posts;
  const result = await run(undefined, true, undefined, () => {
    throw new Error("unreadable");
  });
  expect(result).toMatchObject({ state: "unavailable", sent: 1 });
  expect(box.get(comment)?.state).toBe("sent");
  expect(box.get(creation)?.state).toBe("attempting");
  expect(control.posts).toBe(posts + 1);
}, 30000);

test("a deferred uncertain creation waits without another probe after the comment sends", async () => {
  const { box, run, control, seed, enqueue, now } = await fixture();
  const id = await seed();
  const creation = enqueue(undefined, "other");
  box.attempt(creation, now, now + 60000);
  enqueue(id);
  let probes = 0;
  const drain = () =>
    run(undefined, true, undefined, (_id, signal) => {
      if (!signal) return true;
      probes++;
      return Promise.resolve("defer" as const);
    });
  expect(await drain()).toMatchObject({
    state: "waiting_for_sign_in",
    sent: 1,
    waiting: creation,
  });
  const posts = control.posts;
  expect(await drain()).toMatchObject({
    state: "waiting_for_sign_in",
    sent: 0,
    waiting: creation,
  });
  expect(probes).toBe(1);
  expect(control.posts).toBe(posts);
  expect(box.get(creation)?.state).toBe("attempting");
}, 30000);

test("an older sender leaves an unknown waiting operation untouched", async () => {
  const { root, box, run, control, enqueue } = await fixture();
  const ref = enqueue();
  const sql = new Database(join(root, "command-outbox.sqlite"));
  try {
    sql.exec(
      "UPDATE commands SET payload=json_set(payload,'$.op','issue.future')",
    );
  } finally {
    sql.close();
  }
  const before = box.get(ref);
  expect((await run()).state).toBe("unsupported");
  expect(box.get(ref)).toEqual(before);
  expect(control.posts).toBe(0);
}, 30000);

test("create recovers its permanent id after a lost answer", async () => {
  const { box, run, control, head, enqueue } = await fixture();
  const start = head();
  const ref = enqueue();
  control.drop = true;
  expect(await run()).toMatchObject({ state: "unknown", paused: true });
  control.drop = false;
  const posts = control.posts;
  expect(await run(undefined, true)).toMatchObject({
    state: "unknown",
    paused: true,
  });
  expect(control.posts).toBe(posts);
  expect(box.get(ref)?.state).toBe("attempting");
  const result = await run();
  expect(result.entries[0]?.permanentId).toBeTruthy();
  expect(box.get(ref)).toMatchObject({
    state: "sent",
    permanentId: result.entries[0]?.permanentId,
  });
  expect(head()).toBe(start + 1);
}, 30000);
test("expired attempts still ask Home and changed credentials never send", async () => {
  const { box, run, control, enqueue, now } = await fixture();
  const late = enqueue();
  box.attempt(late, now - 100, now - 1);
  const changed = enqueue(undefined, "other");
  expect((await run()).blocked).toBe(2);
  expect(box.get(late)).toMatchObject({
    reason: "may have arrived, check before sending again",
  });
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

test("an expired retry is reported as possibly delivered", async () => {
  const {
    box,
    run,
    control,
    head,
    enqueue,
    seed,
    now,
    expiresAt,
    extendToken,
  } = await fixture();
  const ref = enqueue(await seed());
  const start = head();
  control.drop = true;
  expect((await run()).state).toBe("unknown");
  expect(head()).toBe(start + 1);
  extendToken(now + 86400000);
  control.drop = false;
  control.time = expiresAt + 1;
  expect(await run()).toMatchObject({
    state: "complete",
    blocked: 1,
    entries: [{ ref, state: "blocked" }],
  });
  expect(box.get(ref)).toMatchObject({
    state: "blocked",
    reason: "may have arrived, check before sending again",
  });
  expect(head()).toBe(start + 1);
});

test("a first attempt with a passed deadline keeps the old reason", async () => {
  const { box, run, control, enqueue } = await fixture(2 * 86400000);
  const ref = enqueue();
  control.late = true;
  expect(await run()).toMatchObject({
    state: "complete",
    blocked: 1,
    entries: [{ ref, state: "blocked" }],
  });
  expect(box.get(ref)).toMatchObject({
    state: "blocked",
    reason: "not delivered in time",
  });
});

test("an unavailable credential store ends the pass and leaves the entry unchanged", async () => {
  const { box, run, control, enqueue } = await fixture();
  const ref = enqueue();
  const result = await run({
    lookup: () => {
      throw new ForgeFailure({
        code: "UNAVAILABLE",
        message: "The credential store is unavailable.",
        retry: "never",
      });
    },
  });
  expect(result).toMatchObject({ state: "unavailable", blocked: 0 });
  expect(box.get(ref)?.state).toBe("waiting");
  expect(control.posts).toBe(0);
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

function edits(root: string, input: unknown) {
  return remoteEdits(
    {
      root,
      deviceRoot: root,
      home: root,
      env: {},
      signal: new AbortController().signal,
    },
    input,
  );
}

test("discard requires confirmation only for uncertain delivery", async () => {
  const { root, box, enqueue, run, now } = await fixture();
  const late = enqueue();
  box.attempt(late, now - 100, now - 1);
  const refused = enqueue("work-999");
  await run();
  expect(box.get(refused)).toMatchObject({
    reason: "Home refused the command",
  });
  await expect(edits(root, { discard: late })).rejects.toThrow("--maybe-sent");
  expect(
    (await edits(root, { discard: late, maybeSent: true })).discarded,
  ).toBe(late);
  expect((await edits(root, { discard: refused })).discarded).toBe(refused);
}, 30000);

test("Home refusal keeps an attempting entry uncertain", async () => {
  const { root, box, enqueue, run, now, expiresAt } = await fixture();
  const ref = enqueue("work-999");
  box.attempt(ref, now, expiresAt);
  await run();
  expect(box.get(ref)).toMatchObject({
    state: "blocked",
    reason: "Home refused the command",
    maybeSent: true,
  });
  await expect(edits(root, { discard: ref })).rejects.toThrow("--maybe-sent");
  expect((await edits(root, { discard: ref, maybeSent: true })).discarded).toBe(
    ref,
  );
}, 30000);

test("Home refusal leaves a waiting entry certain", async () => {
  const { root, box, enqueue, run } = await fixture();
  const ref = enqueue("work-999");
  await run();
  expect(box.get(ref)).toMatchObject({
    state: "blocked",
    reason: "Home refused the command",
  });
  expect(box.get(ref)).not.toHaveProperty("maybeSent");
  expect((await edits(root, { discard: ref })).discarded).toBe(ref);
}, 30000);

test("sign-in changed keeps an attempting entry uncertain", async () => {
  const { root, box, enqueue, run, now, expiresAt } = await fixture();
  const ref = enqueue(undefined, "other");
  box.attempt(ref, now, expiresAt);
  await run();
  expect(box.get(ref)).toMatchObject({
    state: "blocked",
    reason: "sign-in changed, check before sending again",
    maybeSent: true,
  });
  await expect(edits(root, { discard: ref })).rejects.toThrow("--maybe-sent");
  expect((await edits(root, { discard: ref, maybeSent: true })).discarded).toBe(
    ref,
  );
}, 30000);

test("sign-in changed leaves a waiting entry certain", async () => {
  const { root, box, enqueue, run } = await fixture();
  const ref = enqueue(undefined, "other");
  await run();
  expect(box.get(ref)).toMatchObject({
    state: "blocked",
    reason: "sign-in changed, check before sending again",
  });
  expect(box.get(ref)).not.toHaveProperty("maybeSent");
  expect((await edits(root, { discard: ref })).discarded).toBe(ref);
}, 30000);

test("epoch changed keeps an attempting entry uncertain", async () => {
  const { root, box, enqueue, run, control, now, expiresAt } = await fixture();
  const ref = enqueue();
  box.attempt(ref, now, expiresAt);
  control.restore = true;
  expect((await run()).state).toBe("epoch_changed");
  expect(box.get(ref)).toMatchObject({
    state: "blocked",
    reason: "Home was restored, check it before sending again",
    maybeSent: true,
  });
  await expect(edits(root, { discard: ref })).rejects.toThrow("--maybe-sent");
  expect((await edits(root, { discard: ref, maybeSent: true })).discarded).toBe(
    ref,
  );
}, 30000);

test("epoch changed leaves a waiting entry certain", async () => {
  const { root, box, enqueue, run, control } = await fixture();
  const ref = enqueue();
  control.restore = true;
  expect((await run()).state).toBe("epoch_changed");
  expect(box.get(ref)).toMatchObject({
    state: "blocked",
    reason: "Home was restored, check it before sending again",
  });
  expect(box.get(ref)).not.toHaveProperty("maybeSent");
  expect((await edits(root, { discard: ref })).discarded).toBe(ref);
}, 30000);

test("send shows Home receipts when local recording fails", async () => {
  const { root, box, enqueue, run } = await fixture();
  const first = enqueue(),
    second = enqueue();
  enqueue();
  const save = box.sent.bind(box);
  box.sent = (ref, id) => {
    if (ref === second) throw new Error("disk");
    save(ref, id);
  };
  const report = await run();
  const identity = "11111111-1111-4111-8111-111111111111";
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge", "project.json"),
    JSON.stringify({ schema: 1, id: identity }),
  );
  writeFileSync(
    join(root, ".forge", "local.json"),
    JSON.stringify({
      schema: 1,
      identity,
      origin: "https://home.example",
      project: "proj",
    }),
  );
  await edits(root, { offline: "on" });
  const shipped = spyOn(capture, "captureShippedBlock").mockReturnValue({
    shipped: true,
  } as ReturnType<typeof capture.captureShippedBlock>);
  const spy = spyOn(drain, "drainCommands").mockResolvedValue(report);
  try {
    const result = await edits(root, { send: true });
    expect(result.delivery).toBe("storage_error");
    spy.mockResolvedValue({
      state: "waiting_for_sign_in",
      waiting: second,
      sent: 0,
      blocked: 0,
      entries: [],
    });
    expect((await edits(root, { send: true })).lines[0]).toBe(
      `Edit ${second} is waiting for another sign-in. Run forge remote edits.`,
    );
    expect(result.entries.map((e) => [e.ref, e.permanentId])).toEqual([
      [first, "proj-1"],
      [second, "proj-2"],
    ]);
    expect(result.lines.join(" ")).toContain("proj-2");
    expect(result.lines.join(" ")).toMatch(
      /at Home.*could not record.*safe within the replay window/,
    );
  } finally {
    spy.mockRestore();
    shipped.mockRestore();
  }
}, 30000);
for (const mode of ["offline", "drop"] as const)
  test("admitted comment reaches Home once after " + mode, async () => {
    const { seed, probe, comment, run, control, head, box } = await fixture();
    const id = await seed();
    const before = head();
    expect(await probe()).toBeDefined();
    control[mode] = true;
    await expect(comment(id)).rejects.toThrow("Saved on this device as Q2");
    expect(box.get("Q2")).toMatchObject({
      state: mode === "drop" ? "attempting" : "waiting",
      requestId: "saved-request",
      input: { id, body: "admitted" },
    });
    control[mode] = false;
    expect((await run()).sent).toBe(1);
    expect((await run()).sent).toBe(0);
    expect(head()).toBe(before + 1);
  });

for (const mode of ["old", "denied"] as const)
  test("a previously guarded Home stops admission after " + mode, async () => {
    const { probe, control } = await fixture();
    expect(await probe()).toBeDefined();
    control[mode] = true;
    expect(await probe()).toBeUndefined();
    control.offline = true;
    expect(await probe()).toBeUndefined();
  });

test("background delivery releases the outbox after five seconds even if a probe stalls", async () => {
  const { box, run, enqueue } = await fixture();
  const ref = enqueue();
  const timer = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(timer.signal);
  try {
    const result = await run(
      {
        lookup: () => {
          timer.abort();
          throw new Error("stalled");
        },
      },
      true,
    );
    expect(timeout.mock.calls[0]?.[0]).toBe(5000);
    expect(result.state).toBe("limit");
    expect(box.get(ref)?.state).toBe("waiting");
    (await box.lock()).release();
  } finally {
    timeout.mockRestore();
  }
}, 10000);

for (const background of [true, false])
  test(
    "another saved checkout keeps its comment waiting, background=" +
      background,
    async () => {
      const { run, enqueue, box, credential, seed, control } = await fixture();
      const ref = enqueue(await seed());
      const before = control.posts;
      const waiting = await run(
        { lookup: () => ({ ...credential, id: "other" }) },
        background,
        () => true,
        (id) => id === credential.id,
      );
      expect(waiting.state).toBe("waiting_for_sign_in");
      expect(box.get(ref)?.state).toBe("waiting");
      await run();
      await run();
      expect(control.posts - before).toBe(1);
    },
    30000,
  );
for (const phase of ["probe", "send"])
  test(
    "Home ends one sign-in at " + phase + " without delaying another",
    async () => {
      const { run, enqueue, seed, credential, control, box } = await fixture();
      const id = await seed();
      const first = enqueue(id),
        second = enqueue(id, "other"),
        third = enqueue(id);
      control.denied = phase === "probe";
      control.denySend = phase === "send";
      expect(await run()).toMatchObject({
        state: "sign_in_ended",
        blocked: 2,
        sent: 0,
      });
      for (const ref of [first, third]) {
        const entry = box.get(ref);
        expect(entry).toMatchObject({
          state: "blocked",
          reason: "Sign-in ended, check before sending again",
        });
        expect(entry?.state === "blocked" && !!entry.maybeSent).toBe(
          ref === first && phase === "send",
        );
      }
      control.denied = control.denySend = false;
      expect(
        await run(
          { lookup: () => ({ ...credential, id: "other" }) },
          true,
          () => true,
          () => true,
        ),
      ).toMatchObject({ sent: 1 });
      expect(box.get(second)?.state).toBe("sent");
    },
    30000,
  );

test("a replacement during a refused probe leaves both sign-ins untouched", async () => {
  const { run, enqueue, seed, control, box, credential } = await fixture();
  const id = await seed();
  const refs = [enqueue(id), enqueue(id, "other")];
  control.denied = true;
  let reads = 0;
  expect(
    await run({
      lookup: () =>
        ++reads === 1 ? credential : { ...credential, id: "other" },
    }),
  ).toMatchObject({ state: "sign_in_ended", blocked: 0 });
  for (const ref of refs) expect(box.get(ref)?.state).toBe("waiting");
}, 30000);

test("offline probe leaves saved comments waiting", async () => {
  const { run, enqueue, seed, control, box } = await fixture();
  const ref = enqueue(await seed());
  control.offline = true;
  expect(await run()).toMatchObject({ state: "unavailable", blocked: 0 });
  expect(box.get(ref)?.state).toBe("waiting");
}, 30000);

test("alternating saved sign-ins deliver comments in queue order", async () => {
  const { run, enqueue, seed, credential } = await fixture();
  const id = await seed();
  const refs = [enqueue(id), enqueue(id, "other"), enqueue(id)];
  const delivered = [];
  for (const token of [credential.id, "other", credential.id]) {
    const report = await run(
      { lookup: () => ({ ...credential, id: token }) },
      true,
      () => true,
      () => true,
    );
    delivered.push(
      ...report.entries
        .filter((row) => row.state === "sent")
        .map((row) => row.ref),
    );
  }
  expect(delivered).toEqual(refs);
}, 30000);

for (const allowed of [0, 1])
  test(
    "switching off stops delivery after " + allowed + " comments",
    async () => {
      const { run, enqueue, box, seed, control } = await fixture();
      const id = await seed();
      const refs = [enqueue(id), enqueue(id)];
      const before = control.posts;
      await run(undefined, true, () => control.posts - before < allowed);
      expect(control.posts - before).toBe(allowed);
      expect(box.get(refs[allowed]!)?.state).toBe("waiting");
    },
    30000,
  );

test("a comment waits for a background delivery to release the lock", async () => {
  const { box, comment, seed } = await fixture();
  const id = await seed();
  const lock = await box.lock();
  const timer = setTimeout(() => lock.release(), 1500);
  try {
    await comment(id);
  } finally {
    clearTimeout(timer);
    lock.release();
  }
}, 30000);
