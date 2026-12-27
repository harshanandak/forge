import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  CI_MARKERS,
  folderSession,
  localFolderHost,
  typedLocally,
  type FolderHost,
} from "../../src/assembly/device-folder.ts";
import { AGENT_MARKERS } from "../../src/assembly/identity.ts";
import { createDeviceFolderService } from "../../src/assembly/providers.ts";
import type { ServiceScope } from "../../src/core/runtime/index.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";

setDefaultTimeout(10_000);

const FOLDER = "/home/example/docs";
const NAME = "canary-name.txt";
const TEXT = "canary-text";
const DAY = 86_400_000;
const identity = {
  person: "1000",
  device: "local",
  project: "example",
  block: "folder",
  blockDigest: "sha256:" + "a".repeat(64),
};
const denied = {
  code: "ACCESS_DENIED",
  message: "The folder request was refused.",
  retry: "never",
};
const unreadable = { ok: false, reason: "denied" } as const;

function setup() {
  const { person, device, project, block, blockDigest } = identity;
  const record = (extra: object = {}) =>
    JSON.stringify({
      path: FOLDER,
      directory: "1:20:3",
      owner: JSON.stringify([person, device, project, block, blockDigest]),
      folderId: "first-id",
      chosenAt: 1_000_000,
      uptimeMs: 5_000,
      ...extra,
    });
  const state = {
    choice: record() as string | undefined,
    now: 1_000_001,
    uptimeMs: 5_001,
    typed: true,
    supported: true,
    names: [NAME],
    files: { [NAME]: TEXT } as Record<string, string | undefined>,
    truncated: false,
    locked: false,
    open: 0,
    opened: 0,
    hostOpened: 0,
    asked: [] as string[],
    printed: [] as string[],
    audit: [] as string[],
    auditFails: false,
    answer: (_signal: AbortSignal): Promise<boolean> | boolean => true,
    beforeRead: (): void => undefined,
    afterRead: (): void => undefined,
  };
  const access = <T>(result: () => T) =>
    Promise.resolve().then(() => {
      state.beforeRead();
      const value = result();
      state.afterRead();
      return value;
    });
  const folder = {
    list: () =>
      access(() => ({
        ok: true as const,
        truncated: state.truncated,
        value: state.names.map((name) => ({ name, value: "file" as const })),
      })),
    read: (name: string) =>
      access(() => {
        const text = state.files[name];
        if (text === undefined) return unreadable;
        const value = { name, value: new TextEncoder().encode(text) };
        return { ok: true as const, truncated: state.truncated, value };
      }),
    close() {
      state.open--;
      return Promise.resolve();
    },
  };
  const host: FolderHost = {
    identity() {
      state.hostOpened++;
      return identity;
    },
    audit(line) {
      if (state.auditFails) throw new Error("disk full");
      expect(state.locked).toBe(true);
      state.audit.push(line);
    },
    device: {
      home: "/home/example",
      protectedRoots: ["/home/example/.forge"],
      atDevice: () => state.typed,
      clock: () => ({ now: state.now, uptimeMs: state.uptimeMs }),
      files: {
        read: () => state.choice,
        write: () => undefined,
        remove: () => undefined,
        lock() {
          if (state.locked) throw new Error("held");
          state.locked = true;
          return { release: () => void (state.locked = false) };
        },
      },
      get reader(): FolderHost["device"]["reader"] {
        return state.supported
          ? {
              supported: true,
              openChosenFolder(path, eligible) {
                const evidence = {
                  resolvedPath: path,
                  filesystem: "local",
                  identity: "1:20:3",
                };
                if (!eligible(evidence)) return Promise.resolve(unreadable);
                state.open++;
                state.opened++;
                return Promise.resolve({ ok: true, folder });
              },
            }
          : { supported: false, reason: "unsupported_system" };
      },
    },
    ask(question, signal) {
      expect(state.locked).toBe(false);
      expect(state.open).toBe(0);
      state.asked.push(question);
      return Promise.resolve(state.answer(signal));
    },
    print(text) {
      expect(state.locked).toBe(true);
      state.printed.push(text);
    },
  };
  const controller = new AbortController();
  const session = folderSession(
    { requestId: "request-1", block: "folder" },
    host,
  );
  const lease = session.open();
  const service = createDeviceFolderService(
    {
      op: "folder.read",
      effects: ["device-folder:read"],
      signal: controller.signal,
      deadline: Date.now() + 60_000,
    } as unknown as ServiceScope,
    session,
  );
  const refusal = async (run: () => Promise<unknown>) => {
    const error: unknown = await run().then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeDefined();
    return (error as { error: object }).error;
  };
  const refused = async (run: () => Promise<unknown>) => {
    expect(await refusal(run)).toEqual(denied);
    expect(state).toMatchObject({ printed: [], open: 0, locked: false });
  };
  const read = () => service.read(NAME);
  return {
    state,
    record,
    controller,
    session,
    lease,
    service,
    read,
    refusal,
    refused,
  };
}

const local = { stdin: true, stdout: true, stderr: true };

test("only a local terminal without agent, CI or SSH markers counts as typed", () => {
  expect(typedLocally({}, local)).toBe(true);
  expect(typedLocally({ SSH_AUTH_SOCK: "/run/agent" }, local)).toBe(true);
  for (const stream of ["stdin", "stdout", "stderr"])
    expect(typedLocally({}, { ...local, [stream]: false })).toBe(false);
  for (const name of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"])
    for (const value of ["1", ""])
      expect(typedLocally({ [name]: value }, local)).toBe(false);
  for (const name of [...AGENT_MARKERS, ...CI_MARKERS])
    expect(typedLocally({ [name]: "1" }, local)).toBe(false);
});

test("without a local terminal nothing is opened, asked or recorded", async () => {
  const f = setup();
  f.state.typed = false;
  expect(await f.refusal(() => f.service.list())).toMatchObject({
    code: "UNAVAILABLE",
    message: expect.stringContaining("typed in a local terminal") as string,
  });
  expect(f.state).toMatchObject({ hostOpened: 0, asked: [], audit: [] });
});

test("an unsupported system is refused without a question", async () => {
  const f = setup();
  f.state.supported = false;
  expect(await f.refusal(() => f.service.list())).toMatchObject({
    code: "UNAVAILABLE",
    message: "Folder access works only on Linux.",
  });
  expect(f.state.asked).toEqual([]);
});

test("the question names the block, folder and file, and what the check cannot prove", async () => {
  const f = setup();
  await f.read();
  expect(f.state.asked).toHaveLength(1);
  for (const part of [
    '"folder"',
    `"${FOLDER}"`,
    `"${NAME}"`,
    "This checks that the command was typed in a terminal. It can't prove that a person is there.",
  ])
    expect(f.state.asked[0]).toContain(part);
});

test("a confirmed list or read is printed and the block gets nothing back", async () => {
  const list = setup();
  expect(await list.service.list()).toBeUndefined();
  expect(list.state.printed.join("")).toContain(NAME);
  const read = setup();
  expect(await read.read()).toBeUndefined();
  expect(read.state.printed.join("")).toContain(TEXT);
  for (const { state } of [list, read]) expect(state.open).toBe(0);
});

test("one command gets one request, even when both are made at once", async () => {
  const f = setup();
  const [first, second] = await Promise.allSettled([
    f.service.list(),
    f.read(),
  ]);
  expect(first.status).toBe("fulfilled");
  expect(second.status).toBe("rejected");
  expect(await f.refusal(() => f.service.list())).toMatchObject({
    message: "One command can make only one folder request.",
  });
  expect(f.state.asked).toHaveLength(1);
  expect(f.state.printed).toHaveLength(1);
});

test("declining opens nothing more and prints nothing", async () => {
  const f = setup();
  f.state.answer = () => false;
  await f.refused(f.read);
  expect(f.state.opened).toBe(1);
});

type Fixture = ReturnType<typeof setup>;
const changes: [string, (f: Fixture) => void][] = [
  ["forgotten", (f) => void (f.state.choice = undefined)],
  [
    "replaced",
    (f) => void (f.state.choice = f.record({ folderId: "second-id" })),
  ],
  ["expired by the clock", (f) => void (f.state.now += DAY)],
  ["expired while asleep", (f) => void (f.state.uptimeMs += DAY)],
];
for (const [name, change] of changes) {
  test(`a choice ${name} while the question is open is not read`, async () => {
    const f = setup();
    let reads = 0;
    f.state.beforeRead = () => void reads++;
    f.state.answer = () => {
      change(f);
      return true;
    };
    await f.refused(f.read);
    expect(reads).toBe(0);
  });
  test(`a choice ${name} during the read is not printed`, async () => {
    const f = setup();
    f.state.afterRead = () => change(f);
    await f.refused(f.read);
  });
}

test("an answer given after the computer slept past the limit is refused", async () => {
  const f = setup();
  f.state.answer = () => {
    f.state.uptimeMs += 60_001;
    return true;
  };
  await f.refused(f.read);
});

test("cancelling during the question or the read prints nothing and closes the folder", async () => {
  const asking = setup();
  asking.state.answer = () => {
    asking.controller.abort();
    return true;
  };
  await asking.refusal(asking.read);
  expect(asking.state.opened).toBe(1);
  const reading = setup();
  reading.state.afterRead = () => reading.controller.abort();
  await reading.refusal(reading.read);
  for (const { state } of [asking, reading])
    expect(state).toMatchObject({ printed: [], open: 0, locked: false });
});

test("closing the services waits until the request has ended", async () => {
  const f = setup();
  const answer = Promise.withResolvers<boolean>();
  const asked = Promise.withResolvers<void>();
  f.state.answer = () => {
    asked.resolve();
    return answer.promise;
  };
  const pending = f.refusal(f.read);
  await asked.promise;
  let closed = false;
  const closing = f.lease.close().then(() => (closed = true));
  await Bun.sleep(5);
  expect(closed).toBe(false);
  answer.resolve(false);
  await closing;
  await pending;
  expect(f.state).toMatchObject({ open: 0, locked: false });
});

test("a missing, refused or secret-looking file reads the same to the block", async () => {
  for (const name of ["missing.txt", "id_rsa", ".env", "../up"]) {
    const f = setup();
    await f.refused(() => f.service.read(name));
    expect(f.state.asked).toHaveLength(1);
  }
  const none = setup();
  none.state.choice = undefined;
  await none.refused(none.read);
  const failing = setup();
  failing.state.beforeRead = () => {
    throw new Error(`EACCES ${FOLDER}/${NAME}`);
  };
  await failing.refused(failing.read);
});

test("the audit holds the request id, operation, time and outcome only", async () => {
  const shown = setup();
  await shown.read();
  const refused = setup();
  refused.state.answer = () => false;
  await refused.refused(refused.read);
  const entry = { id: "request-1", operation: "read", at: 1_000_001 };
  const lines = ({ state }: Fixture) =>
    state.audit.map((line) => JSON.parse(line) as unknown);
  expect(lines(shown)).toEqual([{ ...entry, outcome: "shown" }]);
  expect(lines(refused)).toEqual([{ ...entry, outcome: "refused" }]);
});

test("nothing is printed when the audit cannot be written", async () => {
  const f = setup();
  f.state.auditFails = true;
  await f.refused(f.read);
});

test("control and hidden characters are escaped and cuts are stated", async () => {
  const f = setup();
  f.state.files[NAME] = "a\u001b[2Jb\u202ec\u200bd\r\ne";
  f.state.truncated = true;
  await f.read();
  const text = f.state.printed.join("");
  expect(text).toContain("a\\u001b[2Jb\\u202ec\\u200bd\\u000d\ne");
  expect(text).toContain("The text was cut short.");
  const list = setup();
  list.state.names = ["bad\u001bname"];
  list.state.truncated = true;
  await list.service.list();
  expect(list.state.printed.join("")).toContain("bad\\u001bname");
  expect(list.state.printed.join("")).toContain("The list was cut short.");
  const asked = setup();
  await asked.refused(() => asked.service.read("x\u001b[2J\u202e"));
  expect(asked.state.asked[0]).toContain("x\\u001b[2J\\u202e");
});

test("the result carries nothing the block wrote", async () => {
  const base = { op: "folder.read", warnings: [] };
  const echo: ResultEnvelope = {
    ...base,
    ok: true,
    status: "OK",
    result: { echo: NAME },
    warnings: [{ code: "X", message: NAME }],
  };
  const thrown: ResultEnvelope = {
    ...base,
    ok: false,
    status: "FAIL",
    error: { code: "ODD", message: NAME, retry: "never" },
  };
  const f = setup();
  await f.read();
  expect(f.session.seal(echo)).toEqual({
    ...base,
    ok: true,
    status: "OK",
    result: {},
  });
  const sealed = f.session.seal(thrown);
  expect(sealed.ok).toBe(false);
  expect(JSON.stringify(sealed)).not.toContain(NAME);
  expect(JSON.stringify(sealed)).not.toContain("ODD");
  const refused = setup();
  refused.state.answer = () => false;
  await refused.refused(refused.read);
  expect(refused.session.seal(echo)).toMatchObject({
    ok: false,
    error: denied,
  });
});

test.if(process.platform === "linux")("the uptime counts time asleep", () => {
  const boot = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
  const { device } = localFolderHost(
    { root: "/", deviceRoot: "/", block: "folder", blockDigest: "" },
    () => Promise.resolve(false),
  );
  expect(Math.abs(device.clock().uptimeMs - boot * 1000)).toBeLessThan(2_000);
});
