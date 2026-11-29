import { expect, mock, setDefaultTimeout, spyOn, test } from "bun:test";
import { createHubCore } from "../../src/core/index.ts";
import { createRemoteHandler, hashSecret } from "../../src/remote/index.ts";
import * as wire from "../remote/mcp-wire.ts";
import { baseFixture, thread } from "./base-fixture.ts";
import { a, b, onFixtureCleanup, p1, value } from "./fixture.ts";
import { choices, question } from "./fakes.ts";

setDefaultTimeout(30_000);
const error = {
  code: "UNAUTHENTICATED",
  message: "Authentication required.",
  retry: "never",
} as const;
const rejected = { ok: false, error } as const;
const names = ["ask", "reply", "report", "send"] as const;
const label = "H1 revoked write admission changes nothing in %s";
const tables =
  "sessions asks ask_deliveries conversations inbox_items message_holds summaries summary_lines permits".split(
    " ",
  );

async function setup() {
  const f = await baseFixture(),
    core = createHubCore(f.deps);
  onFixtureCleanup(() => core.close());
  const token = core.createToken(a.personId, "fixture", hashSecret(wire.token));
  if (!token) throw new Error("Expected a fixture token");
  const caller = { person: a, tokenId: token.tokenId };
  const foreign = f.caller(b).tokenId;
  const setRevoked = f.db.prepare(
    "UPDATE tokens SET revoked_at = ? WHERE token_id = ?",
  );
  const revoke = () => setRevoked.run(1, caller.tokenId);
  const project = { sessionId: f.bind().sessionId, projectId: p1 };
  const text = "Review the fixture.";
  const inputs = {
    ask: {
      ...project,
      kind: "choice",
      requestedAction: "choice",
      question,
      choices,
      to: [a.personId, b.personId],
    },
    reply: { ...project, text },
    report: { ...project, text, requestAskId: "ask_fixture", state: "working" },
    send: { ...project, text, toPersonId: b.personId },
  } as const;
  const submit = {
    ask: (who = caller) => core.ask(who, inputs.ask),
    reply: (who = caller) => core.reply(who, inputs.reply),
    report: (who = caller) => core.report(who, inputs.report),
    send: (who = caller) => core.send(who, inputs.send),
  };
  const snapshot = () => [
    ...tables.map((table) => f.rows(table)),
    f.chat.writes.slice(),
  ];
  async function revokeAt(transaction: number, run: () => Promise<unknown>) {
    const tx = f.db.transaction.bind(f.db);
    let calls = 0;
    f.db.transaction = (work) =>
      tx(() => {
        if (++calls === transaction) revoke();
        return work();
      });
    try {
      expect(await run()).toEqual(rejected);
      expect(calls).toBe(transaction);
    } finally {
      f.db.transaction = tx;
    }
  }
  const restore = () => setRevoked.run(null, caller.tokenId);
  return {
    ...f,
    composedCore: core,
    caller,
    foreign,
    revoke,
    restore,
    revokeAt,
    inputs,
    submit,
    snapshot,
  };
}

test.each(names)(label, async (name) => {
  const f = await setup(),
    run = f.submit[name],
    before = f.snapshot();
  for (const tokenId of ["", "tok_unknown", f.foreign])
    expect(await run({ ...f.caller, tokenId })).toEqual(rejected);
  const person = spyOn(f.deps.people, "byPersonId").mockReturnValue(undefined);
  try {
    expect(await run()).toEqual(rejected);
  } finally {
    person.mockRestore();
  }
  f.advance(1);
  await f.revokeAt(1, run);
  expect(f.snapshot()).toEqual(before);
  f.restore();
  const live = await run();
  if (name === "report")
    expect(live).toMatchObject({
      ok: false,
      error: { code: "PERMIT_REQUIRED" },
    });
  else expect(live.ok).toBe(true);
});

test.each(names)(label + " after authentication", async (name) => {
  const f = await setup(),
    authenticate = f.composedCore.findToken.bind(f.composedCore);
  const core = {
    ...f.composedCore,
    findToken: mock(authenticate).mockImplementationOnce((hash) => {
      const token = authenticate(hash);
      f.revoke();
      return token;
    }),
  };
  const remote = createRemoteHandler({ ...f, core });
  onFixtureCleanup(() => remote.close());
  const called = spyOn(core, name),
    before = f.snapshot();
  const request = wire.rpc("tools/call", { name, arguments: f.inputs[name] });
  expect(await wire.json(await remote.handle(request), 401)).toEqual(
    wire.denied(wire.fail("UNAUTHENTICATED")),
  );
  expect(core.findToken.mock.calls).toHaveLength(2);
  expect(called.mock.calls).toEqual([]);
  expect(f.snapshot()).toEqual(before);
});

test.each(["reply", "send"] as const)(
  label + " after the thread gate",
  async (name) => {
    const f = await setup(),
      { sessionId } = f.inputs.reply;
    await f.emit("root");
    const conversationId = f.read(sessionId).items[0]?.conversationId;
    if (!conversationId) throw new Error("Expected a delivered conversation");
    const held = Promise.withResolvers<void>();
    f.context.threadGates.set(thread, held.promise);
    const reply = { sessionId, conversationId, text: f.inputs.reply.text };
    const pending =
      name === "reply"
        ? f.core.reply(f.caller, reply)
        : f.core.send(f.caller, { ...f.inputs.send, conversationId });
    try {
      const queued = f.context.threadGates.get(thread);
      expect(queued).toBeInstanceOf(Promise);
      expect(queued).not.toBe(held.promise);
      const before = f.snapshot();
      f.revoke();
      held.resolve();
      expect(await pending).toEqual(rejected);
      expect(f.snapshot()).toEqual(before);
    } finally {
      held.resolve();
    }
  },
);

test(label.replace("%s", "send at the later commit"), async () => {
  const f = await setup();
  await f.revokeAt(2, f.submit.send);
  expect(f.rows("inbox_items")).toEqual([]);
});

test(label.replace("%s", "ask after settling the first card"), async () => {
  const f = await setup(),
    post = f.chat.postAskDm.bind(f.chat);
  const started = Promise.withResolvers<void>(),
    held = Promise.withResolvers<void>();
  f.chat.postAskDm = async (...input) => {
    started.resolve();
    await held.promise;
    return post(...input);
  };
  const pending = f.submit.ask();
  try {
    await started.promise;
    f.revoke();
    held.resolve();
    const result = value(await pending);
    const ids = (people: typeof result.deliveredTo) =>
      people.map(({ personId }) => personId);
    expect([ids(result.deliveredTo), ids(result.pendingTo)]).toEqual([
      [a.personId],
      [b.personId],
    ]);
    expect(f.writes("postAskDm")).toHaveLength(1);
    expect(
      f.col("ask_deliveries ORDER BY person_id", "delivery_state"),
    ).toEqual(["delivered", "pending"]);
  } finally {
    held.resolve();
  }
});
