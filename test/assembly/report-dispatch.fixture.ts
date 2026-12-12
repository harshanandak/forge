import { existsSync, writeSync } from "node:fs";
import type { HttpPost } from "../../src/ports/http-post.ts";
import {
  recordOutcome,
  reserveAttempt,
} from "../../src/assembly/report-delivery.ts";
import { dispatchFrozenReport } from "../../src/assembly/report-dispatch.ts";
import { prepareSendSession } from "../../src/assembly/report-delivery-state.ts";
import { sharingTimestamp } from "../../src/assembly/report-sharing.ts";
import { LocalState } from "../../src/assembly/state.ts";

const [mode, device, nowText, releaseFile, gateFile, startFile] =
  process.argv.slice(2);
const print = (value: unknown) => writeSync(1, `${JSON.stringify(value)}\n`);
async function waitFor(file: string): Promise<void> {
  while (!existsSync(file))
    await new Promise((resolve) => setTimeout(resolve, 10));
}
if (import.meta.main && mode !== "hold" && mode !== "race") {
  print({ error: "unknown fixture mode" });
  process.exitCode = 1;
} else if (import.meta.main) {
  const now = Number(nowText);
  Date.now = () => now;
  if (startFile) await waitFor(startFile);
  const state = LocalState.deviceRecords(device!);
  const owner = (await state.open(true))!;
  try {
    const session = await prepareSendSession(owner, { now });
    if (!session) {
      print({ session: false });
    } else {
      if (!reserveAttempt(owner, session, now))
        throw new Error("attempt reservation refused");
      print({
        session: true,
        day: session.frozen.day,
        digest: session.frozen.digest,
      });
      await waitFor(releaseFile!);
      let calls = 0;
      const post: HttpPost = {
        async post() {
          calls += 1;
          print({ transport: "started", calls });
          await waitFor(gateFile!);
          return {
            kind: "acknowledged",
            day: sharingTimestamp(session.frozen.day).slice(0, 10),
            digest: session.frozen.digest,
          } as const;
        },
      };
      const outcome = await dispatchFrozenReport(owner, session, post, {
        now,
      });
      const recorded =
        outcome.kind === "acknowledged"
          ? recordOutcome(owner, session, outcome, { now })
          : false;
      print({ kind: outcome.kind, recorded, calls });
    }
  } catch (error) {
    print({ error: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  } finally {
    await state.close();
  }
}
