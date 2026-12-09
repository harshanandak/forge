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
  MAINTENANCE_KEY,
  V3_ARM_FLOOR_MS,
  V3_IDLE_CHECKPOINT_MS,
} from "../../cloud/src/v3-maintenance.ts";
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

const frame = () => ({ operation: "fixture.note", time: T0, events: [] });
const putRecord = (
  key: string,
  revision: number,
  value: unknown,
  time = T0,
) => ({
  ...frame(),
  time,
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
) => {
  for (let offset = 0; offset < count; offset += 32) {
    const size = Math.min(32, count - offset);
    const frames = Array.from({ length: size }, (_, i) =>
      putRecord(`r${first + offset + i}`, 1, value),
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

const checkpoint = async (f: Fixture) => {
  const reply = await f.send(checkpointRoute, {});
  expect(reply.status).toBe(200);
  return (reply.body as { value: { more: boolean } }).value;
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
  "a v3 alarm drains the tail one checkpoint turn per second while more and then arms the idle window",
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
        });
        expect(line.nextIn).toBe("1s");
      }
      expect(turns).toBe(4);
      expect(tailRows(f)).toBe(252);
      alarm.fire();
      await f.alarm();
      expect(root(f).coveredHead).toBe(covered);
      expect(alarm.get()).toBe(T0 + V3_IDLE_CHECKPOINT_MS);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a tail below the checkpoint threshold runs nothing before the idle window and arms the idle alarm",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await appendRows(f, 5, 1);
      expect(f.alarms).toEqual([T0 + V3_IDLE_CHECKPOINT_MS]);
      const effects = f.observeEffects();
      alarm.fire();
      await f.alarm();
      expect(effects()).toEqual({ ...noWrites, alarmWrites: 1 });
      expect(root(f).coveredHead).toBe(0);
      expect(alarm.get()).toBe(T0 + V3_IDLE_CHECKPOINT_MS);
      expect(stateOf(f)).toBeUndefined();
      expect(telemetry(logLines.at(-1)!).duties).toEqual({
        checkpoint: { ran: false },
        retention: idleRetention,
      });
      expect(telemetry(logLines.at(-1)!).nextIn).toBe("<1h");
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a quiet v3 tail is checkpointed by alarm turns after the idle window with no probe call and admin export then succeeds",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await appendRows(f, 10, 1);
      expect(tailRows(f)).toBe(10);
      const refused = await f.fetch(
        new Request("https://fixture.example/p/a/export", { method: "POST" }),
      );
      expect(refused.status).toBe(409);
      setSystemTime(T0 + V3_IDLE_CHECKPOINT_MS);
      for (let turn = 0; turn < 3 && tailRows(f) > 0; turn++) {
        alarm.fire();
        await f.alarm();
      }
      expect(tailRows(f)).toBe(0);
      expect(root(f).coveredHead).toBe(10);
      const exported = await f.fetch(
        new Request("https://fixture.example/p/a/export", { method: "POST" }),
      );
      expect(exported.status).toBe(200);
      expect(await exported.json()).toMatchObject({ ok: true });
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a small tail is not checkpointed before the idle window and the alarm is armed at newest commit plus the idle window",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await appendRows(f, 5, 1);
      expect(alarm.get()).toBe(T0 + V3_IDLE_CHECKPOINT_MS);
      setSystemTime(T0 + V3_ARM_FLOOR_MS);
      alarm.fire();
      await f.alarm();
      expect(root(f).coveredHead).toBe(0);
      expect(tailRows(f)).toBe(5);
      expect(alarm.get()).toBe(T0 + V3_IDLE_CHECKPOINT_MS);
      expect(telemetry(logLines.at(-1)!).duties).toEqual({
        checkpoint: { ran: false },
        retention: idleRetention,
      });
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "a tail that keeps growing inside the idle window re-arms instead of checkpointing each write",
  async () => {
    const f = guardFixture(env);
    try {
      setSystemTime(T0);
      await provision(f);
      const alarm = controlAlarm(f);
      await append(
        f,
        [1, 2, 3].map((n) => putRecord(`r${n}`, 1, { n: 1 })),
      );
      expect(alarm.get()).toBe(T0 + V3_IDLE_CHECKPOINT_MS);
      setSystemTime(T0 + 30_000);
      await append(
        f,
        [4, 5, 6].map((n) => putRecord(`r${n}`, 1, { n: 1 }, T0 + 30_000)),
      );
      expect(root(f).coveredHead).toBe(0);
      expect(tailRows(f)).toBe(6);
      expect(alarm.get()).toBe(T0 + V3_IDLE_CHECKPOINT_MS);
      setSystemTime(T0 + V3_IDLE_CHECKPOINT_MS);
      alarm.fire();
      await f.alarm();
      expect(root(f).coveredHead).toBe(0);
      expect(tailRows(f)).toBe(6);
      expect(alarm.get()).toBe(T0 + 30_000 + V3_IDLE_CHECKPOINT_MS);
      setSystemTime(T0 + 30_000 + V3_IDLE_CHECKPOINT_MS);
      alarm.fire();
      await f.alarm();
      expect(tailRows(f)).toBe(0);
      expect(root(f).coveredHead).toBe(6);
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
    const f = guardFixture(env);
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
      expect(Object.keys(parsed.duties as object)).toEqual([
        "checkpoint",
        "retention",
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
