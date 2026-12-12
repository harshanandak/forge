import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { decodeFieldReportBatch } from "../../../field-reports/src/contract.ts";
import { readSharing } from "../../../src/assembly/report-sharing-preview.ts";
import type { LocalState } from "../../../src/assembly/state.ts";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import { directApproval } from "../../../src/assembly/approval.ts";
import {
  observeOpUsage,
  observeSharing,
  sharingSnapshot,
  usageKeyFor,
} from "../../../src/assembly/report-sharing-observations.ts";
import { createReportSenderLauncher } from "../../../src/assembly/report-sender-launch.ts";
import { reportSuppressors } from "../../../src/assembly/report-suppressors.ts";
import {
  currentSharing,
  prepareReportSharing,
  SHARING_NAMESPACE,
  sharingTimestamp,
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

function file(
  owner: StateOwner,
  now: number,
  index = 1,
  dnt?: Parameters<typeof observeSharing>[1],
) {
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
        original(SHARING_NAMESPACE, [], actor, {
          private: [{ key: "pending", epoch: 1, value: [] }],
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
      });
      expect(
        owner.getPrivate(SHARING_NAMESPACE, "identity") === undefined,
      ).toBe(true);
      expect(owner.getPrivate(SHARING_NAMESPACE, "pending")).toBeUndefined();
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

test("day_seven_launch_survives_capture", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent(async (_state, owner) => {
      for (let age = 0; age < 7; age++) file(owner, start + age * day, age);
      const first = Math.floor(start / day);
      file(owner, start + 7 * day, 7, "0");
      const full = sharingSnapshot(owner, undefined, start + 7 * day);
      expect(full.days.map((entry) => entry.day)).toEqual(
        Array.from({ length: 7 }, (_, offset) => first + offset),
      );
      expect(full.days.some((entry) => entry.day === first + 7)).toBe(false);
      clock.mockReturnValue(start + 7 * day);
      const preview = (await readSharing(owner, undefined, true)) as {
        body: string | null;
      };
      expect(preview.body).not.toBeNull();
      const decoded = await decodeFieldReportBatch(
        new TextEncoder().encode(preview.body!),
        start + 7 * day,
      );
      expect(decoded.batch.day).toBe(sharingTimestamp(first).slice(0, 10));
      file(owner, start + 8 * day, 8);
      const afterExpiry = sharingSnapshot(owner, undefined, start + 8 * day);
      expect(afterExpiry.days.map((entry) => entry.day)).toEqual([
        ...Array.from({ length: 6 }, (_, offset) => first + offset + 1),
        first + 8,
      ]);
      file(owner, start + 8 * day, 8);
      const existingToday = sharingSnapshot(owner, undefined, start + 8 * day);
      expect(existingToday.days.at(-1)?.rows[0]?.count).toBe(2);
    });
  } finally {
    clock.mockRestore();
  }
});

test("windows_suppressor_case_collision", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent((_state, owner, device) => {
      const permissive = reportSuppressors(
        { DO_NOT_TRACK: "0", FORGE_REPORTS_DEBUG: "0" },
        "win32",
      );
      file(owner, start, 1, permissive);
      expect(
        sharingSnapshot(owner, undefined, start).days[0]?.rows,
      ).toHaveLength(1);
      const mixedEnv = {
        DO_NOT_TRACK: "0",
        do_not_track: "yes",
        FORGE_REPORTS_DEBUG: "0",
        forge_reports_debug: "1",
        NODE_OPTIONS: "--require=runtime-option-marker",
        GITHUB_TOKEN: "credential-fixture-marker",
      } as const;
      const suppressed = reportSuppressors(mixedEnv, "win32");
      expect(suppressed).toEqual({
        DO_NOT_TRACK: "1",
        FORGE_REPORTS_DEBUG: "1",
      });
      const before = JSON.stringify(
        owner.getPrivate(SHARING_NAMESPACE, "pending"),
      );
      file(owner, start + day, 2, suppressed);
      expect(
        JSON.stringify(owner.getPrivate(SHARING_NAMESPACE, "pending")),
      ).toBe(before);
      const requests: unknown[] = [];
      const launcher = createReportSenderLauncher(
        () => ({
          executable: { kind: "resolved", path: process.execPath },
          senderModule: "sender.js",
        }),
        {
          start: (...request) => {
            requests.push(request);
            return Promise.resolve();
          },
        },
      );
      const prepared = launcher.prepare(device, {
        ...mixedEnv,
        LANG: "en_US.UTF-8",
        LC_ALL: "C",
        SystemRoot: "system-root-fixture",
        WINDIR: "windows-dir-fixture",
      });
      try {
        expect(prepared).toBeDefined();
        const childEnv = prepared?.options.env ?? {};
        expect(
          Object.keys(childEnv).filter(
            (key) => key.toUpperCase() === "DO_NOT_TRACK",
          ),
        ).toEqual(["DO_NOT_TRACK"]);
        expect(
          Object.keys(childEnv).filter(
            (key) => key.toUpperCase() === "FORGE_REPORTS_DEBUG",
          ),
        ).toEqual(["FORGE_REPORTS_DEBUG"]);
        const suppressor = process.platform === "win32" ? "1" : "0";
        expect(childEnv.DO_NOT_TRACK).toBe(suppressor);
        expect(childEnv.FORGE_REPORTS_DEBUG).toBe(suppressor);
        if (process.platform === "win32") {
          expect(childEnv.SystemRoot).toBe("system-root-fixture");
          expect(childEnv.WINDIR).toBe("windows-dir-fixture");
        } else {
          expect(childEnv.LANG).toBe("en_US.UTF-8");
          expect(childEnv.LC_ALL).toBe("C");
        }
        expect(JSON.stringify(childEnv)).not.toContain(
          "credential-fixture-marker",
        );
        expect(JSON.stringify(childEnv)).not.toContain("runtime-option-marker");
      } finally {
        prepared?.close();
      }
      expect(requests).toEqual([]);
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
          { ...valid, installId: "12345678-1234-4321-8123-123456789abc" },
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
          const pending = {
            key: "pending",
            epoch: control.revision,
            value: [bad],
          };
          owner.putMany(SHARING_NAMESPACE, [], actor, { private: [pending] });
          expect(sharingSnapshot(owner, undefined, start)).toMatchObject({
            reason: "invalid-pending",
            days: [],
          });
          file(owner, start, 2);
          expect(owner.getPrivate(SHARING_NAMESPACE, "pending")).toEqual({
            epoch: pending.epoch,
            value: pending.value,
          });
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
      const saved = () =>
        JSON.stringify([
          owner.list(SHARING_NAMESPACE),
          owner.getPrivate(SHARING_NAMESPACE, "identity"),
          owner.getPrivate(SHARING_NAMESPACE, "pending"),
        ]);
      const before = saved();
      for (const [now, dnt] of [
        [start + 3 * day, "1"],
        [start + day, undefined],
        [NaN, undefined],
      ] as const) {
        file(owner, now, 2, dnt);
        expect(saved() === before).toBe(true);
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
      (await state.open(false))?.getPrivate(SHARING_NAMESPACE, "identity"),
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
      install: undefined,
    });
    await expect(
      enable.apply(await evidence(state, fixture.device, enable)),
    ).resolves.toEqual({ enabled: true, revision: 1 });
    const before = currentSharing(await state.open(false));
    expect(before.enabled).toBe(true);
    expect(before.install?.epoch).toBe(1);
    expect(before.install?.startDay).toBe(Math.floor(before.consentAt! / day));
    expect(Buffer.from(before.install!.secret, "base64url").byteLength).toBe(
      32,
    );
    await expect(
      stale.apply(await evidence(state, fixture.device, stale)),
    ).rejects.toMatchObject({ error: { code: "REVISION_CONFLICT" } });
    expect(
      JSON.stringify(currentSharing(await state.open(false))) ===
        JSON.stringify(before),
    ).toBe(true);

    const disable = await prepare(state, fixture.device, "off");
    await disable.apply(await evidence(state, fixture.device, disable));
    const cleared = currentSharing(await state.open(false));
    expect(cleared).toMatchObject({
      enabled: false,
      revision: 2,
      install: undefined,
    });
    expect(
      (await state.open(false))?.getPrivate(SHARING_NAMESPACE, "identity"),
    ).toBeUndefined();
  });
});

test("daily observations cap rows and store only day and rows through rotation", async () => {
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
        expect(
          rotated.days.every(
            (entry) => Object.keys(entry).sort().join() === "day,rows",
          ),
        ).toBe(true);
        expect(rotated.install?.secret === first.install?.secret).toBe(true);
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

const fixtureSecret = "A".repeat(43);
const startDay = Math.floor(start / day);
const legacySharing = "~builtin/forge-report-sharing-v1";

async function atConsentStart(run: Parameters<typeof withConsent>[0]) {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent(run);
  } finally {
    clock.mockRestore();
  }
}

async function previewId(owner: StateOwner) {
  const preview = (await readSharing(owner, undefined, true)) as {
    body: string;
  };
  const decoded = await decodeFieldReportBatch(
    new TextEncoder().encode(preview.body),
    Date.now(),
  );
  expect(preview.body).toBe(decoded.body);
  return decoded.batch.installId;
}

function seedIdentity(owner: StateOwner, epoch: number, consentDay = startDay) {
  owner.putMany(SHARING_NAMESPACE, [], actor, {
    private: [
      {
        key: "identity",
        epoch,
        value: { secret: fixtureSecret, startDay: consentDay },
      },
    ],
  });
}

test("preview matches the v1 HMAC vector for its pending day and consent epoch", async () => {
  await atConsentStart(async (state, owner, device) => {
    seedIdentity(owner, 1);
    file(owner, start + 28 * day);
    file(owner, start + 29 * day);
    file(owner, start + 30 * day);
    const clock = spyOn(Date, "now");
    clock.mockReturnValue(start + 30 * day);
    const before = await previewId(owner);
    expect(await previewId(owner)).toBe(before);
    clock.mockReturnValue(start + 36 * day);
    const sameWindow = await previewId(owner);
    clock.mockReturnValue(start + 37 * day);
    const nextWindow = await previewId(owner);
    for (const mode of ["off", "on"] as const) {
      const change = await prepare(state, device, mode);
      await change.apply(await evidence(state, device, change));
    }
    seedIdentity(owner, 3, startDay + 37);
    file(owner, Date.now());
    clock.mockReturnValue(start + 38 * day);
    const nextEpoch = await previewId(owner);
    expect(
      [before, sameWindow, nextWindow, nextEpoch].every(
        (id) => !JSON.stringify(owner.list(SHARING_NAMESPACE)).includes(id),
      ),
      "wire IDs are absent from journaled records",
    ).toBe(true);
    expect([before, sameWindow, nextWindow, nextEpoch]).toEqual([
      "bceeb52a-03ca-4daf-8763-2858730d2021",
      "bceeb52a-03ca-4daf-8763-2858730d2021",
      "ab27a97a-5a11-477e-b130-d5bd14f1a0c7",
      "fcc3ac46-f26c-49de-87fe-ca174aef34a0",
    ]);
  });
});

test("twenty filings grow sharing event history by zero events", async () => {
  await atConsentStart((_state, owner) => {
    const before = owner.events(SHARING_NAMESPACE).length;
    for (let index = 1; index <= 20; index++) file(owner, start, index);
    expect(sharingSnapshot(owner, undefined, start).days[0]?.rows).toHaveLength(
      20,
    );
    expect(owner.events(SHARING_NAMESPACE).length - before).toBe(0);
  });
});

test("revoke removes the secret, wire ID and planted fingerprint from all state tables", async () => {
  await atConsentStart(async (state, owner, device) => {
    seedIdentity(owner, 1);
    file(owner, start);
    spyOn(Date, "now").mockReturnValue(start + day);
    const wireId = await previewId(owner);
    const change = await prepare(state, device, "off");
    await change.apply(await evidence(state, device, change));
    using db = new Database(join(device, "records.sqlite"), { readonly: true });
    for (const table of ["state_events", "state_records", "state_private"]) {
      const found = db
        .query(
          `SELECT count(*) AS n FROM ${table}
         WHERE instr(body, ?) > 0 OR instr(body, ?) > 0 OR instr(body, ?) > 0`,
        )
        .get(fixtureSecret, wireId, fingerprintFor(1));
      expect(found, table).toEqual({ n: 0 });
    }
  });
});

test("fresh consent is required before a legacy sharing record can contribute to preview", async () => {
  using fixture = reportFixture();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withDeviceReportState(fixture.device, async (state) => {
      const owner = (await state.open(true))!;
      const id = "12345678-1234-4321-8123-123456789abc";
      owner.putMany(
        legacySharing,
        [
          {
            key: "policy",
            expectRevision: 0,
            value: {
              enabled: true,
              policyVersion: 2,
              confirmation: "attended-code",
              origin: "https://field-reports.invalid",
              consentAt: start,
              consentDigest: `sha256:${"a".repeat(64)}`,
            },
          },
          { key: "identity", expectRevision: 0, value: { id, day: startDay } },
        ],
        actor,
      );
      expect(await readSharing(owner, undefined, false)).toMatchObject({
        enabled: false,
        reason: "off",
      });
    });
  } finally {
    clock.mockRestore();
  }
});

test("stale private slots cannot preview and fresh capture replaces the old queue", async () => {
  await atConsentStart(async (state, owner, device) => {
    file(owner, start);
    const stale = owner.getPrivate(SHARING_NAMESPACE, "pending")!;
    const enable = await prepare(state, device, "on");
    await enable.apply(await evidence(state, device, enable));
    owner.putMany(SHARING_NAMESPACE, [], actor, {
      private: [{ key: "pending", ...stale }],
    });
    spyOn(Date, "now").mockReturnValue(start + day);
    expect(await readSharing(owner, undefined, true)).toMatchObject({
      body: null,
    });
    file(owner, start + day, 2);
    const pending = owner.getPrivate(SHARING_NAMESPACE, "pending");
    expect(pending?.epoch).toBe(2);
    expect(JSON.stringify(pending).includes(fingerprintFor(1))).toBe(false);
    expect(JSON.stringify(pending).includes(fingerprintFor(2))).toBe(true);
    spyOn(Date, "now").mockReturnValue(start + 2 * day);
    expect(typeof (await previewId(owner))).toBe("string");
    seedIdentity(owner, 1);
    expect(await readSharing(owner, undefined, true)).toMatchObject({
      body: null,
    });
    file(owner, start + 2 * day, 3);
    expect(owner.getPrivate(SHARING_NAMESPACE, "pending")).toEqual(pending);
  });
});

test("capture preserves a private queue update made before its transaction", async () => {
  await atConsentStart((_state, owner) => {
    file(owner, start);
    const original = owner.putMany.bind(owner);
    const intercept = spyOn(owner, "putMany").mockImplementationOnce(
      (...args) => {
        file(owner, start, 2);
        return original(...args);
      },
    );
    try {
      file(owner, start, 3);
      expect(
        sharingSnapshot(owner, undefined, start).days[0]?.rows.map(
          (row) => row.fingerprint,
        ),
      ).toEqual([fingerprintFor(1), fingerprintFor(2)]);
    } finally {
      intercept.mockRestore();
    }
  });
});

test("op usage counts built-in ops and collapses everything else to other", async () => {
  const allowlist = new Set(["issue.list", "report.create"]);
  expect(usageKeyFor("issue.list", allowlist)).toBe("issue.list");
  expect(usageKeyFor("acme.frobnicate", allowlist)).toBe("other");
  expect(usageKeyFor(undefined, allowlist)).toBe("other");
  expect(usageKeyFor("Issue List", allowlist)).toBe("other");
  expect(usageKeyFor(`${"a".repeat(21)}.${"b".repeat(22)}`, allowlist)).toBe(
    "other",
  );
  await atConsentStart((_state, owner) => {
    const now = start;
    observeOpUsage(owner, undefined, now, "issue.list", allowlist);
    observeOpUsage(owner, undefined, now, "issue.list", allowlist);
    observeOpUsage(owner, undefined, now, "report.create", allowlist);
    observeOpUsage(owner, undefined, now, "acme.frobnicate", allowlist);
    observeOpUsage(owner, undefined, now, undefined, allowlist);
    expect(sharingSnapshot(owner, undefined, now).usageDays).toEqual([
      {
        day: Math.floor(start / day),
        opCounts: { "issue.list": 2, "report.create": 1, other: 2 },
      },
    ]);
    const before = JSON.stringify(owner.getPrivate(SHARING_NAMESPACE, "usage"));
    observeOpUsage(owner, undefined, start - day, "issue.list", allowlist);
    expect(JSON.stringify(owner.getPrivate(SHARING_NAMESPACE, "usage"))).toBe(
      before,
    );
  });
});

test("op usage stays uncounted while off or suppressed and revocation purges it", async () => {
  const allowlist = new Set(["issue.list"]);
  await atConsentStart(async (state, owner, device) => {
    observeOpUsage(
      owner,
      { FORGE_NO_TELEMETRY: "1" },
      start,
      "issue.list",
      allowlist,
    );
    observeOpUsage(owner, "1", start, "issue.list", allowlist);
    expect(owner.getPrivate(SHARING_NAMESPACE, "usage")).toBeUndefined();
    observeOpUsage(owner, undefined, start, "issue.list", allowlist);
    expect(sharingSnapshot(owner, undefined, start).usageDays).toHaveLength(1);
    const disable = await prepare(state, device, "off");
    await disable.apply(await evidence(state, device, disable));
    expect(owner.getPrivate(SHARING_NAMESPACE, "usage")).toBeUndefined();
    observeOpUsage(owner, undefined, start, "issue.list", allowlist);
    expect(owner.getPrivate(SHARING_NAMESPACE, "usage")).toBeUndefined();
  });
});

test("op usage distinct keys stay bounded and overflow folds to other", async () => {
  const names = (count: number) =>
    new Set(Array.from({ length: count }, (_, index) => `op${index}.run`));
  await atConsentStart((_state, owner) => {
    const allowlist = names(70);
    observeOpUsage(owner, undefined, start, "custom.op", allowlist);
    for (const op of allowlist)
      observeOpUsage(owner, undefined, start, op, allowlist);
    const [today] = sharingSnapshot(owner, undefined, start).usageDays;
    const keys = Object.keys(today?.opCounts ?? {});
    expect(keys.length).toBeLessThanOrEqual(64);
    expect(today?.opCounts.other).toBeGreaterThanOrEqual(1);
    observeOpUsage(owner, undefined, start, "op0.run", allowlist);
    const after = sharingSnapshot(owner, undefined, start).usageDays[0];
    expect(after?.opCounts["op0.run"]).toBe(
      (today?.opCounts["op0.run"] ?? 0) + 1,
    );
    expect(Object.keys(after?.opCounts ?? {}).length).toBe(keys.length);
  });
});

test("consent after policy deletion uses the revision committed by the state owner", async () => {
  await atConsentStart(async (state, owner, device) => {
    file(owner, start);
    owner.delete(SHARING_NAMESPACE, "policy", actor, { expectRevision: 1 });
    const enable = await prepare(state, device, "on");
    await expect(
      enable.apply(await evidence(state, device, enable)),
    ).resolves.toEqual({
      enabled: true,
      revision: 3,
    });
    expect(currentSharing(owner).install?.epoch).toBe(3);
    expect(owner.getPrivate(SHARING_NAMESPACE, "pending")).toBeUndefined();
  });
});
