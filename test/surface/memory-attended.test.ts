import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  rmdirSync,
} from "node:fs";
import { join } from "node:path";
import { AGENT_MARKERS } from "../../src/assembly/identity.ts";
import { LocalState, storeSecurity } from "../../src/assembly/state.ts";
import {
  securedFileOps,
  writePrivateFile,
} from "../../src/adapters/store-sqlite/file-ops.ts";
import { record } from "../../src/surface/dispatch.ts";
import { exitCode } from "../../src/surface/result.ts";
import {
  approvalRows,
  decisionItem,
  done,
  openHarness,
  pendingItem,
  type Harness,
} from "../blocks/memory/lib.ts";

const MARKERS = [...AGENT_MARKERS, "FORGE_HARNESS"];
const saved = MARKERS.map((key) => [key, process.env[key]] as const);
let h: Harness | undefined;
beforeEach(() => {
  for (const key of MARKERS) delete process.env[key];
});
afterEach(async () => {
  live.on = false;
  await h?.close();
  h = undefined;
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** The terminal is attended only while `live` is set, so harness setup still takes the relayed path. */
const live = { on: false };
const terminal = (stdin: boolean, answer: boolean) => ({
  tty: () => ({ stdin: live.on && stdin, stderr: true }),
  code: (_ask: string, code: string) =>
    Promise.resolve(answer ? code : undefined),
  confirm: () => Promise.resolve(answer),
});

async function forget(stdin: boolean, answer: boolean) {
  let ask: string | undefined;
  const tty = terminal(stdin, answer);
  const confirm = (_op: string, prompt: string) => {
    ask = prompt;
    return tty.confirm();
  };
  h = await openHarness(["memory"], {}, { terminal: { ...tty, confirm } });
  const note = done(
    await h.call("memory.add", { level: "device", text: "temporary" }),
  ) as { id: string };
  live.on = true;
  const result = await h.call("memory.forget", { id: note.id });
  live.on = false;
  const shown = done(await h.call("memory.show", { id: note.id }));
  return { result, shown, ask, id: note.id };
}

test("a person at a terminal who types the phrase can forget a note without a relayed reply", async () => {
  const { result, shown, ask, id } = await forget(true, true);
  expect(result).toMatchObject({ ok: true, result: { status: "forgotten" } });
  expect(shown).toMatchObject({
    status: "forgotten",
    approval: { by: "owner" },
  });
  expect(ask).toBe(
    `Forget note "${id}". Its text is hidden and kept only as a private backup.`,
  );
  const trust = new LocalState(join(h!.deviceRoot, "trust.sqlite"));
  try {
    const rows = (await trust.open(false))?.list("forge/core-approvals");
    const saved = rows?.find(
      (row) => record(row.value)?.op === "memory.forget",
    );
    expect(saved?.value).toMatchObject({
      method: "attended",
      ask: `Forget note ${id}. Its text is hidden and kept only as a private backup.`,
    });
  } finally {
    await trust.close();
  }
}, 30_000);

test("piped input, a wrong phrase or an agent session keep the existing refusal", async () => {
  for (const [stdin, answer] of [
    [false, true],
    [true, false],
  ] as const) {
    const { result, shown } = await forget(stdin, answer);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "HUMAN_REQUIRED" },
    });
    expect(shown).toMatchObject({ status: "found" });
    await h?.close();
    h = undefined;
  }
  process.env.CLAUDECODE = "1";
  const { result, shown } = await forget(true, true);
  expect(result).toMatchObject({
    ok: false,
    error: { code: "HUMAN_REQUIRED" },
  });
  expect(shown).toMatchObject({ status: "found" });
}, 30_000);

test("attended accept receives the original note text as one quoted fragment", async () => {
  const asks: string[] = [];
  const tty = terminal(true, true);
  const confirm = (_op: string, ask: string) => {
    asks.push(ask);
    return Promise.resolve(true);
  };
  h = await openHarness(["memory"], {}, { terminal: { ...tty, confirm } });
  const text = 'Keep\r\nthe full text. "\\u0009\t\u{e0001}';
  for (const op of ["memory.accept"]) {
    const added = done(
      await h.call("memory.add", {
        level: "device",
        text: `${op}: ${text}`,
        tags: ["rule"],
      }),
    ) as { id: string } & Parameters<typeof decisionItem>[1];
    const id = added.id;
    live.on = true;
    const reply = await h.call(op, { items: [decisionItem(id, added)] });
    live.on = false;
    const status = "accepted";
    expect(reply).toMatchObject({
      ok: true,
      result: { results: [{ id, status }] },
    });
  }
  expect(
    (await approvalRows(h)).some(
      (row) => record(row.value)?.method === "attended-code",
    ),
  ).toBe(true);
  expect(asks.map((ask) => ask.split("\n").at(-1))).toEqual([
    '    "memory.accept: Keep\\u000d\\u000athe full text. \\"\\\\u0009\\u0009\\udb40\\udc01"',
  ]);
}, 30_000);

const attendedCases = [
  ["accept", "attended"],
  ["accept", "owner claim"],
  ["accept", "piped"],
  ["accept", "honest"],
] as const;
for (const [verb, mode] of attendedCases)
  test(`${verb} checks ${mode} input`, async () => {
    const confirm = mock(() => Promise.resolve(true));
    const tty = terminal(mode === "attended" || mode === "owner claim", true);
    h = await openHarness(["memory"], {}, { terminal: { ...tty, confirm } });
    const item = await pendingItem(h);
    const before = await approvalRows(h);
    const items =
      mode === "honest" ? [item] : [item, { ...item, id: "device/note-999" }];
    const approval =
      mode === "owner claim" ? { by: "owner", quote: "Yes." } : undefined;
    live.on = true;
    const result = await h.invoke("memory." + verb, {
      items,
      ...(approval === undefined ? {} : { approval }),
    });
    const code = mode === "honest" ? "HUMAN_REQUIRED" : "PROPOSAL_CHANGED";
    expect(result).toMatchObject({
      ok: false,
      status: "FAIL",
      error: { code },
    });
    expect(exitCode(result)).toBe(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(await approvalRows(h)).toEqual(before);
    const shown = done(await h.call("memory.show", { id: item.id }));
    expect(shown).toMatchObject({
      note: { status: "proposed", revision: item.revision },
    });
  }, 30_000);

test("three unchanged device rules load until terminal confirmation permanently closes the old reader", async () => {
  const asks: string[] = [];
  const tty = terminal(true, true);
  h = await openHarness(
    ["memory"],
    {},
    {
      terminal: {
        ...tty,
        code: (ask, code) => {
          asks.push(ask);
          return Promise.resolve(code);
        },
      },
    },
  );
  const root = h.deviceRoot;
  const seed = async (n: number, text: string, revision: number) => {
    const store = LocalState.deviceRecords(root);
    try {
      const owner = (await store.open(true))!;
      owner.put(
        "forge/memory",
        "note/" + String(n).padStart(9, "0"),
        { text, tags: ["rule"], links: [], previous: [], scope: "general" },
        { kind: "agent", id: "fixture" },
        { expectRevision: revision },
      );
    } finally {
      await store.close();
    }
  };
  await seed(1, "keep-this", 0);
  await seed(2, "leave-this", 0);
  await seed(3, "old-third", 0);
  const rules = async () =>
    (
      done(await h!.call("memory.rules", { notes: true })) as {
        text: { text: string };
      }
    ).text.text;
  const before = readdirSync(root);
  const first = await rules();
  for (const text of ["keep-this", "leave-this", "old-third", "3 rules await"])
    expect(first).toContain(text);
  const file = join(root, "memory-rules-device");
  expect(existsSync(file)).toBe(false);
  done(await h.call("memory.convert", { preview: true }, { caller: "agent" }));
  expect(existsSync(file)).toBe(false);
  expect(readdirSync(root)).toEqual(before);
  done(
    await h.call(
      "memory.add",
      { id: "device/note-3", expectRevision: 1, text: "agent edit" },
      { caller: "agent" },
    ),
  );
  expect(existsSync(file)).toBe(true);
  expect(await rules()).not.toContain("agent edit");
  done(await h.call("memory.convert", {}, { caller: "agent" }));
  await seed(3, "new-third", 2);
  expect(await rules()).not.toContain("new-third");
  expect(
    (
      await h.call(
        "memory.convert",
        { confirmRules: true },
        { caller: "agent" },
      )
    ).ok,
  ).toBe(false);
  live.on = true;
  expect(
    await h.call("memory.convert", {
      confirmRules: true,
      leaveOut: ["device/note-99"],
    }),
  ).toMatchObject({ ok: false, error: { code: "INPUT_INVALID" } });
  expect(asks).toHaveLength(0);
  writeFileSync(file, "{");
  const damaged = await rules();
  expect(damaged).toContain("Damaged memory-rules");
  expect(damaged).not.toContain("keep-this");
  done(
    await h.call("memory.convert", {
      confirmRules: true,
      leaveOut: ["device/note-2"],
    }),
  );
  expect(asks).toHaveLength(1);
  expect(asks[0]).toContain("keep-this");
  expect(asks[0]).toContain("new-third");
  expect(asks[0]).toMatch(/will stop loading[\s\S]*leave-this/);
  live.on = false;
  expect(await rules()).toContain("keep-this");
  expect(await rules()).not.toContain("leave-this");
  await seed(2, "leave-this", 1);
  expect(await rules()).not.toContain("leave-this");
}, 30000);
for (const mode of ["agent", "pipe", "background", "MCP"]) {
  test(
    "conversion refuses rule confirmation from " + mode,
    async () => {
      h = await openHarness(
        ["memory"],
        {},
        { terminal: terminal(mode !== "pipe", true) },
      );
      live.on = mode !== "background";
      if (mode === "agent") process.env.FORGE_AGENT = "1";
      const input = { confirmRules: true };
      const reply =
        mode === "MCP"
          ? await h.assembly.mcpCatalog.invoke({
              schemaVersion: "forge.invocation/1",
              requestId: "convert-mcp",
              op: "memory.convert",
              input,
              caller: "agent",
              context: h.deviceOnly(),
            })
          : await h.call("memory.convert", input);
      expect(reply).toMatchObject({
        ok: false,
        error: { code: "HUMAN_REQUIRED" },
      });
      expect(existsSync(join(h.deviceRoot, "memory-rules-device.strict"))).toBe(
        false,
      );
    },
    30000,
  );
}
for (const delays of [
  [20000],
  [61000],
  [20000, 20000, 20000],
  [20000, 61000],
]) {
  test(`each rule has its own minute for replies after ${delays.join(", ")} ms`, async () => {
    let elapsed = 0;
    const asks: string[] = [];
    const code = (ask: string, answer: string) => {
      elapsed += delays[asks.length]!;
      asks.push(ask);
      return Promise.resolve(answer);
    };
    h = await openHarness(
      ["memory"],
      {},
      { terminal: { ...terminal(true, true), code } },
    );
    const items = [];
    for (const i of delays.keys())
      items.push(await pendingItem(h, `Rule number ${i}`));
    const start = Date.now();
    const wall = spyOn(Date, "now").mockImplementation(() => start + elapsed);
    const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
    try {
      live.on = true;
      const reply = await h.call("memory.accept", { items });
      expect(asks).toHaveLength(items.length);
      for (const i of delays.keys())
        expect(asks[i]).toContain(`Rule number ${i}`);
      if (delays.includes(61000)) {
        expect(reply).toMatchObject({
          ok: false,
          error: { code: "HUMAN_REQUIRED" },
        });
        for (const { id } of items)
          expect(done(await h.call("memory.show", { id }))).toMatchObject({
            note: { status: "proposed" },
          });
      } else {
        expect(reply).toMatchObject({
          ok: true,
          result: {
            results: items.map(({ id }) => ({ id, status: "accepted" })),
          },
        });
      }
    } finally {
      clock.mockRestore();
      wall.mockRestore();
    }
  }, 30000);
}

test("the same project store at another path keeps its strict decision", async () => {
  h = await openHarness(["memory"], {}, { terminal: terminal(true, true) });
  const store = new LocalState(join(h.root, ".forge", "state.sqlite"));
  const actor = { kind: "agent" as const, id: "fixture" };
  const id = "0123456789abcdef";
  try {
    const owner = (await store.open(true))!;
    owner.put("forge/core-project", "identity", { id }, actor, {
      expectRevision: 0,
    });
    owner.put(
      "forge/memory",
      "note/000000001",
      {
        text: "left out at old path",
        tags: ["rule"],
        scope: "general",
        links: [],
        previous: [],
      },
      actor,
      { expectRevision: 0 },
    );
  } finally {
    await store.close();
  }
  live.on = true;
  const result = done(
    await h.call("memory.convert", {
      level: "project",
      confirmRules: true,
      leaveOut: ["project/" + id + "/note-1"],
    }),
  ) as { snapshot: { path: string } };
  live.on = false;
  const moved = await openHarness(
    ["memory"],
    {},
    { deviceRoot: h.deviceRoot, project: "moved" },
  );
  try {
    const security = storeSecurity();
    writePrivateFile(
      join(moved.root, ".forge", "state.sqlite"),
      readFileSync(result.snapshot.path),
      security ? securedFileOps(security) : undefined,
    );
    const packet = done(await moved.call("memory.rules", { notes: true })) as {
      text: { text: string };
    };
    expect(packet.text.text).toContain("1 rules await");
    expect(packet.text.text).not.toContain("left out at old path");
  } finally {
    await moved.close();
  }
}, 30000);

test("conversion uses the terminal caller's supplied environment", async () => {
  h = await openHarness(
    ["memory"],
    {},
    { terminal: terminal(true, true), providers: { env: {} } },
  );
  live.on = true;
  process.env.FORGE_AGENT = "1";
  expect(await h.call("memory.convert", { confirmRules: true })).toMatchObject({
    ok: true,
  });
}, 30000);

test("conversion presents foreign project stamps and remembers only kept rules under strict loading", async () => {
  const asks: string[] = [];
  h = await openHarness(
    ["memory"],
    {},
    {
      terminal: {
        ...terminal(true, true),
        code: (ask, code) => {
          asks.push(ask);
          return Promise.resolve(code);
        },
      },
    },
  );
  const store = new LocalState(join(h.root, ".forge", "state.sqlite"));
  const actor = { kind: "agent" as const, id: "fixture" };
  const id = "0123456789abcdef";
  try {
    const owner = (await store.open(true))!;
    owner.put("forge/core-project", "identity", { id }, actor, {
      expectRevision: 0,
    });
    for (const [i, text] of ["keep foreign", "omit foreign"].entries()) {
      owner.put(
        "forge/memory",
        "note/00000000" + (i + 1),
        {
          text,
          tags: ["rule"],
          scope: "general",
          links: [],
          previous: [],
          ruleStamp: JSON.stringify([text, ["rule"], "general", null]),
        },
        actor,
        { expectRevision: 0 },
      );
    }
  } finally {
    await store.close();
  }
  const preview = () =>
    h!.call("memory.convert", { level: "project", preview: true });
  expect(done(await preview())).toMatchObject({ counts: { rules: 2 } });
  live.on = true;
  done(
    await h.call("memory.convert", {
      level: "project",
      confirmRules: true,
      leaveOut: ["project/" + id + "/note-2"],
    }),
  );
  expect(asks[0]).toMatch(
    /keep foreign[\s\S]*will stop loading[\s\S]*omit foreign/,
  );
  const file = join(h.deviceRoot, "memory-rules-" + id);
  expect(existsSync(file + ".strict")).toBe(true);
  expect(
    Object.keys(
      JSON.parse(readFileSync(file, "utf8")) as Record<string, string>,
    ),
  ).toEqual(["note/000000001"]);
  const packet = JSON.stringify(
    done(await h.call("memory.rules", { notes: true })),
  );
  expect(packet).toContain("keep foreign");
  expect(packet).not.toContain("omit foreign");
  expect(done(await preview())).toMatchObject({ counts: { rules: 1 } });
}, 30000);

test("typed project accept, undo and move persist device digests", async () => {
  h = await openHarness(["memory"], {}, { terminal: terminal(true, true) });
  const item = await pendingItem(h, "project rule alpha", "project");
  const file = join(h.deviceRoot, "memory-rules-" + item.id.split("/")[1]);
  const check = async (count: number) => {
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<
      string,
      string
    >;
    expect(Object.keys(saved)).toHaveLength(count);
    for (const hash of Object.values(saved))
      expect(hash).toMatch(/^[a-f0-9]{64}$/);
    const packet = JSON.stringify(
      done(await h!.call("memory.rules", { notes: true })),
    );
    expect(packet).toContain("project rule alpha");
    if (count === 2) expect(packet).toContain("device beta");
  };
  live.on = true;
  done(await h.call("memory.accept", { items: [item] }));
  await check(1);
  done(await h.call("memory.forget", { id: item.id }));
  writeFileSync(file, "{}");
  done(await h.call("memory.forget", { id: item.id, undo: true }));
  await check(1);
  const other = await pendingItem(h, "device beta");
  done(await h.call("memory.accept", { items: [other] }));
  done(
    await h.call("memory.move", {
      id: other.id,
      to: "project",
      expectRevision: 2,
    }),
  );
  await check(2);
}, 30000);

test("retrying a settled move records the typed confirmation after a failed rule write", async () => {
  let codes = 0;
  h = await openHarness(
    ["memory"],
    {},
    {
      terminal: {
        ...terminal(true, true),
        code: (_ask, code) => {
          codes++;
          return Promise.resolve(code);
        },
      },
    },
  );
  const project = await pendingItem(h, "another rule", "project");
  const item = await pendingItem(h, "retry this rule");
  live.on = true;
  done(await h.call("memory.accept", { items: [item] }));
  const file = join(h.deviceRoot, "memory-rules-" + project.id.split("/")[1]);
  const move = () =>
    h!.call("memory.move", { id: item.id, to: "project", expectRevision: 2 });
  const before = codes;
  renameSync(file, file + ".saved");
  mkdirSync(file);
  const failed = await move();
  expect(failed).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_INVALID",
      message: expect.stringContaining(
        `memory-rules-${project.id.split("/")[1]}`,
      ) as unknown,
    },
  });
  expect(JSON.stringify(failed)).not.toContain(h.deviceRoot);
  const destination = project.id.replace(/note-1$/, "note-2");
  expect(done(await h.call("memory.show", { id: destination }))).toMatchObject({
    note: { text: { text: "retry this rule" }, revision: 1 },
  });
  rmdirSync(file);
  renameSync(file + ".saved", file);
  expect(done(await h.call("memory.show", { id: destination }))).toMatchObject({
    note: { text: { text: "retry this rule" }, revision: 1 },
  });
  const result = done(await move());
  expect(codes).toBe(before + 2);
  expect(result).toMatchObject({ to: destination });
  expect(
    JSON.stringify(done(await h.call("memory.rules", { notes: true }))),
  ).toContain("retry this rule");
}, 30000);

test("an unmarked project digest still loads until the owner leaves it out of strict conversion", async () => {
  const asks: string[] = [];
  h = await openHarness(
    ["memory"],
    {},
    {
      terminal: {
        ...terminal(true, true),
        code: (ask, code) => {
          asks.push(ask);
          return Promise.resolve(code);
        },
      },
    },
  );
  const text = "kept from before";
  const item = await pendingItem(h, text, "project");
  live.on = true;
  done(await h.call("memory.accept", { items: [item] }));
  const file = join(h.deviceRoot, "memory-rules-" + item.id.split("/")[1]);
  const stamp = JSON.stringify([text, ["rule"], null, null]);
  writeFileSync(
    file,
    JSON.stringify({
      "note/000000001": createHash("sha256").update(stamp).digest("hex"),
    }),
  );
  const rules = async () =>
    JSON.stringify(done(await h!.call("memory.rules", { notes: true })));
  expect(await rules()).toContain(text);
  expect(
    done(await h.call("memory.convert", { level: "project", preview: true })),
  ).toMatchObject({ counts: { rules: 1 } });
  done(
    await h.call("memory.convert", {
      level: "project",
      confirmRules: true,
      leaveOut: [item.id],
    }),
  );
  expect(asks.at(-1)).toContain(text);
  expect(await rules()).not.toContain(text);
  writeFileSync(
    file,
    JSON.stringify({
      "note/000000001": createHash("sha256").update(stamp).digest("hex"),
    }),
  );
  expect(await rules()).not.toContain(text);
}, 30000);
