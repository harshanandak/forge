import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const id = "example.org/journal";
export function journal(root: string, extra = false) {
  const dir = join(root, "journal");
  mkdirSync(dir, { recursive: true });
  const json = (name: string, value: unknown) =>
    writeFileSync(join(dir, name), JSON.stringify(value));
  const operation = (effects: string[]) => ({
    input: "schema.json",
    output: "schema.json",
    context: "project",
    timeoutMs: 5000,
    effects,
    idempotent: true,
    callers: ["human", "agent"],
    stability: "stable",
  });
  json("forge.block.json", {
    schemaVersion: "forge.block/1",
    id,
    version: "1.0.0",
    authorAbi: "forge.author/v2",
    profile: "trusted-action/v2",
    entry: "index.cjs",
    docs: "docs.json",
    requires: [
      { slot: "state", interface: "forge.device-project-state@1" },
      ...(extra
        ? [{ slot: "routing", interface: "forge.routing-source@1" }]
        : []),
    ],
    operations: {
      "journal.add": operation(
        extra ? ["journal:write", "files:read"] : ["journal:write"],
      ),
      "journal.search": operation([]),
    },
  });
  json("schema.json", { type: "object" });
  json("docs.json", {
    operations: {
      "journal.add": { title: "Add", summary: "Add a note." },
      "journal.search": { title: "Search", summary: "Search notes." },
    },
  });
  writeFileSync(
    join(dir, "index.cjs"),
    `module.exports={
"journal.add":({input,services})=>{
if(Object.keys(services).join()!=="state"||Object.keys(input).join()!=="text")throw Error("unexpected capabilities");
const id=services.state.list().length+1;
if(input.text==="skip")return {id};
services.state.put(String(id),input.text,{expectRevision:0});
return {id:input.text==="broken"?0:id};
},
"journal.search":({input,services})=>({hits:services.state.list().filter(row=>row.value.includes(input.query)||input.query.startsWith("bad")).slice(0,50).map(row=>({id:input.query==="bad duplicate"?1:Number(row.key),text:row.value,updatedAt:input.query==="bad date"?"2026-02-30T00:00:00Z":"2026-01-01T00:00:00Z"}))})
}`,
  );
}
