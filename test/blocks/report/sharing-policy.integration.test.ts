import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import type { LocalState } from "../../../src/assembly/state.ts";
import { directApproval } from "../../../src/assembly/approval.ts";
import {
  observeSharing,
  sharingSnapshot,
} from "../../../src/assembly/report-sharing-observations.ts";
import {
  currentSharing,
  prepareReportSharing,
  SHARING_NAMESPACE,
} from "../../../src/assembly/report-sharing.ts";
import { reportFixture, withDeviceReportState } from "./fixtures.ts";

setDefaultTimeout(30_000);

const actor = { kind: "human", id: "fixture" } as const;
const op = "report.share";
const start = Date.UTC(2026, 11, 1) + 12 * 3_600_000;
const day = 86_400_000;

function prepare(state: LocalState, device: string, mode: "on" | "off") {
  return prepareReportSharing(
    state,
    device,
    op,
    { mode },
    new AbortController().signal,
  );
}

async function evidence(
  state: LocalState,
  device: string,
  prepared: Awaited<ReturnType<typeof prepare>>,
) {
  const holder = await state.acquire(true);
  try {
    return directApproval({
      state: holder.value!.client("~builtin/sharing-test-approval", actor),
      op,
      input: prepared.binding,
      deviceRoot: device,
      projectRoot: device,
      method: "attended",
      ask: prepared.ask,
      relay: { harness: "fixture", id: "fixture", pid: 1 },
    });
  } finally {
    await holder.close();
  }
}

test("policy and install identity advance together under exact revision and origin consent", async () => {
  using fixture = reportFixture();
  await withDeviceReportState(fixture.device, async (state) => {
    const enable = await prepare(state, fixture.device, "on");
    const stale = await prepare(state, fixture.device, "off");
    expect(
      (await state.open(false))?.get(SHARING_NAMESPACE, "identity"),
    ).toBeUndefined();

    const edit = {
      ...enable,
      binding: { ...enable.binding, origin: "https://different.invalid" },
    };
    await expect(
      enable.apply(await evidence(state, fixture.device, edit)),
    ).rejects.toThrow("does not match");
    expect(currentSharing(await state.open(false))).toMatchObject({
      enabled: false,
      revision: 0,
      identity: undefined,
    });
    await expect(
      enable.apply(await evidence(state, fixture.device, enable)),
    ).resolves.toEqual({ enabled: true, revision: 1 });
    const before = currentSharing(await state.open(false));
    expect(before.enabled).toBe(true);
    expect(before.install?.id).toMatch(/^[0-9a-f-]{36}$/u);
    await expect(
      stale.apply(await evidence(state, fixture.device, stale)),
    ).rejects.toMatchObject({ error: { code: "REVISION_CONFLICT" } });
    expect(currentSharing(await state.open(false))).toEqual(before);

    const disable = await prepare(state, fixture.device, "off");
    await disable.apply(await evidence(state, fixture.device, disable));
    const cleared = currentSharing(await state.open(false));
    expect(cleared).toMatchObject({
      enabled: false,
      revision: 2,
      install: undefined,
    });
    expect(cleared.identity?.value).toBeNull();
  });
});

test("daily observations cap rows and retain each closed day's identity through rotation", async () => {
  using fixture = reportFixture();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withDeviceReportState(fixture.device, async (state) => {
      const enable = await prepare(state, fixture.device, "on");
      await enable.apply(await evidence(state, fixture.device, enable));
      const writer = await state.acquire(true);
      try {
        const owner = writer.value!;
        const host = {
          labels: [],
          context: { forgeVersion: "1.2.3", os: "linux", harness: "mcp" },
          now: Date.now,
        };
        const fp = (number: number) =>
          "fp1:" + number.toString(16).padStart(64, "0");
        const observe = (fingerprint: string) =>
          observeSharing(owner, undefined, host, fingerprint, "bug");
        for (let index = 1; index <= 51; index++) observe(fp(index));
        observe(fp(1));
        const first = sharingSnapshot(owner, undefined, Date.now());
        expect(first.days[0]?.rows).toHaveLength(50);
        expect(
          first.days[0]?.rows.find(({ fingerprint }) => fingerprint === fp(1))
            ?.count,
        ).toBe(2);
        expect(
          first.days[0]?.rows.some(({ fingerprint }) => fingerprint === fp(51)),
        ).toBe(false);
        clock.mockReturnValue(start + 29 * day);
        observe(fp(1));
        clock.mockReturnValue(start + 30 * day - day / 2);
        observe(fp(1));
        const rotated = sharingSnapshot(owner, undefined, Date.now());
        expect(rotated.days).toHaveLength(2);
        expect(rotated.days[0]?.installId).toBe(first.install?.id);
        expect(rotated.days[1]?.installId).toBe(rotated.install?.id);
        expect(rotated.install?.id).not.toBe(first.install?.id);
        clock.mockReturnValue(start + 100 * day);
        observe(fp(1));
        expect(sharingSnapshot(owner, undefined, Date.now()).days).toHaveLength(
          1,
        );
      } finally {
        await writer.close();
      }
    });
  } finally {
    clock.mockRestore();
  }
});
