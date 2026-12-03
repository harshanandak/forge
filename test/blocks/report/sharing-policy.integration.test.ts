import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import type { LocalState } from "../../../src/assembly/state.ts";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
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
      method: "attended-code",
      ask: prepared.ask,
      relay: { harness: "fixture", id: "fixture", pid: 1 },
    });
  } finally {
    await holder.close();
  }
}

const fingerprintFor = (index: number) =>
  "fp1:" + index.toString(16).padStart(64, "0");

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

function file(owner: StateOwner, now: number, index = 1, dnt?: string) {
  observeSharing(
    owner,
    dnt,
    {
      labels: [],
      context: { forgeVersion: "0.0.12", harness: "cli", os: "linux" },
      now: () => now,
    },
    fingerprintFor(index),
    "bug",
  );
}

test("revocation clears the first observation admitted just before its write", async () => {
  await withConsent(async (state, owner, device) => {
    const disable = await prepare(state, device, "off");
    const proof = await evidence(state, device, disable);
    const original = owner.putMany.bind(owner);
    const intercept = spyOn(owner, "putMany").mockImplementationOnce(
      (...args) => {
        owner.put(SHARING_NAMESPACE, "pending", [], actor, {
          expectRevision: 0,
        });
        return original(...args);
      },
    );
    try {
      await expect(disable.apply(proof)).resolves.toEqual({
        enabled: false,
        revision: 2,
      });
      expect(intercept).toHaveBeenCalledTimes(1);
      expect(currentSharing(owner)).toMatchObject({
        enabled: false,
        identity: { value: null },
      });
      expect(owner.get(SHARING_NAMESPACE, "pending")).toMatchObject({
        value: null,
        revision: 2,
      });
    } finally {
      intercept.mockRestore();
    }
  });
});

test("busy timeout changes take no write lock and restore the previous value", async () => {
  using fixture = reportFixture();
  let attempts = 0;
  const result = await createSqliteStore(fixture.root, {
    step(name) {
      if (name === "write-lock-attempt") attempts++;
    },
  }).open({ path: ":memory:", readOnly: false });
  if (!result.ok) throw Error(result.unavailable.reason);
  try {
    const db = result.handle.value;
    db.exec("PRAGMA busy_timeout=2500");
    const before = attempts;
    const owner = new StateOwner(db, { now: Date.now });
    const stop = new Error("stop observation");
    expect(() =>
      owner.withoutBusyWait(() => {
        throw stop;
      }),
    ).toThrow(stop);
    expect(attempts).toBe(before);
    expect(Number(db.get("PRAGMA busy_timeout")?.timeout)).toBe(2500);
  } finally {
    await result.handle.close();
  }
});

test("opening an eighth day replaces only the oldest day at the seven-day cap", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent((_state, owner) => {
      for (let age = 0; age < 7; age++) file(owner, start + age * day, age);
      const first = Math.floor(start / day);
      expect(
        sharingSnapshot(owner, undefined, start + 7 * day).days[0]?.day,
      ).toBe(first);
      file(owner, start + 7 * day, 7, "0");
      const full = sharingSnapshot(owner, undefined, start + 7 * day);
      expect(full.days.map((entry) => entry.day)).toEqual(
        Array.from({ length: 7 }, (_, offset) => first + offset + 1),
      );
      file(owner, start + 8 * day, 8);
      const afterExpiry = sharingSnapshot(owner, undefined, start + 8 * day);
      expect(afterExpiry.days).toHaveLength(7);
      expect(afterExpiry.days[0]?.day).toBe(first + 2);
      expect(afterExpiry.days.at(-1)?.day).toBe(first + 8);
    });
  } finally {
    clock.mockRestore();
  }
});

test("malformed pending days or rows fail closed without modifying pending state", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent((_state, owner) => {
      {
        file(owner, start);
        const control = sharingSnapshot(owner, undefined, start);
        expect(control.days[0]?.rows).toHaveLength(1);
        const valid = control.days[0]!;
        const row = valid.rows[0]!;
        for (const bad of [
          { ...valid, day: -1 },
          { ...valid, installId: "invalid" },
          { ...valid, rows: null },
          { ...valid, rows: Array.from({ length: 51 }, () => row) },
          { ...valid, rows: [row, row] },
          { ...valid, rows: [{ ...row, count: 0 }] },
          { ...valid, rows: [{ ...row, line: "unexpected" }] },
          {
            ...valid,
            rows: [{ ...row, firstSeen: "2025-01-01T00:00:00.000Z" }],
          },
        ]) {
          const pending = owner.put(
            SHARING_NAMESPACE,
            "pending",
            [bad],
            actor,
            {
              expectRevision: owner.get(SHARING_NAMESPACE, "pending")!.revision,
            },
          );
          expect(sharingSnapshot(owner, undefined, start)).toMatchObject({
            reason: "invalid-pending",
            days: [],
          });
          file(owner, start, 2);
          expect(owner.get(SHARING_NAMESPACE, "pending")).toEqual(pending);
        }
      }
    });
  } finally {
    clock.mockRestore();
  }
});

test("DNT, backward clocks and invalid clocks leave consent, identity and pending observations untouched", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent((_state, owner) => {
      file(owner, start + 2 * day);
      expect(
        sharingSnapshot(owner, undefined, start + 2 * day).days[0]?.rows,
      ).toHaveLength(1);
      const saved = owner.list(SHARING_NAMESPACE);
      for (const [now, dnt] of [
        [start + 3 * day, "1"],
        [start + day, undefined],
        [NaN, undefined],
      ] as const) {
        file(owner, now, 2, dnt);
        expect(owner.list(SHARING_NAMESPACE)).toEqual(saved);
      }
    });
  } finally {
    clock.mockRestore();
  }
});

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
