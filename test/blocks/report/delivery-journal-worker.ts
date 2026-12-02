import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createStateClient } from "../../../src/assembly/state-client.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { record } from "../../../src/surface/dispatch.ts";
import {
  actor,
  body,
  claim,
  fingerprint,
  journalUrl,
  loadJournal,
} from "./delivery-journal-fixture.ts";
import { withDeviceReportState } from "./fixtures.ts";

const [device, root] = process.argv.slice(2) as [string, string];
const project = new LocalState(join(root, ".forge/state.sqlite"));
await withDeviceReportState(device, async (state) => {
  const owner = (await state.open(true))!;
  const allocated: (key: string) => undefined = existsSync(journalUrl)
    ? (await loadJournal()).openReportJournal(owner, fingerprint).begin(claim)
    : () => {
        throw new Error("Allocator callback fired");
      };
  const options = {
    owner: await project.open(true),
    namespace: "forge/work",
    context: {
      variant: "project",
      actor,
      project: { id: root, root },
    } as const,
    write: true,
    requestId: "fixture",
    allocated,
  };
  const release = once(process, "message");
  process.send?.("claim observed");
  await release;
  try {
    createStateClient(options).putNext("comment:work-1:", () => ({
      value: { id: "work-1", body },
    }));
    process.send?.({ ok: true });
  } catch (error) {
    process.send?.({ ok: false, error: record(error)?.error });
  }
});
await project.close();
process.disconnect?.();
