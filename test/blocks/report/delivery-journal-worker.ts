import { once } from "node:events";
import {
  actor,
  body,
  claim,
  fingerprint,
  posting,
  withAllocation,
} from "./delivery-journal-fixture.ts";
import { open, withDeviceReportState } from "./fixtures.ts";

const [root, device, home, id] = process.argv.slice(2);
const opened = await open(root!, device!, home!, undefined);
try {
  await withDeviceReportState(device!, async (state) => {
    const owner = (await state.open(true))!;
    const expectRevision = owner.get(posting, fingerprint)!.revision;
    const release = once(process, "message");
    process.send?.("claim observed");
    await release;
    const reply = await withAllocation(
      (key) =>
        owner.put(posting, fingerprint, { ...claim, commentId: key }, actor, {
          expectRevision,
        }),
      () => opened.call("issue.comment", { id, body }),
    );
    process.send?.(reply);
  });
} finally {
  await opened.assembly.close();
  process.disconnect?.();
}
