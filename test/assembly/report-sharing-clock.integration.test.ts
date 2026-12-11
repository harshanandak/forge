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
  run: (state: LocalState, owner: StateOwner) => void | Promise<void>,
) {
  using fixture = reportFixture();
  await withDeviceReportState(fixture.device, async (state) => {
    const enable = await prepare(state, fixture.device, "on");
    await enable.apply(await evidence(state, fixture.device, enable));
    await run(state, (await state.open(true))!);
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

test("capture_clock_and_capacity_changes_preserve_private_atomicity", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent((_state, owner) => {
      for (let age = 0; age < 7; age++) file(owner, start + age * day, age);
      const first = Math.floor(start / day);
      const beforePending = owner.getPrivate(SHARING_NAMESPACE, "pending");
      const beforeClock = owner.get(SHARING_NAMESPACE, "clock");
      expect(beforeClock?.value).toMatchObject({ day: first + 6 });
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
        file(owner, start + 7 * day, 7);
      } finally {
        intercept.mockRestore();
      }
      expect(owner.getPrivate(SHARING_NAMESPACE, "pending")).toEqual(
        beforePending,
      );
      expect(owner.get(SHARING_NAMESPACE, "clock")).toEqual(beforeClock);
      expect(
        owner
          .events(SHARING_NAMESPACE)
          .filter((event) => event.key === "clock"),
      ).toHaveLength(beforeClockEvents);
      expect(
        JSON.stringify(owner.events(SHARING_NAMESPACE)).includes(
          fingerprintFor(7),
        ),
      ).toBe(false);
    });
  } finally {
    clock.mockRestore();
  }
});
