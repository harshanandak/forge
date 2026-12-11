import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { directApproval } from "../../src/assembly/approval.ts";
import {
  observeSharing,
  sharingSnapshot,
} from "../../src/assembly/report-sharing-observations.ts";
import {
  prepareReportSharing,
  SHARING_NAMESPACE,
} from "../../src/assembly/report-sharing.ts";
import type { LocalState } from "../../src/assembly/state.ts";
import type { StateOwner } from "../../src/core/state/index.ts";
import {
  reportFixture,
  withDeviceReportState,
} from "../blocks/report/fixtures.ts";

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
      method: "attended-code",
      ask: prepared.ask,
      relay: { harness: "fixture", id: "fixture", pid: 1 },
    });
  } finally {
    await holder.close();
  }
}

async function withConsent(
  run: (
    state: LocalState,
    owner: StateOwner,
    device: string,
  ) => void | Promise<void>,
) {
  using fixture = reportFixture();
  await withDeviceReportState(fixture.device, async (state) => {
    const enable = await prepare(state, fixture.device, "on");
    await enable.apply(await evidence(state, fixture.device, enable));
    await run(state, (await state.open(true))!, fixture.device);
  });
}

const fingerprintFor = (index: number) =>
  "fp1:" + index.toString(16).padStart(64, "0");

function file(owner: StateOwner, now: number, index = 1) {
  observeSharing(
    owner,
    undefined,
    {
      labels: [],
      context: { forgeVersion: "0.0.12", harness: "cli", os: "linux" },
      now: () => now,
    },
    fingerprintFor(index),
    "bug",
  );
}

test("rollback_after_drain", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent((_state, owner) => {
      const floorTime = start + 10 * day;
      const floorDay = Math.floor(floorTime / day);
      file(owner, floorTime, 1);
      const epoch = owner.get(SHARING_NAMESPACE, "policy")?.revision ?? 0;
      const initial = owner.get(SHARING_NAMESPACE, "clock");
      expect(initial?.value).toEqual({
        version: 1,
        epoch,
        day: floorDay,
      });
      const identity = JSON.stringify(
        owner.getPrivate(SHARING_NAMESPACE, "identity"),
      );
      owner.putMany(SHARING_NAMESPACE, [], actor, {
        private: [{ key: "pending", epoch, value: null }],
      });
      const eventsAfterDrain = owner.events(SHARING_NAMESPACE).length;
      const recordsAfterDrain = JSON.stringify(owner.list(SHARING_NAMESPACE));
      file(owner, start + 5 * day, 2);
      expect(sharingSnapshot(owner, undefined, start + 5 * day)).toMatchObject({
        reason: "clock",
        days: [],
      });
      expect(owner.getPrivate(SHARING_NAMESPACE, "pending")).toBeUndefined();
      expect(owner.events(SHARING_NAMESPACE)).toHaveLength(eventsAfterDrain);
      expect(JSON.stringify(owner.list(SHARING_NAMESPACE))).toBe(
        recordsAfterDrain,
      );
      expect(
        JSON.stringify(owner.getPrivate(SHARING_NAMESPACE, "identity")),
      ).toBe(identity);
      file(owner, floorTime, 2);
      expect(
        sharingSnapshot(owner, undefined, floorTime).days.at(-1)?.day,
      ).toBe(floorDay);
      const atFloorRevision = owner.get(SHARING_NAMESPACE, "clock")?.revision;
      file(owner, start + 11 * day, 3);
      file(owner, start + 11 * day, 4);
      const advanced = owner.get(SHARING_NAMESPACE, "clock");
      expect(advanced?.value).toEqual({
        version: 1,
        epoch,
        day: floorDay + 1,
      });
      expect(advanced?.revision).toBe((atFloorRevision ?? 0) + 1);
      expect(
        JSON.stringify(owner.getPrivate(SHARING_NAMESPACE, "identity")),
      ).toBe(identity);
    });
  } finally {
    clock.mockRestore();
  }
});

test("capacity_full_capture_advances_clock_without_evicting", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent((_state, owner) => {
      for (let age = 0; age < 7; age++) file(owner, start + age * day, age);
      const first = Math.floor(start / day);
      file(owner, start + 7 * day, 7);
      expect(
        sharingSnapshot(owner, undefined, start + 7 * day).days.map(
          (entry) => entry.day,
        ),
      ).toEqual(Array.from({ length: 7 }, (_, offset) => first + offset));
      expect(owner.get(SHARING_NAMESPACE, "clock")?.value).toMatchObject({
        day: first + 7,
      });
    });
  } finally {
    clock.mockRestore();
  }
});

test("capture_sabotage_between_snapshot_and_commit_writes_nothing", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent((_state, owner) => {
      file(owner, start, 0);
      file(owner, start + day, 1);
      const beforePending = owner.getPrivate(SHARING_NAMESPACE, "pending");
      const beforeClock = owner.get(SHARING_NAMESPACE, "clock");
      const beforeClockEvents = owner
        .events(SHARING_NAMESPACE)
        .filter((event) => event.key === "clock").length;
      const original = owner.putMany.bind(owner);
      const intercept = spyOn(owner, "putMany").mockImplementationOnce(
        (...args) => {
          const policy = owner.get(SHARING_NAMESPACE, "policy")!;
          original(
            SHARING_NAMESPACE,
            [
              {
                key: "policy",
                expectRevision: policy.revision,
                value: {
                  ...(policy.value as Record<string, unknown>),
                  consentAt: start + day,
                },
              },
            ],
            actor,
          );
          return original(...args);
        },
      );
      try {
        file(owner, start + 2 * day, 2);
        expect(intercept).toHaveBeenCalledTimes(1);
      } finally {
        intercept.mockRestore();
      }
      expect(owner.getPrivate(SHARING_NAMESPACE, "pending")).toEqual(
        beforePending,
      );
      expect(
        JSON.stringify(owner.getPrivate(SHARING_NAMESPACE, "pending")),
      ).not.toContain(fingerprintFor(2));
      expect(owner.get(SHARING_NAMESPACE, "clock")).toEqual(beforeClock);
      expect(
        owner
          .events(SHARING_NAMESPACE)
          .filter((event) => event.key === "clock"),
      ).toHaveLength(beforeClockEvents);
    });
  } finally {
    clock.mockRestore();
  }
});

test("missing_or_stale_clock_bootstraps_without_recording_rolled_back_days", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent((_state, owner) => {
      for (let age = 0; age < 3; age++) file(owner, start + age * day, age);
      const first = Math.floor(start / day);
      const epoch = owner.get(SHARING_NAMESPACE, "policy")?.revision ?? 0;
      owner.delete(SHARING_NAMESPACE, "clock", actor, {
        expectRevision: owner.get(SHARING_NAMESPACE, "clock")!.revision,
      });
      expect(sharingSnapshot(owner, undefined, start + 3 * day).reason).toBe(
        "clock",
      );
      file(owner, start + 3 * day, 3);
      expect(owner.get(SHARING_NAMESPACE, "clock")?.value).toEqual({
        version: 1,
        epoch,
        day: first + 3,
      });
      expect(
        sharingSnapshot(owner, undefined, start + 3 * day).days.map(
          (entry) => entry.day,
        ),
      ).toEqual([first, first + 1, first + 2, first + 3]);
      const pendingAfterBootstrap = JSON.stringify(
        owner.getPrivate(SHARING_NAMESPACE, "pending"),
      );
      file(owner, start + day, 9);
      expect(
        JSON.stringify(owner.getPrivate(SHARING_NAMESPACE, "pending")),
      ).toBe(pendingAfterBootstrap);
      owner.put(
        SHARING_NAMESPACE,
        "clock",
        { version: 1, epoch: epoch + 9, day: first + 3 },
        actor,
        { expectRevision: owner.get(SHARING_NAMESPACE, "clock")!.revision },
      );
      file(owner, start + 4 * day, 4);
      expect(owner.get(SHARING_NAMESPACE, "clock")?.value).toEqual({
        version: 1,
        epoch,
        day: first + 4,
      });
      owner.put(
        SHARING_NAMESPACE,
        "clock",
        { version: 1, epoch, day: "bad" },
        actor,
        { expectRevision: owner.get(SHARING_NAMESPACE, "clock")!.revision },
      );
      const pendingBeforeCorrupt = JSON.stringify(
        owner.getPrivate(SHARING_NAMESPACE, "pending"),
      );
      file(owner, start + 5 * day, 5);
      expect(
        JSON.stringify(owner.getPrivate(SHARING_NAMESPACE, "pending")),
      ).toBe(pendingBeforeCorrupt);
      expect(owner.get(SHARING_NAMESPACE, "clock")?.value).toEqual({
        version: 1,
        epoch,
        day: "bad",
      });
    });
  } finally {
    clock.mockRestore();
  }
});

test("capture_beyond_clock_day_limit_writes_nothing", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent((_state, owner) => {
      const first = Math.floor(start / day);
      file(owner, Date.UTC(10_000, 0, 1), 1);
      expect(owner.getPrivate(SHARING_NAMESPACE, "pending")).toBeUndefined();
      expect(owner.get(SHARING_NAMESPACE, "clock")?.value).toMatchObject({
        day: first,
      });
      expect(
        sharingSnapshot(owner, undefined, Date.UTC(10_000, 0, 1)).reason,
      ).toBe("clock");
    });
  } finally {
    clock.mockRestore();
  }
});

test("disable_removes_clock_with_private_state", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent(async (state, owner, device) => {
      file(owner, start, 1);
      expect(owner.get(SHARING_NAMESPACE, "clock")).toBeDefined();
      const disable = await prepare(state, device, "off");
      await disable.apply(await evidence(state, device, disable));
      const disabled = (await state.open(false))!;
      expect(disabled.get(SHARING_NAMESPACE, "clock")).toBeUndefined();
      expect(
        disabled.getPrivate(SHARING_NAMESPACE, "identity"),
      ).toBeUndefined();
      expect(disabled.getPrivate(SHARING_NAMESPACE, "pending")).toBeUndefined();
      const enable = await prepare(state, device, "on");
      await enable.apply(await evidence(state, device, enable));
      const enabled = (await state.open(false))!;
      expect(enabled.get(SHARING_NAMESPACE, "clock")?.value).toEqual({
        version: 1,
        epoch: enabled.get(SHARING_NAMESPACE, "policy")?.revision,
        day: Math.floor(start / day),
      });
    });
  } finally {
    clock.mockRestore();
  }
});
