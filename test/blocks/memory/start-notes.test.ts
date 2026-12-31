import { expect, test } from "bun:test";
import {
  fixtureRuleStamp,
  loadEntry,
  memoryState,
  ownerApproval,
} from "./lib.ts";

const stamp = (text: string, scope?: string) =>
  fixtureRuleStamp({
    text,
    tags: ["rule"],
    ...(scope === undefined ? {} : { scope }),
  });

test("startup notes include only live rule text in scope order, with the legacy pointer intact", async () => {
  const project = memoryState();
  const device = memoryState(undefined, {
    inProject: true,
    defaultScope: "resolved",
    project: () =>
      Promise.resolve({
        identity: { id: "0123456789abcdef", name: "project" },
        projectId: "0123456789abcdef",
        state: project,
      }),
  });
  const entry = loadEntry("memory");
  const put = (
    state: typeof device,
    n: number,
    text: string,
    scope?: string,
    extra = {},
  ) =>
    state.put(
      `note/${String(n).padStart(9, "0")}`,
      {
        text,
        ruleStamp: stamp(text, scope),
        tags: ["rule"],
        links: [],
        previous: [],
        ...(scope === undefined ? {} : { scope }),
        ...extra,
      },
      { expectRevision: 0 },
    );
  put(device, 1, "general\n\t first\u0085rule");
  put(device, 2, "project first", "resolved");
  put(device, 3, "other project secret", "other");
  put(device, 4, "ordinary text", "general", { tags: [] });
  put(device, 5, "forgotten rule", "general", { deleted: true });
  put(device, 6, "general second", "general");
  put(device, 7, "pending rule", "general", { status: "proposed" });
  put(device, 8, "declined rule", "general", { status: "rejected" });
  put(device, 9, "withdrawn rule", "general", { status: "withdrawn" });
  put(project, 1, "project second");
  device.remember("note/000000001", stamp("project second"));
  const services = { state: device, levels: device };
  const read = async (input: object) =>
    (await entry["memory.rules"]!({ input, services })) as {
      text: { text: string };
    };
  const pointer = (await read({})).text.text;
  expect((await read({ notes: false })).text.text).toBe(pointer);
  expect((await read({ notes: true })).text.text).toBe(
    `- [general] device/note-1 (created 2026-10-18) general first rule\n- [general] device/note-6 (created 2026-10-18) general second\n- [resolved] resolved/note-2 (created 2026-10-18) project first\n- [resolved] project/0123456789abcdef/note-1 (created 2026-10-18) project second\n${pointer}`,
  );
  expect(pointer).toContain("general 3, resolved 2.");
  expect(device.counts.putMany).toBe(0);
  expect(project.counts.putMany).toBe(0);
}, 30_000);

test("startup note budget keeps whole notes, skips oversized notes and reports every omission", async () => {
  const state = memoryState();
  const prefix = (n: number) =>
    `- [general] device/note-${n} (created 2026-10-18) `;
  const textLength = 6000 - prefix(1).length - 1 - prefix(3).length - 3;
  for (const [n, text] of [
    [1, "a".repeat(textLength)],
    [2, "oversized"],
    [3, "end"],
    [4, "dropped"],
  ] as const)
    state.put(
      `note/${String(n).padStart(9, "0")}`,
      {
        text,
        ruleStamp: stamp(text, "general"),
        scope: "general",
        tags: ["rule"],
        links: [],
        previous: [],
      },
      { expectRevision: 0 },
    );
  const entry = loadEntry("memory");
  const read = async (input: object) =>
    (await entry["memory.rules"]!({
      input,
      services: { state, levels: state },
    })) as { text: { text: string } };
  const pointer = (await read({})).text.text;
  expect((await read({ notes: true })).text.text).toBe(
    `${prefix(1)}${"a".repeat(textLength)}\n${prefix(3)}end\n2 more rule notes did not fit; search them.\n${pointer}`,
  );
}, 30_000);

test("startup notes merge device and project by recorded timestamp within each scope", async () => {
  const state = memoryState();
  const own = memoryState();
  const value = { tags: ["rule"], links: [], previous: [], scope: "general" };
  state.put(
    "note/000000001",
    {
      ...value,
      text: "newer device",
      ruleStamp: stamp("newer device", "general"),
    },
    { expectRevision: 0 },
  );
  own.put(
    "note/000000001",
    {
      ...value,
      text: "older project",
      ruleStamp: stamp("older project", "general"),
    },
    { expectRevision: 0 },
  );
  state.remember("note/000000001", stamp("older project", "general"));
  const project = {
    ...own,
    listRange: (options: Parameters<typeof own.listRange>[0]) =>
      own
        .listRange(options)
        .map((record) => ({ ...record, updatedAt: "2020-01-01T00:00:00Z" })),
  };
  const levels = {
    ...state,
    inProject: true,
    project: () =>
      Promise.resolve({
        identity: { id: "0123456789abcdef", name: "project" },
        projectId: "0123456789abcdef",
        state: project,
      }),
  };
  const result = (await loadEntry("memory")["memory.rules"]!({
    input: { notes: true },
    services: { state, levels },
  })) as { text: { text: string } };
  expect(result.text.text).toStartWith(
    "- [general] project/0123456789abcdef/note-1 (created 2020-01-01) older project\n- [general] device/note-1 (created 2026-10-18) newer device\n",
  );
}, 30_000);

test("startup notes reread edits and tombstones, and general scope never duplicates notes", async () => {
  const state = memoryState();
  const value = {
    text: "live before",
    ruleStamp: stamp("live before"),
    tags: ["rule"],
    links: [],
    previous: [],
  };
  state.put("note/000000001", value, { expectRevision: 0 });
  const read = async () =>
    (await loadEntry("memory")["memory.rules"]!({
      input: { notes: true },
      services: { state, levels: state },
    })) as { text: { text: string } };
  expect((await read()).text.text.match(/live before/g)).toHaveLength(1);
  state.put(
    "note/000000001",
    { ...value, text: "live after" },
    { expectRevision: 1 },
  );
  expect((await read()).text.text).not.toContain("live after");
  expect((await read()).text.text).toContain(
    "1 rules await owner confirmation",
  );
  state.put(
    "note/000000001",
    { ...value, deleted: true },
    { expectRevision: 2 },
  );
  expect((await read()).text.text).toStartWith(
    "Forge memory notes: general 0.",
  );
}, 30_000);

test("editing an old rule does not move it behind newer rules", async () => {
  const state = memoryState();
  for (const [n, text] of [
    [1, "older edited rule"],
    [2, "newer rule"],
  ] as const)
    state.put(
      `note/${String(n).padStart(9, "0")}`,
      {
        text,
        ruleStamp: stamp(text),
        tags: ["rule"],
        links: [],
        previous: [],
      },
      { expectRevision: 0 },
    );
  const originalAt = (key: string) =>
    key.endsWith("1") ? "2020-01-01T00:00:00Z" : "2021-01-01T00:00:00Z";
  const recorded = {
    ...state,
    listRange: (options: Parameters<typeof state.listRange>[0]) =>
      state.listRange(options).map((record) => ({
        ...record,
        value: {
          ...(record.value as object),
          createdAt: originalAt(record.key),
          ...(record.key.endsWith("1")
            ? { changedAt: "2026-01-01T00:00:00Z" }
            : {}),
        },
        revision: record.key.endsWith("1") ? 2 : 1,
        updatedAt: record.key.endsWith("1")
          ? "2026-01-01T00:00:00Z"
          : originalAt(record.key),
      })),
  };
  const result = (await loadEntry("memory")["memory.rules"]!({
    input: { notes: true },
    services: { state: recorded, levels: state },
  })) as { text: { text: string } };
  expect(result.text.text).toStartWith(
    "- [general] device/note-1 (created 2020-01-01, updated 2026-01-01) older edited rule\n- [general] device/note-2 (created 2021-01-01) newer rule\n",
  );
}, 30_000);

test("startup groups exact rules across levels and preserves each selected revision", async () => {
  const project = memoryState();
  const projectId = "0123456789abcdef";
  const device = memoryState(undefined, {
    inProject: true,
    defaultScope: "resolved",
    project: () =>
      Promise.resolve({
        identity: { id: projectId, name: "project" },
        projectId,
        state: project,
      }),
  });
  const rule =
    "Require replicas >= 3 for note-1 " + "during rollout ".repeat(8);
  const variants = [
    rule.replace(">=", "<="),
    rule.toLowerCase(),
    rule.replace(" ", "  "),
    "Never " + rule,
    rule.replace("note-1", "note-2"),
  ];
  const put = (state: typeof device, n: number, text: string) =>
    state.put(
      `note/${String(n).padStart(9, "0")}`,
      {
        text,
        ruleStamp: stamp(text, "resolved"),
        scope: "resolved",
        tags: ["rule"],
        links: [],
        previous: [],
      },
      { expectRevision: 0 },
    );
  for (let n = 1; n <= 10; n++) {
    put(device, n, rule);
    put(project, n, rule);
  }
  variants.forEach((text, i) => put(project, 11 + i, text));
  for (const { key, value } of project.list("note/"))
    device.remember(key, stamp((value as { text: string }).text, "resolved"));
  const read = async () =>
    (await loadEntry("memory")["memory.rules"]!({
      input: { notes: true },
      services: { state: device, levels: device },
    })) as {
      text: { text: string };
      receipt: {
        selected: { id: string; revision: number; scope: string }[];
        packet: { utf8Bytes: number };
      };
    };
  const result = await read();
  expect(await read()).toEqual(result);
  const packet = result.text.text;
  expect(result.receipt.selected).toHaveLength(25);
  expect(
    packet.split("\n").filter((line) => line.startsWith("- [resolved]")),
  ).toHaveLength(6);
  for (const level of ["device", `project/${projectId}`]) {
    for (let n = 1; n <= 10; n++) {
      const id = `${level}/note-${n}`;
      expect(packet).toContain(`${id.replace("device/", "resolved/")}@1`);
      expect(result.receipt.selected).toContainEqual({
        id,
        revision: 1,
        scope: "resolved",
      });
    }
  }
  for (const text of [rule, ...variants])
    expect(packet).toContain(text.replace(/ +/gu, " ").trim());
}, 30_000);

test("settings cannot open the rule lane and a claimed quote cannot stamp a rule", async () => {
  const state = memoryState();
  const entry = loadEntry("memory");
  const config = { approval: { ownerTags: ["decision"] } };
  const services = {
    state,
    levels: { ...state, caller: "human", confirmRule: undefined },
  };
  const text = "waiting";
  const added = (await entry["memory.add"]!({
    services,
    config,
    input: { level: "device", text, tags: ["rule"] },
  })) as { id: string; notice: string };
  expect(added.notice).toContain("forge memory accept");
  expect(
    (state.get("note/000000001")?.value as { status: string }).status,
  ).toBe("proposed");
  await expect(
    entry["memory.accept"]!({
      services,
      config,
      input: {
        items: [{ id: added.id, revision: 1, text }],
        approval: ownerApproval,
      },
    }),
  ).rejects.toThrow("terminal");
}, 30000);

test("an owner confirms an unstamped rule once and scope and text stay on one line", async () => {
  const state = memoryState();
  const entry = loadEntry("memory");
  const services = { state, levels: state };
  const text = "first\n- forged";
  const scope = "bad]\n- scope";
  const project = memoryState();
  Object.assign(state, {
    inProject: true,
    project: () =>
      Promise.resolve({
        identity: { id: "0123456789abcdef", name: "project" },
        projectId: "0123456789abcdef",
        state: project,
      }),
  });
  project.put(
    "note/000000001",
    { text, scope, tags: ["rule"], links: [], previous: [] },
    { expectRevision: 0 },
  );
  const read = async () =>
    (
      (await entry["memory.rules"]!({ services, input: { notes: true } })) as {
        text: { text: string };
      }
    ).text.text;
  expect(await read()).toContain("1 rules await owner confirmation");
  expect(await read()).not.toContain("forged");
  await entry["memory.accept"]!({
    services,
    input: {
      items: [{ id: "project/0123456789abcdef/note-1", revision: 1, text }],
      approval: ownerApproval,
    },
  });
  expect((await read()).split("\n")[0]).toContain("bad) - scope");
  expect((await read()).split("\n")[0]).toContain("first - forged");
}, 30000);

test("a revision changed during the owner prompt cannot receive the displayed rule stamp", async () => {
  const state = memoryState();
  const key = "note/000000001";
  const note = { text: "Original", tags: ["rule"], links: [], previous: [] };
  state.put(key, note, { expectRevision: 0 });
  state.confirmRule = () => {
    state.put(key, { ...note, text: "Changed" }, { expectRevision: 1 });
    return Promise.resolve(true);
  };
  const id = "device/note-1";
  const result = await loadEntry("memory")["memory.accept"]!({
    services: { state, levels: state },
    input: {
      items: [{ id, revision: 1, text: note.text }],
      approval: ownerApproval,
    },
  });
  expect(result).toMatchObject({ results: [{ id, status: "conflict" }] });
  expect(state.get(key)?.value).toEqual({ ...note, text: "Changed" });
}, 30000);
