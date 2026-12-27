import { expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LocalState } from "../../src/assembly/state.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { openHarness } from "../blocks/memory/lib.ts";
import { relay } from "../fixtures/owner-approval.ts";
import {
  A,
  B,
  done,
  FOLDER,
  forgetNotes,
  human,
  ID,
  NOTES,
  notes,
  ONE,
  sandbox,
  storeText,
  TWO,
  withTrustStore,
  type Project,
} from "./block-source-note.fixture.ts";

setDefaultTimeout(120_000);

const row = { key: "row", text: "from a" };
const REFUSED = { ok: false, error: { code: "BLOCK_SOURCE_CHANGED" } };
const NO_IDENTITY = {
  ok: false,
  error: {
    code: "UNAVAILABLE",
    repair: "Run forge project init, then retry.",
  },
};

function expectNamed(reply: ResultEnvelope, project: Project) {
  expect(reply).toMatchObject(REFUSED);
  const text = JSON.stringify(reply);
  expect(text).toContain("package notes-a");
  expect(text).toContain("package notes-b");
  expect(text).toContain("block admit sha256:");
  expect(text).not.toContain(project.root);
  expect(text).not.toContain(project.deviceRoot);
}

for (const [name, options, suffix] of [
  ["project records", {}, ""],
  ["device-wide records", { contexts: ["device"] }, "-device"],
  ["async project records", { state: "forge.state@2" }, ""],
  ["device project records", { state: "forge.device-project-state@1" }, ""],
] as const)
  test(`a package swapped for another with the same id is refused reads and writes of ${name}`, async () => {
    await sandbox(async ({ open, deviceRoot }) => {
      const project = open("one", ONE);
      await project.install(A, options);
      done(await project.call(`notes.save${suffix}`, row));
      const where = suffix ? "device" : ONE;
      expect(await notes(deviceRoot)).toEqual({
        [`${where}:${ID}`]: ["package:notes-a"],
      });
      project.use(B, options);
      expect(await project.digest(B)).toBe(await project.digest(A));
      expectNamed(await project.call(`notes.read${suffix}`, row), project);
      expectNamed(
        await project.call(`notes.save${suffix}`, { ...row, text: "b" }),
        project,
      );
      project.use(A);
      expect(done(await project.call(`notes.read${suffix}`, row)).value).toBe(
        "from a",
      );
    });
  });

test("the project level of forge.project-state is refused to another source", async () => {
  await sandbox(async ({ open }) => {
    const project = open("one", ONE);
    const options = {
      contexts: ["device"],
      levels: "forge.project-state@1",
    } as const;
    await project.install(A, options);
    done(await project.call("notes.save-device", { ...row, level: true }));
    project.use(B, options);
    for (const op of ["notes.read-device", "notes.save-device"])
      expectNamed(await project.call(op, { ...row, level: true }), project);
  });
});

test("two processes writing first at once leave one source in the note and refuse the other", async () => {
  await sandbox(async ({ open, dir, deviceRoot }) => {
    const device = { contexts: ["device"] } as const;
    const one = open("one", ONE);
    const two = open("two", TWO);
    await one.install(A, device);
    two.use(B, device);
    await two.confirm(B);
    for (let round = 0; round < 3; round++) {
      await forgetNotes(deviceRoot);
      const go = join(dir, `go-${round}`);
      const racers = [
        [one.root, "notes-a"],
        [two.root, "notes-b"],
      ].map(([root, name]) => {
        const ready = join(dir, `ready-${round}-${name}`);
        const child = Bun.spawn(
          [
            process.execPath,
            join(import.meta.dirname, "block-source-note-racer.ts"),
            root!,
            deviceRoot,
            ready,
            go,
            name!,
          ],
          { stdout: "pipe", stderr: "inherit" },
        );
        return { name, ready, child };
      });
      while (!racers.every(({ ready }) => existsSync(ready)))
        await Bun.sleep(5);
      writeFileSync(go, "");
      const replies = await Promise.all(
        racers.map(async ({ name, child }) => ({
          name,
          reply: JSON.parse(
            await new Response(child.stdout).text(),
          ) as ResultEnvelope,
        })),
      );
      const won = replies.filter(({ reply }) => reply.ok);
      expect(won).toHaveLength(1);
      expect(replies.find(({ reply }) => !reply.ok)?.reply).toMatchObject(
        REFUSED,
      );
      expect(await notes(deviceRoot)).toEqual({
        [`device:${ID}`]: [`package:${won[0]!.name}`],
      });
    }
  });
});

test("a project write refused by the cloud check leaves no note", async () => {
  await sandbox(async ({ open, deviceRoot }) => {
    const project = open("one", ONE);
    await project.install(A);
    writeFileSync(
      join(project.root, ".forge", "cloud.json"),
      JSON.stringify({
        schema: 1,
        identity: ONE,
        origin: "https://cloud.example",
        project: "sample-project",
      }),
    );
    expect(await project.call("notes.save", row)).toMatchObject({
      ok: false,
      error: {
        message: expect.stringContaining("connected to Forge cloud") as string,
      },
    });
    expect(await notes(deviceRoot)).toEqual({});
  });
});

test("removing a block keeps its note, so another source stays refused", async () => {
  await sandbox(async ({ open }) => {
    const project = open("one", ONE);
    await project.install(A);
    done(await project.call("notes.save", row));
    done(await project.call("block.remove", { name: "notes" }));
    project.use(undefined);
    project.use(B, {});
    expectNamed(await project.call("notes.read", row), project);
    expectNamed(await project.call("notes.save", row), project);
  });
});

test("the note is an ordinary trust record, and record namespaces keep their names", async () => {
  await sandbox(async ({ open, deviceRoot }) => {
    const project = open("one", ONE);
    await project.install(A, { contexts: ["project", "device"] });
    done(await project.call("notes.save", row));
    done(await project.call("notes.save-device", row));
    await withTrustStore(deviceRoot, (owner) => {
      expect(owner.list(NOTES)).toHaveLength(2);
      const note = owner.get(NOTES, `${ONE}:${ID}`)!;
      expect(note.value).toEqual({
        schemaVersion: "forge.block-sources/1",
        sources: ["package:notes-a"],
      });
      expect(owner.events(NOTES, note.key)).toHaveLength(1);
    });
    for (const state of [
      new LocalState(join(project.root, ".forge", "state.sqlite")),
      LocalState.deviceRecords(deviceRoot),
    ])
      try {
        const owner = (await state.open(false))!;
        expect(owner.get(ID, "row")?.value).toBe("from a");
        expect(owner.list(NOTES)).toEqual([]);
      } finally {
        await state.close();
      }
  });
});

test("a moved project and a second clone still read and write their records", async () => {
  await sandbox(async ({ open, dir }) => {
    const project = open("one", ONE);
    await project.install(FOLDER, { contexts: ["project", "device"] });
    done(await project.call("notes.save", row));
    done(await project.call("notes.save-device", row));
    cpSync(project.root, join(dir, "clone"), { recursive: true });
    renameSync(project.root, join(dir, "moved"));
    const moved = open("moved");
    moved.use(FOLDER);
    expect(done(await moved.call("notes.read", row)).value).toBe("from a");
    done(await moved.call("notes.save-device", { ...row, text: "moved" }));
    const clone = open("clone");
    clone.use(FOLDER);
    expect(done(await clone.call("notes.read-device", row)).value).toBe(
      "moved",
    );
  });
});

test("records without a note stay readable without a write, and go to the first writer", async () => {
  await sandbox(async ({ open, deviceRoot }) => {
    const project = open("one", ONE);
    await project.install(A);
    done(await project.call("notes.save", row));
    await forgetNotes(deviceRoot);
    const before = storeText(project.root);
    expect(done(await project.call("notes.read", row)).value).toBe("from a");
    expect(await notes(deviceRoot)).toEqual({});
    expect(storeText(project.root)).toEqual(before);
    done(await project.call("notes.save", row));
    expect(await notes(deviceRoot)).toEqual({
      [`${ONE}:${ID}`]: ["package:notes-a"],
    });
  });
});

for (const source of [A, FOLDER])
  test(`without a project id ${JSON.stringify(source)} reads, and writes again after one project init`, async () => {
    await sandbox(async ({ open, deviceRoot }) => {
      const project = open("one", ONE);
      await project.install(source);
      done(await project.call("notes.save", row));
      await forgetNotes(deviceRoot);
      rmSync(join(project.root, ".forge", "project.json"));
      const state = new LocalState(join(project.root, ".forge/state.sqlite"));
      const owner = (await state.open(true))!;
      const identity = owner.get("forge/core-project", "identity")!;
      const { id } = identity.value as { id: string };
      owner.put(identity.namespace, identity.key, { id }, human, {
        expectRevision: identity.revision,
      });
      await state.close();
      const before = storeText(project.root);

      expect(done(await project.call("notes.read", row)).value).toBe("from a");
      const saving = { ...row, text: "again" };
      expect(await project.call("notes.save", saving)).toMatchObject(
        NO_IDENTITY,
      );
      expect(storeText(project.root)).toEqual(before);
      expect(await notes(deviceRoot)).toEqual({});

      done(await relay(project.call, "project.init", {}));
      done(await project.call("notes.save", saving));
      expect(done(await project.call("notes.read", row)).value).toBe("again");
      expect(Object.values(await notes(deviceRoot))).toHaveLength(1);
    });
  });

test("device-wide storage without a project id works for a package, and a folder only reads", async () => {
  await sandbox(async ({ open, deviceRoot }) => {
    const device = { contexts: ["device"] } as const;
    const project = open("one");
    await project.install(A, device);
    done(await project.call("notes.save-device", row));
    expect(await notes(deviceRoot)).toEqual({
      [`device:${ID}`]: ["package:notes-a"],
    });
    project.use(FOLDER, device);
    expect(done(await project.call("notes.read-device", row)).value).toBe(
      "from a",
    );
    expect(await project.call("notes.save-device", row)).toMatchObject(
      NO_IDENTITY,
    );
  });
});

test("a damaged or newer note refuses instead of handing the records over", async () => {
  await sandbox(async ({ open, deviceRoot }) => {
    const project = open("one", ONE);
    await project.install(A);
    done(await project.call("notes.save", row));
    for (const value of [
      "damaged",
      { schemaVersion: "forge.block-sources/2", sources: ["package:notes-a"] },
      { schemaVersion: "forge.block-sources/1", sources: [] },
    ]) {
      await withTrustStore(deviceRoot, (owner) => {
        const { key, revision } = owner.list(NOTES)[0]!;
        owner.put(NOTES, key, value, human, { expectRevision: revision });
      });
      for (const op of ["notes.read", "notes.save"])
        expect(await project.call(op, row)).toHaveProperty(
          "error.code",
          "UNAVAILABLE",
        );
    }
  });
});

for (const version of [1, 2])
  test(`reading another project over v${version} follows that project's note`, async () => {
    await sandbox(async ({ open, deviceRoot }) => {
      const options = {
        state: `forge.state@${version}`,
        levels: `forge.project-state@${version}`,
      };
      const one = open("one", ONE);
      await one.install(FOLDER, options);
      const { id: peer } = done(
        await one.call("notes.save", { ...row, level: true }),
      );
      const two = open("two", TWO);
      const read = () => two.call("notes.read", { ...row, peer });
      two.use(FOLDER, options);
      expect(done(await read()).value).toBe("from a");
      two.use(B, options);
      const reply = await read();
      expect(reply).toMatchObject(REFUSED);
      const text = JSON.stringify(reply);
      expect(text).toContain("From that project");
      expect(text).not.toContain(one.root);
      await forgetNotes(deviceRoot);
      expect(done(await read()).value).toBe("from a");
    });
  });

test("built-in blocks write without a project id and leave no note", async () => {
  const h = await openHarness(["memory"]);
  try {
    expect(existsSync(join(h.root, ".forge", "project.json"))).toBe(false);
    done(
      await h.call("memory.add", {
        text: "kept without an identity",
        level: "device",
      }),
    );
    expect(await notes(h.deviceRoot)).toEqual({});
  } finally {
    await h.close();
  }
});
