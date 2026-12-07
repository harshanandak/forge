import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import { approvalReply } from "../../fixtures/owner-approval.mjs";
import { openLocalCli } from "../../local-cli.ts";
import { accepted, blockSchema, loadEntry, memoryState } from "./lib.ts";

const bin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");

test("integration: built CLI loads moved project notes and resolves old ids once", async () => {
  const node = Bun.which("node");
  if (!node) throw new Error("Node is required");
  const root = mkdtempSync(join(tmpdir(), "forge-moved-"));
  const project = join(root, "forge-new");
  const outside = join(root, "outside");
  const device = join(root, "device");
  const env = {
    ...process.env,
    FORGE_DEVICE_ROOT: device,
    FORGE_DEVICE_ID: "moved-test",
    FORGE_SESSION: "moved-test",
  };
  let localSession: Awaited<ReturnType<typeof openLocalCli>> | undefined;
  try {
    mkdirSync(join(project, ".forge"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(
      join(project, "package.json"),
      '{"name":"moved-test","private":true}',
    );
    writeFileSync(
      join(project, ".forge/config.yaml"),
      "schemaVersion: forge.config/1\nblocks:\n  memory:\n    source:\n      builtin: forge/memory\n",
    );
    const git = spawnSync("git", ["init", "--quiet"], {
      cwd: project,
      env,
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
    expect(git.status, git.stderr).toBe(0);
    // Confirm Node sees the temporary root before the first memory write.
    const checked = spawnSync(
      node,
      ["-e", "console.log(process.env.FORGE_DEVICE_ROOT)"],
      {
        cwd: project,
        env,
        encoding: "utf8",
        timeout: 30_000,
        windowsHide: true,
      },
    );
    console.log(`FORGE_DEVICE_ROOT=${checked.stdout.trim()}`);
    expect(checked.status).toBe(0);
    expect(checked.stdout.trim()).toBe(device);
    function raw(verb: string, input: object, cwd = project) {
      return spawnSync(
        node!,
        [bin, "memory", verb, "--input", JSON.stringify(input)],
        { cwd, env, encoding: "utf8", timeout: 30_000, windowsHide: true },
      );
    }
    function cli(verb: string, input: object, cwd = project): unknown {
      const run = raw(verb, input, cwd);
      expect(run.status, run.stderr || run.stdout).toBe(0);
      const result = JSON.parse(run.stdout) as ResultEnvelope;
      if (!result.ok) throw new Error(JSON.stringify(result));
      return result.result;
    }
    localSession = await openLocalCli(project, device, env);
    async function localRaw(verb: string, input: object) {
      if (localSession === undefined) throw new Error("local CLI unavailable");
      return localSession.run([
        "memory",
        verb,
        "--input",
        JSON.stringify(input),
      ]);
    }
    async function local(verb: string, input: object): Promise<unknown> {
      const run = await localRaw(verb, input);
      expect(run.status, run.stdout).toBe(0);
      const result = JSON.parse(run.stdout) as ResultEnvelope;
      if (!result.ok) throw new Error(JSON.stringify(result));
      return result.result;
    }
    const old = (await local("add", {
      level: "device",
      scope: "forge",
      text: "moved rule",
      tags: ["rule", "on:deploy"],
    })) as { id: string };
    const foreign = (await local("add", {
      level: "device",
      scope: "other",
      text: "foreign rule",
      tags: ["rule", "on:deploy"],
    })) as { id: string };
    // Owner-tagged adds are only proposed: the owner's relayed accept makes them served rules.
    const items = await Promise.all(
      [old.id, foreign.id].map(async (id) => {
        const shown = (await local("show", { id })) as {
          note: { revision: number; text: { text: string } };
        };
        return {
          id,
          revision: shown.note.revision,
          text: shown.note.text.text,
        };
      }),
    );
    const claim = { by: "owner", quote: "Accept these rules." };
    const asked = JSON.parse(
      (await localRaw("accept", { items, approval: claim })).stdout,
    ) as ResultEnvelope;
    await local("accept", {
      items,
      approval: approvalReply(
        asked,
        { harness: "fixture", thread: "fixture" },
        claim.quote,
      ),
    });
    const moved = (await local("move", {
      id: old.id,
      to: "project",
      expectRevision: 2,
    })) as { to: string };
    expect(await local("scope", {})).toEqual({ scope: "forge-new" });
    const rules = (await local("rules", {})) as { text: { text: string } };
    expect(rules.text.text).toContain("forge-new 1");
    const start = (await local("rules", { notes: true })) as {
      text: { text: string };
    };
    expect(start.text.text).toContain("moved rule");
    expect(start.text.text).not.toContain("foreign rule");
    for (const ids of [[moved.to], [old.id], [old.id, moved.to]]) {
      const attached = cli("attach", { ids }) as {
        receipt: { selected: { id: string; movedFrom?: string }[] };
      };
      expect(attached.receipt.selected).toHaveLength(1);
      expect(attached.receipt.selected[0]!.id).toBe(moved.to);
      if (ids.includes(old.id))
        expect(attached.receipt.selected[0]!.movedFrom).toBe(old.id);
    }
    const shown = cli("show", { id: old.id });
    expect(shown).toMatchObject({
      status: "found",
      note: {
        id: moved.to,
        movedFrom: old.id,
        scope: "forge",
        text: { text: "moved rule" },
      },
    });
    const pointer = cli("show", { id: old.id }, outside) as { next: string };
    expect(pointer).toMatchObject({ status: "moved", to: moved.to });
    expect(pointer.next).toContain(moved.to.split("/")[1]!);
    const second = (await local("add", {
      level: "device",
      text: "second moved",
    })) as { id: string };
    await local("move", { id: second.id, to: "project", expectRevision: 1 });
    const unresolved = cli(
      "attach",
      { ids: [second.id, old.id, second.id] },
      outside,
    ) as { receipt: { moved: { id: string }[] } };
    expect(unresolved.receipt.moved.map((note) => note.id)).toEqual([
      second.id,
      old.id,
    ]);
    const linker = (await local("add", {
      level: "device",
      text: "linker",
      links: [old.id],
    })) as { id: string };
    const links = (await local("show", { id: linker.id })) as {
      note: { links: string[] };
    };
    expect(links.note.links).toEqual([old.id]);
    expect(cli("show", { id: links.note.links[0] })).toEqual(shown);
    expect(
      JSON.stringify(cli("attach", { ids: [foreign.id], labels: ["deploy"] })),
    ).not.toContain("foreign rule");
    const back = (await local("move", {
      id: moved.to,
      to: "device",
      expectRevision: 1,
    })) as { to: string };
    expect(cli("show", { id: old.id })).toMatchObject({
      status: "moved",
      to: back.to,
    });
    expect(cli("attach", { ids: [old.id] })).toMatchObject({
      receipt: { selected: [], moved: [{ to: back.to }] },
    });
    console.log(
      "PASS moved rules, start packet, attach by both ids, show, no-project pointer, links, one-hop limit, device filter",
    );
  } finally {
    try {
      await localSession?.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 60_000);

const projectId = "0123456789abcdef";
const destination = `project/${projectId}/note-1`;

async function setup() {
  const project = memoryState();
  const device = memoryState(undefined, {
    inProject: true,
    defaultScope: "forge-new",
    project: () =>
      Promise.resolve({
        identity: { id: projectId, name: "forge-new" },
        projectId,
        state: project,
      }),
  });
  const entry = loadEntry("memory");
  const services = { state: device, levels: device };
  const call = (op: string, input: object) => entry[op]!({ input, services });
  const at = new Date().toISOString();
  device.put(
    "note/000000001",
    {
      text: "moved rule",
      createdAt: at,
      changedAt: at,
      textAt: at,
      scope: "forge",
      tags: ["rule", "on:deploy"],
      links: [],
      previous: [],
    },
    { expectRevision: 0 },
  );
  device.put("meta/note-counter", { last: 1 }, { expectRevision: 0 });
  await call("memory.move", {
    id: "device/note-1",
    to: "project",
    expectRevision: 1,
  });
  return { project, device, entry, services, call };
}

test("rules count a moved project note with its old scope", async () => {
  const { call } = await setup();
  const pointer = (await call("memory.rules", {})) as {
    text: { text: string };
  };
  expect(pointer.text.text).toContain("forge-new 1");
}, 30_000);

test("the start packet includes a moved project rule with its old scope", async () => {
  const { call } = await setup();
  const packet = (await call("memory.rules", { notes: true })) as {
    text: { text: string };
    receipt: { selected: { id: string }[] };
  };
  expect(packet.receipt.selected.map((n) => n.id)).toEqual([destination]);
  expect(packet.text.text).toContain("moved rule");
}, 30_000);

for (const input of [
  { ids: [destination] },
  { ids: ["device/note-1"] },
  { labels: ["deploy"] },
]) {
  test(`attach selects a moved project note by ${JSON.stringify(input)}`, async () => {
    const { call, device, project } = await setup();
    const before = device.counts.get + project.counts.get;
    const attached = (await call("memory.attach", input)) as {
      receipt: { selected: { id: string; movedFrom?: string }[] };
    };
    expect(attached.receipt.selected).toHaveLength(1);
    expect(attached.receipt.selected[0]!.id).toBe(destination);
    if ("ids" in input && input.ids[0] === "device/note-1")
      expect(attached.receipt.selected[0]!.movedFrom).toBe("device/note-1");
    expect(device.counts.get + project.counts.get - before).toBe(
      "ids" in input && input.ids[0] === "device/note-1" ? 1 : 0,
    );
  }, 30_000);
}

test("attach accepts its unchanged moved selection as seen and suppresses the note", async () => {
  const { call } = await setup();
  const attached = JSON.parse(
    JSON.stringify(await call("memory.attach", { ids: ["device/note-1"] })),
  ) as {
    receipt: {
      selected: {
        id: string;
        movedFrom?: string;
        revision: number;
        scope: string;
        reasons: string[];
      }[];
    };
  };
  expect(attached.receipt.selected).toEqual([
    {
      id: destination,
      movedFrom: "device/note-1",
      revision: 1,
      scope: "forge",
      reasons: ["asked"],
    },
  ]);
  const input = {
    ids: ["device/note-1"],
    seen: attached.receipt.selected,
  };
  expect(blockSchema("memory", "attach.input.json")(input)).toEqual([]);
  const replay = (await call("memory.attach", input)) as {
    text: { text: string };
    receipt: { selected: unknown[]; omitted: unknown[] };
  };
  expect(replay.receipt.selected).toEqual([]);
  expect(replay.receipt.omitted).toEqual([
    {
      id: destination,
      movedFrom: "device/note-1",
      revision: 1,
      scope: "forge",
      reason: "seen",
    },
  ]);
  expect(replay.text.text).not.toContain("moved rule");
}, 30_000);

test("show follows one moved hop with exactly one extra record read", async () => {
  const { call, device, project } = await setup();
  const before = device.counts.get + project.counts.get;
  expect(await call("memory.show", { id: "device/note-1" })).toMatchObject({
    status: "found",
    note: {
      id: destination,
      movedFrom: "device/note-1",
      text: { text: "moved rule" },
    },
  });
  expect(device.counts.get + project.counts.get - before).toBe(2);
  const direct = device.counts.get + project.counts.get;
  await call("memory.show", { id: destination });
  expect(device.counts.get + project.counts.get - direct).toBe(1);
}, 30_000);

test("attaching a moved legacy note adds only the destination read, without repeating history reads", async () => {
  const { call, device, project } = await setup();
  project.put(
    "note/000000001",
    {
      text: "legacy moved rule",
      scope: "forge",
      tags: ["rule"],
      links: [],
      previous: [],
    },
    { expectRevision: 1 },
  );
  const reads = () =>
    device.counts.get +
    project.counts.get +
    device.counts.history +
    project.counts.history;
  const direct = reads();
  await call("memory.attach", { ids: [destination] });
  const baseline = reads() - direct;
  const old = reads();
  await call("memory.attach", { ids: ["device/note-1"] });
  expect(reads() - old).toBe(baseline + 1);
}, 30_000);

test("outside the destination project show and attach keep a pointer with a next step", async () => {
  const { entry, device } = await setup();
  for (const inProject of [false, true]) {
    const levels = memoryState(undefined, { inProject });
    const services = { state: device, levels };
    const pointer = (await entry["memory.show"]!({
      input: { id: "device/note-1" },
      services,
    })) as { next: string };
    expect(pointer).toMatchObject({ status: "moved", to: destination });
    expect(pointer.next).toContain(projectId);
    const attached = (await entry["memory.attach"]!({
      input: { ids: ["device/note-1"] },
      services,
    })) as {
      receipt: { moved: { to: string; next: string }[] };
    };
    expect(attached.receipt.moved[0]).toMatchObject({
      to: destination,
      next: pointer.next,
    });
  }
}, 30_000);

test("attach returns unresolved moved pointers once in requested id order", async () => {
  const { call, entry, device } = await setup();
  await call("memory.add", {
    level: "device",
    scope: "general",
    text: "live note",
  });
  for (const number of [3, 4]) {
    await call("memory.add", { level: "device", text: `moved note ${number}` });
    await call("memory.move", {
      id: `device/note-${number}`,
      to: "project",
      expectRevision: 1,
    });
  }
  const services = {
    state: device,
    levels: memoryState(undefined, { inProject: false }),
  };
  for (const [requested, moved, selected] of [
    [[4, 3, 1], [4, 3, 1], []],
    [[4, 99, 3, 2, 4, 1], [4, 3, 1], [2]],
    [[3, 1, 3, 99], [3, 1], []],
  ] as const) {
    const attached = (await entry["memory.attach"]!({
      input: { ids: requested.map((number) => `device/note-${number}`) },
      services,
    })) as {
      receipt: {
        moved: { id: string }[];
        selected: { id: string }[];
      };
    };
    expect(attached.receipt.moved.map((note) => note.id)).toEqual(
      moved.map((number) => `device/note-${number}`),
    );
    expect(attached.receipt.selected.map((note) => note.id)).toEqual(
      selected.map((number) => `device/note-${number}`),
    );
  }
}, 30_000);

test("a device note's unchanged old-id link resolves to the moved project note", async () => {
  const { call } = await setup();
  const added = (await call("memory.add", {
    level: "device",
    text: "linker",
    links: ["device/note-1"],
  })) as { id: string };
  const linker = (await call("memory.show", { id: added.id })) as {
    note: { links: string[] };
  };
  expect(linker.note.links).toEqual(["device/note-1"]);
  expect(await call("memory.show", { id: linker.note.links[0] })).toMatchObject(
    {
      status: "found",
      note: { id: destination, movedFrom: "device/note-1" },
    },
  );
}, 30_000);

test("a second moved tombstone returns its pointer without following again", async () => {
  const { call, project, device } = await setup();
  const record = project.get("note/000000001")!;
  project.put(
    record.key,
    {
      text: "",
      tags: [],
      links: [],
      previous: [],
      deleted: true,
      movedTo: "device/note-1",
    },
    { expectRevision: record.revision },
  );
  const before = device.counts.get + project.counts.get;
  expect(await call("memory.show", { id: "device/note-1" })).toMatchObject({
    status: "moved",
    to: "device/note-1",
  });
  expect(device.counts.get + project.counts.get - before).toBe(2);
  expect(await call("memory.attach", { ids: ["device/note-1"] })).toMatchObject(
    {
      receipt: { selected: [], moved: [{ to: "device/note-1" }] },
    },
  );
}, 30_000);

test("other device scopes stay excluded from rules and attachment", async () => {
  const { call } = await setup();
  const other = await accepted<{ id: string }>(call, {
    level: "device",
    scope: "other",
    text: "foreign rule",
    tags: ["rule", "on:deploy"],
  });
  expect(
    JSON.stringify(await call("memory.rules", { notes: true })),
  ).not.toContain("foreign rule");
  expect(
    JSON.stringify(
      await call("memory.attach", { ids: [other.id], labels: ["deploy"] }),
    ),
  ).not.toContain("foreign rule");
}, 30_000);
