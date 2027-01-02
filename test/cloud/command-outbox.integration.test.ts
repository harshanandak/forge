import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  commandsPending,
  pendingMarker,
  restore,
  reserveWake,
} from "../../src/assembly/command-wake.ts";
import { present } from "../../src/assembly/comment-views.ts";
import {
  admitEdit,
  SavedEdit,
  unresolved,
} from "../../src/assembly/comment-admission.ts";
import { Database } from "bun:sqlite";
import {
  afterEach,
  beforeEach,
  expect,
  test,
  setDefaultTimeout,
  spyOn,
} from "bun:test";
import {
  mkdtempSync,
  existsSync,
  rmSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openCommandOutbox,
  type CommandOutbox,
} from "../../src/assembly/command-outbox.ts";

setDefaultTimeout(30000);
const dest = { origin: "https://home.example", project: "demo" };
const command = {
  ...dest,
  op: "issue.comment",
  input: { id: "demo-1", body: "private note" },
  requestId: "request",
  actor: { kind: "human", id: "owner" },
  session: { id: "session", device: "device" },
  tokenId: "credential-id",
  epoch: "epoch",
  savedAt: 1,
} as const;
const valid = () => true;
let root: string, path: string, box: CommandOutbox;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "forge-command-"));
  path = join(root, "command-outbox.sqlite");
  box = await openCommandOutbox(root);
});
afterEach(async () => {
  await box.close();
  rmSync(root, { recursive: true, force: true });
});

test("restart and removal of the entire reply cache preserve pinned commands and attempts", async () => {
  const cache = join(root, "cache", "cloud");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "reply.sqlite"), "cached");
  const ref = box.enqueue(command, valid);
  box.attempt(ref, 2, 10);
  await box.close();
  rmSync(cache, { recursive: true });
  box = await openCommandOutbox(root);
  expect(box.get(ref)).toEqual({
    ...command,
    ref,
    state: "attempting",
    firstSendAt: 2,
    replayDeadline: 10,
  });
  expect(() => box.attempt(ref, 5, 15)).toThrow();
  expect(box.get(ref)).toMatchObject({ firstSendAt: 2, replayDeadline: 10 });
});

test("independent writers retain both commands with distinct permanent references", async () => {
  const code = `import {openCommandOutbox} from "./src/assembly/command-outbox.ts";
const box=await openCommandOutbox(${JSON.stringify(root)});
try {console.log(box.enqueue({... ${JSON.stringify(command)},requestId:process.argv.at(-1)},()=>true))}finally{await box.close()}`;
  const writers = ["one", "two"].map((id) =>
    Bun.spawn(["bun", "-e", code, id], { stdout: "pipe" }),
  );
  const refs = await Promise.all(
    writers.map(async (p) => {
      expect(await p.exited).toBe(0);
      return (await new Response(p.stdout).text()).trim();
    }),
  );
  expect(refs.sort()).toEqual(["Q1", "Q2"]);
  expect(
    box
      .list(dest)
      .map((x) => x.requestId)
      .sort(),
  ).toEqual(["one", "two"]);
});

test("origin and project both scope list and count", () => {
  for (const change of [
    {},
    { project: "other", op: "issue.create" },
    { origin: "https://other.example", op: "memory.add" },
  ] as const)
    box.enqueue({ ...command, ...change }, valid);
  expect(box.count(dest)).toBe(1);
  expect(box.list(dest)).toEqual([{ ...command, ref: "Q1", state: "waiting" }]);
});

test("only an attempt can be confirmed, only confirmations acknowledged, and blocked entries require discard", () => {
  const ref = box.enqueue(command, valid);
  const refuse = () => {
    expect(() => box.sent(ref, "demo-2")).toThrow();
    expect(() => box.acknowledge(ref)).toThrow();
  };
  refuse();
  expect(() => box.attempt(ref, 10, 2)).toThrow();
  box.attempt(ref, 2, 10);
  expect(() => box.acknowledge(ref)).toThrow();
  box.block(ref, "expired");
  refuse();
  expect(() => box.block(ref, "again")).toThrow();
  expect(() => box.attempt(ref, 3, 11)).toThrow();
  expect(box.get(ref)).toMatchObject({ state: "blocked", reason: "expired" });
  box.discard(ref);
  expect(box.get(ref)).toBeUndefined();
  const next = box.enqueue(command, valid);
  expect(next).toBe("Q2");
  box.attempt(next, 2, 10);
  box.sent(next, "demo-2");
  expect(box.get(next)).toMatchObject({ state: "sent", permanentId: "demo-2" });
  expect(() => box.sent(next, "demo-3")).toThrow();
  expect(() => box.block(next, "error")).toThrow();
  expect(() => box.attempt(next, 3, 11)).toThrow();
  box.acknowledge(next);
  expect(box.count(dest)).toBe(0);
  const waiting = box.enqueue(command, valid);
  box.block(waiting, "identity changed");
  box.discard(waiting);
});

test("refusals never echo payloads or save secrets, unsupported operations or invalid inputs", () => {
  const body = "ghp_" + "a".repeat(30);
  expect(() => box.enqueue({ ...command, input: { body } }, valid)).toThrow(
    /secret/,
  );
  expect(() =>
    box.enqueue(
      { ...command, op: "issue.close" } as unknown as typeof command,
      valid,
    ),
  ).toThrow();
  expect(() => box.enqueue(command, () => false)).toThrow();
  expect(() =>
    box.enqueue(command, () => {
      throw new Error(command.input.body);
    }),
  ).toThrow(/^Invalid offline command$/);
  expect(box.count(dest)).toBe(0);
  expect(readFileSync(path).includes(body)).toBeFalse();
});

function saveComment(directory = root, body = "comment") {
  return admitEdit(
    directory,
    { epoch: command.epoch },
    dest,
    { id: command.tokenId, device: command.session.device },
    {
      schemaVersion: "forge.invocation/1",
      requestId: command.requestId,
      op: command.op,
      caller: "human",
      context: { actor: command.actor, session: command.session },
      input: { id: command.input.id, body },
    },
    1,
    new AbortController().signal,
    valid,
  );
}

test("comment admission fails closed on locked, unreadable or unsafe storage", async () => {
  const lock = await box.lock();
  try {
    await expect(saveComment()).rejects.toThrow("Nothing was saved or sent");
  } finally {
    lock.release();
  }
  const broken = join(root, "broken");
  mkdirSync(broken);
  writeFileSync(join(broken, "command-outbox.sqlite"), "unreadable", {
    mode: 0o600,
  });
  await expect(saveComment(broken)).rejects.toThrow(
    "Nothing was saved or sent",
  );
  await expect(saveComment(root, "ghp_" + "a".repeat(30))).rejects.toThrow(
    "Nothing was saved or sent",
  );
  expect(box.count(dest)).toBe(0);
});

test("offline admission retains the original actor and request on reopen", async () => {
  await expect(saveComment()).rejects.toThrow(
    "Saved on this device as Q1. Run `forge remote edits --send` when Home is reachable.",
  );
  expect(box.get("Q1")).toMatchObject({
    ...command,
    input: { id: command.input.id, body: "comment" },
    state: "waiting",
  });
});

test("the byte and entry limits never evict earlier commands", async () => {
  const first = box.enqueue(command, valid);
  expect(() =>
    box.enqueue(
      { ...command, input: { body: " ".repeat(8 * 1024 * 1024) } },
      valid,
    ),
  ).toThrow(/full/);
  const sql = new Database(path);
  try {
    const row = sql
      .query<
        { origin: string; project: string; payload: string; status: string },
        []
      >("SELECT origin,project,payload,status FROM commands WHERE id=1")
      .get();
    const payload = JSON.parse(String(row?.payload)) as {
      requestId: string;
    };
    sql.transaction(() => {
      const insert = sql.prepare(
        "INSERT INTO commands(origin,project,payload,status) VALUES(?,?,?,?)",
      );
      for (let id = 2; id <= 999; id++)
        insert.run(
          String(row?.origin),
          String(row?.project),
          JSON.stringify({ ...payload, requestId: String(id) }),
          String(row?.status),
        );
      insert.finalize();
    })();
  } finally {
    sql.close();
  }
  const last = box.enqueue({ ...command, requestId: "last" }, valid);
  expect(last).toBe("Q1000");
  expect(() => box.enqueue(command, valid)).toThrow(/full/);
  await expect(saveComment()).rejects.toThrow("Nothing was saved or sent");
  expect(box.count(dest)).toBe(1000);
  expect(box.get(first)).toMatchObject(command);
  expect(box.list(dest).map((entry) => String(entry.ref))).toEqual(
    Array.from({ length: 1000 }, (_, index) => `Q${index + 1}`),
  );
  box.discard(last);
  expect(box.count(dest)).toBe(999);
  expect(box.get(last)).toBeUndefined();
});

test("a failure after insertion rolls back the entry and its reference", () => {
  const sql = new Database(path);
  try {
    sql.exec(
      "CREATE TRIGGER fail AFTER INSERT ON commands BEGIN SELECT RAISE(ABORT,'private note'); END",
    );
    expect(() => box.enqueue(command, valid)).toThrow(
      /^Command outbox unavailable$/,
    );
    expect(box.count(dest)).toBe(0);
    sql.exec("DROP TRIGGER fail");
    expect(box.enqueue(command, valid)).toBe("Q1");
  } finally {
    sql.close();
  }
});

test("a newer schema is refused byte for byte", async () => {
  await box.close();
  const sql = new Database(path);
  sql.exec("PRAGMA user_version=2");
  sql.close();
  const before = readFileSync(path);
  await expect(openCommandOutbox(root)).rejects.toThrow();
  expect(readFileSync(path)).toEqual(before);
});

function repeatComment(
  seen?: ReturnType<CommandOutbox["get"]>,
  item: Pick<
    NonNullable<ReturnType<CommandOutbox["get"]>>,
    "op" | "input"
  > = command,
  reserve?: () => Promise<boolean>,
) {
  return admitEdit(
    root,
    {
      epoch: command.epoch,
      home: { epoch: command.epoch, now: 1, expiresAt: 100 },
    },
    dest,
    { id: command.tokenId, device: command.session.device },
    {
      schemaVersion: "forge.invocation/1",
      requestId: "repeat",
      op: item.op,
      caller: "human",
      context: { actor: command.actor, session: command.session },
      input: item.input,
    },
    1,
    new AbortController().signal,
    valid,
    seen,
    reserve,
  );
}

for (const cleared of [true, false]) {
  test(
    "repeat remembers a delivered comment, cleared " + cleared,
    async () => {
      const ref = box.enqueue(command, valid);
      const seen = box.get(ref);
      box.attempt(ref, 1, 100);
      if (cleared) box.discard(ref);
      else box.sent(ref, "delivered");
      await expect(repeatComment(seen)).rejects.toThrow(
        /Q1.*probably delivered.*forge issue comments/,
      );
      expect(box.count(dest)).toBe(cleared ? 0 : 1);
    },
    10000,
  );
}

test("cancel before sending keeps a saved comment", async () => {
  const ref = box.enqueue(command, valid);
  const edit = await repeatComment(box.get(ref));
  try {
    expect(() => edit.finish(false, new Error("cancelled"))).toThrow(
      /Q1.*still saved/,
    );
    expect(box.get(ref)?.state).toBe("blocked");
  } finally {
    await edit.close();
  }
}, 10000);

test("discard failure preserves the Home refusal", async () => {
  const edit = await repeatComment();
  const sql = new Database(path);
  try {
    sql.exec(
      "CREATE TRIGGER fail BEFORE DELETE ON commands BEGIN SELECT RAISE(ABORT,'failed'); END",
    );
    expect(() =>
      edit.finish(
        false,
        new ForgeFailure({
          code: "INPUT_CONFLICT",
          retry: "never",
          message: "Home refused",
        }),
      ),
    ).toThrow(/Home refused.*Q1/);
  } finally {
    sql.close();
    await edit.close();
  }
}, 10000);
test("only waiting and uncertain edits wake their own destination", async () => {
  expect(commandsPending(root, dest)).toBe(false);
  const first = box.enqueue(command, valid);
  const second = box.enqueue({ ...command, requestId: "other" }, valid);
  expect(commandsPending(root, { ...dest, project: "other" })).toBe(false);
  box.block(first, "restored");
  box.attempt(second, 1, 2);
  expect(commandsPending(root, dest)).toBe(true);
  box.sent(second, "comment-1");
  expect(commandsPending(root, dest)).toBe(false);
  await expect(saveComment()).rejects.toThrow("Saved on this device");
  expect(commandsPending(root, dest)).toBe(true);
  box.discard("Q3");
  expect(commandsPending(root, dest)).toBe(false);
}, 30000);

test("pending commands throttle helpers across calls per Home including consecutive saves", () => {
  const now = Date.now();
  expect(reserveWake(root, dest, now)).toBe(true);
  expect(reserveWake(root, { ...dest, project: "other" }, now + 100)).toBe(
    false,
  );
  expect(
    reserveWake(root, { ...dest, origin: "https://other.example" }, now + 100),
  ).toBe(true);
  expect(reserveWake(root, dest, now + 200)).toBe(false);
  expect(reserveWake(root, dest, now + 250)).toBe(false);
  expect(reserveWake(root, dest, now + 9900)).toBe(false);
  expect(reserveWake(root, dest, now + 10300)).toBe(true);
});

test("marker recovery skips absent stores and rescans only after a change", async () => {
  const absent = join(root, "absent");
  await restore(absent);
  expect(existsSync(absent)).toBe(false);
  await restore(root);
  expect(commandsPending(root, dest)).toBe(false);
  const other = { ...command, project: "other", requestId: "second" };
  box.enqueue(command, valid);
  box.attempt(box.enqueue(other, valid), 1, 2);
  pendingMarker(root, { ...dest, project: "leftover" }).mark();
  for (const key of [dest, other]) pendingMarker(root, key).clear();
  await restore(root);
  for (const key of [dest, other])
    expect(commandsPending(root, key)).toBe(true);
  const store = await import("../../src/adapters/store-sqlite/index.ts");
  const open = spyOn(store, "openDeviceRecordStore");
  try {
    await restore(root);
    expect(open).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
  pendingMarker(root, dest).clear();
  await restore(root);
  expect(commandsPending(root, dest)).toBe(true);
}, 30000);
test("announcing a blocked comment does not imply delivery", async () => {
  const ref = box.enqueue(command, valid);
  box.block(ref, "expired");
  const seen = box.get(ref);
  box.notify(ref, "blocked");
  await expect(repeatComment(seen)).rejects.toThrow(/still saved/);
}, 10000);

test("a comment saved under an earlier project prefix appears on the current id", async () => {
  box.enqueue({ ...command, input: { id: "old-1", body: "kept" } }, valid);
  const home = { ...dest, tokenId: "credential-id", device: "device" };
  const view = (op: string, input: object, result: object) =>
    present(root, home, op, input, {
      ok: true,
      op,
      status: "OK",
      warnings: [],
      result,
    });
  const listed = await view(
    "issue.list",
    {},
    { items: [{ id: "new-1" }, { id: "new-11" }] },
  );
  const waits = "1 comment waits on this device";
  expect(listed.local).toEqual([{ id: "new-1", message: waits }]);
  const comments = await view("issue.comments", { id: "new-1" }, { items: [] });
  expect(comments.local).toEqual([
    { id: "new-1", message: "not sent yet (Q1)", body: "kept" },
  ]);
}, 10000);

for (const [op, input, check] of [
  ["issue.create", { title: "saved" }, "forge issue list"],
] as const) {
  test(
    op +
      " accepts an absent outbox and refuses a delivered repeat before reservation",
    async () => {
      const empty = join(root, "empty");
      mkdirSync(join(empty, ".git"), { recursive: true });
      const lookup = (dir: string) =>
        unresolved(dir, dest, {
          schemaVersion: "forge.invocation/1",
          requestId: "repeat",
          op,
          caller: "human",
          context: { actor: command.actor, session: command.session },
          input,
        });
      expect(await lookup(empty)).toBeUndefined();
      const item = { ...command, op, input };
      const ref = box.enqueue(item, valid);
      box.attempt(ref, 1, 100);
      box.sent(ref, "delivered");
      await expect(lookup(root)).rejects.toThrow(/Q1.*already delivered/);
      let reserved = false;
      await expect(
        repeatComment(undefined, item, () =>
          Promise.resolve((reserved = true)),
        ),
      ).rejects.toThrow(/Q1.*already delivered/);
      expect(reserved).toBe(false);
      expect(box.count(dest)).toBe(1);
    },
    10000,
  );
  test(
    op + " refuses a changed entry before reserving online",
    async () => {
      const item = { ...command, op, input };
      const ref = box.enqueue(item, valid);
      const seen = box.get(ref);
      box.attempt(ref, 1, 100);
      let reserved = false;
      await expect(
        repeatComment(seen, item, () => Promise.resolve((reserved = true))),
      ).rejects.toThrow(check);
      expect(reserved).toBe(false);
    },
    10000,
  );
  test(
    op + " retains a refused repeat and skips online reservation",
    async () => {
      const item = { ...command, op, input };
      const ref = box.enqueue(item, valid);
      const edit = await repeatComment(undefined, item, () =>
        Promise.resolve(true),
      );
      try {
        expect(edit.requestId).toBe(command.requestId);
        expect(() => edit.finish(false)).toThrow("still saved");
        expect(box.get(ref)?.state).toBe("blocked");
      } finally {
        await edit.close();
      }
    },
    10000,
  );
}

test("a fresh creation keeps its operation and request id after a lost reply", async () => {
  const item = { op: "issue.create", input: { title: "pending" } } as const;
  const edit = await repeatComment(undefined, item);
  try {
    expect(() => edit.finish(true)).toThrow("Saved on this device");
  } finally {
    await edit.close();
  }
  expect(box.get("Q1")).toMatchObject({
    ...item,
    requestId: edit.requestId,
    state: "attempting",
  });
}, 10000);

for (const createFirst of [true, false]) {
  test(
    "a connected edit waits behind an earlier offline edit, creation first=" +
      createFirst,
    async () => {
      const creation = {
        op: "issue.create",
        input: { title: "waiting" },
      } as const;
      box.enqueue({ ...command, ...(createFirst ? creation : {}) }, valid);
      const later = createFirst ? command : creation;
      await expect(repeatComment(undefined, later)).rejects.toThrow(
        "Saved on this device as Q2",
      );
      expect(box.get("Q2")).toMatchObject({ op: later.op, state: "waiting" });
      await expect(repeatComment(box.get("Q2"), later)).rejects.toThrow(
        "Saved on this device as Q2",
      );
      expect(box.count(dest)).toBe(2);
    },
    10000,
  );
}

for (const [label, earlier] of [
  ["another sign-in", { tokenId: "other" }],
  ["another device", { session: { id: "session", device: "other" } }],
  [
    "another operation",
    {
      op: "memory.add",
      input: { kind: "note", text: "note", tags: [], links: [] },
    },
  ],
] as const)
  for (const state of ["waiting", "attempting"])
    test(
      "a connected edit stays behind a " + state + " edit of " + label,
      async () => {
        const ref = box.enqueue({ ...command, ...earlier }, valid);
        if (state === "attempting") box.attempt(ref, 1, 100);
        await expect(
          repeatComment(undefined, {
            op: "issue.comment",
            input: { id: "demo-2", body: "later" },
          }),
        ).rejects.toThrow("Saved on this device as Q2");
        expect(box.get("Q2")?.state).toBe("waiting");
      },
      10000,
    );

test("an uncertain creation and edits behind it never promise automatic delivery", async () => {
  const automatic = async (run: () => unknown) => {
    try {
      await run();
    } catch (error) {
      if (error instanceof SavedEdit) return error.automatic().message;
      throw error;
    }
    throw new Error("edit was not saved");
  };
  const edit = await repeatComment(undefined, {
    op: "issue.create",
    input: { title: "lost" },
  });
  try {
    expect(await automatic(() => edit.finish(true))).toBe(
      "Saved on this device as Q1. It may have arrived. Run `forge remote edits --send` when Home is reachable.",
    );
  } finally {
    await edit.close();
  }
  expect(await automatic(() => repeatComment())).toBe(
    "Saved on this device as Q2. Run `forge remote edits --send` when Home is reachable.",
  );
  box.discard("Q1");
  box.enqueue({ ...command, input: { id: "demo-3", body: "last" } }, valid);
  expect(
    await automatic(() =>
      repeatComment(undefined, {
        op: "issue.comment",
        input: { id: "demo-3", body: "last" },
      }),
    ),
  ).toContain("Forge will send it");
}, 10000);
