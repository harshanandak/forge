import { setDefaultTimeout } from "bun:test";
import {
  answer,
  banner,
  base,
  hookTests,
  info,
  registered,
  session,
} from "./hook-client-fixture.ts";
setDefaultTimeout(30_000);
const test = hookTests("session-start");
const started = { ...base, source: session.source };
const badInput = info("INVALID_INPUT");
const badResponse = info("INVALID_RESPONSE");

for (const [source, mode] of [
  ["startup", "normal"],
  ["resume", "reply_only"],
  ["clear", "normal"],
  ["compact", "reply_only"],
] as const)
  test("H23 SessionStart registers once for " + source, async (f) => {
    f.respond = () =>
      answer("session", { ...registered, mode, itemIds: ["untrusted marker"] });
    await f.check({ ...session, source }, banner(mode));
    f.ledger([{ ...base, source }]);
  });

test("H23 SessionStart refuses invalid input without dispatch", async (f) => {
  const invalid = ["not JSON", "null", "[]", "1", {}];
  const sessions = [undefined, 1, "", "a".repeat(257)];
  const sources = [undefined, "fork", "unknown"];
  for (const input of invalid) await f.check(input, badInput);
  for (const session_id of sessions)
    await f.check({ ...session, session_id }, badInput);
  for (const source of sources) await f.check({ ...session, source }, badInput);
  await f.check(session, badInput, { FORGE_HUB_MCP_SERVER: "bad/name" });
  f.ledger([]);
});

test("H23 SessionStart forwards only valid thread environment", async (f) => {
  f.respond = () => answer("session");
  for (const [threadId, fields] of [
    ["t3-fixture", { threadId: "t3-fixture" }],
    [undefined, {}],
    ["", {}],
    ["a".repeat(257), {}],
  ] as const) {
    await f.check(session, banner(), {
      T3CODE_THREAD_ID: threadId,
      T3_THREAD_ID: "legacy",
    });
    f.ledger([{ ...started, ...fields }]);
  }
});

test("H23 SessionStart validates response identity and fields", async (f) => {
  f.respond = () => answer("session");
  await f.check(session, banner());
  const counts = [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "2"];
  const values = [
    null,
    [],
    { ...registered, sessionId: "wrong" },
    { ...registered, mode: "unsafe" },
    ...counts.flatMap((count) => [
      { ...registered, unread: count },
      { ...registered, unreadFromOthers: count },
    ]),
  ];
  for (const value of values) {
    f.respond = () => answer("session", value);
    await f.check(session, badResponse);
  }
  for (const op of [undefined, "hub.hook-mode"]) {
    const wire = { op, ok: true, status: "OK", result: registered };
    f.respond = () => Response.json(wire);
    await f.check(session, badResponse);
  }
  f.ledger(Array<unknown>(values.length + 3).fill(started));
});

test("H23 SessionStart child reports timeout and outage", async (f) => {
  await f.held(session, info("HUB_TIMEOUT"));
  f.ledger([started]);
  await f.close();
  await f.check(session, info("HUB_UNREACHABLE"));
});
