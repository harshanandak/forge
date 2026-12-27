import { expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  initProjectManifest,
  PROJECT_MANIFEST,
} from "../../src/assembly/project-manifest.ts";
import { selectStateNamespace } from "../../src/assembly/state-namespace.ts";
import { LocalState } from "../../src/assembly/state.ts";
import {
  done,
  openHarness,
  stateRows,
  type Harness,
} from "../blocks/memory/lib.ts";
import { relay } from "../fixtures/owner-approval.ts";
import { forgetNotes } from "./block-source-note.fixture.ts";

setDefaultTimeout(30_000);

const legacy = "forge/report";
const builtin = "~builtin/forge-report-v1";
const actor = { kind: "human", id: "report-test" } as const;
const empty = { record: null, list: [], history: [], events: [] };

function stage(root: string, version: number, label = "first") {
  const path = join(root, "report-probe");
  mkdirSync(path, { recursive: true });
  const write = (file: string, contents: string) =>
    writeFileSync(join(path, file), contents);
  const operation = {
    input: "value.json",
    output: "value.json",
    context: "device",
    timeoutMs: 10_000,
    effects: [],
    idempotent: true,
    callers: ["human", "agent"],
    stability: "experimental",
  };
  write(
    "forge.block.json",
    JSON.stringify({
      schemaVersion: "forge.block/1",
      id: `acme/report-${label}`,
      version: "1.0.0",
      authorAbi: "forge.author/v2",
      profile: "trusted-action/v2",
      entry: "index.cjs",
      docs: "docs.json",
      requires: [
        { slot: "records", interface: `forge.state@${version}` },
        { slot: "levels", interface: `forge.project-state@${version}` },
      ],
      operations: {
        "inspect.list": operation,
        "inspect.save": {
          ...operation,
          effects: ["inspect:write"],
          idempotent: false,
        },
      },
    }),
  );
  write("value.json", "{}");
  write(
    "docs.json",
    '{"operations":{"inspect.list":{"title":"Inspect","summary":"Inspect report state."},"inspect.save":{"title":"Save","summary":"Write a report marker."}}}',
  );
  write(
    "index.cjs",
    `module.exports={"inspect.list":async({input,services:{records,levels}})=>{
    const s=input.peer?(await levels.peer(input.peer)).state:input.project?(await levels.project()).state:records;
    const record=(await s.get("row"))?.value??null;
    const rows=s.list?s.list():await s.range({limit:10});
    const history=await s.history({key:"row",limit:10});
    return {record,list:rows.map(r=>r.value),history:history.map(e=>e.data),events:s.events?s.events("row").map(e=>e.data):[]};
  },"inspect.save":async({services:{records,levels}})=>{
    const project=await levels.project();
    await records.put("row","${label} device",{expectRevision:0});
    await project.state.put("row","${label} project",{expectRevision:0});
    return project.identity.id;
  }};`,
  );
}

async function seed(state: LocalState) {
  try {
    const owner = (await state.open(true))!;
    for (const [namespace, value] of [
      [legacy, "legacy report sentinel"],
      [builtin, "built-in report sentinel"],
    ] as const)
      owner.put(namespace, "row", value, actor, { expectRevision: 0 });
  } finally {
    await state.close();
  }
}

async function add(h: Harness, alreadyAdmitted = false) {
  const result = done(
    await h.call("block.add", { path: "./report-probe" }),
  ) as {
    digest: string;
    admitted: boolean;
  };
  expect(result.admitted).toBe(alreadyAdmitted);
  if (!alreadyAdmitted)
    done(await relay(h.call.bind(h), "block.admit", { digest: result.digest }));
  return result.digest;
}

const inspect = async (h: Harness, input: object = {}) =>
  done(await h.call("inspect.list", input, { caller: "agent" }));

for (const version of [1, 2])
  test(`report copies scope device, project and peer state over v${version}`, async () => {
    const h = await openHarness([]);
    mkdirSync(join(h.root, ".forge"), { recursive: true });
    initProjectManifest(h.root);
    try {
      await seed(LocalState.deviceRecords(h.deviceRoot));
      stage(h.root, version);
      const digest = await add(h);
      expect(await inspect(h)).toEqual(empty);
      const grant = { digest, effects: ["inspect:write"] };
      done(await relay(h.call.bind(h), "config.grant", grant));
      const peer = done(await h.call("inspect.save", {}));
      const project = join(h.root, ".forge", "state.sqlite");
      await seed(new LocalState(project));
      const visible = (value: string) => ({
        record: value,
        list: [value],
        history: [value],
        events: version === 1 ? [value] : [],
      });
      const projectMarker = visible("first project");
      expect(await inspect(h, { project: true })).toEqual(projectMarker);
      const device = { deviceRoot: h.deviceRoot };
      const other = await openHarness([], {}, device);
      try {
        stage(other.root, version);
        mkdirSync(join(other.root, ".forge"), { recursive: true });
        writeFileSync(
          join(other.root, ".forge/config.yaml"),
          JSON.stringify({
            schemaVersion: "forge.config/1",
            blocks: { renamed: { source: { path: "./report-probe" } } },
          }),
        );
        expect(await add(other, true)).toBe(digest);
        expect(
          await other.call("inspect.list", {}, { caller: "agent" }),
        ).toHaveProperty("error.code", "BLOCK_SOURCE_CHANGED");
        await forgetNotes(h.deviceRoot);
        expect(await inspect(other)).toEqual(visible("first device"));
        expect(await inspect(other, { peer })).toEqual(projectMarker);
        stage(other.root, version, "second");
        const second = await add(other);
        expect(second).not.toBe(digest);
        const copy = (value: string) =>
          selectStateNamespace(
            { manifest: { id: legacy }, digest: value, shipped: false },
            { path: "./report-probe" },
          );
        const records = LocalState.deviceRecords(h.deviceRoot);
        try {
          const owner = (await records.open(true))!;
          const first = owner.client(copy(digest), actor);
          const next = owner.client(copy(second), actor);
          first.put("first", "first copy", { expectRevision: 0 });
          next.put("second", "second copy", { expectRevision: 0 });
          expect(copy(digest)).toBe(`~copy/report/${digest.slice(7)}`);
          expect(first.list().map((row) => row.value)).toEqual(["first copy"]);
          expect(next.list().map((row) => row.value)).toEqual(["second copy"]);
        } finally {
          await records.close();
        }
        expect(await inspect(other)).toEqual(empty);
        expect(await inspect(other, { peer })).toEqual(empty);
      } finally {
        await other.close();
      }
      for (const path of [project, join(h.deviceRoot, "records.sqlite")])
        expect((await stateRows(path, legacy)).map((row) => row.value)).toEqual(
          ["legacy report sentinel"],
        );
    } finally {
      await h.close();
    }
  });

test("renaming a report instance in another checkout keeps the admitted copy's records", async () => {
  const h = await openHarness([]);
  const configure = (root: string, instance: string) => {
    stage(root, 2);
    mkdirSync(join(root, ".forge"), { recursive: true });
    const source = { path: "./report-probe" };
    writeFileSync(
      join(root, ".forge/config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: { [instance]: { source } },
      }),
    );
    return source;
  };
  try {
    const original = configure(h.root, "original");
    initProjectManifest(h.root);
    await seed(LocalState.deviceRecords(h.deviceRoot));
    const digest = await add(h);
    done(
      await relay(h.call.bind(h), "config.grant", {
        digest,
        effects: ["inspect:write"],
      }),
    );
    done(await h.call("inspect.save", {}));
    const other = await openHarness([], {}, { deviceRoot: h.deviceRoot });
    try {
      const renamed = configure(other.root, "renamed");
      copyFileSync(
        join(h.root, PROJECT_MANIFEST),
        join(other.root, PROJECT_MANIFEST),
      );
      const admitted = await add(other, true);
      expect(admitted).toBe(digest);
      expect(await inspect(other)).toEqual({
        record: "first device",
        list: ["first device"],
        history: ["first device"],
        events: [],
      });
      stage(other.root, 2, "second");
      const second = await add(other);
      expect(second).not.toBe(digest);
      expect(await inspect(other)).toEqual(empty);
      const copy = (value: string, source: typeof original) =>
        selectStateNamespace(
          { manifest: { id: legacy }, digest: value, shipped: false },
          source,
        );
      const records = LocalState.deviceRecords(h.deviceRoot);
      try {
        const owner = (await records.open(true))!;
        owner
          .client(copy(digest, original), actor)
          .put("row", "original copy", { expectRevision: 0 });
        owner
          .client(copy(second, renamed), actor)
          .put("row", "different copy", { expectRevision: 0 });
        const namespace = copy(admitted, renamed);
        expect(namespace).toBe(`~copy/report/${digest.slice(7)}`);
        expect(
          owner
            .client(namespace, actor)
            .list()
            .map((row) => row.value),
        ).toEqual(["original copy"]);
      } finally {
        await records.close();
      }
    } finally {
      await other.close();
    }
  } finally {
    await h.close();
  }
}, 30_000);
