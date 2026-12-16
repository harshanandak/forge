import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { directApproval } from "../../src/assembly/approval.ts";
import {
  recordOutcome,
  releaseSendSession,
  reserveAttempt,
} from "../../src/assembly/report-delivery.ts";
import { dispatchFrozenReport } from "../../src/assembly/report-dispatch.ts";
import {
  prepareSendSession,
  SEND_SUBJECT,
  type SenderRecord,
  type SendSession,
} from "../../src/assembly/report-delivery-state.ts";
import { observeSharing } from "../../src/assembly/report-sharing-observations.ts";
import {
  prepareReportSharing,
  SHARING_NAMESPACE as NS,
  sharingTimestamp,
} from "../../src/assembly/report-sharing.ts";
import { REPORT_ACTOR } from "../../src/assembly/reports.ts";
import type { HttpPost, ReportPostOutcome } from "../../src/ports/http-post.ts";
import type { LocalState } from "../../src/assembly/state.ts";
import type { StateOwner } from "../../src/core/state/index.ts";
import {
  reportFixture,
  withDeviceReportState,
} from "../blocks/report/fixtures.ts";
import { FakeReportPost } from "../adapters/http/report-post.fixture.ts";
setDefaultTimeout(30_000);
const actor = { kind: "human", id: "fixture" } as const;
const context = { forgeVersion: "0.0.12", harness: "cli", os: "linux" };
const start = Date.UTC(2026, 11, 1) + 12 * 3_600_000;
const dayMs = 86_400_000;
const H = 3_600_000;
const startDay = Math.floor(start / dayMs);
const fixturePath = fileURLToPath(
  new URL("./report-dispatch.fixture.ts", import.meta.url),
);
type Fields = Record<string, unknown>;
const fp = (n: number) => "fp1:" + n.toString(16).padStart(64, "0");
const leaseOf = (o: StateOwner) => o.lease(NS, SEND_SUBJECT);
const frozenOf = (o: StateOwner) => o.getPrivate(NS, "frozen");
const senderOf = (o: StateOwner) => o.get(NS, "sender");
const senderValue = (o: StateOwner) => senderOf(o)?.value as SenderRecord;
const pendingDays = (o: StateOwner) => {
  const v = o.getPrivate(NS, "pending")?.value;
  return Array.isArray(v) ? (v as { day: number }[]).map((d) => d.day) : [];
};
const snapshotOf = (o: StateOwner) => {
  const parts: unknown[] = [o.list(NS), leaseOf(o), o.events(NS).length];
  for (const k of ["clock", "sender"]) parts.push(o.get(NS, k));
  for (const k of ["pending", "frozen", "identity"])
    parts.push(o.getPrivate(NS, k));
  return JSON.stringify(parts);
};
const expectPrivateAbsent = (o: StateOwner) => {
  for (const k of ["identity", "pending", "frozen"] as const)
    expect(o.getPrivate(NS, k)).toBeUndefined();
  expect(o.get(NS, "sender")).toBeUndefined();
  expect(o.get(NS, "clock")).toBeUndefined();
};
const send = (o: StateOwner, now: number) => prepareSendSession(o, { now });
const file = (o: StateOwner, now: number, i = 1) =>
  observeSharing(
    o,
    undefined,
    { labels: [], context, now: () => now },
    fp(i),
    "bug",
  );
async function ready(o: StateOwner, now: number) {
  const s = await send(o, now);
  expect(s).toBeDefined();
  expect(reserveAttempt(o, s!, now)).toBe(true);
  return s!;
}
const releaseOk = (o: StateOwner, s: SendSession) =>
  expect(releaseSendSession(o, s)).toBe(true);
const receiptOf = (s: SendSession) => ({
  day: sharingTimestamp(s.frozen.day).slice(0, 10),
  digest: s.frozen.digest,
});
const ackOutcome = (s: SendSession): ReportPostOutcome => ({
  kind: "acknowledged",
  ...receiptOf(s),
});
const expectStaleDispatch = async (
  o: StateOwner,
  s: SendSession,
  opts: Parameters<typeof dispatchFrozenReport>[3],
) => {
  const fake = new FakeReportPost([ackOutcome(s)]);
  const outcome = await dispatchFrozenReport(o, s, fake, opts);
  expect(outcome.kind).toBe("stale");
  expect(fake.calls).toHaveLength(0);
};
const expectAckDispatch = async (
  o: StateOwner,
  s: SendSession,
  now: number,
) => {
  const fake = new FakeReportPost([ackOutcome(s)]);
  const outcome = await dispatchFrozenReport(o, s, fake, { now });
  expect(outcome.kind).toBe("acknowledged");
  expect(recordOutcome(o, s, ackOutcome(s), { now })).toBe(true);
};
async function toggle(state: LocalState, device: string, mode: "on" | "off") {
  const prepared = await prepareReportSharing(
    state,
    device,
    "report.share",
    { mode },
    new AbortController().signal,
  );
  const holder = await state.acquire(true);
  try {
    await prepared.apply(
      directApproval({
        state: holder.value!.client("~builtin/sharing-test-approval", actor),
        op: "report.share",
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
async function withConsent(
  run: (s: LocalState, o: StateOwner, d: string) => unknown,
) {
  using fixture = reportFixture();
  await withDeviceReportState(fixture.device, async (state) => {
    await toggle(state, fixture.device, "on");
    await run(state, (await state.open(true))!, fixture.device);
  });
}
let setClock = (_ms: number): void => undefined;
async function clocked(run: () => Promise<void>) {
  const clock = spyOn(Date, "now").mockReturnValue(start);
  setClock = (ms) => void clock.mockReturnValue(ms);
  try {
    await run();
  } finally {
    setClock = () => undefined;
    clock.mockRestore();
  }
}
function gatedPost(outcome: () => ReportPostOutcome) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const calls: unknown[] = [];
  const post: HttpPost = {
    async post(input) {
      calls.push(input);
      await gate;
      return outcome();
    },
  };
  return { post, calls, release };
}
type Kid = { child: ChildProcess; output: () => string; done: Promise<string> };
function spawnFixture(args: readonly string[]): Kid {
  const child = spawn(process.execPath, [fixturePath, ...args], {
    windowsHide: true,
  });
  let text = "";
  const add = (c: Buffer) => void (text += c.toString());
  child.stdout?.on("data", add);
  child.stderr?.on("data", add);
  const done = new Promise<string>((r) => child.once("close", () => r(text)));
  return { child, output: () => text, done };
}
const outputText = (kid: Kid, text: string) =>
  new Promise<void>((resolve, reject) => {
    let settled = false;
    const check = () => {
      if (!settled && kid.output().includes(text)) {
        settled = true;
        resolve();
      }
    };
    kid.child.stdout?.on("data", check);
    kid.child.once("close", () => {
      check();
      if (!settled)
        reject(new Error(`fixture exited without marker: ${kid.output()}`));
    });
    check();
  });
const waitForOutput = async (kids: Kid[], text: string) => {
  while (!kids.some((k) => k.output().includes(text)))
    await new Promise((r) => setTimeout(r, 10));
};
const jsonLines = (text: string): Fields[] =>
  text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Fields);
const finish = async (kid: Kid, files: string[]) => {
  for (const f of files) writeFileSync(f, "go");
  kid.child.kill();
  await kid.done;
};
test("off_wins_dispatch_fence_and_concurrent_children_share_one_lease", async () => {
  await clocked(async () => {
    await withConsent(async (state, o, device) => {
      file(o, start, 1);
      o.put(NS, "control", { stable: true }, actor, { expectRevision: 0 });
      const control = o.get(NS, "control");
      const now = start + dayMs;
      const rel = join(device, "..", "f1-off-release");
      const gate = join(device, "..", "f1-off-gate");
      const kid = spawnFixture(["hold", device, String(now), rel, gate]);
      try {
        await outputText(kid, '"session":true');
        await toggle(state, device, "off");
        writeFileSync(rel, "go");
        const out = await kid.done;
        const lines = jsonLines(out);
        expect(lines.some((l) => l.transport === "started")).toBe(false);
        expect(lines.at(-1)).toMatchObject({ kind: "stale" });
        expectPrivateAbsent(o);
        expect(o.get(NS, "control")).toEqual(control);
        expect(o.get(NS, "policy")?.value).toMatchObject({
          enabled: false,
        });
      } finally {
        await finish(kid, [rel, gate]);
      }
    });
    await withConsent(async (state, o, device) => {
      file(o, start, 1);
      const now = start + dayMs;
      const rel = join(device, "..", "f1-dispatch-release");
      const gate = join(device, "..", "f1-dispatch-gate");
      const kid = spawnFixture(["hold", device, String(now), rel, gate]);
      try {
        await outputText(kid, '"session":true');
        writeFileSync(rel, "go");
        await outputText(kid, '"transport":"started"');
        await toggle(state, device, "off");
        writeFileSync(gate, "go");
        const out = await kid.done;
        expect(jsonLines(out).at(-1)).toMatchObject({
          kind: "acknowledged",
          recorded: false,
          calls: 1,
        });
        expectPrivateAbsent(o);
      } finally {
        await finish(kid, [rel, gate]);
      }
    });
    await withConsent(async (_s, o, device) => {
      file(o, start, 1);
      const now = start + dayMs;
      const rel = join(device, "..", "f1-race-release");
      const gate = join(device, "..", "f1-race-gate");
      const a = spawnFixture(["race", device, String(now), rel, gate]);
      const b = spawnFixture(["race", device, String(now), rel, gate]);
      try {
        await outputText(a, '"session":');
        await outputText(b, '"session":');
        const sessions = [a, b].map(
          (k) => jsonLines(k.output()).find((l) => "session" in l)?.session,
        );
        expect(sessions.filter((v) => v === true)).toHaveLength(1);
        expect(sessions.filter((v) => v === false)).toHaveLength(1);
        writeFileSync(rel, "go");
        await waitForOutput([a, b], '"transport":"started"');
        writeFileSync(gate, "go");
        await Promise.all([a.done, b.done]);
        const all = [...jsonLines(a.output()), ...jsonLines(b.output())];
        expect(all.filter((l) => l.transport === "started")).toHaveLength(1);
        expect(
          all.some(
            (l) =>
              l.kind === "acknowledged" && l.recorded === true && l.calls === 1,
          ),
        ).toBe(true);
        expect(frozenOf(o)).toBeUndefined();
        expect(pendingDays(o)).toEqual([]);
      } finally {
        await finish(a, [rel, gate]);
        await finish(b, [rel, gate]);
      }
    });
  });
}, 30_000);
test("sender-revoked-mid-flight", async () => {
  await clocked(async () => {
    await withConsent(async (state, o, device) => {
      file(o, start, 1);
      const now = start + dayMs;
      const s = await ready(o, now);
      await toggle(state, device, "off");
      await expectStaleDispatch(o, s, { now });
      expectPrivateAbsent(o);
    });
    await withConsent(async (state, o, device) => {
      file(o, start, 1);
      const now = start + dayMs;
      const s = await ready(o, now);
      const gated = gatedPost(() => ackOutcome(s));
      const pending = dispatchFrozenReport(o, s, gated.post, { now });
      expect(gated.calls).toHaveLength(1);
      await toggle(state, device, "off");
      gated.release();
      expect((await pending).kind).toBe("acknowledged");
      expect(recordOutcome(o, s, ackOutcome(s), { now })).toBe(false);
      expectPrivateAbsent(o);
    });
    for (const variant of ["dnt", "suppression", "clock"] as const) {
      await withConsent(async (_s, o) => {
        file(o, start, 1);
        const now = start + dayMs;
        const s = await ready(o, now);
        if (variant === "suppression") {
          const row = senderOf(o)!;
          o.put(
            NS,
            "sender",
            {
              ...(row.value as SenderRecord),
              code: "batch_conflict",
              nextAttemptAt: sharingTimestamp(startDay + 8),
            },
            actor,
            { expectRevision: row.revision },
          );
        }
        const opts =
          variant === "dnt"
            ? { now, suppressors: { DO_NOT_TRACK: "1" as const } }
            : { now: variant === "clock" ? start : now };
        await expectStaleDispatch(o, s, opts);
      });
    }
  });
}, 30_000);
test("sender_dispatch_rollback_keeps_retry_bytes", async () => {
  await clocked(async () => {
    await withConsent(async (_s, o) => {
      file(o, start, 1);
      const now = start + dayMs;
      const s = await ready(o, now);
      const fake = new FakeReportPost([ackOutcome(s)]);
      const original = o.putMany.bind(o);
      const intercept = spyOn(o, "putMany").mockImplementationOnce(
        (ns, entries, actorArg, opts) =>
          original(ns, entries, actorArg, {
            ...opts,
            admit: (records, events) => {
              opts?.admit?.(records, events);
              throw new Error("forced dispatch rollback");
            },
          }),
      );
      try {
        expect((await dispatchFrozenReport(o, s, fake, { now })).kind).toBe(
          "acknowledged",
        );
      } finally {
        intercept.mockRestore();
      }
      expect(fake.calls).toHaveLength(1);
      expect(frozenOf(o)?.value).toEqual(s.frozen);
      expect(senderValue(o)).toMatchObject({
        attempts: 1,
        code: "dispatched",
      });
      expect(pendingDays(o)).toEqual([startDay]);
      releaseOk(o, s);
      const later = now + 2 * H;
      setClock(later);
      const retry = await ready(o, later);
      expect(retry.frozen).toEqual(s.frozen);
      await expectAckDispatch(o, retry, later);
      releaseOk(o, retry);
    });
  });
}, 30_000);
test("stale_completion_cannot_mutate_new_epoch", async () => {
  await clocked(async () => {
    await withConsent(async (state, o, device) => {
      file(o, start, 1);
      const now = start + dayMs;
      const a = await ready(o, now);
      const aPolicy = o.get(NS, "policy")!.revision;
      const aSender = senderOf(o)!.revision;
      const gated = gatedPost(() => ackOutcome(a));
      const pendingA = dispatchFrozenReport(o, a, gated.post, { now });
      expect(gated.calls).toHaveLength(1);
      await toggle(state, device, "off");
      await toggle(state, device, "on");
      expect(releaseSendSession(o, a)).toBe(true);
      file(o, start, 2);
      const b = await ready(o, now);
      expect(b.lease.generation).toBeGreaterThan(a.lease.generation);
      const before = snapshotOf(o);
      gated.release();
      expect((await pendingA).kind).toBe("acknowledged");
      expect(recordOutcome(o, a, ackOutcome(a), { now })).toBe(false);
      expect(snapshotOf(o)).toBe(before);
      expect(recordOutcome(o, a, { kind: "retryable" }, { now })).toBe(false);
      expect(snapshotOf(o)).toBe(before);
      expect(recordOutcome(o, a, { kind: "cancelled" }, { now })).toBe(false);
      expect(snapshotOf(o)).toBe(before);
      expect(
        releaseSendSession(o, a, {
          policyRevision: aPolicy,
          senderRevision: aSender,
        }),
      ).toBe(false);
      expect(snapshotOf(o)).toBe(before);
      expect(releaseSendSession(o, a)).toBe(false);
      expect(snapshotOf(o)).toBe(before);
      expect(leaseOf(o)?.generation).toBe(b.lease.generation);
      await expectAckDispatch(o, b, now);
      releaseOk(o, b);
    });
    setClock(start);
    await withConsent(async (_s, o) => {
      file(o, start, 1);
      const now = start + dayMs;
      const a = await ready(o, now);
      const gated = gatedPost(() => ackOutcome(a));
      const pendingA = dispatchFrozenReport(o, a, gated.post, { now });
      expect(gated.calls).toHaveLength(1);
      const later = now + H + 31_000;
      setClock(later);
      const b = await ready(o, later);
      expect(b.lease.generation).toBeGreaterThan(a.lease.generation);
      expect(b.frozen).toEqual(a.frozen);
      const before = snapshotOf(o);
      gated.release();
      expect((await pendingA).kind).toBe("acknowledged");
      expect(recordOutcome(o, a, ackOutcome(a), { now: later })).toBe(false);
      expect(snapshotOf(o)).toBe(before);
      expect(recordOutcome(o, a, { kind: "retryable" }, { now: later })).toBe(
        false,
      );
      expect(snapshotOf(o)).toBe(before);
      expect(releaseSendSession(o, a)).toBe(false);
      expect(snapshotOf(o)).toBe(before);
      expect(leaseOf(o)?.generation).toBe(b.lease.generation);
      await expectAckDispatch(o, b, later);
      releaseOk(o, b);
    });
  });
}, 30_000);
test("lease_holder_retries_busy_step_after_loser_lease_held", async () => {
  await clocked(async () => {
    await withConsent(async (_s, o) => {
      file(o, start, 1);
      const now = start + dayMs;
      const originalAcquire = o.acquire.bind(o);
      const originalRetirement = o.namespaceRetirement.bind(o);
      let loserHeld = false;
      let busyArmed = false;
      let busyInjected = false;
      const acquireSpy = spyOn(o, "acquire").mockImplementation(
        (...args: Parameters<typeof originalAcquire>) => {
          const lease = originalAcquire(...args);
          if (!loserHeld && !busyArmed) {
            try {
              originalAcquire(
                NS,
                SEND_SUBJECT,
                { actor: REPORT_ACTOR, session: { id: "loser-session" } },
                30_000,
                "send-loser-session",
              );
            } catch (error) {
              loserHeld =
                error instanceof Error &&
                error.message.startsWith("LEASE_HELD:");
            }
            busyArmed = loserHeld;
          }
          return lease;
        },
      );
      const retirementSpy = spyOn(o, "namespaceRetirement").mockImplementation(
        (...args: Parameters<typeof originalRetirement>) => {
          if (busyArmed) {
            busyArmed = false;
            busyInjected = true;
            throw Object.assign(new Error("database is locked"), {
              code: "SQLITE_BUSY",
            });
          }
          return originalRetirement(...args);
        },
      );
      try {
        const session = await send(o, now);
        expect(loserHeld).toBe(true);
        expect(busyInjected).toBe(true);
        expect(session).toBeDefined();
        expect(leaseOf(o)?.generation).toBe(session!.lease.generation);
        expect(reserveAttempt(o, session!, now)).toBe(true);
        releaseOk(o, session!);
      } finally {
        acquireSpy.mockRestore();
        retirementSpy.mockRestore();
      }
    });
  });
}, 30_000);
test("lease_holder_aborts_busy_step_when_ownership_stays_busy", async () => {
  await clocked(async () => {
    await withConsent(async (_s, o) => {
      file(o, start, 1);
      const now = start + dayMs;
      const originalWithoutBusyWait = o.withoutBusyWait.bind(o);
      const originalLease = o.lease.bind(o);
      let stepBusyInjected = false;
      let ownershipReads = 0;
      const busy = () =>
        Object.assign(new Error("database is locked"), {
          code: "SQLITE_BUSY",
        });
      const waitSpy = spyOn(o, "withoutBusyWait").mockImplementation(
        <T>(run: () => T): T => {
          if (!stepBusyInjected && originalLease(NS, SEND_SUBJECT)) {
            stepBusyInjected = true;
            throw busy();
          }
          return originalWithoutBusyWait(run);
        },
      );
      const leaseSpy = spyOn(o, "lease").mockImplementation(
        (...args: Parameters<typeof originalLease>) => {
          if (stepBusyInjected && !new Error().stack?.includes("#held")) {
            ownershipReads += 1;
            throw busy();
          }
          return originalLease(...args);
        },
      );
      try {
        expect(await send(o, now)).toBeUndefined();
        expect(stepBusyInjected).toBe(true);
        expect(ownershipReads).toBeGreaterThan(1);
      } finally {
        waitSpy.mockRestore();
        leaseSpy.mockRestore();
      }
      expect(leaseOf(o)?.releasedAt).toBeDefined();
    });
  });
}, 30_000);
test("busy_first_candidate_retries_to_a_session", async () => {
  await clocked(async () => {
    await withConsent(async (_s, o) => {
      file(o, start, 1);
      const now = start + dayMs;
      const originalRetirement = o.namespaceRetirement.bind(o);
      let busyLeft = 3;
      const busy = () =>
        Object.assign(new Error("database is locked"), {
          code: "SQLITE_BUSY",
        });
      const retirementSpy = spyOn(o, "namespaceRetirement").mockImplementation(
        (...args: Parameters<typeof originalRetirement>) => {
          if (busyLeft > 0) {
            busyLeft -= 1;
            throw busy();
          }
          return originalRetirement(...args);
        },
      );
      try {
        const session = await send(o, now);
        expect(busyLeft).toBe(0);
        expect(session).toBeDefined();
        expect(reserveAttempt(o, session!, now)).toBe(true);
        releaseOk(o, session!);
      } finally {
        retirementSpy.mockRestore();
      }
    });
  });
}, 30_000);
test("busy_lease_acquire_retries_to_a_session", async () => {
  await clocked(async () => {
    await withConsent(async (_s, o) => {
      file(o, start, 1);
      const now = start + dayMs;
      const originalAcquire = o.acquire.bind(o);
      let busyLeft = 2;
      const busy = () =>
        Object.assign(new Error("database is locked"), {
          code: "SQLITE_BUSY",
        });
      const acquireSpy = spyOn(o, "acquire").mockImplementation(
        (...args: Parameters<typeof originalAcquire>) => {
          if (busyLeft > 0) {
            busyLeft -= 1;
            throw busy();
          }
          return originalAcquire(...args);
        },
      );
      try {
        const session = await send(o, now);
        expect(busyLeft).toBe(0);
        expect(session).toBeDefined();
        expect(leaseOf(o)?.generation).toBe(session!.lease.generation);
        expect(reserveAttempt(o, session!, now)).toBe(true);
        releaseOk(o, session!);
      } finally {
        acquireSpy.mockRestore();
      }
    });
  });
}, 30_000);
test("busy_admit_read_retries_put_many_to_a_session", async () => {
  await clocked(async () => {
    await withConsent(async (_s, o) => {
      file(o, start, 1);
      const now = start + dayMs;
      const originalGet = o.get.bind(o);
      const originalPutMany = o.putMany.bind(o);
      let admitBusyArmed = false;
      let admitBusyInjected = false;
      const busy = () =>
        Object.assign(new Error("database is locked"), {
          code: "SQLITE_BUSY",
        });
      const getSpy = spyOn(o, "get").mockImplementation((ns, key) => {
        if (admitBusyArmed && !admitBusyInjected) {
          admitBusyInjected = true;
          throw busy();
        }
        return originalGet(ns, key);
      });
      const putSpy = spyOn(o, "putMany").mockImplementationOnce(
        (ns, entries, actorArg, opts) =>
          originalPutMany(ns, entries, actorArg, {
            ...opts,
            admit: (records, events) => {
              admitBusyArmed = true;
              try {
                opts?.admit?.(records, events);
              } finally {
                admitBusyArmed = false;
              }
            },
          }),
      );
      try {
        const session = await send(o, now);
        expect(admitBusyInjected).toBe(true);
        expect(session).toBeDefined();
        expect(reserveAttempt(o, session!, now)).toBe(true);
        releaseOk(o, session!);
      } finally {
        putSpy.mockRestore();
        getSpy.mockRestore();
      }
    });
  });
}, 30_000);
test("delivery_transitions_retry_busy_reads", async () => {
  await clocked(async () => {
    await withConsent(async (_s, o) => {
      file(o, start, 1);
      const now = start + dayMs;
      const session = await send(o, now);
      expect(session).toBeDefined();
      const originalGet = o.get.bind(o);
      let injected = false;
      const getSpy = spyOn(o, "get").mockImplementation((ns, key) => {
        if (!injected) {
          injected = true;
          throw Object.assign(new Error("database is locked"), {
            code: "SQLITE_BUSY",
          });
        }
        return originalGet(ns, key);
      });
      try {
        expect(reserveAttempt(o, session!, now)).toBe(true);
        expect(injected).toBe(true);
        injected = false;
        const fake = new FakeReportPost([ackOutcome(session!)]);
        const outcome = await dispatchFrozenReport(o, session!, fake, { now });
        expect(outcome.kind).toBe("acknowledged");
        expect(injected).toBe(true);
        injected = false;
        expect(recordOutcome(o, session!, ackOutcome(session!), { now })).toBe(
          true,
        );
        expect(injected).toBe(true);
      } finally {
        getSpy.mockRestore();
      }
    });
  });
}, 30_000);
