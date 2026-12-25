import { timingSafeEqual } from "node:crypto";
import { expect, setDefaultTimeout, test } from "bun:test";
import {
  aggregateMetrics,
  BENCH_TIME,
  createInstrumentedProject,
  emitBench,
  runnerInfo,
  sendCommand,
  type OpMetrics,
} from "./bench-helpers.ts";
import { fakeSyncSocket } from "../cloud/v3-project.fixture.ts";
import { syncEpoch } from "../../cloud/src/v3-push.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { readV3Root } from "../../cloud/src/v3-store.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const SMALL = { issues: 20, comments: 4, notes: 20, decisions: 10, links: 4 };
const LARGE = {
  issues: 5000,
  comments: 1000,
  notes: 500,
  decisions: 200,
  links: 500,
};

const SAMPLES = 7;

async function runOpSamples(
  label: string,
  size: number,
  fn: (i: number) => Promise<{ status: number; bytes: number; text: string }>,
  inst: Awaited<ReturnType<typeof createInstrumentedProject>>["inst"],
  samples = SAMPLES,
  warmup = 2,
) {
  for (let w = 0; w < warmup; w++) {
    const r = await fn(-1 - w);
    if (r.status !== 200) throw new Error(`${label} warmup ${w} failed: ${r.status} ${r.text}`);
    expect(r.status).toBe(200);
  }
  const collected: OpMetrics[] = [];
  for (let i = 0; i < samples; i++) {
    const { value, m } = await inst.measure(() => fn(i));
    if (value.status !== 200) throw new Error(`${label} sample ${i} failed: ${value.status} ${value.text}`);
    expect(value.status).toBe(200);
    m.responseBytes = value.bytes;
    collected.push(m);
  }
  emitBench({
    suite: "cloud-v3-ops",
    op: label,
    issues: size,
    ...aggregateMetrics(collected),
  });
}

test("v3 Project DO operations at 20 vs 5000 issues", async () => {
  emitBench({ suite: "cloud-v3-ops", meta: runnerInfo() });
  const smallCtx = await createInstrumentedProject(SMALL);
  const largeCtx = await createInstrumentedProject({
    ...LARGE,
    checkpointBucketsMax: 64,
  });
  emitBench({
    suite: "cloud-v3-ops",
    seed: { small: smallCtx.seedInfo, large: largeCtx.seedInfo },
  });
  const s = smallCtx.inst;
  const l = largeCtx.inst;
  try {
    let seq = 0;
    const coldSmall: OpMetrics[] = [];
    const coldLarge: OpMetrics[] = [];
    for (let i = 0; i < 3; i++) {
      s.restart();
      const cs = await s.measure(() =>
        sendCommand(s, "issue.show", { id: "forge-1" }, `cold-s-${++seq}`),
      );
      if (cs.value.status !== 200)
        throw new Error(`cold-s failed: ${cs.value.status} ${cs.value.text}`);
      expect(cs.value.status).toBe(200);
      cs.m.responseBytes = cs.value.bytes;
      coldSmall.push(cs.m);

      l.restart();
      const cl = await l.measure(() =>
        sendCommand(l, "issue.show", { id: "forge-1" }, `cold-l-${++seq}`),
      );
      if (cl.value.status !== 200)
        throw new Error(`cold-l failed: ${cl.value.status} ${cl.value.text}`);
      expect(cl.value.status).toBe(200);
      cl.m.responseBytes = cl.value.bytes;
      coldLarge.push(cl.m);
    }
    emitBench({
      suite: "cloud-v3-ops",
      op: "cold_do_start.issue_show",
      issues: 20,
      ...aggregateMetrics(coldSmall),
    });
    emitBench({
      suite: "cloud-v3-ops",
      op: "cold_do_start.issue_show",
      issues: 5000,
      ...aggregateMetrics(coldLarge),
    });

    l.restart();
    const coldList = await l.measure(() =>
      sendCommand(
        l,
        "issue.list",
        { limit: 50, order: "updated" },
        `cold-list-l-${++seq}`,
      ),
    );
    if (coldList.value.status !== 200)
      throw new Error(`cold-list-l failed: ${coldList.value.status} ${coldList.value.text}`);
    coldList.m.responseBytes = coldList.value.bytes;
    emitBench({
      suite: "cloud-v3-ops",
      op: "cold_do_start.issue_list_updated_50",
      issues: 5000,
      ...aggregateMetrics([coldList.m]),
    });

    for (const [size, inst] of [
      [20, s],
      [5000, l],
    ] as const) {
      await runOpSamples(
        "issue.show",
        size,
        (i) =>
          sendCommand(inst, "issue.show", { id: "forge-10" }, `show-${size}-${i}`),
        inst,
      );
      await runOpSamples(
        "issue.list.default_50",
        size,
        (i) =>
          sendCommand(
            inst,
            "issue.list",
            { limit: 50 },
            `list-def-${size}-${i}`,
          ),
        inst,
      );
      await runOpSamples(
        "issue.list.order_id_50",
        size,
        (i) =>
          sendCommand(
            inst,
            "issue.list",
            { limit: 50, order: "id" },
            `list-id-${size}-${i}`,
          ),
        inst,
      );
      await runOpSamples(
        "issue.list.order_updated_50",
        size,
        (i) =>
          sendCommand(
            inst,
            "issue.list",
            { limit: 50, order: "updated" },
            `list-upd-${size}-${i}`,
          ),
        inst,
      );
      await runOpSamples(
        "issue.ready.50",
        size,
        (i) =>
          sendCommand(
            inst,
            "issue.ready",
            { limit: 50 },
            `ready-${size}-${i}`,
          ),
        inst,
      );
      await runOpSamples(
        "memory.search",
        size,
        (i) =>
          sendCommand(
            inst,
            "memory.search",
            { query: "hibernation durable object", limit: 10 },
            `msearch-${size}-${i}`,
          ),
        inst,
      );
      await runOpSamples(
        "decision.list",
        size,
        (i) =>
          sendCommand(
            inst,
            "decision.list",
            { limit: 50 },
            `dlist-${size}-${i}`,
          ),
        inst,
      );
      await runOpSamples(
        "issue.create",
        size,
        (i) =>
          sendCommand(
            inst,
            "issue.create",
            { title: `bench created ${size} ${i}`, dependsOn: ["forge-2"] },
            `create-${size}-${++seq}`,
          ),
        inst,
        5,
        1,
      );
      await runOpSamples(
        "issue.comment",
        size,
        (i) =>
          sendCommand(
            inst,
            "issue.comment",
            { id: "forge-2", body: `bench comment ${size} ${i}` },
            `comment-${size}-${++seq}`,
          ),
        inst,
        5,
        1,
      );
      await runOpSamples(
        "memory.add",
        size,
        (i) =>
          sendCommand(
            inst,
            "memory.add",
            {
              kind: "note",
              text: `bench added note ${size} ${i} durable`,
              scope: "project/bench",
              tags: ["bench"],
            },
            `madd-${size}-${++seq}`,
          ),
        inst,
        5,
        1,
      );
      const claimRes = await sendCommand(
        inst,
        "issue.claim",
        { id: "forge-7", ttlSeconds: 600 },
        `claim-seed-${size}-${++seq}`,
      );
      expect(claimRes.status).toBe(200);
      const claimParsed = JSON.parse(claimRes.text) as {
        result: { generation: number };
      };
      const gen = claimParsed.result.generation;

      await runOpSamples(
        "issue.renew.inbound_noop",
        size,
        (i) =>
          sendCommand(
            inst,
            "issue.renew",
            { id: "forge-7", ttlSeconds: 600 },
            `renew-noop-${size}-${++seq}`,
            { leaseGeneration: gen },
          ),
        inst,
        5,
        1,
      );
      const extendTargets = ["forge-1", "forge-4", "forge-5"];
      const extendSamples: OpMetrics[] = [];
      for (let i = 0; i < extendTargets.length; i++) {
        const target = extendTargets[i]!;
        const c = await sendCommand(
          inst,
          "issue.claim",
          { id: target, ttlSeconds: 600 },
          `renew-ext-seed-${size}-${++seq}`,
        );
        if (c.status !== 200) throw new Error(`renew-ext-seed failed: ${c.status} ${c.text}`);
        expect(c.status).toBe(200);
        const cg = (JSON.parse(c.text) as { result: { generation: number } }).result.generation;
        const ext = await inst.measure(() =>
          sendCommand(
            inst,
            "issue.renew",
            { id: target, ttlSeconds: 3600 },
            `renew-ext-${size}-${++seq}`,
            { leaseGeneration: cg },
          ),
        );
        if (ext.value.status !== 200) throw new Error(`renew-ext failed: ${ext.value.status} ${ext.value.text}`);
        expect(ext.value.status).toBe(200);
        ext.m.responseBytes = ext.value.bytes;
        extendSamples.push(ext.m);
        await sendCommand(
          inst,
          "issue.release",
          { id: target },
          `renew-ext-rel-${size}-${++seq}`,
          { leaseGeneration: cg },
        );
      }
      emitBench({
        suite: "cloud-v3-ops",
        op: "issue.renew.extend",
        issues: size,
        ...aggregateMetrics(extendSamples),
      });
      const rel = await sendCommand(
        inst,
        "issue.release",
        { id: "forge-7" },
        `rel-seed-${size}-${++seq}`,
        { leaseGeneration: gen },
      );
      expect(rel.status).toBe(200);

      const claimTargets = ["forge-10", "forge-11", "forge-13", "forge-14"];
      await runOpSamples(
        "issue.claim",
        size,
        (i) => {
          const target = claimTargets[i]!;
          return sendCommand(
            inst,
            "issue.claim",
            { id: target, ttlSeconds: 3600 },
            `claim-${size}-${++seq}`,
          );
        },
        inst,
        4,
        0,
      );
    }

    const syncCtx = l;
    const root = readV3Root(writableStore(syncCtx.f.storage), syncCtx.f.seal());
    const epoch = syncEpoch(root);
    const makeConnectedSocket = (tagTokenId: string) => {
      const sock = fakeSyncSocket();
      sock.attachment = {
        tokenId: tagTokenId,
        expiresAt: BENCH_TIME + 3_600_000 * 24,
        epoch,
        helloed: true,
      };
      syncCtx.f.socketHub.accept(sock, [`token:${tagTokenId}`]);
      return sock;
    };
    const sock1 = makeConnectedSocket(syncCtx.tokenId);
    const push1 = await syncCtx.measure(() =>
      sendCommand(
        syncCtx,
        "issue.comment",
        { id: "forge-3", body: "sync push 1" },
        `sync-1-${++seq}`,
      ),
    );
    expect(push1.value.status).toBe(200);
    push1.m.responseBytes = push1.value.bytes;
    emitBench({
      suite: "cloud-v3-ops",
      op: "sync.push.1_socket",
      issues: 5000,
      sentFrames: sock1.sent.length,
      sentBytes: sock1.sent.reduce((a, b) => a + Buffer.byteLength(b), 0),
      ...aggregateMetrics([push1.m]),
    });

    const pingSamples: OpMetrics[] = [];
    for (let i = 0; i < 5; i++) {
      const p = await syncCtx.measure(() => {
        syncCtx.f.project().webSocketMessage(sock1, "ping");
      });
      pingSamples.push(p.m);
    }
    emitBench({
      suite: "cloud-v3-ops",
      op: "sync.ws_ping_no_autoresponse",
      issues: 5000,
      autoResponsesRegistered: syncCtx.f.autoResponses.length,
      ...aggregateMetrics(pingSamples),
    });

    for (let k = 0; k < 9; k++) makeConnectedSocket(syncCtx.tokenId);
    const beforeSent = sock1.sent.length;
    const push10 = await syncCtx.measure(() =>
      sendCommand(
        syncCtx,
        "issue.comment",
        { id: "forge-3", body: "sync push 10" },
        `sync-10-${++seq}`,
      ),
    );
    expect(push10.value.status).toBe(200);
    push10.m.responseBytes = push10.value.bytes;
    emitBench({
      suite: "cloud-v3-ops",
      op: "sync.push.10_sockets",
      issues: 5000,
      sentFramesPerSocket: sock1.sent.length - beforeSent,
      ...aggregateMetrics([push10.m]),
    });

    const alarmRun = await syncCtx.measure(() => syncCtx.f.alarm());
    emitBench({
      suite: "cloud-v3-ops",
      op: "alarm.maintenance_after_writes",
      issues: 5000,
      alarmsTotal: syncCtx.f.alarms.length,
      ...aggregateMetrics([alarmRun.m]),
    });

    const alarmNoop = await syncCtx.measure(() => syncCtx.f.alarm());
    emitBench({
      suite: "cloud-v3-ops",
      op: "alarm.maintenance_noop",
      issues: 5000,
      alarmsTotal: syncCtx.f.alarms.length,
      ...aggregateMetrics([alarmNoop.m]),
    });

    const firstWriteAfterAlarm = await syncCtx.measure(() =>
      sendCommand(
        syncCtx,
        "issue.comment",
        { id: "forge-3", body: "first write after alarm" },
        `post-alarm-${++seq}`,
      ),
    );
    expect(firstWriteAfterAlarm.value.status).toBe(200);
    firstWriteAfterAlarm.m.responseBytes = firstWriteAfterAlarm.value.bytes;
    emitBench({
      suite: "cloud-v3-ops",
      op: "issue.comment.first_after_alarm",
      issues: 5000,
      alarmsTotal: syncCtx.f.alarms.length,
      ...aggregateMetrics([firstWriteAfterAlarm.m]),
    });
  } finally {
    s.close();
    l.close();
  }
});
