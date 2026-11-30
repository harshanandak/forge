import { expect, mock, setDefaultTimeout, spyOn, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hasSecretPattern, type HubError } from "../../src/contract/errors.ts";
import { HOST_KEY_PREFIX, TOKEN_PREFIX } from "../../src/contract/ids.ts";
import { LIMITS } from "../../src/contract/mcp.ts";
import { runAdminCommand } from "../../src/remote/index.ts";
import { a, fixture, p1 } from "../core/fixture.ts";
import { mainFixture } from "../main/main-fixture.ts";
import { denied, fail, ok } from "./mcp-wire.ts";

setDefaultTimeout(5_000);
const sessionId = "ses_a";
const ctx = { sessionId, projectId: p1 };
const inboxFlags = { person: a.personId, project: p1, session: ctx.sessionId };
const sendFlags = { ...inboxFlags, to: a.personId };
const output = { created: false, items: [], more: false, sessionId };
const sent = { itemId: "itm_a" };
const usage = {
  status: 2,
  out: "",
  err: "usage: forge-hub token|host create|revoke, inbox, send\n",
};
const wire = (out: unknown, status = 0) => ({ status, out, err: "" });
const refuse = (command: string, code: string, pointer?: string) =>
  wire(denied(fail(code, code, pointer), "hub.cli-" + command), 1);
const cliError = (
  code: HubError["code"],
  message: string,
  pointer: string,
): HubError => ({ code, message, pointer, retry: "never" });
const badText = refuse("send", "INPUT_INVALID", "/text");
const inboxOk = wire(ok("hub.cli-inbox", output));
const sendOk = wire(ok("hub.cli-send", sent));

type Flags = Record<string, string | undefined>;
type Outcome = ReturnType<typeof wire>;
const stdin = ["--stdin"];

function harness() {
  const base = mainFixture();
  const config = { ...base.config };
  const person = mock<typeof base.core.person>(() => a);
  const emptyInbox = { ok: true, value: output } as const;
  const cliInbox = mock<typeof base.core.cliInbox>(() => emptyInbox);
  const cliSend = mock<typeof base.core.cliSend>(() =>
    Promise.resolve({ ok: true, value: sent }),
  );
  const readStdin = mock(() => Promise.resolve("message\n"));
  const core = { ...base.core, person, cliInbox, cliSend };
  const deps = { config, core, readStdin, protectPath: () => false };

  async function check(
    command: string,
    flags: Flags,
    expected: Outcome,
    extra: string[] = [],
  ) {
    const output = { stdout: "", stderr: "" };
    const streams = ["stdout", "stderr"] as const;
    const spies = streams.map((stream) =>
      spyOn(process[stream], "write").mockImplementation((chunk) => {
        output[stream] += String(chunk);
        return true;
      }),
    );
    const args = Object.entries(flags).flatMap(([key, value]) =>
      value === undefined ? [] : ["--" + key, value],
    );
    const status = await Promise.resolve()
      .then(() => runAdminCommand([command, ...args, ...extra], deps))
      .catch(() => -1)
      .finally(() => {
        for (const spy of spies) spy.mockRestore();
      });
    const { stdout, stderr: err } = output;
    expect(hasSecretPattern(stdout + err)).toBe(false);
    const out: unknown = stdout ? JSON.parse(stdout) : "";
    expect({ status, out, err }).toEqual(expected);
  }
  const inbox = (flags: Flags, expected: Outcome) =>
    check("inbox", { ...inboxFlags, ...flags }, expected);
  const send = (flags: Flags, expected: Outcome, input = stdin) =>
    check("send", { ...sendFlags, ...flags }, expected, input);
  return { inbox, send, config, person, cliInbox, cliSend, readStdin };
}

test("H23 CLI dispatch preserves inbox and send envelopes", async () => {
  const f = harness();
  const ackItemIds = ["itm_a", "itm_b"];
  const flags = { limit: "1", ack: ackItemIds.join(",") };
  await f.inbox(flags, inboxOk);
  await f.send({ "target-session": "ses_target" }, sendOk);
  const inboxInput = { ...ctx, limit: 1, ackItemIds };
  expect(f.cliInbox.mock.calls).toEqual([[a, inboxInput]]);
  const input = {
    ...ctx,
    targetSessionId: "ses_target",
    toPersonId: a.personId,
    text: "message",
  };
  expect(f.cliSend.mock.calls).toEqual([[a, input]]);
});

test("H23 CLI send requires exactly one text source", async () => {
  const f = harness();
  for (const extra of [
    [],
    ["--stdin", "--file", "missing"],
    ["positional"],
    ["--text", "secret"],
  ])
    await f.send({}, usage, extra);
  for (const id of Object.keys(sendFlags))
    await f.send({ [id]: undefined }, usage);
  expect(f.readStdin.mock.calls).toHaveLength(0);
  expect(f.cliSend.mock.calls).toHaveLength(0);
});

test("H23 CLI text obeys source and byte bounds", async () => {
  const f = harness();
  const { root } = await fixture();
  const path = join(root, "message");
  const error = cliError("INPUT_INVALID", "INPUT_INVALID", "/text");
  f.cliSend.mockImplementation((_person, input) =>
    Promise.resolve(
      input.text.length > LIMITS.sendText
        ? { ok: false, error }
        : { ok: true, value: sent },
    ),
  );
  const exact = "\u00e9".repeat(LIMITS.bodyBytes / 2);
  const cases = [
    ["", badText, false],
    ["  ", badText, false],
    [exact + "x", badText, false],
    [exact, badText, true],
    ["a".repeat(LIMITS.sendText), sendOk, true],
    ["a".repeat(LIMITS.sendText + 1), badText, true],
  ] as const;
  await f.send({ file: path }, badText, []);
  expect(f.cliSend.mock.calls).toHaveLength(0);
  for (const [text, expected, dispatched] of cases) {
    await writeFile(path, text);
    f.readStdin.mockResolvedValue(text);
    for (const file of [path, undefined]) {
      f.cliSend.mockClear();
      await f.send({ file }, expected, file ? [] : stdin);
      expect(f.cliSend.mock.calls.map(([, input]) => input.text)).toEqual(
        dispatched ? [text] : [],
      );
    }
  }
});

test("H23 CLI validates ids acknowledgements and limits", async () => {
  const f = harness();
  const invalid = (command: string, flag: string) =>
    refuse(command, "INPUT_INVALID", "/" + flag);
  for (const flag of Object.keys(inboxFlags))
    await f.inbox({ [flag]: "bad" }, invalid("inbox", flag));
  for (const flag of ["to", "target-session"])
    await f.send({ [flag]: "bad" }, invalid("send", flag));
  const ids = Array.from(
    { length: LIMITS.ackMax },
    (_, index) => "itm_" + index,
  );
  const cases = [
    ["ack", "itm_a,bad"],
    ["ack", [...ids, "itm_extra"].join(",")],
    ["limit", "0"],
    ["limit", "51"],
  ] as const;
  for (const [flag, value] of cases)
    await f.inbox({ [flag]: value }, invalid("inbox", flag));
  await f.inbox({ limit: "NaN" }, usage);
  expect(f.cliInbox.mock.calls).toHaveLength(0);
  expect(f.cliSend.mock.calls).toHaveLength(0);
  await f.inbox({ limit: "50", ack: ids.join(",") }, inboxOk);
  const inboxInput = { ...ctx, limit: 50, ackItemIds: ids };
  expect(f.cliInbox.mock.calls).toEqual([[a, inboxInput]]);
});

test("H23 CLI disabled and unknown-person paths dispatch nothing", async () => {
  const f = harness();
  f.config.cli = { enabled: false };
  await f.send({}, refuse("send", "BLOCK_DISABLED"));
  expect(f.person.mock.calls).toHaveLength(0);
  f.config.cli = { enabled: true };
  f.person.mockReturnValue(undefined);
  await f.send({}, refuse("send", "PERSON_UNKNOWN"));
  expect(f.person.mock.calls).toEqual([[a.personId]]);
  expect(f.readStdin.mock.calls).toHaveLength(0);
  expect(f.cliSend.mock.calls).toHaveLength(0);
});

test("H23 CLI redacts output without mutating items or acknowledgements", async () => {
  const f = harness();
  const token = TOKEN_PREFIX + "a".repeat(43);
  const secrets = `${token} ${HOST_KEY_PREFIX}${"a".repeat(43)}`;
  const github = "ghp_" + "a".repeat(30);
  const text = `${secrets} ${secrets} xoxb-1234567890${token} ${TOKEN_PREFIX}${token} ${github}${github}`;
  const project = "sk-".repeat(128);
  const item = (text: string, projectName = project) => ({
    itemId: "itm_a",
    text,
    projectName,
    from: { name: text },
  });
  const items = [item(text), { text: "-----BEGIN PRIVATE KEY-----\nfixture" }];
  const before = JSON.stringify(items);
  f.cliInbox.mockReturnValue({
    ok: true,
    value: { ...output, items },
  } as unknown as ReturnType<typeof f.cliInbox>);
  const marker = "[redacted]";
  const masked = item((marker + " ").repeat(7).trim(), marker);
  const redacted = [masked, { text: marker }];
  const expected = wire(ok("hub.cli-inbox", { ...output, items: redacted }));
  using exec = spyOn(RegExp.prototype, "exec");
  await f.inbox({ ack: "itm_a" }, expected);
  const scans = exec.mock.calls.filter(([input]) => input === project);
  expect(scans.length).toBeLessThan(64);
  expect(JSON.stringify(items) === before).toBe(true);
  expect(f.cliInbox.mock.calls[0]?.[1].ackItemIds).toEqual(["itm_a"]);
});

test("H23 CLI refusals remain safe and complete", async () => {
  const f = harness();
  const error = cliError("REPLY_ONLY", "Reply-only receiver", "/sessionId");
  f.cliInbox.mockReturnValue({ ok: false, error });
  await f.inbox({}, wire(denied(error, "hub.cli-inbox"), 1));
  f.cliInbox.mockImplementation(() => {
    throw new Error("submitted text /private/path");
  });
  await f.inbox({}, usage);
});
