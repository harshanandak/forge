import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { existsSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_MARKERS } from "../../src/assembly/identity.ts";
import { LocalState } from "../../src/assembly/state.ts";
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

test("attended accept and reject receive the original note text as one quoted fragment", async () => {
  const asks: string[] = [];
  const tty = terminal(true, true);
  const confirm = (_op: string, ask: string) => {
    asks.push(ask);
    return Promise.resolve(true);
  };
  h = await openHarness(["memory"], {}, { terminal: { ...tty, confirm } });
  const text = 'Keep\r\nthe full text. "\\u0009\t\u{e0001}';
  for (const op of ["memory.accept", "memory.reject"]) {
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
    const status = op === "memory.accept" ? "accepted" : "rejected";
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
    '    "memory.reject: Keep\\u000d\\u000athe full text. \\"\\\\u0009\\u0009\\udb40\\udc01"',
  ]);
}, 30_000);

const attendedCases = [
  ["accept", "attended"],
  ["reject", "attended"],
  ["accept", "owner claim"],
  ["accept", "piped"],
  ["reject", "piped"],
  ["reject", "honest"],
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

test("reads preserve old rules and the first write freezes their contents", async () => {
  h = await openHarness(["memory"]);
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
  await seed(3, "new-third", 2);
  expect(await rules()).not.toContain("new-third");
  await seed(4, "new-fourth", 0);
  expect(await rules()).not.toContain("new-fourth");
  expect(await rules()).toContain("keep-this");
  writeFileSync(file + ".strict", "");
  expect(await rules()).not.toContain("keep-this");
  unlinkSync(file + ".strict");
  writeFileSync(file, "{");
  const damaged = await rules();
  expect(damaged).toContain("Damaged memory-rules");
  expect(damaged).not.toContain("keep-this");
}, 30000);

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
