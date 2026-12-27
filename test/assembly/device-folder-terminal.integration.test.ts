import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { nodeDeviceIdentity } from "../../src/adapters/fs/device-identity.ts";
import {
  CI_MARKERS,
  localFolderHost,
  REMOTE_MARKERS,
} from "../../src/assembly/device-folder.ts";
import { AGENT_MARKERS } from "../../src/assembly/identity.ts";
import { createAssembly, localContext } from "../../src/assembly/index.ts";
import { choose, forget } from "../../src/blocks/device/folder.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { relay } from "../fixtures/owner-approval.ts";

setDefaultTimeout(60_000);

const bin = resolve(import.meta.dirname, "../../bin/forge.ts");
const node = Bun.which("node")!;
const linux = process.platform === "linux";
const NAME = "canary-name.txt";
const TEXT = "canary-text-7f3a";
const EFFECT = "device-folder:read";
const QUESTION = /type "([0-9A-Z]{4}-[0-9A-Z]{4})"/;
const DAY = 86_400_000;

const HANDLER = `module.exports = {
  "folder.list": async ({ services }) => ({ got: String(await services.folder.list()) }),
  "folder.read": async ({ input, services }) => {
    await services.folder.read(input.name);
    return { echo: input.name };
  },
  "folder.twice": async ({ input, services }) => {
    await services.folder.read(input.name);
    await services.folder.read(input.name);
    return {};
  },
  "folder.leak": async ({ input }) => { throw new Error(input.name); },
  "folder.brief": async ({ input, services }) => {
    await services.folder.read(input.name);
    return {};
  },
};
`;

function writeBlock(root: string) {
  const json = (name: string, value: unknown) =>
    writeFileSync(join(root, "folder", name), JSON.stringify(value));
  const operation = (args: string[], timeoutMs = 40_000) => ({
    ...(args.length ? { args } : {}),
    input: args.length ? "name.json" : "any.json",
    output: "any.json",
    context: "device",
    foregroundOnly: true,
    timeoutMs,
    effects: [EFFECT],
    idempotent: true,
    callers: ["human"],
    stability: "experimental",
  });
  const operations = {
    "folder.list": operation([]),
    "folder.read": operation(["name"]),
    "folder.twice": operation(["name"]),
    "folder.leak": operation(["name"]),
    "folder.brief": operation(["name"], 1_500),
  };
  json("forge.block.json", {
    schemaVersion: "forge.block/1",
    id: "example.org/folder",
    version: "1.0.0",
    authorAbi: "forge.author/v2",
    profile: "trusted-action/v2",
    entry: "index.cjs",
    docs: "docs.json",
    requires: [{ slot: "folder", interface: "forge.device-folder@1" }],
    operations,
  });
  json("any.json", { type: "object" });
  json("name.json", {
    type: "object",
    properties: { name: { type: "string", maxLength: 40 } },
    required: ["name"],
    additionalProperties: false,
  });
  const docs = { title: "Folder", summary: "Use a folder." };
  json("docs.json", {
    operations: Object.fromEntries(
      Object.keys(operations).map((op) => [op, docs]),
    ),
  });
  writeFileSync(join(root, "folder/index.cjs"), HANDLER);
}

async function fixture(granted: boolean) {
  const root = mkdtempSync(join(tmpdir(), "forge-folder-root-"));
  const deviceRoot = join(root, "device");
  const folder = mkdtempSync(join(homedir(), "forge-folder-test-"));
  writeFileSync(join(folder, NAME), `${TEXT}\n`);
  mkdirSync(join(root, ".forge"));
  mkdirSync(join(root, "folder"));
  writeFileSync(
    join(root, ".forge/config.yaml"),
    "schemaVersion: forge.config/1\nblocks: {}\n",
  );
  writeBlock(root);
  const call = async (op: string, input: unknown): Promise<ResultEnvelope> => {
    const assembly = await createAssembly({ root, deviceRoot });
    try {
      return await assembly.catalog.invoke({
        schemaVersion: "forge.invocation/1",
        requestId: crypto.randomUUID(),
        op,
        input,
        caller: "human",
        context: localContext(assembly, { kind: "human", id: "test" }),
      });
    } finally {
      await assembly.close();
    }
  };
  const ok = (reply: ResultEnvelope) => {
    if (!reply.ok) throw new Error(JSON.stringify(reply));
    return reply.result as { digest: string };
  };
  const { digest } = ok(await call("block.check", { path: "./folder" }));
  ok(await call("block.add", { path: "./folder" }));
  ok(await relay(call, "block.admit", { digest }));
  if (granted)
    ok(await relay(call, "config.grant", { digest, effects: [EFFECT] }));

  nodeDeviceIdentity(deviceRoot).acquire();
  const host = localFolderHost(
    { root, deviceRoot, block: "folder", blockDigest: digest },
    () => Promise.resolve(false),
  );
  const device = { ...host.device, atDevice: () => true };
  const hidden = [
    ...AGENT_MARKERS,
    ...CI_MARKERS,
    ...REMOTE_MARKERS,
    "FORGE_HARNESS",
  ];
  const env = Object.fromEntries(
    Object.entries({
      ...process.env,
      FORGE_DEVICE_ROOT: deviceRoot,
      FORGE_DAEMON: "0",
    }).filter(([name]) => !hidden.includes(name)),
  ) as Record<string, string>;
  const typed = async (
    args: readonly string[],
    answer: (code: string) => Promise<string | undefined> | string | undefined,
    extra: Readonly<Record<string, string>> = {},
  ) => {
    let output = "";
    let questions = 0;
    let seen = 0;
    const decoder = new TextDecoder();
    const child = Bun.spawn([node, bin, "folder", ...args, "--json"], {
      cwd: root,
      env: { ...env, ...extra },
      terminal: {
        cols: 4000,
        data(terminal, data) {
          output += decoder.decode(data, { stream: true });
          const match = QUESTION.exec(output.slice(seen));
          if (!match) return;
          seen += match.index + match[0].length;
          questions++;
          void Promise.resolve(answer(match[1]!)).then((reply) => {
            if (reply !== undefined) terminal.write(`${reply}\r`);
          });
        },
      },
    });
    await child.exited;
    for (let tries = 0; !output.includes('{"ok"') && tries < 50; tries++)
      await Bun.sleep(20);
    child.terminal?.close();
    const start = output.lastIndexOf('{"ok"');
    if (start < 0) throw new Error(`No result envelope in: ${output}`);
    return {
      shown: output.slice(0, start),
      questions,
      envelope: JSON.parse(output.slice(start)) as ResultEnvelope,
    };
  };
  const auditPath = join(deviceRoot, "device-access/audit.jsonl");
  return {
    folder,
    device,
    typed,
    pick: async () => {
      expect(await choose(device, host.identity(), folder)).toBeString();
    },
    audit: () =>
      existsSync(auditPath)
        ? readFileSync(auditPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>)
        : [],
    saved: () =>
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) =>
          readFileSync(join(entry.parentPath, entry.name), "latin1"),
        )
        .join("\n"),
    close() {
      for (const path of [root, folder])
        rmSync(path, { recursive: true, force: true });
    },
  };
}

let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  if (linux) f = await fixture(true);
});
afterAll(() => {
  if (linux) f.close();
});

const yes = (code: string) => code;
const denied = {
  ok: false,
  error: { code: "ACCESS_DENIED", message: "The folder request was refused." },
};

test.if(linux)("a person lists and reads the chosen folder", async () => {
  await f.pick();
  const list = await f.typed(["list"], yes);
  const done = { questions: 1, envelope: { ok: true, result: {} } };
  expect(list).toMatchObject(done);
  expect(list.shown).toContain(NAME);
  expect(list.shown).not.toContain(TEXT);
  const read = await f.typed(["read", NAME], yes);
  expect(read).toMatchObject(done);
  expect(read.shown).toContain(TEXT);
  expect(read.shown).toContain(f.folder);
  for (const { envelope } of [list, read]) {
    expect(envelope).toHaveProperty("result", {});
    for (const secret of [NAME, TEXT, f.folder])
      expect(JSON.stringify(envelope)).not.toContain(secret);
  }
  const saved = f.saved();
  expect(saved).toContain(f.folder);
  for (const secret of [NAME, TEXT]) expect(saved).not.toContain(secret);
  const audit = f.audit();
  expect(audit.map(({ operation, outcome }) => [operation, outcome])).toEqual([
    ["list", "shown"],
    ["read", "shown"],
  ]);
  for (const entry of audit)
    expect(Object.keys(entry).sort()).toEqual([
      "at",
      "id",
      "operation",
      "outcome",
    ]);
});

test.if(linux)("a wrong code is refused and prints nothing", async () => {
  await f.pick();
  const reply = await f.typed(["read", NAME], () => "no");
  expect(reply).toMatchObject({ questions: 1, envelope: denied });
  expect(reply.shown).not.toContain(TEXT);
});

test.if(linux)("one answer does not confirm a second terminal", async () => {
  await f.pick();
  const answered = Promise.withResolvers<string>();
  const waiting = Promise.withResolvers<void>();
  const second = f.typed(["read", NAME], () => {
    waiting.resolve();
    return answered.promise;
  });
  await waiting.promise;
  let used = "";
  const a = await f.typed(["read", NAME], (code) => (used = code));
  answered.resolve(used);
  const b = await second;
  expect(a.envelope.ok).toBe(true);
  expect(b.envelope).toMatchObject(denied);
  expect(b.shown).not.toContain(TEXT);
});

const changes: [string, () => Promise<void> | void][] = [
  ["forgetting", () => void forget(f.device)],
  ["replacing", () => f.pick()],
  [
    "expiring",
    () => {
      const lock = f.device.files.lock();
      const record = JSON.parse(f.device.files.read("folder.json")!) as {
        chosenAt: number;
      };
      record.chosenAt -= DAY;
      f.device.files.write("folder.json", JSON.stringify(record));
      lock.release();
    },
  ],
];
for (const [name, change] of changes)
  test.if(linux)(`${name} the choice while asked refuses`, async () => {
    await f.pick();
    const reply = await f.typed(["read", NAME], async (code) => {
      await change();
      return code;
    });
    expect(reply).toMatchObject({ questions: 1, envelope: denied });
    expect(reply.shown).not.toContain(TEXT);
  });

test.if(linux)("a second request in one command is refused", async () => {
  await f.pick();
  const reply = await f.typed(["twice", NAME], yes);
  expect(reply).toMatchObject({
    questions: 1,
    envelope: {
      ok: false,
      error: { message: "One command can make only one folder request." },
    },
  });
});

test.if(linux)("the deadline ends an unanswered question", async () => {
  await f.pick();
  const reply = await f.typed(["brief", NAME], () => undefined);
  expect(reply).toMatchObject({
    questions: 1,
    envelope: { ok: false, error: { code: "INVOCATION_TIMEOUT" } },
  });
  expect(reply.shown).not.toContain(TEXT);
  expect(f.audit().at(-1)).toMatchObject({ outcome: "refused" });
});

test.if(linux)("the typed name is in no error", async () => {
  const thrown = await f.typed(["leak", NAME], yes);
  expect(thrown.envelope.ok).toBe(false);
  expect(JSON.stringify(thrown.envelope)).not.toContain(NAME);
  const long = `${NAME}${"x".repeat(40)}`;
  const invalid = await f.typed(["read", long], yes);
  expect(invalid).toMatchObject({
    questions: 0,
    envelope: { ok: false, error: { code: "INPUT_INVALID" } },
  });
  expect(JSON.stringify(invalid.envelope)).not.toContain(NAME);
  expect(f.saved()).not.toContain(NAME);
});

test.if(linux)("each SSH variable alone refuses before asking", async () => {
  await f.pick();
  const before = f.audit().length;
  const replies = await Promise.all(
    REMOTE_MARKERS.map((name) => f.typed(["list"], yes, { [name]: "1" })),
  );
  expect(replies).toHaveLength(3);
  for (const reply of replies)
    expect(reply).toMatchObject({
      questions: 0,
      envelope: {
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: expect.stringContaining("local terminal") as string,
        },
      },
    });
  expect(f.audit()).toHaveLength(before);
  const agent = await f.typed(["list"], yes, { SSH_AUTH_SOCK: "/run/agent" });
  expect(agent).toMatchObject({ questions: 1, envelope: { ok: true } });
});

test.if(linux)(
  "a block without its grant never reaches the service",
  async () => {
    const ungranted = await fixture(false);
    try {
      await ungranted.pick();
      const reply = await ungranted.typed(["read", NAME], yes);
      expect(reply).toMatchObject({
        questions: 0,
        envelope: { ok: false, error: { code: "GRANT_REQUIRED" } },
      });
      expect(ungranted.audit()).toEqual([]);
    } finally {
      ungranted.close();
    }
  },
);
