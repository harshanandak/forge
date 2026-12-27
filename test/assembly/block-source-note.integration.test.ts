import { expect, setDefaultTimeout, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
    await forgetNotes(deviceRoot);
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

test("records without a note stay readable, are named at approval, and go to the first writer", async () => {
  await sandbox(async ({ open, deviceRoot }) => {
    const project = open("one", ONE);
    await project.install(A);
    done(await project.call("notes.save", row));
    await forgetNotes(deviceRoot);
    const before = storeText(project.root);
    expect(done(await project.call("notes.read", row)).value).toBe("from a");
    expect(await notes(deviceRoot)).toEqual({});
    expect(storeText(project.root)).toEqual(before);
    project.use(B, { mark: "b" });
    const digest = await project.digest(B);
    const asked = await project.call("block.admit", { digest });
    expect(JSON.stringify(asked)).toContain(
      "1 record saved before Forge tracked sources",
    );
    expect(await notes(deviceRoot)).toEqual({});
    project.use(A);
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
      const digest = await project.digest(source);
      const asked = await project.call("block.admit", { digest });
      expect(JSON.stringify(asked)).toContain("forge project init");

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

test("device-wide storage without a project id works for a package, and a folder cannot read what the package saved", async () => {
  await sandbox(async ({ open, deviceRoot }) => {
    const device = { contexts: ["device"] } as const;
    const project = open("one");
    await project.install(A, device);
    done(await project.call("notes.save-device", row));
    expect(await notes(deviceRoot)).toEqual({
      [`device:${ID}`]: ["package:notes-a"],
    });
    project.use(FOLDER, device);
    expect(await project.call("notes.read-device", row)).toMatchObject({
      error: {
        code: "BLOCK_SOURCE_CHANGED",
        message: expect.stringContaining("package notes-a") as string,
        repair: "Run forge project init, then retry.",
      },
    });
    expect(await project.call("notes.save-device", row)).toMatchObject(
      NO_IDENTITY,
    );
    const asked = await project.call("block.admit", {
      digest: await project.digest(FOLDER),
    });
    expect(JSON.stringify(asked)).toContain(
      "cannot use records on this device",
    );
    await forgetNotes(deviceRoot);
    expect(done(await project.call("notes.read-device", row)).value).toBe(
      "from a",
    );
  });
});

test("a read that began before any note cannot return what another source saves meanwhile", async () => {
  await sandbox(async ({ open, deviceRoot }) => {
    const device = { contexts: ["device"], state: "forge.state@2" } as const;
    const reader = open("one", ONE);
    await reader.install(A, device);
    done(await reader.call("notes.save-device", { ...row, key: "old" }));
    const writer = open("two", TWO);
    writer.use(B, { ...device, mark: "b" });
    await writer.confirm(B);
    await writer.grant(B);
    await forgetNotes(deviceRoot);
    const reading = reader.call("notes.read-device", { ...row, wait: true });
    await Bun.sleep(1500);
    done(await writer.call("notes.save-device", { ...row, text: "from b" }));
    const reply = await reading;
    expect(reply).toMatchObject(REFUSED);
    expect(JSON.stringify(reply)).not.toContain("from b");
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
      one.use(B, options);
      await one.confirm(B);
      expect(done(await read()).value).toBe("from a");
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

test("a folder block that becomes a package works after one confirmation, and the folder still works", async () => {
  await sandbox(async ({ open, deviceRoot }) => {
    const project = open("one", ONE);
    await project.install(FOLDER);
    done(await project.call("notes.save", row));
    project.use(A, { mark: "package" });
    const ask = await project.confirm(A);
    expect(ask).toContain("gets what the other source saved");
    expect(ask).toContain("package notes-a");
    expect(ask).toContain(`a folder in project ${ONE}`);
    expect(ask).not.toContain(project.root);
    await project.grant(A);
    expect(done(await project.call("notes.read", row)).value).toBe("from a");
    done(await project.call("notes.save", { ...row, text: "package" }));
    project.use(FOLDER);
    expect(done(await project.call("notes.read", row)).value).toBe("package");
    done(await project.call("notes.save", row));
    expect(await notes(deviceRoot)).toEqual({
      [`${ONE}:${ID}`]: [`folder:${ONE}`, "package:notes-a"],
    });
  });
});

test("updating the same package asks about its code only", async () => {
  await sandbox(async ({ open }) => {
    const project = open("one", ONE);
    await project.install(A);
    done(await project.call("notes.save", row));
    project.use(A, { mark: "updated" });
    const digest = await project.digest(A);
    const asked = await project.call("block.admit", { digest });
    expect(asked).toHaveProperty("error.code", "APPROVAL_REQUIRED");
    expect(asked).toHaveProperty(
      "result.request.ask",
      `Admit block "${ID}" at "${digest}" so its captured code can run. Declared effects: "notes:write".`,
    );
    await project.admit(A);
    await project.grant(A);
    expect(done(await project.call("notes.read", row)).value).toBe("from a");
  });
});

test("neither a relayed reply nor owner.json can confirm a new source", async () => {
  await sandbox(async ({ open, deviceRoot }) => {
    const project = open("one", ONE);
    await project.install(A);
    done(await project.call("notes.save", row));
    project.use(B, {});
    writeFileSync(
      join(deviceRoot, "owner.json"),
      JSON.stringify({ unattended: ["block.admit"] }),
      { mode: 0o600 },
    );
    const digest = await project.digest(B);
    const approval = {
      request: "made-up",
      quote: "yes",
      source: { harness: "fixture", thread: "fixture" },
    };
    for (const input of [{ digest }, { digest, approval }]) {
      const reply = await project.call("block.admit", input);
      expect(reply).toMatchObject({
        ok: false,
        error: {
          code: "APPROVAL_REQUIRED",
          message: expect.stringContaining("package notes-a") as string,
          repair: expect.stringContaining("terminal") as string,
        },
      });
      expect(reply).not.toHaveProperty("result.request");
    }
    expectNamed(await project.call("notes.read", row), project);
    expect(await notes(deviceRoot)).toEqual({
      [`${ONE}:${ID}`]: ["package:notes-a"],
    });
  });
});

test("the same folder block in a second project needs a person before it uses device-wide records", async () => {
  await sandbox(async ({ open, deviceRoot }) => {
    const device = { contexts: ["device"] } as const;
    const one = open("one", ONE);
    await one.install(FOLDER, device);
    done(await one.call("notes.save-device", row));
    const two = open("two", TWO);
    two.use(FOLDER, device);
    expect(await two.call("notes.read-device", row)).toMatchObject(REFUSED);
    await two.confirm(FOLDER);
    expect(done(await two.call("notes.read-device", row)).value).toBe("from a");
    expect(await notes(deviceRoot)).toEqual({
      [`device:${ID}`]: [`folder:${ONE}`, `folder:${TWO}`],
    });
  });
});

test("storage approval and reconcile follow the source, not only the id", async () => {
  await sandbox(async ({ open }) => {
    const project = open("one", ONE);
    const shared = { shared: true };
    await project.install(A, shared);
    done(await project.call("notes.save", row));
    done(await relay(project.call, "block.enroll", { id: ID }));
    const block = async () => {
      const { result } = await project.call("block.reconcile");
      return (result as { blocks: Record<string, unknown>[] }).blocks[0]!;
    };
    expect(await block()).toMatchObject({
      status: "ready",
      storageApproved: true,
    });
    project.use(B, shared);
    expect(await block()).toMatchObject({
      status: "admission_required",
      storageApproved: false,
      reason: expect.stringContaining("package notes-a") as string,
      next: [expect.stringContaining("block admit sha256:") as string],
    });
    expect(await project.call("block.enroll", { id: ID })).toMatchObject(
      REFUSED,
    );
  });
});

test("a device record store that cannot be opened does not block admission", async () => {
  await sandbox(async ({ open, deviceRoot }) => {
    const project = open("one", ONE);
    project.use(A, {});
    mkdirSync(join(deviceRoot, "records.sqlite"), { recursive: true });
    const digest = await project.digest(A);
    const asked = await project.call("block.admit", { digest });
    expect(JSON.stringify(asked)).toContain("could not check for records");
    await project.admit(A);
  });
});
