import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  hasSecretPattern,
  redactSecretText,
} from "../../src/contract/errors.ts";
import { HOOK_PATHS } from "../../src/contract/hooks.ts";
import {
  TOKEN_PATTERN,
  HOST_KEY_PATTERN,
  HOST_KEY_PREFIX,
} from "../../src/contract/ids.ts";
import * as mcp from "../../src/contract/mcp.ts";
import type { HubDb } from "../../src/contract/runtime.ts";
import { configFixture } from "../core/config-fixture.ts";
import { a, b, fixture, p1 } from "../core/fixture.ts";
import { cli } from "./hook-client-fixture.ts";
import { create } from "./admin-fixtures.ts";
import * as wire from "./mcp-wire.ts";

setDefaultTimeout(30_000);
const timeout = 30_000;
const host = "127.0.0.1";
const basePath = "/hub";
const bin = fileURLToPath(new URL("../../bin/forge-hub.mjs", import.meta.url));
const observer = new URL("./serve-observer.fixture.mjs", import.meta.url).href;
type Route = keyof typeof HOOK_PATHS;

type Check = (hub: {
  endpoint: string;
  settings: string;
  key: string;
  ledger: string;
  signal: AbortSignal;
  db: HubDb;
  parked: () => Promise<unknown[]>;
}) => Promise<void>;
async function running(kind: "host" | "token" | "chat", check: Check) {
  const hooks = kind === "host";
  const chat = kind === "chat";
  const { config, db } = await fixture({
    basePath,
    allowedHosts: [host],
    slack: chat ? configFixture().slack : { mode: "off", buttons: false },
    hooks: { enabled: hooks },
    mcp: { enabled: !hooks },
    people: hooks ? [a] : configFixture().people.slice(0, 2),
    projects: hooks ? [] : configFixture().projects.slice(0, 1),
    doorbells: [],
  });
  const settings = join(config.dataDir, "settings.json");
  const credential = join(config.dataDir, "host-key");
  const ledger = join(config.dataDir, "hook-calls");
  await writeFile(settings, JSON.stringify(config));
  await writeFile(ledger, "");
  const args = [
    ...create(hooks ? "host" : "token", credential),
    "--config",
    settings,
  ];
  const options = { timeout, windowsHide: true };
  const created = spawnSync("node", [bin, ...args], {
    ...options,
    encoding: "utf8",
  });
  if (created.error) throw created.error;
  expect(hasSecretPattern(created.stdout + created.stderr)).toBe(false);
  expect(created.status).toBe(0);
  const text = (await readFile(credential, "utf8")).trimEnd();
  const key = hooks ? text : text.replace(/^FORGE_HUB_TOKEN=/, "");
  expect((hooks ? HOST_KEY_PATTERN : TOKEN_PATTERN).test(key)).toBe(true);

  const signal = AbortSignal.timeout(timeout);
  const serve = ["--import", observer, bin, "serve", "--config", settings];
  const env = { ...process.env, FORGE_HUB_TEST_LEDGER: ledger };
  const service = spawn("node", serve, { ...options, env });
  const lines = createInterface({ input: service.stdout });
  const closed = once(service, "close");
  let stderr = "";
  service.stderr.setEncoding("utf8").on("data", (part: string) => {
    stderr += part;
  });
  try {
    const ready: Promise<unknown[]> = once(lines, "line", { signal });
    const [port] = await Promise.race([
      ready,
      closed.then(() => {
        throw new Error(
          "Hub exited before listen\n" + redactSecretText(stderr),
        );
      }),
    ]);
    expect(typeof port === "string" && /^\d+$/.test(port)).toBe(true);
    const endpoint = "http://" + host + ":" + String(port) + basePath;
    const health = await fetch(endpoint + "/healthz", {
      signal,
      headers: { host },
    });
    expect(health.status).toBe(200);

    const parked = () => once(lines, "line", { signal });
    await check({ endpoint, key, ledger, signal, db, parked, settings });
  } finally {
    lines.close();
    service.stdin.end();
    await wire.promptly(closed).catch(async (error: unknown) => {
      service.kill();
      await closed;
      throw error;
    });
  }
  expect(service.exitCode).toBe(0);
  if (hooks) expect(stderr.length).toBe(0);
  else expect(hasSecretPattern(stderr)).toBe(false);
}

test("provisioned key reaches all three hooks through Node serve", async () =>
  running("host", async ({ endpoint, key, ledger, signal, db }) => {
    const mode = { host: "claude", hostSessionId: "fixture-session" };
    const inputs = {
      session: { ...mode, source: "startup" },
      mode,
      stop: { ...mode, text: "All done." },
    };
    async function send(route: Route, status = 200, auth = key, data?: string) {
      const body = data ?? JSON.stringify(inputs[route]);
      const res = await fetch(endpoint + HOOK_PATHS[route], {
        method: "POST",
        headers: {
          host,
          authorization: "Bearer " + auth,
          "content-type": "application/json",
        },
        body,
        signal,
      });
      expect(res.status).toBe(status);
      const text = await res.text();
      expect(hasSecretPattern(text)).toBe(false);
      const reply = JSON.parse(text) as { result: Record<string, unknown> };
      const op = "hub.hook-" + route;
      expect(reply).toMatchObject({ op, ok: status === 200 });
      return reply;
    }
    const count = () =>
      db.prepare("SELECT COUNT(*) AS count FROM sessions").get()?.count;
    const wrong = HOST_KEY_PREFIX + "z".repeat(43);
    for (const route of ["session", "mode", "stop"] as const) {
      const invalid = JSON.stringify({ ...inputs[route], unexpected: true });
      for (const [status, code, auth, body] of [
        [401, "UNAUTHENTICATED", wrong],
        [400, "INPUT_INVALID", key, "{"],
        [400, "INPUT_INVALID", key, invalid],
      ] as const) {
        expect(await send(route, status, auth, body)).toMatchObject({
          error: { code },
        });
      }
    }
    expect(count()).toBe(0);
    expect(await readFile(ledger, "utf8")).toBe("");
    const { sessionId, mode: registeredMode } = (await send("session")).result;
    expect(typeof sessionId === "string" && /^ses_/.test(sessionId)).toBe(true);
    expect(registeredMode).toBe("normal");
    expect(count()).toBe(1);
    const registered = { sessionId, mode: "normal" };
    expect((await send("mode")).result).toMatchObject(registered);
    expect((await send("stop")).result).toEqual({ result: "skipped" });
    const expected = "hookSession\nhookMode\nhookStop\n";
    expect(await readFile(ledger, "utf8")).toBe(expected);
  }));
const nodeModes = [
  "2025-11-25 and 2026-07-28 (chat off)",
  "2025-11-25 and 2026-07-28 (chat on)",
];
async function smoke(chat: boolean) {
  const check: Check = async ({
    endpoint,
    key,
    ledger,
    signal,
    db,
    parked,
  }) => {
    const hello = { host: "other" };
    const annotations = { readOnlyHint: false, destructiveHint: false };
    const names = [
      "hello",
      "inbox",
      "ask",
      "wait",
      "reply",
      "report",
      "send",
    ] as const;
    const enabled = chat
      ? names
      : (["hello", "inbox", "wait", "send"] as const);
    const listing = enabled.map((name) => ({
      name,
      inputSchema: mcp.TOOL_INPUT_SCHEMAS[name],
      annotations,
    }));
    const sessionId: unknown = expect.stringMatching(/^ses_[A-Za-z0-9_-]+$/);
    const session = { sessionId, bound: false, mode: "reply_only" };
    const projects = [
      {
        projectId: p1,
        name: "Fixture One",
        purpose: "Shared project context",
      },
    ];
    const empty = { unread: 0, unreadFromOthers: 0, projects };
    const person = { personId: a.personId, name: a.displayName };
    const rules = chat ? mcp.HUB_RULES : mcp.HUB_RULES_NO_SLACK;
    const result = { ...session, ...empty, person, rules };
    const unread = { items: [], answers: [], mode: session.mode };
    const refused = wire.denied(wire.fail("UNAUTHENTICATED"));
    let calls = "";
    let firstSession: string | undefined;
    for (const era of wire.eras) {
      const send = (method: string, params = {}, bearer = key) => {
        const req = wire.rpc(
          method,
          params,
          era,
          bearer,
          endpoint + "/mcp",
          signal,
        );
        req.headers.set("host", host);
        return fetch(req);
      };
      await wire.negotiate(send, era);
      const listed = await send("tools/list");
      const list = await wire.json<{ result: { tools: unknown[] } }>(listed);
      expect(list.result.tools).toEqual(listing);
      const invoke = (name: string, args: object, bearer = key) =>
        send("tools/call", { name, arguments: args }, bearer);
      const legacy = era === wire.eras[0];
      const args = { sessionId: "ses_fixture" };
      const res = await invoke(legacy ? "inbox" : "wait", args, wire.token);
      expect(await wire.json(res, 401)).toEqual(refused);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
      for (const name of names) {
        const pointer = name === "hello" ? "/host" : "/sessionId";
        const error = wire.fail("INPUT_INVALID", "INPUT_INVALID", pointer);
        const invalid = await wire.tool(await invoke(name, {}));
        expect<unknown>(invalid).toEqual(wire.denied(error, `hub.${name}`));
      }
      expect(await readFile(ledger, "utf8")).toBe(calls);
      const opened = await wire.tool(await invoke("hello", hello));
      expect<unknown>(opened).toEqual(wire.ok("hub.hello", result));
      if (!opened.ok) throw new Error("Expected a session");
      const { sessionId: actual } = opened.result as mcp.HelloOutput;
      firstSession ??= actual;
      for (const name of ["inbox", "wait"] as const) {
        const wait = name === "wait";
        const args = { sessionId: actual, ...(wait && { timeoutMs: 1_000 }) };
        const value = {
          ...unread,
          ...(wait ? { status: "pending" } : { more: false }),
        };
        const body = await wire.tool(await invoke(name, args));
        expect<unknown>(body).toEqual(wire.ok(`hub.${name}`, value));
      }
      calls += "hello\ninbox\nwait\n";
      expect(await readFile(ledger, "utf8")).toBe(calls);
      const work = { sessionId: actual, projectId: p1 };
      const text = "Check the fixture.";
      const askId: unknown = expect.stringMatching(/^ask_[A-Za-z0-9_-]+$/);
      const itemId: unknown = expect.stringMatching(/^itm_[A-Za-z0-9_-]+$/);
      const expiresAt: unknown = expect.any(String);
      const ask = {
        ...work,
        kind: "work_request",
        requestedAction: "work",
        question: text,
        issueId: "fixture-1",
      };
      const expectedAsk = {
        askId,
        status: "open",
        deliveredTo: [person],
        pendingTo: [],
        expiresAt,
      };
      const disabled = wire.fail(
        "BLOCK_DISABLED",
        "This feature is disabled in the hub configuration.",
      );
      const unknown = wire.fail(
        "CONVERSATION_UNKNOWN",
        "The conversation is unknown.",
      );
      const replyOnly = {
        code: "REPLY_ONLY",
        message: "This session is in reply-only mode.",
        retry: "reconcile_first",
        repair:
          "Have the owner approve a work request from this session, or start a new session.",
      };
      const toPersonId = chat ? b.personId : a.personId;
      const requests = {
        ask,
        reply: { sessionId: actual, conversationId: "cnv_missing", text },
        report: {
          ...work,
          requestAskId: "ask_fixture",
          state: "working",
          text,
        },
        send: {
          ...work,
          toPersonId,
          text,
          ...(!chat && { targetSessionId: firstSession }),
        },
      };
      const chatErrors = { ask: disabled, reply: unknown, report: replyOnly };
      for (const name of ["ask", "reply", "report", "send"] as const) {
        const op = `hub.${name}`;
        const result =
          name === "send"
            ? wire.ok(op, { itemId })
            : name === "ask" && chat
              ? wire.ok(op, expectedAsk)
              : wire.denied(chat ? chatErrors[name] : disabled, op);
        const body = await wire.tool(await invoke(name, requests[name]));
        expect<unknown>(body).toEqual(result);
        calls += name + "\n";
        expect(await readFile(ledger, "utf8")).toBe(calls);
      }
      if (!chat) {
        const refusedSend = await wire.tool(
          await invoke("send", { ...work, toPersonId: b.personId, text }),
        );
        expect<unknown>(refusedSend).toEqual(
          wire.denied(
            {
              code: "CHAT_UNAVAILABLE",
              message: "Chat is unavailable.",
              retry: "reconcile_first",
            },
            "hub.send",
          ),
        );
        calls += "send\n";
        expect(await readFile(ledger, "utf8")).toBe(calls);
      }
      const items = db.prepare(
        "SELECT owner_person_id, text FROM inbox_items ORDER BY rowid",
      );
      expect(items.all()).toEqual(
        Array.from({ length: legacy ? 1 : 2 }, () => ({
          owner_person_id: toPersonId,
          text,
        })),
      );
      if (!legacy) {
        const registered = parked();
        const long = { sessionId: actual, timeoutMs: 20_000 };
        void invoke("wait", long).catch(() => undefined);
        expect(await wire.promptly(registered)).toEqual(["wait parked"]);
      }
    }
    const sessions = db.prepare("SELECT COUNT(*) AS count FROM sessions");
    expect(sessions.get()).toEqual({ count: 2 });
  };
  await running(chat ? "chat" : "token", check);
}

test.each(nodeModes)(
  "H1 seven tools dispatch through Node serve in %s",
  async (mode) => smoke(mode.endsWith("(chat on)")),
);

test.each(wire.eras)(
  "H23 E5 Slack-off Node CLI message reaches real MCP in %s",
  (era: wire.Era) =>
    running("token", async ({ endpoint, key, signal, db, settings }) => {
      const send = (method: string, params?: Record<string, unknown>) => {
        const request = wire.rpc(
          method,
          params,
          era,
          key,
          endpoint + "/mcp",
          signal,
        );
        request.headers.set("host", host);
        return fetch(request);
      };
      await wire.negotiate(send, era);
      const call = wire.tools(send);
      const hello = { host: "codex", projectId: p1 };
      const { sessionId: target } = wire.result<mcp.HelloOutput>(
        await call("hello", hello),
      );
      const hubCli = cli(settings);
      const args = ["--person", a.personId, "--project", p1];
      const inbox = await hubCli(["inbox", ...args]);
      expect(inbox.status).toBe(0);
      const from = JSON.parse(inbox.stdout) as {
        result: { sessionId: string };
      };
      const text = "CLI information";
      const to = ["--to", a.personId, "--target-session", target, "--stdin"];
      const sent = await hubCli(
        ["send", ...args, "--session", from.result.sessionId, ...to],
        text,
      );
      expect(sent.status).toBe(0);
      const { result } = JSON.parse(sent.stdout) as { result: mcp.SendOutput };
      const item = {
        ...result,
        kind: "cli_message",
        trust: "cli",
        notice: mcp.CLI_MESSAGE_NOTICE,
        text,
      };
      const delivered = await call("inbox", { sessionId: target });
      const expected = { mode: "reply_only", items: [item] };
      expect(wire.result<mcp.InboxOutput>(delivered)).toMatchObject(expected);
      const permits = db.prepare("SELECT COUNT(*) AS count FROM permits");
      expect(permits.get()).toEqual({ count: 0 });
    }),
);
