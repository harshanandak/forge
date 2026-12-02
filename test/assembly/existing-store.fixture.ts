import { localContext } from "#built-assembly";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { open } from "../blocks/report/fixtures.ts";
import { request as invocation } from "../contract/lib/fixtures.ts";
import * as fx from "./cloud-fixture.ts";

export type LocalState = import("../../src/assembly/state.ts").LocalState;
export const { LocalState } = (await import(
  new URL("../../dist/src/assembly/state.js", import.meta.url).href
)) as typeof import("../../src/assembly/state.ts");
export const human = { kind: "human", id: "h1" } as const;
export const STORE = (s: { root: string }) =>
  join(s.root, ".forge/state.sqlite");
export { fx };
export async function rig(_setup: unknown) {
  const s = fx.sandbox();
  writeFileSync(
    join(s.root, ".forge", "config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: { work: { source: { builtin: "forge/work" } } },
    }),
  );
  const reopen = async () =>
    (await open(s.root, s.deviceRoot, s.home, {})).assembly;
  const assembly = await reopen();
  const request = (op: string, input: object) =>
    invocation(op, input, localContext(assembly, human));
  const call = (op: string, input: object) =>
    assembly.catalog.invoke(request(op, input));
  return { s, open: reopen, assembly, request, call };
}
type Rig = Awaited<ReturnType<typeof rig>>;
export async function using(setup: unknown, run: (r: Rig) => Promise<void>) {
  const r = await rig(setup);
  try {
    await run(r);
  } finally {
    await r.assembly.close();
    r.s.close();
  }
}
