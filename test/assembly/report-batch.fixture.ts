import { existsSync } from "node:fs";
import { prepareSendSession } from "../../src/assembly/report-delivery-state.ts";
import { REPORT_ACTOR } from "../../src/assembly/reports.ts";
import { SHARING_NAMESPACE } from "../../src/assembly/report-sharing.ts";
import { LocalState, openPrivateDeviceRoot } from "../../src/assembly/state.ts";
import type { StateOwner } from "../../src/core/state/index.ts";
let [mode, device, sessionId, nowText, releaseFile] = process.argv.slice(2);
const print = (value: unknown) =>
  process.stdout.write(`${JSON.stringify(value)}\n`);
async function waitRelease() {
  while (!existsSync(releaseFile!)) await new Promise((r) => setTimeout(r, 10));
}
async function withOwner(run: (owner: StateOwner) => Promise<void>) {
  const state = LocalState.deviceRecords(device!);
  const owner = (await state.open(true))!;
  try {
    await run(owner);
  } finally {
    await state.close();
  }
}
try {
  if (mode === "hold-open") {
    await withOwner(async () => {
      print({ ready: true });
      await waitRelease();
    });
  } else if (mode === "alias-lease") {
    const root = openPrivateDeviceRoot(device!);
    device = root.root;
    try {
      await withOwner(async (owner) => {
        const holder = { actor: REPORT_ACTOR, session: { id: sessionId! } };
        let lease;
        try {
          lease = owner.withoutBusyWait(() =>
            owner.acquire(
              SHARING_NAMESPACE,
              "send",
              holder,
              30_000,
              `send-${sessionId!}`,
            ),
          );
        } catch {
          print({ held: true });
          return;
        }
        print({ acquired: lease.generation });
        await waitRelease();
        owner.withoutBusyWait(() =>
          owner.release(SHARING_NAMESPACE, {
            subject: "send",
            holder: lease!.holder,
            generation: lease!.generation,
          }),
        );
      });
    } finally {
      root.close();
    }
  } else {
    await withOwner(async (owner) => {
      const session = await prepareSendSession(owner, {
        now: Number(nowText),
        sessionId: sessionId!,
        requestId: `send-${sessionId}`,
      });
      print({
        session: session
          ? {
              day: session.frozen.day,
              digest: session.frozen.digest,
              body: session.frozen.body,
            }
          : null,
      });
      if (session) {
        await waitRelease();
        session.release();
      }
    });
  }
} catch (error) {
  print({ error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
}
