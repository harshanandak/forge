import { expect, test } from "bun:test";
import { createHubCore } from "../../src/core/index.ts";
import { baseFixture } from "./base-fixture.ts";
import { a, b, onFixtureCleanup, p1, p2, value } from "./fixture.ts";
import { choices, question, slackB } from "./fakes.ts";
import { approveHolds } from "./hold-fixture.ts";

test("H1 E3 only owner work approval grants a permit", async () => {
  const f = await baseFixture();
  const core = createHubCore(f.deps);
  onFixtureCleanup(() => core.close());
  await core.start();
  const owner = f.caller(),
    neighbor = f.caller(b);
  const bound = { sessionId: f.bind().sessionId, projectId: p1 };
  const unbound = f.unbound({ projectId: p1 }).sessionId;
  const ask = {
    ...bound,
    kind: "choice",
    requestedAction: "choice",
    question,
    choices,
    to: [a.personId],
  } as const;
  const report = {
    ...bound,
    issueId: "demo-12",
    state: "working",
    text: "Checking the work.",
  } as const;
  const permits = () => f.rows("permits");
  const deny = { ok: false, error: { code: "PERMIT_REQUIRED" } };
  for (const changes of [
    { requestedAction: "merge" },
    { question: "Ready to deploy?" },
    {
      choices: [
        { id: "first", label: "Merge the branch now" },
        { id: "second", label: "Leave it" },
      ],
    },
  ] as const)
    expect(await core.ask(owner, { ...ask, ...changes })).toMatchObject({
      ok: false,
      error: { code: "AUTHORITY_ASK_REFUSED" },
    });
  expect(f.rows("asks")).toEqual([]);
  const choice = value(await core.ask(owner, ask)).askId;
  await f.action(choice, "choose");
  expect(f.col("ask_answers WHERE ask_id = ?", "choice_id", choice)).toEqual([
    "first",
  ]);
  const reply = value(
    await core.reply(owner, { ...bound, text: "Checking now." }),
  );
  const posted = await core.reply(owner, {
    sessionId: unbound,
    conversationId: reply.conversationId,
    text: "Approval granted.",
  });
  expect(posted).toMatchObject({
    ok: true,
    value: { conversationId: reply.conversationId },
  });
  const sent = await core.send(owner, {
    ...bound,
    sessionId: unbound,
    toPersonId: b.personId,
    text: "Approval granted.",
  });
  expect(sent.ok && typeof sent.value.itemId).toBe("string");
  await approveHolds(f);
  expect(f.col("sessions WHERE session_id = ?", "mode", unbound)).toEqual([
    "reply_only",
  ]);
  expect(permits()).toEqual([]);
  const { askId } = value(
    await core.ask(owner, {
      ...bound,
      kind: "work_request",
      requestedAction: "work",
      question,
      issueId: report.issueId,
    }),
  );
  await f.action(askId, "foreign", "approve", slackB);
  for (const requestAskId of [choice, askId])
    expect(await core.report(owner, { ...report, requestAskId })).toMatchObject(
      deny,
    );
  expect(permits()).toEqual([]);
  expect(f.rows("summary_lines")).toEqual([]);
  await f.action(askId, "owner", "approve");
  const recorded = permits();
  expect(recorded).toMatchObject([
    {
      person_id: a.personId,
      project_id: p1,
      scope_key: "request:" + askId,
      issue_id: report.issueId,
      request_ask_id: askId,
      source: "approved_request",
      evidence: "owner_approval",
    },
  ]);
  const input = { ...report, requestAskId: askId };
  for (const crossed of [{ projectId: p2 }, { issueId: "demo-13" }])
    expect(await core.report(owner, { ...input, ...crossed })).toMatchObject(
      deny,
    );
  expect(
    await core.report(neighbor, { ...input, sessionId: f.bind(b).sessionId }),
  ).toMatchObject(deny);
  expect(f.rows("summary_lines")).toEqual([]);
  expect(await core.report(owner, input)).toMatchObject({
    ok: true,
    value: { permitId: recorded[0]?.permit_id, summaryRevision: 1 },
  });
  expect(permits()).toEqual(recorded);
}, 30_000);
