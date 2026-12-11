import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { directApproval } from "../../../src/assembly/approval.ts";
import { sharingSendable } from "../../../src/assembly/report-sharing-migration.ts";
import {
  currentSharing,
  prepareReportSharing,
  SHARING_NAMESPACE,
  SHARING_ORIGIN,
} from "../../../src/assembly/report-sharing.ts";
import type { LocalState } from "../../../src/assembly/state.ts";
import {
  actor as storeActor,
  fixture as memoryFixture,
} from "../../core/l5-state/retention.fixture.ts";
import { reportFixture, withDeviceReportState } from "./fixtures.ts";
const actor = { kind: "human", id: "fixture" } as const;
const op = "report.share";
const start = Date.UTC(2026, 11, 1) + 12 * 3_600_000;
const markers = ["FORGE_SHARING_ORIGIN", "FIELD_REPORTS_URL"] as const;
async function applySharing(
  state: LocalState,
  device: string,
  mode: "on" | "off",
) {
  const prepared = await prepareReportSharing(
    state,
    device,
    op,
    { mode },
    new AbortController().signal,
  );
  expect(prepared.binding.origin).toBe(SHARING_ORIGIN);
  const holder = await state.acquire(true);
  try {
    return await prepared.apply(
      directApproval({
        state: holder.value!.client("~builtin/sharing-test-approval", actor),
        op,
        input: prepared.binding,
        deviceRoot: device,
        projectRoot: device,
        method: "attended-code",
        ask: prepared.ask,
        relay: { harness: "fixture", id: "fixture", pid: 1 },
      }),
    );
  } finally {
    await holder.close();
  }
}
test("sharing_origin_change_requires_fresh_consent", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  markers.forEach((name) => (process.env[name] = "https://other.example"));
  const fetchSpy = spyOn(globalThis, "fetch");
  try {
    expect(SHARING_ORIGIN).toBe("https://field-reports.invalid");
    const root = join(import.meta.dirname, "../../../src");
    let occurrences = 0;
    for (const file of new Bun.Glob("**/*.ts").scanSync(root))
      occurrences +=
        readFileSync(join(root, file), "utf8").split(SHARING_ORIGIN).length - 1;
    expect(occurrences).toBe(1);
    for (const seeded of [
      { origin: "https://other.example", policyVersion: 2 },
      { origin: SHARING_ORIGIN, policyVersion: 3 },
    ]) {
      const store = await memoryFixture();
      store.owner.initialize();
      try {
        store.owner.putMany(
          SHARING_NAMESPACE,
          [
            {
              key: "policy",
              expectRevision: 0,
              value: {
                enabled: true,
                policyVersion: seeded.policyVersion,
                origin: seeded.origin,
                consentAt: start,
                consentDigest: `sha256:${"b".repeat(64)}`,
                confirmation: "attended-code",
              },
            },
          ],
          storeActor,
          {
            private: [
              {
                key: "identity",
                epoch: 1,
                value: {
                  secret: "A".repeat(43),
                  startDay: Math.floor(start / 86_400_000),
                },
              },
            ],
          },
        );
        expect(sharingSendable(store.owner)).toBe(false);
      } finally {
        await store.close();
      }
    }
    using fixture = reportFixture();
    await withDeviceReportState(fixture.device, async (state) => {
      await applySharing(state, fixture.device, "on");
      expect(currentSharing(await state.open(false)).install?.epoch).toBe(1);
      expect(sharingSendable(await state.open(false))).toBe(true);
      await applySharing(state, fixture.device, "off");
      await applySharing(state, fixture.device, "on");
      const second = currentSharing(await state.open(false));
      expect(second.install?.epoch).toBe(3);
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
    markers.forEach((name) => delete process.env[name]);
    clock.mockRestore();
  }
}, 30_000);
