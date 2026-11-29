import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type HelloOutput, type InboxOutput } from "../../src/contract/mcp.ts";
import { baseFixture } from "../core/base-fixture.ts";
import { slackB } from "../core/fakes.ts";
import { onFixtureCleanup, p1, seedItem } from "../core/fixture.ts";
import { click, prompt } from "../core/hold-fixture.ts";
import { create } from "./admin-fixtures.ts";
import {
  cli,
  guard,
  hook,
  hookEnv,
  idNeeded,
  info,
  loopback,
  replyOnly,
  session,
  silence,
  unconfirmed,
} from "./hook-client-fixture.ts";
import * as wire from "./mcp-wire.ts";

setDefaultTimeout(30_000);

function registered(result: Awaited<ReturnType<typeof hook>>) {
  const pattern = /^Forge hub session (ses_[A-Za-z0-9_-]+) \(/;
  expect(result.stdout).toMatch(pattern);
  expect({ ...result, stdout: "" }).toEqual(silence);
  return pattern.exec(result.stdout)?.[1] ?? "";
}

async function hooked() {
  const f = await baseFixture();
  const { remote, call } = wire.fixtureRemote(f);
  const server = loopback((req) => remote.handle(req));
  onFixtureCleanup(server.close);
  const keyFile = join(f.config.dataDir, "key");
  const settings = join(f.config.dataDir, "settings.json");
  await writeFile(settings, JSON.stringify(f.config));
  const hubCli = cli(settings);
  const created = await hubCli(create("host", keyFile));
  expect(created.status).toBe(0);
  const hostId = created.stdout.split(" ")[0] ?? "";
  const env = hookEnv(server.url, keyFile);
  const run = (name: Parameters<typeof hook>[0], input: object) =>
    hook(name, input, env);
  async function start(name = session.session_id) {
    const sessionId = registered(
      await run("session-start", { ...session, session_id: name }),
    );
    const hello = { host: "claude", sessionId, projectId: p1 };
    const opened = wire.result<HelloOutput>(await call("hello", hello));
    expect(opened.sessionId).toBe(sessionId);
    return sessionId;
  }
  const inbox = async (sessionId: string) =>
    wire.result<InboxOutput>(await call("inbox", { sessionId }));
  return { ...f, run, start, inbox, call, hubCli, hostId };
}

test("H23 E1 approved foreign content gates writes and permits reply", async () => {
  const f = await hooked();
  const sessionId = await f.start();
  const text = "Foreign context";
  await f.emit("foreign", { slackUserId: slackB, text });
  expect((await f.inbox(sessionId)).items).toEqual([]);
  await click(f, prompt(f));
  const inbox = await f.inbox(sessionId);
  const foreign = { trust: "not_your_owner", text };
  expect(inbox).toMatchObject({ mode: "reply_only", items: [foreign] });
  expect(await f.run("pre-tool", guard(f.root))).toEqual(replyOnly);
  const conversationId = inbox.items[0]?.conversationId;
  expect(conversationId).toBeDefined();
  const reply = { sessionId, conversationId, text: "Done." };
  expect((await f.call("reply", reply)).ok).toBe(true);
  const target = { sessionId, projectId: p1, requestAskId: "ask_missing" };
  const report = { ...target, state: "working", text: "Working" };
  expect(await f.call("report", report)).toMatchObject({
    error: { code: "REPLY_ONLY" },
  });
  expect(f.rows("permits")).toEqual([]);
});

test("H23 E2 foreign hook session changes neither delivery", async () => {
  const f = await hooked();
  const sessionId = await f.start();
  const foreign = await f.start("foreign-host");
  const items = { itm_own: sessionId, itm_other: foreign };
  for (const [item, target] of Object.entries(items)) {
    seedItem(f.db, item, { target });
    expect((await f.inbox(target)).items).toMatchObject([{ itemId: item }]);
  }
  const snapshot = () =>
    ["sessions", "inbox_items", "ask_answers"].map((table) => f.rows(table));
  const before = snapshot();
  const args = { sessionId: foreign, ackItemIds: ["itm_other"] };
  const event = guard(f.root, "mcp__forge-hub__inbox", args);
  expect(await f.run("pre-tool", event)).toEqual(idNeeded(sessionId));
  expect(snapshot()).toEqual(before);
  expect((await f.inbox(sessionId)).items).toMatchObject([
    { itemId: "itm_own", redelivered: true },
  ]);
});

test("H23 E6 revoked host key denies client registration and execution", async () => {
  const f = await hooked();
  const register = () => f.run("session-start", session);
  registered(await register());
  const revoked = { ...silence, stdout: "revoked\n" };
  expect(await f.hubCli(["host", "revoke", f.hostId])).toEqual(revoked);
  const before = f.rows("sessions");
  expect(await register()).toEqual(info("UNAUTHENTICATED"));
  const result = await f.run("pre-tool", guard(f.root));
  expect(result).toEqual(unconfirmed("UNAUTHENTICATED"));
  expect(f.rows("sessions")).toEqual(before);
});
