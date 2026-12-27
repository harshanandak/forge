import {
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import {
  BACKOFF_BASE_MS,
  BACKOFF_CAP_MS,
  CHECKPOINT_TURN_ROWS,
  GROWTH_REQUEST_KEY,
  MAINTENANCE_KEY,
  upkeepDue,
  V3_ARM_FLOOR_MS,
  V3_IDLE_CHECKPOINT_MS,
} from "../../cloud/src/v3-maintenance.ts";
import {
  bucketOf,
  PAGE_BYTES,
  type V3Image,
} from "../../cloud/src/v3-store.ts";
import {
  guardFixture,
  noWrites,
  portableOf,
  portableUpload,
  probe,
} from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: crypto.timingSafeEqual.bind(crypto),
  });

const timeout = 60_000;
const T0 = Date.parse("2026-11-20T12:00:00.000Z");
const HOUR = 3_600_000;
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const actor = { kind: "agent", id: "fixture" };
const session = { id: "fixture" };
const checkpointRoute = `${probe}/checkpoint`;
const allowedTop = ["duties", "event", "nextIn", "tail", "usage"];
const allowedTail = ["bytes", "rows"];
const allowedUsage = ["directory", "raw", "rows", "snapshot", "transcript"];
const maxLoggedNumber = BACKOFF_CAP_MS;

type Fixture = ReturnType<typeof guardFixture>;
type Root = {
  coveredHead: number;
  generation: number;
  activationDigest?: string;
  bytes: Record<string, number>;
  pages: { kind: string }[];
};

let logLines: string[] = [];
let logSpy: { mockRestore(): void };

beforeEach(() => {
  logLines = [];
  logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    if (typeof args[0] === "string") logLines.push(args[0]);
  });
});

afterEach(() => {
  logSpy.mockRestore();
  setSystemTime();
});

const frame = (time = T0) => ({ operation: "fixture.note", time, events: [] });
const putRecord = (
  key: string,
  revision: number,
  value: unknown,
  time = T0,
) => ({
  ...frame(time),
  operation: "fixture.put",
  events: [{ key, revision, value }],
  changes: [{ key, value: { revision, value } }],
});
const append = (f: Fixture, frames: unknown[]) =>
  f.send(`${probe}/commits`, { frames });
const root = (f: Fixture): Root =>
  JSON.parse(
    f.db.query<{ body: string }, []>("SELECT body FROM cloud_v3_root").get()!
      .body,
  ) as Root;
const tailRows = (f: Fixture) =>
  Number(
    f.db
      .query<{ n: number }, [number]>(
        "SELECT count(*) AS n FROM cloud_v3_commits WHERE sequence>?",
      )
      .get(root(f).coveredHead)!.n,
  );
const stateOf = (f: Fixture) =>
  f.values.get(MAINTENANCE_KEY) as
    Record<string, { attempts: number; until: number }> | undefined;
const kvEntries = (f: Fixture) =>
  [...f.values.entries()].filter(
    ([key]) => key !== MAINTENANCE_KEY && key !== "provisioned",
  );
const telemetry = (line: string) => JSON.parse(line) as Record<string, unknown>;
const idleRetention = {
  ran: false,
  purged: { tokens: 0, approvals: 0, browser: 0 },
};

const provision = async (f: Fixture) =>
  expect((await f.send(probe, {})).status).toBe(200);

const appendRows = async (
  f: Fixture,
  count: number,
  first: number,
  value: unknown = { n: 1 },
  time = T0,
) => {
  for (let offset = 0; offset < count; offset += 32) {
    const size = Math.min(32, count - offset);
    const frames = Array.from({ length: size }, (_, i) =>
      putRecord(`r${first + offset + i}`, 1, value, time),
    );
    expect((await append(f, frames)).status).toBe(200);
  }
};

const controlAlarm = (f: Fixture) => {
  let at: number | null = null;
  f.storage.getAlarm = () => Promise.resolve(at);
  f.storage.setAlarm = (time) => {
    at = time;
    f.alarms.push(time);
    return Promise.resolve();
  };
  return {
    fire: () => {
      at = null;
    },
    get: () => at,
  };
};

const fireAlarm = async (
  f: Fixture,
  alarm: ReturnType<typeof controlAlarm>,
) => {
  const at = alarm.get();
  if (at === null) throw new Error("expected an armed maintenance alarm");
  setSystemTime(at);
  alarm.fire();
  await f.alarm();
};

const drainTailWithAlarms = async (
  f: Fixture,
  alarm: ReturnType<typeof controlAlarm>,
) => {
  for (let turns = 0; tailRows(f) > 0 && turns < 8; turns++)
    await fireAlarm(f, alarm);
  expect(tailRows(f)).toBe(0);
};

const bucketCount = (f: Fixture) =>
  root(f).pages.filter(({ kind }) => kind === "directory").length;

function keysTwoPer32BucketAndOnePer64Bucket() {
  const keys: string[] = [];
  const used32 = new Map<number, number>();
  const used64 = new Set<number>();
  for (let index = 1; keys.length < 64; index++) {
    const key = `r${index}`;
    const ordinal32 = bucketOf("record", key, 32);
    const ordinal64 = bucketOf("record", key, 64);
    if ((used32.get(ordinal32) ?? 0) === 2 || used64.has(ordinal64)) continue;
    used32.set(ordinal32, (used32.get(ordinal32) ?? 0) + 1);
    used64.add(ordinal64);
    keys.push(key);
  }
  return keys;
}

function keysThreeInOne32Bucket() {
  const byBucket = new Map<number, string[]>();
  for (
    let index = 1;
    byBucket.size < 32 ||
    ![...byBucket.values()].every((keys) => keys.length >= 2) ||
    ![...byBucket.values()].some((keys) => keys.length === 3);
    index++
  ) {
    const key = `r${index}`;
    const ordinal = bucketOf("record", key, 32);
    const keys = byBucket.get(ordinal) ?? [];
    if (keys.length < 3) keys.push(key);
    byBucket.set(ordinal, keys);
  }
  const entries = [...byBucket.entries()];
  const triple = entries.find(([, keys]) => keys.length === 3)!;
  const single = entries.find(([ordinal]) => ordinal !== triple[0])!;
  return [
    ...triple[1],
    single[1][0]!,
    ...entries
      .filter(([ordinal]) => ordinal !== triple[0] && ordinal !== single[0])
      .flatMap(([, keys]) => keys.slice(0, 2)),
  ].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

const seedKeys = async (
  f: Fixture,
  alarm: ReturnType<typeof controlAlarm>,
  keys: readonly string[],
  pad: string,
) => {
  for (let offset = 0; offset < keys.length; offset += 8) {
    for (const key of keys.slice(offset, offset + 8))
      expect((await append(f, [putRecord(key, 1, pad)])).status).toBe(200);
    await drainTailWithAlarms(f, alarm);
  }
  expect(bucketCount(f)).toBe(32);
  expect(tailRows(f)).toBe(0);
  expect(alarm.get()).toBeNull();
};

const checkpoint = async (f: Fixture) => {
  const reply = await f.send(checkpointRoute, {});
  expect(reply.status).toBe(200);
  return (reply.body as { value: { more: boolean } }).value;
};

const exportBackup = async (f: Fixture) => {
  const response = await f.fetch(
    new Request("https://fixture.example/p/a/export", { method: "POST" }),
  );
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
};

const activated = async () => {
  const source = guardFixture(env);
  await provision(source);
  while ((await checkpoint(source)).more) continue;
  const target = guardFixture(env);
  const upload = portableUpload(target, portableOf(source));
  for (const page of [0, 1, 2]) expect((await upload(page)).status).toBe(200);
  source.db.close();
  return target;
};

test(
  "a v3 alarm drains the threshold tail one checkpoint turn per second and then arms the idle deadline",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await appendRows(f, 300, 1);
      expect(tailRows(f)).toBe(300);
      expect(f.alarms).toEqual([
        T0 + V3_IDLE_CHECKPOINT_MS,
        T0 + V3_ARM_FLOOR_MS,
      ]);
      let covered = root(f).coveredHead;
      let turns = 0;
      while (tailRows(f) >= 256) {
        alarm.fire();
        await f.alarm();
        turns += 1;
        const after = root(f).coveredHead;
        expect(after - covered).toBe(CHECKPOINT_TURN_ROWS);
        covered = after;
        expect(alarm.get()).toBe(T0 + V3_ARM_FLOOR_MS);
        const line = telemetry(logLines.at(-1)!);
        expect(line.duties).toEqual({
          checkpoint: { ran: true, more: true },
          retention: idleRetention,
          reseal: { ran: false },
        });
        expect(line.nextIn).toBe("1s");
      }
      expect(turns).toBe(4);
      expect(tailRows(f)).toBe(252);
      alarm.fire();
      await f.alarm();
      expect(root(f).coveredHead).toBe(covered);
      expect(alarm.get()).toBe(T0 + V3_IDLE_CHECKPOINT_MS);
      expect(telemetry(logLines.at(-1)!).duties).toEqual({
        checkpoint: { ran: false },
        retention: idleRetention,
        reseal: { ran: false },
      });
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a quiet ten-row tail checkpoints after the idle window and exports without a probe checkpoint",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await appendRows(f, 10, 1);
      const idleAt = T0 + V3_IDLE_CHECKPOINT_MS;
      expect(f.alarms).toEqual([idleAt]);
      expect(tailRows(f)).toBe(10);
      setSystemTime(idleAt);
      alarm.fire();
      await f.alarm();
      expect(root(f).coveredHead).toBe(10);
      expect(tailRows(f)).toBe(0);
      expect(alarm.get()).toBeNull();
      expect(telemetry(logLines.at(-1)!).duties).toEqual({
        checkpoint: { ran: true, more: false },
        retention: idleRetention,
        reseal: { ran: false },
      });
      const exported = await exportBackup(f);
      expect(exported.status).toBe(200);
      expect(exported.body).toMatchObject({
        ok: true,
        value: { manifest: { format: "forge-cloud-portable/5" } },
      });
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a commit dated slightly ahead of the clock waits for its idle window",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    setSystemTime(T0);
    await provision(f);
    const alarm = controlAlarm(f);
    await appendRows(f, 1, 1, undefined, T0 + 1_000);
    alarm.fire();
    await f.alarm();
    expect(root(f).coveredHead).toBe(0);
    expect(tailRows(f)).toBe(1);
    setSystemTime(T0 + 1_000 + V3_IDLE_CHECKPOINT_MS);
    alarm.fire();
    await f.alarm();
    expect(root(f).coveredHead).toBe(1);
    expect(tailRows(f)).toBe(0);
  },
  timeout,
);

test(
  "a future commit completes its checkpoint within one idle window",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    setSystemTime(T0);
    await provision(f);
    const alarm = controlAlarm(f);
    await appendRows(f, 1, 1, undefined, T0 + 86_400_000);
    expect(alarm.get()).toBe(T0 + V3_IDLE_CHECKPOINT_MS);
    alarm.fire();
    await f.alarm();
    expect(root(f).coveredHead).toBe(1);
    expect(alarm.get()).toBeNull();
    setSystemTime(T0 + V3_IDLE_CHECKPOINT_MS);
    alarm.fire();
    await f.alarm();
    expect(root(f).coveredHead).toBe(1);
    expect(tailRows(f)).toBe(0);
    expect(alarm.get()).toBeNull();
  },
  timeout,
);

test(
  "a small tail before the idle window does not checkpoint and stays armed at the newest commit deadline",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await appendRows(f, 5, 1);
      const idleAt = T0 + V3_IDLE_CHECKPOINT_MS;
      expect(f.alarms).toEqual([idleAt]);
      const effects = f.observeEffects();
      alarm.fire();
      await f.alarm();
      expect(effects()).toEqual({ ...noWrites, alarmWrites: 1 });
      expect(root(f).coveredHead).toBe(0);
      expect(alarm.get()).toBe(idleAt);
      expect(stateOf(f)).toBeUndefined();
      expect(telemetry(logLines.at(-1)!).duties).toEqual({
        checkpoint: { ran: false },
        retention: idleRetention,
        reseal: { ran: false },
      });
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a growing tail inside the idle window re-arms instead of checkpointing at the old deadline",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await appendRows(f, 5, 1);
      const firstDeadline = T0 + V3_IDLE_CHECKPOINT_MS;
      const secondAt = T0 + 30_000;
      const secondDeadline = secondAt + V3_IDLE_CHECKPOINT_MS;
      expect(alarm.get()).toBe(firstDeadline);
      setSystemTime(secondAt);
      await appendRows(f, 5, 6, { n: 2 }, secondAt);
      expect(root(f).coveredHead).toBe(0);
      expect(tailRows(f)).toBe(10);
      expect(alarm.get()).toBe(firstDeadline);
      setSystemTime(firstDeadline);
      alarm.fire();
      await f.alarm();
      expect(root(f).coveredHead).toBe(0);
      expect(tailRows(f)).toBe(10);
      expect(alarm.get()).toBe(secondDeadline);
      expect(stateOf(f)).toBeUndefined();
      expect(telemetry(logLines.at(-1)!).duties).toEqual({
        checkpoint: { ran: false },
        retention: idleRetention,
        reseal: { ran: false },
      });
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "an activated v3 root skips the checkpoint duty even above the threshold",
  async () => {
    const f = await activated();
    try {
      setSystemTime(T0);
      const activation = root(f);
      expect(activation.activationDigest).toBeDefined();
      for (let sequence = 2; sequence <= 258; sequence++)
        f.db.run("INSERT INTO cloud_v3_commits VALUES (?, ?, ?)", [
          sequence,
          "{}",
          "0",
        ]);
      expect(tailRows(f)).toBeGreaterThanOrEqual(256);
      const alarm = controlAlarm(f);
      alarm.fire();
      await f.alarm();
      expect(root(f).coveredHead).toBe(activation.coveredHead);
      expect(root(f).generation).toBe(activation.generation);
      expect(alarm.get()).toBeNull();
      expect(stateOf(f)).toBeUndefined();
      expect(telemetry(logLines.at(-1)!).duties).toEqual({
        checkpoint: { ran: false },
        retention: idleRetention,
        reseal: { ran: false },
      });
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a checkpoint already running is a skip that re-arms in one second, not a failure",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await appendRows(f, 300, 1);
      let calls = 0;
      let entered = () => {};
      let release = () => {};
      const reached = new Promise<void>((resolve) => {
        entered = resolve;
      });
      f.storage.sync = () => {
        calls += 1;
        if (calls > 1) return Promise.resolve();
        return new Promise<void>((resolve) => {
          release = resolve;
          entered();
        });
      };
      const pending = f.send(checkpointRoute, {});
      await reached;
      const covered = root(f).coveredHead;
      alarm.fire();
      await f.alarm();
      expect(root(f).coveredHead).toBe(covered);
      expect(alarm.get()).toBe(T0 + V3_ARM_FLOOR_MS);
      expect(stateOf(f)).toBeUndefined();
      expect(telemetry(logLines.at(-1)!).duties).toEqual({
        checkpoint: { ran: false },
        retention: idleRetention,
        reseal: { ran: false },
      });
      release();
      expect((await pending).status).toBe(200);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a second route checkpoint during a running one leaves the guard to its caller",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await appendRows(f, 300, 1);
      let calls = 0;
      let entered = () => {};
      let release = () => {};
      const reached = new Promise<void>((resolve) => {
        entered = resolve;
      });
      f.storage.sync = () => {
        calls += 1;
        if (calls > 1) return Promise.resolve();
        return new Promise<void>((resolve) => {
          release = resolve;
          entered();
        });
      };
      const pending = f.send(checkpointRoute, {});
      await reached;
      const covered = root(f).coveredHead;
      const overlapping = await f.send(checkpointRoute, {});
      expect(overlapping.status).toBe(503);
      alarm.fire();
      await f.alarm();
      expect(root(f).coveredHead).toBe(covered);
      expect(alarm.get()).toBe(T0 + V3_ARM_FLOOR_MS);
      expect(stateOf(f)).toBeUndefined();
      expect(telemetry(logLines.at(-1)!).duties).toEqual({
        checkpoint: { ran: false },
        retention: idleRetention,
        reseal: { ran: false },
      });
      release();
      expect((await pending).status).toBe(200);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a failing checkpoint backs off 30 s then 60 s across a restart and is capped at one hour",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await appendRows(f, 300, 1);
      f.storage.sync = () => {
        throw new Error("injected sync failure");
      };
      const covered = root(f).coveredHead;
      alarm.fire();
      await f.alarm();
      expect(stateOf(f)).toEqual({
        checkpoint: { attempts: 1, until: T0 + BACKOFF_BASE_MS },
      });
      expect(alarm.get()).toBe(T0 + BACKOFF_BASE_MS);
      f.restart();
      setSystemTime(T0 + V3_ARM_FLOOR_MS);
      alarm.fire();
      await f.alarm();
      expect(root(f).coveredHead).toBe(covered);
      expect(stateOf(f)).toEqual({
        checkpoint: { attempts: 1, until: T0 + BACKOFF_BASE_MS },
      });
      expect(alarm.get()).toBe(T0 + BACKOFF_BASE_MS);
      setSystemTime(T0 + BACKOFF_BASE_MS);
      alarm.fire();
      await f.alarm();
      expect(stateOf(f)).toEqual({
        checkpoint: {
          attempts: 2,
          until: T0 + 3 * BACKOFF_BASE_MS,
        },
      });
      expect(alarm.get()).toBe(T0 + 3 * BACKOFF_BASE_MS);
      f.values.set(MAINTENANCE_KEY, {
        checkpoint: { attempts: 20, until: T0 },
      });
      setSystemTime(T0);
      alarm.fire();
      await f.alarm();
      expect(stateOf(f)?.checkpoint?.attempts).toBe(21);
      expect(alarm.get()).toBe(T0 + BACKOFF_CAP_MS);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "the v3 alarm never throws when a duty or the alarm store fails",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await appendRows(f, 300, 1);
      f.storage.sync = () => {
        throw new Error("injected sync failure");
      };
      f.storage.put = () => {
        throw new Error("injected kv failure");
      };
      alarm.fire();
      await expect(f.alarm()).resolves.toBeUndefined();
      expect(stateOf(f)).toBeUndefined();
      expect(alarm.get()).toBe(T0 + BACKOFF_BASE_MS);
      f.storage.setAlarm = () => {
        throw new Error("injected alarm failure");
      };
      alarm.fire();
      await expect(f.alarm()).resolves.toBeUndefined();
      const line = logLines.at(-1)!;
      expect(line).not.toContain("injected");
      expect(telemetry(line).duties).toEqual({
        checkpoint: { ran: true, code: "ERROR", attempts: 1 },
        retention: idleRetention,
        reseal: { ran: false },
      });
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "every v3 write route arms only earlier and never below the one second floor",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await appendRows(f, 300, 1);
      expect(f.alarms).toEqual([
        T0 + V3_IDLE_CHECKPOINT_MS,
        T0 + V3_ARM_FLOOR_MS,
      ]);
      setSystemTime(T0 + 2 * V3_ARM_FLOOR_MS);
      const claim = await f.send(
        `${probe}/claim`,
        {
          subject: "work",
          requestId: "claim",
          ttlMs: HOUR,
          holder: { actor, session },
        },
        {
          "X-Forge-Owner": "owner-a",
          "X-Forge-Owner-Expires": String(T0 + 4 * HOUR),
        },
      );
      expect(claim.status).toBe(200);
      expect(f.alarms).toEqual([
        T0 + V3_IDLE_CHECKPOINT_MS,
        T0 + V3_ARM_FLOOR_MS,
      ]);
      expect(alarm.get()).toBe(T0 + V3_ARM_FLOOR_MS);
      setSystemTime(T0);
      alarm.fire();
      f.restart();
      const rearmed = await f.send(
        `${probe}/claim`,
        {
          subject: "work-rearmed",
          requestId: "claim-rearmed",
          ttlMs: HOUR,
          holder: { actor, session },
        },
        {
          "X-Forge-Owner": "owner-a",
          "X-Forge-Owner-Expires": String(T0 + 4 * HOUR),
        },
      );
      expect(rearmed.status).toBe(200);
      expect(alarm.get()).toBe(T0 + V3_ARM_FLOOR_MS);
      const issued = await f.send("devices", {
        device: "laptop",
        session: "fixture",
        ttlMs: HOUR,
      });
      expect(issued.status).toBe(200);
      const token = (issued.body as { value: { token: string } }).value.token;
      alarm.fire();
      f.restart();
      const typed = await f.send(
        "claim",
        {
          subject: "work-typed",
          requestId: "claim-typed",
          ttlMs: 60_000,
          holder: { actor, session: { id: "fixture", device: "laptop" } },
        },
        { authorization: `Bearer ${token}` },
      );
      expect(typed.status).toBe(200);
      expect(alarm.get()).toBe(T0 + V3_ARM_FLOOR_MS);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a storage refusal at 32 buckets arms one growth checkpoint and the same write is admitted",
  async () => {
    const fillBytes = 8192;
    const f = guardFixture({
      ...env,
      FORGE_CLOUD_V3_BUCKET_FILL_BYTES: String(fillBytes),
    });
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      const pad = "x".repeat(3865);
      await seedKeys(f, alarm, keysThreeInOne32Bucket(), pad);
      f.env.FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX = "256";
      f.restart();
      const beforeRoot = root(f);
      const retry = putRecord("r1000000", 1, pad, Date.now());
      const refusedAt = Date.now();
      const refused = await append(f, [retry]);
      expect(refused.status).toBe(503);
      expect((refused.body as { error?: unknown }).error).toMatchObject({
        code: "STORAGE_LIMIT_EXCEEDED",
        observed: {
          dimension: "snapshot",
          buckets: 32,
          fillBytes,
        },
      });
      expect(tailRows(f)).toBe(0);
      expect(root(f)).toEqual(beforeRoot);
      expect(alarm.get()).toBe(refusedAt + V3_ARM_FLOOR_MS);
      await fireAlarm(f, alarm);
      expect(bucketCount(f)).toBe(64);
      expect(tailRows(f)).toBe(0);
      expect((await append(f, [retry])).status).toBe(200);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a storage refusal at the default 32-bucket cap arms no checkpoint growth",
  async () => {
    const fillBytes = 8192;
    const f = guardFixture({
      ...env,
      FORGE_CLOUD_V3_BUCKET_FILL_BYTES: String(fillBytes),
    });
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      const pad = "x".repeat(3865);
      await seedKeys(f, alarm, keysTwoPer32BucketAndOnePer64Bucket(), pad);
      const beforeRoot = root(f);
      const refused = await append(f, [
        putRecord("r1000001", 1, pad, Date.now()),
      ]);
      expect(refused.status).toBe(503);
      expect(tailRows(f)).toBe(0);
      expect(root(f)).toEqual(beforeRoot);
      expect(alarm.get()).toBeNull();
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a lowered fill needing two doublings completes over successive alarm turns",
  async () => {
    const f = guardFixture({
      ...env,
      FORGE_CLOUD_V3_BUCKET_FILL_BYTES: "8192",
    });
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await seedKeys(
        f,
        alarm,
        keysTwoPer32BucketAndOnePer64Bucket(),
        "x".repeat(3000),
      );
      f.env.FORGE_CLOUD_V3_BUCKET_FILL_BYTES = "2048";
      f.env.FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX = "256";
      f.restart();
      const retry = putRecord("r1000002", 1, "x", Date.now());
      const refused = await append(f, [retry]);
      expect(refused.status).toBe(503);
      await fireAlarm(f, alarm);
      expect(bucketCount(f)).toBe(64);
      expect(tailRows(f)).toBe(0);
      expect(alarm.get()).toBe(Date.now() + V3_ARM_FLOOR_MS);
      await fireAlarm(f, alarm);
      expect(bucketCount(f)).toBe(128);
      expect(tailRows(f)).toBe(0);
      expect(alarm.get()).toBeNull();
      expect((await append(f, [retry])).status).toBe(200);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "an aggregate storage refusal with balanced buckets grows to 64 buckets and admits the retried write",
  async () => {
    const fillBytes = 8192;
    const f = guardFixture({
      ...env,
      FORGE_CLOUD_V3_BUCKET_FILL_BYTES: String(fillBytes),
    });
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      const pad = "x".repeat(3865);
      await seedKeys(f, alarm, keysTwoPer32BucketAndOnePer64Bucket(), pad);
      f.env.FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX = "256";
      f.restart();
      const beforeRoot = root(f);
      const retry = putRecord("r1000003", 1, pad, Date.now());
      const refusedAt = Date.now();
      const refused = await append(f, [retry]);
      expect(refused.status).toBe(503);
      expect((refused.body as { error?: unknown }).error).toMatchObject({
        code: "STORAGE_LIMIT_EXCEEDED",
        observed: {
          dimension: "snapshot",
          buckets: 32,
          fillBytes,
        },
      });
      expect(tailRows(f)).toBe(0);
      expect(root(f)).toEqual(beforeRoot);
      expect(alarm.get()).toBe(refusedAt + V3_ARM_FLOOR_MS);
      await fireAlarm(f, alarm);
      expect(bucketCount(f)).toBe(64);
      expect(tailRows(f)).toBe(0);
      expect((await append(f, [retry])).status).toBe(200);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a refusal-driven growth request skips duplicate storm writes, clears after growth, and arms no idle alarm",
  async () => {
    const fillBytes = 8192;
    const f = guardFixture({
      ...env,
      FORGE_CLOUD_V3_BUCKET_FILL_BYTES: String(fillBytes),
    });
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      const pad = "x".repeat(3865);
      await seedKeys(f, alarm, keysTwoPer32BucketAndOnePer64Bucket(), pad);
      f.env.FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX = "256";
      f.restart();
      const originalPut = f.storage.put.bind(f.storage);
      let puts = 0;
      f.storage.put = (key, value) => {
        puts += 1;
        return originalPut(key, value);
      };
      const retry = putRecord("r1000004", 1, pad, Date.now());
      expect((await append(f, [retry])).status).toBe(503);
      expect(puts).toBe(1);
      expect(kvEntries(f).map(([, value]) => value)).toEqual([{ buckets: 32 }]);
      expect((await append(f, [retry])).status).toBe(503);
      expect(puts).toBe(1);
      await fireAlarm(f, alarm);
      expect(bucketCount(f)).toBe(64);
      expect(tailRows(f)).toBe(0);
      expect(kvEntries(f)).toEqual([]);
      expect(alarm.get()).toBeNull();
      expect(telemetry(logLines.at(-1)!).duties).toEqual({
        checkpoint: { ran: true, more: false },
        retention: idleRetention,
        reseal: { ran: false },
      });
      expect(telemetry(logLines.at(-1)!).nextIn).toBe("none");
      const alarmCount = f.alarms.length;
      await f.alarm();
      expect(bucketCount(f)).toBe(64);
      expect(alarm.get()).toBeNull();
      expect(f.alarms.length).toBe(alarmCount);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "an admitted write never reads the growth request, even with a raised bucket cap",
  async () => {
    const f = guardFixture({
      ...env,
      FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX: "256",
    });
    try {
      setSystemTime(T0);
      await provision(f);
      const originalGet = f.storage.get.bind(f.storage);
      let growthReads = 0;
      f.storage.get = (key: unknown) => {
        if (key === GROWTH_REQUEST_KEY) growthReads += 1;
        return originalGet(key as string);
      };
      for (const key of ["r2000001", "r2000002", "r2000003"])
        expect(
          (await append(f, [putRecord(key, 1, "x", Date.now())])).status,
        ).toBe(200);
      expect(growthReads).toBe(0);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "an aggregate storage refusal at the default 32-bucket cap stores no growth request and arms no alarm",
  async () => {
    const fillBytes = 8192;
    const f = guardFixture({
      ...env,
      FORGE_CLOUD_V3_BUCKET_FILL_BYTES: String(fillBytes),
    });
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      const pad = "x".repeat(3865);
      await seedKeys(f, alarm, keysTwoPer32BucketAndOnePer64Bucket(), pad);
      const originalPut = f.storage.put.bind(f.storage);
      let puts = 0;
      f.storage.put = (key, value) => {
        puts += 1;
        return originalPut(key, value);
      };
      const beforeRoot = root(f);
      const refused = await append(f, [
        putRecord("r1000005", 1, pad, Date.now()),
      ]);
      expect(refused.status).toBe(503);
      expect((refused.body as { error?: unknown }).error).toMatchObject({
        code: "STORAGE_LIMIT_EXCEEDED",
        observed: {
          dimension: "snapshot",
          buckets: 32,
          fillBytes,
        },
      });
      expect(tailRows(f)).toBe(0);
      expect(root(f)).toEqual(beforeRoot);
      expect(puts).toBe(0);
      expect(kvEntries(f)).toEqual([]);
      expect(alarm.get()).toBeNull();
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a refused typed command past the threshold arms the alarm from its appended outcome",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await appendRows(f, 300, 1);
      expect(alarm.get()).toBe(T0 + V3_ARM_FLOOR_MS);
      alarm.fire();
      f.restart();
      const refused = await f.send(
        `${probe}/command`,
        {
          op: "issue.update",
          requestId: "refused-command",
          input: { id: "forge-9", expectRevision: 1, title: "After" },
          context: { actor, session, leaseGeneration: 1 },
        },
        {
          "X-Forge-Owner": "owner-a",
          "X-Forge-Owner-Expires": String(T0 + 4 * HOUR),
        },
      );
      expect(refused.status).toBe(409);
      expect((refused.body as { error?: { code?: string } }).error?.code).toBe(
        "LEASE_NOT_HELD",
      );
      expect(tailRows(f)).toBe(301);
      expect(alarm.get()).toBe(T0 + V3_ARM_FLOOR_MS);
      expect(stateOf(f)).toBeUndefined();
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "the maintenance telemetry line has exactly the allowed keys and no identifiers or absolute times",
  async () => {
    const f = guardFixture({
      ...env,
      FORGE_CLOUD_V3_TRANSCRIPT_PAGES: "3",
    });
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await appendRows(f, 300, 1);
      alarm.fire();
      await f.alarm();
      const line = logLines.at(-1)!;
      const parsed = telemetry(line);
      expect(Object.keys(parsed).sort()).toEqual(allowedTop);
      expect(parsed.event).toBe("forge.v3.maintenance");
      expect(Object.keys(parsed.tail as object).sort()).toEqual(allowedTail);
      expect(Object.keys(parsed.usage as object).sort()).toEqual(allowedUsage);
      expect((parsed.usage as Record<string, unknown>).transcript).toEqual([
        1, 3,
      ]);
      expect(Object.keys(parsed.duties as object)).toEqual([
        "checkpoint",
        "retention",
        "reseal",
      ]);
      expect(
        Object.keys(
          (parsed.duties as Record<string, object>).checkpoint!,
        ).sort(),
      ).toEqual(["more", "ran"]);
      expect(parsed.nextIn).toBe("1s");
      const numbers: number[] = [];
      const scan = (value: unknown): void => {
        if (typeof value === "number") numbers.push(value);
        else if (Array.isArray(value)) value.forEach(scan);
        else if (typeof value === "object" && value !== null)
          Object.values(value).forEach(scan);
      };
      scan(parsed);
      expect(numbers.length).toBeGreaterThan(0);
      for (const number of numbers) {
        expect(Number.isSafeInteger(number)).toBe(true);
        expect(number).toBeGreaterThanOrEqual(0);
        expect(number).toBeLessThanOrEqual(maxLoggedNumber);
      }
      expect(line).not.toContain(String(T0));
      expect(line).not.toContain("owner-a");
      expect(line).not.toContain("fixture");
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a test-bit alarm on a v3 root with nothing due writes nothing and never enters v2 maintenance",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      f.values.set("provisioned", true);
      const alarm = controlAlarm(f);
      const effects = f.observeEffects();
      alarm.fire();
      const result = await f.alarm().then(
        () => "returned",
        () => "rejected",
      );
      expect({ result, ...effects() }).toEqual({
        result: "returned",
        ...noWrites,
      });
      expect(alarm.get()).toBeNull();
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "measures one drain turn at a full-as-admission-allows transcript page and the sustained append rate",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      const big = { text: "x".repeat(3_300) };
      for (let i = 0; i < 31; i++)
        expect((await append(f, [putRecord(`r${i + 1}`, 1, big)])).status).toBe(
          200,
        );
      while ((await checkpoint(f)).more) continue;
      for (let start = 0; start < 256; start += 32)
        expect(
          (
            await append(
              f,
              Array.from({ length: 32 }, () => frame()),
            )
          ).status,
        ).toBe(200);
      const before = { ...f.reads };
      const started = performance.now();
      await f.alarm();
      const wallMs = performance.now() - started;
      const rowsRead = f.reads.rows - before.rows;
      const transcriptBytes = root(f).bytes.transcript;
      const sustainedRowsPerSecond =
        CHECKPOINT_TURN_ROWS / Math.max(1, wallMs / 1_000);
      console.error(
        `forge-2580 measurement ${JSON.stringify({
          transcriptBytes,
          wallMs: Number(wallMs.toFixed(2)),
          rowsRead,
          sustainedRowsPerSecond: Number(sustainedRowsPerSecond.toFixed(2)),
        })}`,
      );
      expect(wallMs).toBeGreaterThan(0);
      expect(rowsRead).toBeGreaterThan(0);
      expect(tailRows(f)).toBe(256 - CHECKPOINT_TURN_ROWS);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test("upkeep stays due on a long history tail when every bucket exists", () => {
  const due = (rows: number, tailBytes: number) =>
    upkeepDue({
      bucketFillBytes: PAGE_BYTES,
      bucketUsage: Array.from({ length: 32 }, () => ({
        snapshot: 0,
        directory: 0,
      })),
      head: rows + 5,
      root: { coveredHead: 5 },
      tailBytes,
    } as unknown as V3Image);
  expect(due(255, PAGE_BYTES - 1)).toBeFalse();
  expect(due(256, 0)).toBeTrue();
  expect(due(1, PAGE_BYTES)).toBeTrue();
}, 30_000);
