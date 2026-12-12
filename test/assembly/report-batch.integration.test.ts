import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeFieldReportBatch,
  MAX_BATCH_BYTES,
} from "../../field-reports/src/contract.ts";
import { directApproval } from "../../src/assembly/approval.ts";
import {
  buildFrozenCandidate,
  type FrozenBatch,
} from "../../src/assembly/report-batch.ts";
import {
  prepareSendSession as prepareSession,
  SEND_SUBJECT,
} from "../../src/assembly/report-delivery-state.ts";
import { readSharing } from "../../src/assembly/report-sharing-preview.ts";
import {
  observeOpUsage,
  observeSharing,
  sharingSnapshot as snapshotOf,
} from "../../src/assembly/report-sharing-observations.ts";
import {
  currentSharing,
  prepareReportSharing,
  SHARING_NAMESPACE as NS,
  sharingTimestamp,
  wireInstallId,
} from "../../src/assembly/report-sharing.ts";
import {
  openPrivateDeviceRoot,
  type LocalState,
} from "../../src/assembly/state.ts";
import type { StateOwner } from "../../src/core/state/index.ts";
import {
  reportFixture,
  withDeviceReportState,
} from "../blocks/report/fixtures.ts";
setDefaultTimeout(30_000);
const actor = { kind: "human", id: "fixture" } as const;
const context = { forgeVersion: "0.0.12", harness: "cli", os: "linux" };
const op = "report.share";
const start = Date.UTC(2026, 11, 1) + 12 * 3_600_000;
const day = 86_400_000;
const startDay = Math.floor(start / day);
const fixturePath = fileURLToPath(
  new URL("./report-batch.fixture.ts", import.meta.url),
);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const fp = (index: number) => "fp1:" + index.toString(16).padStart(64, "0");
const leaseOf = (owner: StateOwner) => owner.lease(NS, SEND_SUBJECT);
const frozenOf = (owner: StateOwner) => owner.getPrivate(NS, "frozen");
const senderOf = (owner: StateOwner) => owner.get(NS, "sender");
const putPrivate = (
  owner: StateOwner,
  epoch: number,
  value: unknown,
  key = "pending",
) => owner.putMany(NS, [], actor, { private: [{ key, epoch, value }] });
const signal = () => new AbortController().signal;
function prepare(state: LocalState, device: string, mode: "on" | "off") {
  return prepareReportSharing(state, device, op, { mode }, signal());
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
const observed = (now: number) => ({ labels: [], context, now: () => now });
function file(owner: StateOwner, now: number, index = 1) {
  observeSharing(owner, undefined, observed(now), fp(index), "bug");
}
type Kid = { child: ChildProcess; output: () => string; done: Promise<string> };
function spawnFixture(args: readonly string[]): Kid {
  const child = spawn(process.execPath, [fixturePath, ...args], {
    cwd: repoRoot,
    windowsHide: true,
  });
  let text = "";
  let err = "";
  child.stdout?.on("data", (chunk: Buffer) => void (text += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => void (err += chunk.toString()));
  const done = new Promise<string>((resolve) =>
    child.once("close", () => resolve(err ? `${text}\n[stderr]${err}` : text)),
  );
  return { child, output: () => text, done };
}
const outputText = (kid: Kid, text: string) =>
  new Promise<void>((resolve) => {
    const check = () => (kid.output().includes(text) ? resolve() : undefined);
    kid.child.stdout?.on("data", check);
    kid.child.once("close", check);
    check();
  });
const firstJson = (text: string): Fields =>
  JSON.parse(text.split("\n").find((line) => line.trim()) ?? "{}") as Fields;
type PrintedSession = { day: number; digest: string; body: string };
type Fields = Record<string, unknown>;
type PreviewBody = { body: string | null };
const send = (owner: StateOwner, now: number) => prepareSession(owner, { now });
const pendingState = (owner: StateOwner) =>
  JSON.stringify([owner.list(NS), owner.getPrivate(NS, "pending")]);
const senderEvents = (owner: StateOwner) =>
  owner.events(NS).filter(({ key }) => key === "sender");
const previewBody = async (owner: StateOwner, dnt?: string) =>
  ((await readSharing(owner, dnt, true)) as PreviewBody).body;
test("two_children_one_lease_second_freeze_returns_undefined", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent(async (_s, owner, device) => {
      file(owner, start, 1);
      const release = join(device, "..", "release-two-children");
      const at = String(start + day);
      const kids = [spawnFixture(["session", device, "winner", at, release])];
      try {
        await outputText(kids[0]!, '"session":{');
        expect(kids[0]!.output()).toContain('"session":{');
        kids.push(spawnFixture(["session", device, "loser", at, release]));
        const loserText = await kids[1]!.done;
        expect(firstJson(loserText), loserText).toEqual({ session: null });
        expect(kids[0]!.child.exitCode).toBeNull();
        writeFileSync(release, "go");
        const winnerText = await kids[0]!.done;
        const out = firstJson(winnerText).session as PrintedSession;
        expect(out?.day, winnerText).toBe(startDay);
        expect(frozenOf(owner)).toMatchObject({
          epoch: 1,
          value: {
            version: 1,
            day: startDay,
            body: out.body,
            digest: out.digest,
          },
        });
        expect(senderOf(owner)?.revision).toBe(1);
        expect(senderOf(owner)?.value).toEqual({
          version: 1,
          epoch: 1,
          day: startDay,
          attempts: 0,
          nextAttemptAt: null,
          code: null,
        });
        expect(senderEvents(owner)).toHaveLength(1);
      } finally {
        writeFileSync(release, "go");
        for (const kid of kids) kid.child.kill();
      }
    });
  } finally {
    clock.mockRestore();
  }
}, 30_000);
test("freeze_build_store_crash_and_private_input_race", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent(async (_s, owner) => {
      file(owner, start, 1);
      const now = start + day;
      const saved = () =>
        JSON.stringify([
          owner.list(NS),
          owner.getPrivate(NS, "pending"),
          owner.get(NS, "clock"),
          owner.getPrivate(NS, "identity"),
        ]);
      const before = saved();
      const crash = spyOn(owner, "putMany").mockImplementationOnce(() => {
        throw new Error("crash-after-build");
      });
      let crashed;
      try {
        crashed = await send(owner, now);
      } finally {
        crash.mockRestore();
      }
      expect(crashed).toBeUndefined();
      expect(frozenOf(owner)).toBeUndefined();
      expect(senderOf(owner)).toBeUndefined();
      expect(saved()).toBe(before);
      expect(leaseOf(owner)?.releasedAt).toBeDefined();
      const raced = await prepareSession(owner, {
        now,
        build: async (install, entry, at) => {
          const candidate = await buildFrozenCandidate(install, entry, at);
          file(owner, start, 2);
          return candidate;
        },
      });
      expect(raced).toBeUndefined();
      expect(frozenOf(owner)).toBeUndefined();
      expect(senderOf(owner)).toBeUndefined();
      const session = await send(owner, now);
      const snapshot = snapshotOf(owner, undefined, now);
      const entry = snapshot.days.find(({ day }) => day === startDay)!;
      const want = await buildFrozenCandidate(snapshot.install!, entry, now);
      expect(session?.frozen).toEqual(want as FrozenBatch);
      session!.release();
    });
  } finally {
    clock.mockRestore();
  }
}, 30_000);
test("frozen_clock_and_day_boundaries_do_not_refreeze", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent(async (_s, owner) => {
      file(owner, start, 1);
      expect(await send(owner, start)).toBeUndefined();
      expect(leaseOf(owner)).toBeUndefined();
      expect(frozenOf(owner)).toBeUndefined();
      const first = await send(owner, start + day);
      expect(first?.frozen.day).toBe(startDay);
      first!.release();
      const frozenJson = JSON.stringify(frozenOf(owner));
      const revision = senderOf(owner)?.revision;
      const atSeven = await send(owner, start + 7 * day);
      expect(atSeven?.frozen).toEqual(first!.frozen);
      atSeven!.release();
      expect(JSON.stringify(frozenOf(owner))).toBe(frozenJson);
      expect(senderOf(owner)?.revision).toBe(revision);
      file(owner, start + 3 * day, 3);
      const generation = leaseOf(owner)?.generation;
      expect(await send(owner, start + 2 * day)).toBeUndefined();
      expect(await send(owner, NaN)).toBeUndefined();
      expect(leaseOf(owner)?.generation).toBe(generation);
      expect(JSON.stringify(frozenOf(owner))).toBe(frozenJson);
      file(owner, start + 8 * day, 9);
      const snapshotDays = snapshotOf(owner, undefined, start + 8 * day).days;
      expect(snapshotDays.map((entry) => entry.day)).toEqual([startDay + 8]);
      expect(await send(owner, start + 8 * day)).toBeUndefined();
      expect(senderOf(owner)?.revision).toBe(revision);
      expect(JSON.stringify(frozenOf(owner))).toBe(frozenJson);
      const aged = await send(owner, start + 9 * day);
      expect(aged?.frozen.day).toBe(startDay + 8);
      aged!.release();
    });
  } finally {
    clock.mockRestore();
  }
}, 30_000);
test("validated_pending_uses_one_canonical_bounded_batch", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent(async (_s, owner) => {
      file(owner, start, 1);
      const t = snapshotOf(owner, undefined, start).days[0]!.rows[0]!;
      const days = Array.from({ length: 7 }, (_, o) => ({
        day: startDay + o,
        rows: Array.from({ length: 50 }, (_, p) => {
          const m = sharingTimestamp(startDay + o);
          const r = { ...t, firstSeen: m, lastSeen: m };
          r.fingerprint = fp(o * 50 + (p % 2 ? p + 1 : 51 - p));
          return p % 2 ? r : Object.assign({ count: r.count }, r);
        }),
      }));
      putPrivate(owner, owner.get(NS, "policy")!.revision, days);
      const now = start + 7 * day;
      const session = await send(owner, now);
      expect(session).toBeDefined();
      const frozen = session!.frozen;
      session!.release();
      expect(frozen.day).toBe(startDay);
      expect(Buffer.byteLength(frozen.body) <= MAX_BATCH_BYTES).toBe(true);
      const bodyBytes = new TextEncoder().encode(frozen.body);
      const decoded = await decodeFieldReportBatch(bodyBytes, now);
      expect(decoded.body).toBe(frozen.body);
      expect(decoded.digest).toBe(frozen.digest);
      const sha = createHash("sha256").update(frozen.body).digest("hex");
      expect(sha).toBe(frozen.digest);
      expect(decoded.batch.day).toBe(sharingTimestamp(startDay).slice(0, 10));
      expect(decoded.batch.reports).toHaveLength(50);
      const install = currentSharing(owner).install!;
      expect(decoded.batch.installId).toBe(wireInstallId(install, startDay));
      const revision = owner.get(NS, "policy")!.revision;
      const generation = leaseOf(owner)?.generation;
      const validPending = owner.getPrivate(NS, "pending");
      putPrivate(owner, revision, "x".repeat(250 * 1024 + 1));
      expect(await send(owner, now)).toBeUndefined();
      expect(leaseOf(owner)?.generation).toBe(generation);
      putPrivate(owner, revision, validPending!.value);
      const corrupt = { ...frozen, digest: "0".repeat(64) };
      putPrivate(owner, revision, corrupt, "frozen");
      expect(await send(owner, now)).toBeUndefined();
      expect(leaseOf(owner)?.generation).toBe(generation);
    });
  } finally {
    clock.mockRestore();
  }
}, 30_000);
test("frozen_session_carries_the_days_op_usage", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent(async (_s, owner) => {
      file(owner, start, 1);
      const allowlist = new Set(["issue.list"]);
      observeOpUsage(owner, undefined, start, "issue.list", allowlist);
      observeOpUsage(owner, undefined, start, "issue.list", allowlist);
      observeOpUsage(owner, undefined, start, "custom.op", allowlist);
      const session = await send(owner, start + day);
      expect(session).toBeDefined();
      const decoded = await decodeFieldReportBatch(
        new TextEncoder().encode(session!.frozen.body),
        start + day,
      );
      expect(decoded.batch.usage).toEqual({
        day: sharingTimestamp(startDay).slice(0, 10),
        opCounts: { "issue.list": 2, other: 1 },
      });
      session!.release();
    });
  } finally {
    clock.mockRestore();
  }
}, 30_000);
test("empty_pending_takes_no_lease_and_lock_contention_skips", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent(async (_s, owner, device) => {
      const events = owner.events(NS).length;
      expect(await send(owner, start + day)).toBeUndefined();
      expect(leaseOf(owner)).toBeUndefined();
      expect(senderOf(owner)).toBeUndefined();
      expect(frozenOf(owner)).toBeUndefined();
      expect(owner.events(NS)).toHaveLength(events);
      file(owner, start, 1);
      const lr = join(device, "..", "release-lock");
      const beforeLock = pendingState(owner);
      const holder = spawnFixture(["hold-open", device, "lock", "1", lr]);
      try {
        await outputText(holder, '"ready":true');
        const startedAt = performance.now();
        expect(await send(owner, start + day)).toBeUndefined();
        expect(performance.now() - startedAt).toBeLessThan(2_000);
      } finally {
        writeFileSync(lr, "go");
        await holder.done;
      }
      expect(pendingState(owner)).toBe(beforeLock);
      expect(leaseOf(owner)).toBeUndefined();
      expect(senderOf(owner)).toBeUndefined();
      expect(frozenOf(owner)).toBeUndefined();
      const session = await send(owner, start + day);
      expect(session).toBeDefined();
      session!.release();
      const generation = leaseOf(owner)?.generation;
      const sender = senderOf(owner)!;
      const retryAt = sharingTimestamp(startDay + 2);
      owner.put(
        NS,
        "sender",
        { ...(sender.value as Fields), nextAttemptAt: retryAt },
        actor,
        { expectRevision: sender.revision },
      );
      expect(await send(owner, start + day)).toBeUndefined();
      expect(leaseOf(owner)?.generation).toBe(generation);
    });
  } finally {
    clock.mockRestore();
  }
}, 30_000);
test("duplicate_delivery_reuses_private_bytes_without_payload_events", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent(async (_s, owner) => {
      file(owner, start, 1);
      owner.put(NS, "control", { stable: true }, actor, { expectRevision: 0 });
      const unrelated = owner.get(NS, "control");
      const first = await send(owner, start + day);
      expect(first).toBeDefined();
      const install = currentSharing(owner).install!;
      const generation = first!.lease.generation;
      clock.mockReturnValue(start + 31_000);
      const second = await send(owner, start + day);
      clock.mockReturnValue(start);
      expect(second?.frozen).toEqual(first!.frozen);
      expect(second!.lease.generation).toBe(generation + 1);
      expect(senderOf(owner)?.revision).toBe(1);
      expect(senderEvents(owner)).toHaveLength(1);
      expect(frozenOf(owner)).toMatchObject({ epoch: 1, value: first!.frozen });
      expect(owner.get(NS, "control")).toEqual(unrelated);
      const markers = JSON.stringify([owner.list(NS), owner.events(NS)]);
      for (const marker of [
        first!.frozen.body,
        first!.frozen.digest,
        install.secret,
        wireInstallId(install, startDay),
      ])
        expect(markers).not.toContain(marker);
      second!.release();
      const policy = owner.get(NS, "policy")!;
      const original = owner.getPrivate.bind(owner);
      let reads = 0;
      spyOn(owner, "getPrivate").mockImplementation((namespace, key) => {
        const value = original(namespace, key);
        if (key === "frozen" && ++reads === 2)
          owner.put(NS, "policy", policy.value, actor, {
            expectRevision: policy.revision,
          });
        return value;
      });
      expect(await send(owner, start + day)).toBeUndefined();
    });
  } finally {
    clock.mockRestore();
  }
}, 30_000);
test("frozen_preview_and_revoke_are_atomic", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await withConsent(async (state, owner, device) => {
      file(owner, start, 1);
      const session = await send(owner, start + day);
      expect(session).toBeDefined();
      clock.mockReturnValue(start + day);
      expect(await previewBody(owner)).toBe(session!.frozen.body);
      expect(await previewBody(owner, "1")).toBeNull();
      session!.release();
      clock.mockReturnValue(start);
      const disable = await prepare(state, device, "off");
      await disable.apply(await evidence(state, device, disable));
      expect(owner.getPrivate(NS, "identity")).toBeUndefined();
      expect(owner.getPrivate(NS, "pending")).toBeUndefined();
      expect(frozenOf(owner)).toBeUndefined();
      expect(senderOf(owner)).toBeUndefined();
      expect(owner.get(NS, "clock")).toBeUndefined();
      expect(await send(owner, start + day)).toBeUndefined();
      expect(frozenOf(owner)).toBeUndefined();
      const enable = await prepare(state, device, "on");
      await enable.apply(await evidence(state, device, enable));
      file(owner, start, 1);
      owner.putMany(NS, [], actor, {
        private: [{ key: "frozen", epoch: 1, value: session!.frozen }],
      });
      clock.mockReturnValue(start + day);
      expect(await previewBody(owner)).not.toBeNull();
      const rebuilt = await send(owner, start + day);
      expect(rebuilt).toBeDefined();
      expect(rebuilt!.frozen.body).not.toBe(session!.frozen.body);
      expect(rebuilt!.frozen.digest).not.toBe(session!.frozen.digest);
      rebuilt!.release();
      expect(frozenOf(owner)?.epoch).toBe(owner.get(NS, "policy")!.revision);
    });
  } finally {
    clock.mockRestore();
  }
}, 30_000);
test.skipIf(process.platform !== "win32")(
  "windows_alias_and_open_handle",
  async () => {
    const clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      await withConsent(async (_s, owner, device) => {
        file(owner, start, 1);
        const priorPending = JSON.stringify(owner.getPrivate(NS, "pending"));
        const alias = join(device, "..", "DEVICE");
        expect(() =>
          openPrivateDeviceRoot("\\\\127.0.0.1\\share\\forge-device"),
        ).toThrow();
        const junction = join(device, "..", "junction-device");
        symlinkSync(device, junction, "junction");
        expect(() => openPrivateDeviceRoot(junction)).toThrow();
        const hr = join(device, "..", "release-holder");
        const holder = spawnFixture(["hold-open", device, "holder", "0", hr]);
        try {
          await outputText(holder, '"ready":true');
          const release = join(device, "..", "release-alias");
          const kids = [spawnFixture(["alias", device, "a", "0", release])];
          try {
            await outputText(kids[0]!, '"acquired":');
            expect(kids[0]!.output()).toContain('"acquired":');
            kids.push(spawnFixture(["alias", alias, "b", "0", release]));
            const loserText = await kids[1]!.done;
            expect(firstJson(loserText), loserText).toEqual({ held: true });
            expect(kids[0]!.child.exitCode).toBeNull();
            writeFileSync(release, "go");
            const lines = (await kids[0]!.done)
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as Fields);
            expect(typeof lines[0]?.acquired).toBe("number");
            const lease = leaseOf(owner);
            expect(lease?.generation).toBe(Number(lines[0]?.acquired));
            expect(lease?.holder.session.id).toBe("a");
          } finally {
            writeFileSync(release, "go");
            for (const kid of kids) kid.child.kill();
          }
        } finally {
          writeFileSync(hr, "go");
          holder.child.kill();
          await holder.done;
        }
        expect(JSON.stringify(owner.getPrivate(NS, "pending"))).toBe(
          priorPending,
        );
        expect(existsSync(join(device, "records.sqlite"))).toBe(true);
        expect(
          readdirSync(device).filter((name) => name.includes("reinit")),
        ).toEqual([]);
      });
    } finally {
      clock.mockRestore();
    }
  },
  30_000,
);
