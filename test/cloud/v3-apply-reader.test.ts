import { timingSafeEqual } from "node:crypto";
import { expect, setDefaultTimeout, test } from "bun:test";
import { Project } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { append, publishV3 } from "../../cloud/src/v3-store.ts";
import { checkpointV3 } from "../../cloud/src/v3-checkpoint.ts";
import { exportV3 } from "../../cloud/src/v3-export.ts";
import { showV3Issue, listV3Issues } from "../../cloud/src/v3-reads.ts";
import { issueDigest } from "../../src/blocks/work/v3-issue-digest.ts";
import { canonicalJson, digestValue } from "../../src/core/config/pointer.ts";
import { fixture, probe, recovered, newKey } from "./v3-project.fixture.ts";

setDefaultTimeout(5000);

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });
const time = 1700000000000;
const createdAt = new Date(time).toISOString();
const scope = { version: 2, principal: digestValue("reader") };
function put(
  n: number,
  revision = 1,
  prefix = "forge",
  dependsOn = n === 1 && revision === 1 ? ["work-5"] : [],
) {
  const value = {
    prefix,
    id: "work-" + n,
    title: "Issue " + n + " v" + revision,
    status: "open",
    labels: [],
    dependsOn,
    createdAt,
  };
  return {
    op: "put",
    key: "r" + n,
    prefix,
    revision,
    value,
    digest: issueDigest(value, prefix),
  };
}
const remove = { op: "delete", key: "r5", revision: 2 };
function batch(events: (ReturnType<typeof put> | typeof remove)[], seq = 1) {
  const input = digestValue({ events, seq });
  const items = events.map((e) => ({
    key: e.key,
    revision: e.revision,
    digest: "digest" in e ? e.digest : null,
  }));
  return {
    operation: "issue.apply",
    time: time + seq,
    events,
    changes: events.map((e) => ({
      key: e.key,
      value:
        "value" in e
          ? {
              revision: e.revision,
              value: e.value,
              updatedAt: new Date(time + seq).toISOString(),
            }
          : { revision: e.revision, deleted: true },
    })),
    outcome: {
      id: "c2:" + input.slice(7),
      scope: { ...scope, family: "command" },
      fingerprint: canonicalJson({ scope, input }),
      retryUntil: time + 86400000,
      status: "ok",
      result: { applied: events.length, items },
    },
  };
}
const first = batch([put(1), put(5)]);
const updateBatch = batch([put(1, 2), remove], 2);
const second = {
  ...updateBatch,
  outcome: {
    ...updateBatch.outcome,
    result: { ...updateBatch.outcome.result, head: 2 },
  },
};
async function open() {
  const f = fixture();
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const seal = f.seal();
  const read = () => recovered(db, seal);
  const write = (...frames: unknown[]) => {
    const image = read();
    append(db, seal, image, frames);
    publishV3(image);
  };
  return { f, db, seal, read, write };
}
test("recover, show, list and replay archived issue batches after checkpoint", async () => {
  const { f, db, seal, read, write } = await open();
  try {
    write(first, second);
    const state = () => {
      const image = read();
      const item = showV3Issue(db, image, { id: "forge-1" }, time + 3, "forge");
      expect(item).toMatchObject({
        revision: 2,
        title: "Issue 1 v2",
        updatedAt: new Date(time + 2).toISOString(),
      });
      expect(listV3Issues(db, image, {}, time + 3, "forge").items).toEqual([
        item,
      ]);
      expect(image.recordFloor).toBe(5);
      expect(image.entries.record.get("r5")).toMatchObject({
        deleted: true,
        revision: 2,
      });
      return item;
    };
    const before = state();
    for (let i = 0; i < 12; i++) {
      if (
        !(
          await checkpointV3(
            db,
            seal,
            f.storage,
            undefined,
            () => undefined,
            Project.admitLeaseRequest,
          )
        ).more
      )
        break;
    }
    expect(read().root.coveredHead).toBe(2);
    expect(state()).toEqual(before);
    expect(
      exportV3(db, seal, "reader", Project.admitLeaseRequest),
    ).toBeDefined();
  } finally {
    f.db.close();
  }
}, 30000);
const five = put(5, 2);
for (const [name, frame] of Object.entries({
  digest: batch([{ ...five, digest: digestValue("bad") }]),
  skipped: batch([put(5, 3)]),
  repeated: batch([put(5)]),
  duplicate: batch([put(5, 2), put(5, 2)]),
  id: batch([{ ...put(6), key: "r7" }]),
  malformed: batch([put(6, 1, "!invalid")]),
  mixed: batch([put(6), put(7, 1, "other")]),
  missing: batch([{ ...remove, key: "r6", revision: 1 }]),
  changes: { ...second, changes: [] },
  outcome: {
    ...second,
    outcome: {
      ...second.outcome,
      result: { ...second.outcome.result, applied: 1 },
    },
  },
  lease: { ...second, lease: {} },
  witness: { ...second, witness: {} },
  evidence: { ...second, evidence: {} },
  unknown: { ...second, events: [{ ...put(1, 2), extra: true }, remove] },
  empty: batch([]),
  oversize: batch(Array.from({ length: 101 }, (_, i) => put(i + 6))),
  dangling: batch([put(6, 1, "forge", ["work-8"])]),
  tombstone: batch([put(5, 3)], 3),
})) {
  test("apply refuses " + name, async () => {
    const { f, write } = await open();
    try {
      write(first);
      if (name === "tombstone") write(second);
      expect(() => write(frame)).toThrow();
    } finally {
      f.db.close();
    }
  });
}
test("ordinary create replays and issue.apply is unknown to commands", async () => {
  const f = fixture(undefined, {
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    ADMIN_TOKEN: newKey(),
  });
  try {
    await f.send(probe, {});
    const token = await f.send("devices", {
      device: "laptop",
      session: "fixture",
      ttlMs: 3600000,
    });
    const run = (op: string) =>
      f.send(
        "command",
        {
          op,
          requestId: op,
          input: { title: "ordinary" },
          context: { actor: { kind: "agent", id: "fixture" } },
        },
        {
          authorization:
            "Bearer " +
            (token.body as { value: { token: string } }).value.token,
        },
      );
    expect((await run("issue.create")).status).toBe(200);
    expect(await run("issue.apply")).toMatchObject({
      status: 404,
      body: { error: { code: "UNKNOWN_COMMAND" } },
    });
    expect(recovered(writableStore(f.storage), f.seal()).head).toBe(1);
  } finally {
    f.db.close();
  }
});

for (const [code, message] of [
  ["INPUT_INVALID", "Invalid issue batch"],
  ["INPUT_CONFLICT", "Issue batch conflicts with stored records"],
] as const) {
  test("replay empty refusal " + code, async () => {
    const { f, write, read } = await open();
    try {
      const frame = {
        operation: first.operation,
        time: first.time,
        basis: { stage: "input" },
        events: [],
        outcome: {
          ...first.outcome,
          status: code,
          result: { code, message, retry: "never" },
        },
      };
      expect(() => write({ ...frame, events: first.events })).toThrow();
      expect(() => write({ ...frame, changes: first.changes })).toThrow();
      write(frame);
      expect(read().recordFloor).toBe(0);
    } finally {
      f.db.close();
    }
  });
}
