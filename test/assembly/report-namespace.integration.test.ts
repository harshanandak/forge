import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LocalState } from "../../src/assembly/state.ts";
import { done, openHarness } from "../blocks/memory/lib.ts";
import { relay } from "../fixtures/owner-approval.ts";

setDefaultTimeout(30_000);

const legacy = "forge/report";
const builtin = "~builtin/forge-report-v1";
const actor = { kind: "human", id: "report-test" } as const;
const empty = { record: null, list: [], history: [], events: [] };

function stage(root: string, version: number) {
  const path = join(root, "report-probe");
  mkdirSync(path);
  const operations = {
    "inspect.list": {
      input: "value.json",
      output: "value.json",
      context: "device",
      timeoutMs: 10_000,
      effects: [],
      idempotent: true,
      callers: ["human", "agent"],
      stability: "experimental",
    },
  };
  writeFileSync(
    join(path, "forge.block.json"),
    JSON.stringify({
      schemaVersion: "forge.block/1",
      id: legacy,
      version: "1.0.0",
      authorAbi: "forge.author/v2",
      profile: "trusted-action/v2",
      entry: "index.cjs",
      docs: "docs.json",
      requires: [{ slot: "records", interface: `forge.state@${version}` }],
      operations,
    }),
  );
  writeFileSync(join(path, "value.json"), "{}");
  writeFileSync(
    join(path, "docs.json"),
    '{"operations":{"inspect.list":{"title":"Inspect","summary":"Inspect report state."}}}',
  );
  writeFileSync(
    join(path, "index.cjs"),
    `module.exports={"inspect.list":async({services:{records:s}})=>{
    const record=(await s.get("row"))?.value??null;
    const rows=s.list?s.list():await s.range({limit:10});
    const history=await s.history({key:"row",limit:10});
    return {record,list:rows.map(r=>r.value),history:history.length?[history[0].data]:[],
      events:s.events?s.events("row").map(e=>e.data):[]};
  }};`,
  );
}

for (const version of [1, 2])
  test(`an admitted report copy cannot see report state over v${version}`, async () => {
    const h = await openHarness([]);
    const state = LocalState.deviceRecords(h.deviceRoot);
    try {
      const owner = (await state.open(true))!;
      owner.put(legacy, "row", "legacy report sentinel", actor, {
        expectRevision: 0,
      });
      owner.put(builtin, "row", "built-in report sentinel", actor, {
        expectRevision: 0,
      });
      await state.close();
      stage(h.root, version);
      const added = done(
        await h.call("block.add", { path: "./report-probe" }),
      ) as { digest: string; admitted: boolean };
      expect(added.admitted).toBe(false);
      done(
        await relay(h.call.bind(h), "block.admit", { digest: added.digest }),
      );
      expect(
        done(await h.call("inspect.list", {}, { caller: "agent" })),
      ).toEqual(empty);
    } finally {
      await state.close();
      await h.close();
    }
  });
