import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeFieldReportBatch } from "../../../field-reports/src/contract.ts";
import { directApproval } from "../../../src/assembly/approval.ts";
import { readSharing } from "../../../src/assembly/report-sharing-preview.ts";
import {
  observeSharing,
  sharingSnapshot,
} from "../../../src/assembly/report-sharing-observations.ts";
import {
  LEGACY_SHARING_NAMESPACE,
  MIGRATION_BLOCKED_INSTRUCTION,
  retireLegacySharing,
  sharingSendable,
} from "../../../src/assembly/report-sharing-migration.ts";
import {
  currentSharing,
  prepareReportSharing,
  SHARING_NAMESPACE,
  sharingDay,
  sharingTimestamp,
  validSharingDay,
  wireInstallId,
} from "../../../src/assembly/report-sharing.ts";
import type { LocalState } from "../../../src/assembly/state.ts";
import type { StateOwner } from "../../../src/core/state/index.ts";
import {
  actor as storeActor,
  fixture as memoryFixture,
} from "../../core/l5-state/retention.fixture.ts";
import { reportFixture, withDeviceReportState } from "./fixtures.ts";

setDefaultTimeout(30_000);

const actor = { kind: "human", id: "fixture" } as const;
const op = "report.share";
const start = Date.UTC(2026, 11, 1) + 12 * 3_600_000;
const dayMs = 86_400_000;
const startDay = Math.floor(start / dayMs);
const fixtureSecret = "A".repeat(43);
const oldId = "12345678-1234-4321-8123-123456789abc";
const oldFingerprint = "fp1:" + "a".repeat(64);
const legacy = LEGACY_SHARING_NAMESPACE;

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

async function applySharing(
  state: LocalState,
  device: string,
  mode: "on" | "off",
) {
  const prepared = await prepare(state, device, mode);
  return prepared.apply(await evidence(state, device, prepared));
}

function legacyPolicy(consentAt = start, enabled = true) {
  return {
    enabled,
    policyVersion: 1,
    confirmation: "attended-code",
    origin: "https://field-reports.invalid",
    consentAt,
    consentDigest: `sha256:${"a".repeat(64)}`,
  };
}

function seedLegacy(owner: StateOwner, pending: unknown, consentAt = start) {
  owner.putMany(
    legacy,
    [
      { key: "policy", expectRevision: 0, value: legacyPolicy(consentAt) },
      {
        key: "identity",
        expectRevision: 0,
        value: { id: oldId, day: startDay },
      },
      { key: "pending", expectRevision: 0, value: pending },
    ],
    storeActor,
  );
}

function seedV2Consent(
  owner: StateOwner,
  overrides: {
    enabled?: boolean;
    origin?: string;
    policyVersion?: number;
    confirmation?: string | null;
    secret?: string;
    secretEpoch?: number;
    startDay?: number;
  } = {},
) {
  const enabled = overrides.enabled ?? true;
  owner.putMany(
    SHARING_NAMESPACE,
    [
      {
        key: "policy",
        expectRevision: 0,
        value: {
          enabled,
          policyVersion: overrides.policyVersion ?? 2,
          origin: overrides.origin ?? "https://field-reports.invalid",
          consentAt: start,
          consentDigest: `sha256:${"b".repeat(64)}`,
          ...(overrides.confirmation === null
            ? {}
            : {
                confirmation: overrides.confirmation ?? "attended-code",
              }),
        },
      },
    ],
    storeActor,
    {
      private: [
        {
          key: "identity",
          epoch: overrides.secretEpoch ?? 1,
          value: {
            secret: overrides.secret ?? fixtureSecret,
            startDay: overrides.startDay ?? startDay,
          },
        },
        { key: "pending", epoch: 1, value: [] },
      ],
    },
  );
}

function fileAt(owner: StateOwner, now: number, fingerprint: string) {
  observeSharing(
    owner,
    undefined,
    {
      labels: [],
      context: { forgeVersion: "0.0.12", harness: "cli", os: "linux" },
      now: () => now,
    },
    fingerprint,
    "bug",
  );
}

test("legacy_retirement_requires_reconfirmation_and_drops_old_days", async () => {
  using fixture = reportFixture();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withDeviceReportState(fixture.device, async (state) => {
      const owner = (await state.open(true))!;
      const midnight = (at: number) => sharingTimestamp(sharingDay(at));
      seedLegacy(
        owner,
        [2, 1].map((ago) => ({
          day: startDay - ago,
          rows: [
            {
              fingerprint: oldFingerprint,
              count: ago === 2 ? 3 : 1,
              firstSeen: midnight(start - ago * dayMs),
            },
          ],
        })),
      );
      owner.put(legacy, "temp", { marker: oldFingerprint }, storeActor, {
        expectRevision: 0,
      });
      owner.delete(legacy, "temp", storeActor, { expectRevision: 1 });
      await applySharing(state, fixture.device, "on");
      fileAt(owner, start, oldFingerprint);
      const before = currentSharing(owner);
      const derivedBefore = wireInstallId(before.install!, startDay);
      let networkCalls = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (() => {
        networkCalls++;
        return Promise.reject(new Error("network forbidden"));
      }) as unknown as typeof fetch;
      let outcome: ReturnType<typeof retireLegacySharing>;
      try {
        outcome = retireLegacySharing(owner);
      } finally {
        globalThis.fetch = originalFetch;
      }
      expect(networkCalls).toBe(0);
      expect(outcome?.status).toBe("retired");
      expect(owner.namespaceRetirement(legacy).status).toBe("retired");
      expect(currentSharing(owner)).toMatchObject({
        enabled: false,
        revision: 2,
      });
      expect(sharingSendable(owner)).toBe(false);
      expect(await readSharing(owner, undefined, true)).toMatchObject({
        body: null,
        byteCount: 0,
      });
      expect(owner.get(SHARING_NAMESPACE, "legacy-marker")).toMatchObject({
        revision: 1,
        value: { version: 1, wasEnabled: true, reconfirmRevision: 2 },
      });
      expect(owner.getPrivate(SHARING_NAMESPACE, "identity")).toBeUndefined();
      expect(owner.getPrivate(SHARING_NAMESPACE, "pending")).toBeUndefined();
      const events = owner.events(legacy);
      const bodies = JSON.stringify(events);
      expect(bodies.includes(oldId)).toBe(false);
      expect(bodies.includes(oldFingerprint)).toBe(false);
      expect(bodies.includes(derivedBefore)).toBe(false);
      expect(
        events.filter((event) => event.type.endsWith(":record.updated@1")),
      ).toEqual([]);
      expect(
        events.filter((event) => event.type.endsWith(":record.retired@1"))
          .length,
      ).toBeGreaterThan(0);
      expect(
        events.filter((event) => event.type.endsWith(":record.deleted@1"))
          .length,
      ).toBe(4);
      expect(derivedBefore === oldId).toBe(false);

      await applySharing(state, fixture.device, "on");
      const reconfirmed = currentSharing(owner);
      expect(reconfirmed).toMatchObject({ enabled: true, revision: 3 });
      expect(reconfirmed.install?.epoch).toBe(3);
      expect(sharingSendable(owner)).toBe(true);
      expect(sharingSnapshot(owner, undefined, start).days).toEqual([]);
      const freshFingerprint = "fp1:" + "c".repeat(64);
      fileAt(owner, start, freshFingerprint);
      clock.mockReturnValue(start + dayMs);
      const preview = (await readSharing(owner, undefined, true)) as {
        body: string;
      };
      const decoded = await decodeFieldReportBatch(
        new TextEncoder().encode(preview.body),
        Date.now(),
      );
      expect(decoded.batch.installId).not.toBe(oldId);
      expect(decoded.batch.installId).not.toBe(derivedBefore);
      expect(
        sharingSnapshot(owner, undefined, start + dayMs).days.map(
          (entry) => entry.day,
        ),
      ).toEqual([startDay]);
    });
  } finally {
    clock.mockRestore();
  }
});

test.each(["receipt", "lease", "checkpoint"] as const)(
  "retire_refuses_lease_receipt_and_checkpoint_without_changing_primary (%s)",
  async (guard) => {
    const store = await memoryFixture();
    store.owner.initialize();
    try {
      const owner = store.owner;
      seedLegacy(owner, [
        { day: startDay - 1, rows: [{ fingerprint: oldFingerprint }] },
      ]);
      const before = owner.get(legacy, "policy");
      if (guard === "receipt")
        owner.put(legacy, "receipt-probe", { ok: true }, storeActor, {
          expectRevision: 0,
          requestId: "request-1",
        });
      if (guard === "lease") {
        const holder = { actor: storeActor, session: { id: "retire-test" } };
        const lease = owner.acquire(legacy, "subject", holder, 100, "claim-1");
        owner.release(legacy, {
          subject: "subject",
          holder,
          generation: lease.generation,
        });
      }
      if (guard === "checkpoint") owner.checkpoint();
      const outcome = retireLegacySharing(owner);
      expect(outcome).toMatchObject({
        status: "blocked",
        code: "migration-blocked",
        instruction: MIGRATION_BLOCKED_INSTRUCTION,
      });
      expect(owner.get(legacy, "policy")).toEqual(before);
      expect(owner.get(legacy, "policy")?.value).toMatchObject({
        enabled: true,
      });
      expect(owner.get(legacy, "pending")).toBeDefined();
      expect(owner.namespaceRetirement(legacy).status).toBe("live");
      expect(sharingSendable(owner)).toBe(false);
      const primary = owner.put(
        "forge/report-primary",
        "key",
        { ok: true },
        storeActor,
        { expectRevision: 0 },
      );
      expect(primary.revision).toBe(1);
      const attempts = spyOn(owner, "retireNamespace");
      try {
        expect(retireLegacySharing(owner)).toMatchObject({
          status: "blocked",
          code: "migration-blocked",
        });
        expect(attempts).not.toHaveBeenCalled();
      } finally {
        attempts.mockRestore();
      }
    } finally {
      await store.close();
    }
  },
);

test("forged legacy marker cannot make unretired sharing sendable", async () => {
  const store = await memoryFixture();
  store.owner.initialize();
  try {
    const owner = store.owner;
    seedLegacy(owner, []);
    seedV2Consent(owner);
    owner.putMany(
      SHARING_NAMESPACE,
      [
        {
          key: "legacy-marker",
          expectRevision: 0,
          value: { version: 1, wasEnabled: false, reconfirmRevision: 0 },
        },
      ],
      storeActor,
    );
    expect(owner.namespaceRetirement(legacy).status).toBe("live");
    expect(currentSharing(owner).enabled).toBe(true);
    expect(sharingSendable(owner)).toBe(false);
  } finally {
    await store.close();
  }
});

test("sharing gate rejects missing disabled wrong-origin stale and malformed states", async () => {
  expect(sharingSendable(undefined)).toBe(false);
  const cases: [string, Parameters<typeof seedV2Consent>[1] | null][] = [
    ["missing", null],
    ["valid", {}],
    ["disabled", { enabled: false }],
    ["origin", { origin: "https://other.invalid" }],
    ["version", { policyVersion: 1 }],
    ["confirmation", { confirmation: null }],
    ["stale secret", { secretEpoch: 99 }],
    ["malformed secret", { secret: "not-a-secret" }],
  ];
  for (const [name, overrides] of cases) {
    const store = await memoryFixture();
    store.owner.initialize();
    try {
      if (overrides) seedV2Consent(store.owner, overrides);
      expect(sharingSendable(store.owner), name).toBe(name === "valid");
    } finally {
      await store.close();
    }
  }
});

test("legacy_marker_is_written_once_across_crash_before_retire", async () => {
  const store = await memoryFixture();
  store.owner.initialize();
  try {
    const owner = store.owner;
    seedLegacy(owner, [{ day: startDay, rows: [] }]);
    seedV2Consent(owner);
    const retiredRows = () =>
      Number(
        store.db.get(
          "SELECT count(*) AS n FROM state_retired WHERE namespace=?",
          [legacy],
        )?.n,
      );
    const crash = spyOn(owner, "retireNamespace").mockImplementationOnce(() => {
      throw new Error("crash after marker commit");
    });
    let first: ReturnType<typeof retireLegacySharing>;
    try {
      first = retireLegacySharing(owner);
    } finally {
      crash.mockRestore();
    }
    expect(first?.status).toBe("unavailable");
    expect(owner.get(SHARING_NAMESPACE, "legacy-marker")).toMatchObject({
      revision: 1,
      value: { version: 1, wasEnabled: true, reconfirmRevision: 2 },
    });
    expect(owner.getPrivate(SHARING_NAMESPACE, "identity")).toBeUndefined();
    expect(owner.getPrivate(SHARING_NAMESPACE, "pending")).toBeUndefined();
    expect(retiredRows()).toBe(0);
    expect(retireLegacySharing(owner).status).toBe("retired");
    expect(owner.get(SHARING_NAMESPACE, "legacy-marker")).toMatchObject({
      revision: 1,
      value: { version: 1, wasEnabled: true, reconfirmRevision: 2 },
    });
    expect(retiredRows()).toBe(1);
    expect(owner.getPrivate(SHARING_NAMESPACE, "identity")).toBeUndefined();
    expect(sharingSendable(owner)).toBe(false);
  } finally {
    await store.close();
  }
});

test("legacy_large_pending_retires_without_decoding", async () => {
  const big = "x".repeat(250 * 1024 - 2);
  expect(Buffer.byteLength(JSON.stringify(big))).toBe(250 * 1024);
  const store = await memoryFixture();
  store.owner.initialize();
  try {
    const owner = store.owner;
    seedLegacy(owner, big);
    const originalGet = owner.get.bind(owner);
    const reads: [string, string][] = [];
    const intercept = spyOn(owner, "get").mockImplementation(
      (namespace: string, key: string) => {
        reads.push([namespace, key]);
        return originalGet(namespace, key);
      },
    );
    let outcome: ReturnType<typeof retireLegacySharing>;
    try {
      outcome = retireLegacySharing(owner);
    } finally {
      intercept.mockRestore();
    }
    expect(outcome?.status).toBe("retired");
    expect(reads.filter(([namespace]) => namespace === legacy)).toEqual([
      [legacy, "policy"],
    ]);
    expect(owner.get(legacy, "pending")).toBeUndefined();
    expect(owner.list(legacy)).toEqual([]);
    expect(
      JSON.stringify(owner.events(legacy)).includes("x".repeat(1000)),
    ).toBe(false);
    expect(sharingSendable(owner)).toBe(false);
  } finally {
    await store.close();
  }

  const sevenDay = await memoryFixture();
  sevenDay.owner.initialize();
  try {
    const owner = sevenDay.owner;
    const days = Array.from({ length: 7 }, (_, index) => ({
      day: startDay + index,
      rows: Array.from({ length: 50 }, (_, row) => ({
        fingerprint: `fp-${index}-${row}`,
        count: 1,
      })),
    }));
    seedLegacy(owner, days);
    expect(retireLegacySharing(owner).status).toBe("retired");
    expect(owner.get(legacy, "pending")).toBeUndefined();
    expect(owner.events(legacy).length).toBeGreaterThan(0);
  } finally {
    await sevenDay.close();
  }
});

test("legacy_retirement_unicode_path_and_midnight_consent", async () => {
  const work = mkdtempSync(join(tmpdir(), "forge-sharing-"));
  try {
    const device = join(work, "device-Ω");
    await withDeviceReportState(device, async (state) => {
      const owner = (await state.open(true))!;
      const midnight = Date.UTC(2026, 0, 1);
      const consentDay = sharingDay(midnight);
      expect(Number.isInteger(consentDay)).toBe(true);
      expect(validSharingDay(consentDay)).toBe(true);
      expect(sharingTimestamp(consentDay)).toBe(
        new Date(midnight).toISOString(),
      );
      seedLegacy(
        owner,
        [{ day: consentDay, rows: [{ fingerprint: oldFingerprint }] }],
        midnight,
      );
      owner.put(legacy, "temp", { marker: oldFingerprint }, storeActor, {
        expectRevision: 0,
      });
      owner.delete(legacy, "temp", storeActor, { expectRevision: 1 });
      const first = retireLegacySharing(owner);
      expect(first.status).toBe("retired");
      const second = retireLegacySharing(owner);
      expect(second).toEqual(first);
      const events = owner.events(legacy);
      expect(JSON.stringify(events).includes(oldId)).toBe(false);
      expect(
        events.some((event) => event.type.endsWith(":record.retired@1")),
      ).toBe(true);
      expect(
        events.some((event) => event.type.endsWith(":record.deleted@1")),
      ).toBe(true);
      expect(await readSharing(owner, undefined, true)).toMatchObject({
        body: null,
      });
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("legacy_no_history_and_repeated_retirement_add_no_migration_writes", async () => {
  const snapshot = (owner: StateOwner) => ({
    records: owner.list(SHARING_NAMESPACE),
    identity: owner.getPrivate(SHARING_NAMESPACE, "identity"),
    pending: owner.getPrivate(SHARING_NAMESPACE, "pending"),
    marker: owner.get(SHARING_NAMESPACE, "legacy-marker"),
    status: owner.get(SHARING_NAMESPACE, "migration-status"),
    events: owner.events(SHARING_NAMESPACE).length,
    legacyEvents: owner.events(legacy).length,
  });

  const empty = await memoryFixture();
  empty.owner.initialize();
  try {
    seedV2Consent(empty.owner);
    const before = snapshot(empty.owner);
    expect(retireLegacySharing(empty.owner)).toEqual({ status: "absent" });
    expect(retireLegacySharing(empty.owner)).toEqual({ status: "absent" });
    expect(snapshot(empty.owner)).toEqual(before);
    expect(sharingSendable(empty.owner)).toBe(true);
  } finally {
    await empty.close();
  }

  const live = await memoryFixture();
  live.owner.initialize();
  try {
    seedLegacy(live.owner, []);
    seedV2Consent(live.owner);
    const first = retireLegacySharing(live.owner);
    expect(first.status).toBe("retired");
    const before = snapshot(live.owner);
    expect(retireLegacySharing(live.owner)).toEqual(first);
    expect(snapshot(live.owner)).toEqual(before);
  } finally {
    await live.close();
  }
});

test("stale_enabled_policy_with_old_marker_is_not_sendable", async () => {
  const store = await memoryFixture();
  store.owner.initialize();
  try {
    const owner = store.owner;
    seedLegacy(owner, []);
    seedV2Consent(owner);
    owner.putMany(
      SHARING_NAMESPACE,
      [
        {
          key: "legacy-marker",
          expectRevision: 0,
          value: { version: 1, wasEnabled: false, reconfirmRevision: 0 },
        },
      ],
      storeActor,
    );
    expect(retireLegacySharing(owner).status).toBe("unavailable");
    expect(owner.namespaceRetirement(legacy).status).toBe("live");
    expect(sharingSendable(owner)).toBe(false);
    expect(owner.get(SHARING_NAMESPACE, "policy")?.revision).toBe(1);
    expect(currentSharing(owner).enabled).toBe(true);
  } finally {
    await store.close();
  }
});

test("post_marker_reenable_stays_sendable_when_retirement_retries", async () => {
  using fixture = reportFixture();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withDeviceReportState(fixture.device, async (state) => {
      const owner = (await state.open(true))!;
      seedLegacy(owner, []);
      await applySharing(state, fixture.device, "on");
      const crash = spyOn(owner, "retireNamespace").mockImplementationOnce(
        () => {
          throw new Error("crash after marker commit");
        },
      );
      try {
        expect(retireLegacySharing(owner).status).toBe("unavailable");
      } finally {
        crash.mockRestore();
      }
      expect(owner.get(SHARING_NAMESPACE, "legacy-marker")).toMatchObject({
        revision: 1,
        value: { version: 1, wasEnabled: true, reconfirmRevision: 2 },
      });
      await applySharing(state, fixture.device, "on");
      expect(currentSharing(owner)).toMatchObject({
        enabled: true,
        revision: 3,
      });
      expect(sharingSendable(owner)).toBe(false);
      expect(retireLegacySharing(owner).status).toBe("retired");
      expect(currentSharing(owner)).toMatchObject({
        enabled: true,
        revision: 3,
      });
      expect(sharingSendable(owner)).toBe(true);
    });
  } finally {
    clock.mockRestore();
  }
});
