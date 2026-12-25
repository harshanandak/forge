import { afterAll, beforeAll, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { createStateClient } from "../../src/assembly/state-client.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import {
  benchCrypto,
  createCounter,
  measureSync,
  seedRecord,
  wrapCountedDb,
} from "./helper.ts";

setDefaultTimeout(30_000);

type WorkHandler = (call: {
  input: Record<string, unknown>;
  config?: unknown;
  services: unknown;
}) => unknown;

const namespace = "forge/work";
const actor = { kind: "agent" as const, id: "bench" };
const holder = {
  actor,
  session: { id: "bench-session", device: "bench-device" },
};
const at = "2026-12-01T00:00:00.000Z";
const globals = globalThis as Record<string, unknown>;
const hadFail = "fail" in globals;
const previousFail = globals.fail;
let workOps: Record<string, WorkHandler>;

beforeAll(() => {
  globals.fail = (code: string, message: string) => {
    throw new Error(`${code}: ${message}`);
  };
  workOps = require(
    resolve(import.meta.dirname, "../../src/blocks/work/entry.cts"),
  ) as Record<string, WorkHandler>;
});

afterAll(() => {
  if (hadFail) globals.fail = previousFail;
  else delete globals.fail;
});

async function makeWorkFixture(
  count: number,
  options: {
    readOnly?: boolean;
    commentsPerIssue?: number;
    heldCount?: number;
    deepChain?: boolean;
    hotIssueComments?: number;
  } = {},
) {
  const readOnly = options.readOnly ?? false;
  const commentsPerIssue = options.commentsPerIssue ?? 2;
  const heldCount = options.heldCount ?? Math.min(20, count);
  const deepChain = options.deepChain ?? false;
  const hotIssueComments = options.hotIssueComments ?? 0;

  const dir = mkdtempSync(join(tmpdir(), "forge-bench-work-"));
  const dbPath = join(dir, "state.sqlite");
  const counter = createCounter();
  const opened = await createSqliteStore(dir).open({
    path: dbPath,
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const clock = { now: () => Date.parse(at) };
  const ownerInit = new StateOwner(opened.handle.value, clock);
  ownerInit.initialize();
  let seq = 1;
  opened.handle.value.transaction(() => {
    for (let i = 1; i <= count; i++) {
      const id = `work-${i}`;
      const deps: string[] = [];
      if (deepChain && i > 1) {
        deps.push(`work-${i - 1}`);
      } else if (!deepChain && i > 3 && i % 4 === 0) {
        deps.push(`work-${i - 1}`);
      }
      const isClosed = !deepChain && i % 5 === 0;
      const issueVal = {
        id,
        prefix: "work",
        title: `Benchmark issue ${i} covering local state and sqlite scaling`,
        body: `Detailed body for issue ${i} with acceptance criteria and notes for measurement.`,
        status: isClosed ? "closed" : "open",
        kind: i % 10 === 0 ? "bug" : "task",
        labels: i % 3 === 0 ? ["perf", "area:state"] : ["area:state"],
        dependsOn: deps,
        createdAt: at,
      };
      seq = seedRecord(
        opened.handle.value,
        namespace,
        `issue:${id}`,
        issueVal,
        actor,
        at,
        seq,
      );
      const cTotal =
        i === 1 && hotIssueComments > 0 ? hotIssueComments : commentsPerIssue;
      if (i <= 50 || (i === 1 && hotIssueComments > 0)) {
        for (let c = 1; c <= cTotal; c++) {
          seq = seedRecord(
            opened.handle.value,
            namespace,
            `comment:${id}:${c}`,
            {
              id,
              body: `Comment ${c} on ${id} with benchmark progress detail.`,
            },
            actor,
            at,
            seq,
          );
        }
        if (cTotal > 0) {
          seq = seedRecord(
            opened.handle.value,
            namespace,
            `allocation:comment:${id}:`,
            { prefix: `comment:${id}:`, number: cTotal },
            actor,
            at,
            seq,
          );
        }
      }
      if (i <= heldCount && !isClosed) {
        const lease = {
          subject: `issue:${id}`,
          holder,
          generation: 1,
          expiresAt: "2026-12-01T02:00:00.000Z",
        };
        opened.handle.value.run(
          "INSERT INTO state_leases(namespace,subject,generation,body) VALUES (?,?,?,?)",
          [namespace, `issue:${id}`, 1, JSON.stringify(lease)],
        );
        opened.handle.value.run(
          "INSERT INTO state_events(sequence,namespace,key,body) VALUES (?,?,?,?)",
          [
            seq++,
            namespace,
            `issue:${id}`,
            JSON.stringify({
              type: `${namespace}:lease.acquired@1`,
              namespace,
              key: `issue:${id}`,
              revision: 1,
              at,
              actor,
              requestId: `seed-lease-${i}`,
              data: { lease, previous: null },
            }),
          ],
        );
      }
    }
    seq = seedRecord(
      opened.handle.value,
      namespace,
      "allocation:issue:work-",
      { prefix: "issue:work-", number: count },
      actor,
      at,
      seq,
    );
  });
  await opened.handle.close();

  const reopen = await createSqliteStore(dir).open({
    path: dbPath,
    readOnly,
  });
  if (!reopen.ok) throw new Error(reopen.unavailable.reason);
  const db = wrapCountedDb(reopen.handle.value, counter);
  const owner = new StateOwner(db, clock);
  if (!readOnly) owner.initialize();
  const state = createStateClient({
    owner,
    namespace,
    context: { variant: "project", actor, project: { id: "bench" } },
    write: !readOnly,
    requestId: "bench-work",
  });
  const claimState = createStateClient({
    owner,
    namespace,
    context: {
      variant: "leased",
      leaseMode: "acquire",
      actor,
      session: holder.session,
      project: { id: "bench" },
    },
    write: !readOnly,
    requestId: "bench-claim",
  });
  return {
    dir,
    counter,
    db,
    owner,
    state,
    services: { state, crypto: benchCrypto },
    claimServices: { state: claimState, crypto: benchCrypto },
    makeClaimServices: (reqId: string) => ({
      state: createStateClient({
        owner,
        namespace,
        context: {
          variant: "leased",
          leaseMode: "acquire",
          actor,
          session: { id: `s-${reqId}`, device: "bench-device" },
          project: { id: "bench" },
        },
        write: !readOnly,
        requestId: reqId,
      }),
      crypto: benchCrypto,
    }),
    cleanup: async () => {
      await reopen.handle.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

for (const baseline of ["loop", "joined", "new"]) {
  test("deep chain" + baseline, async () => {
    for (const depth of [2000]) {
      Reflect.set(globalThis, "arm", baseline);
      const rw = await makeWorkFixture(depth, {
        readOnly: false,
        commentsPerIssue: 0,
        heldCount: 0,
        deepChain: true,
      });
      const ro = await makeWorkFixture(depth, {
        readOnly: true,
        commentsPerIssue: 0,
        heldCount: 0,
        deepChain: true,
      });
      try {
        let n = 0;
        measureSync(
          "issue.create.deep-chain-tail" + baseline,
          { area: "bad-chain", depth, mode: "rw" },
          rw.counter,
          () => {
            n += 1;
            return workOps["issue.create"]!({
              input: {
                title: `Tail ${n}`,
                dependsOn: [`work-${depth}`],
              },
              services: rw.services,
            });
          },
          { warmup: 3, samples: 17 },
        );
      } finally {
        await rw.cleanup();
        await ro.cleanup();
      }
    }
  });
}
