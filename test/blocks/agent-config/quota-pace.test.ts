import { expect, setDefaultTimeout, test } from "bun:test";
import {
  classifyPool,
  parseQuotaSnapshot,
  poolKeyFor,
  paceChain,
  QUOTA_SNAPSHOT_SCHEMA_VERSION,
  type QuotaPool,
  type QuotaSnapshot,
} from "../../../src/blocks/agent-config/quota-pace.ts";

setDefaultTimeout(5000);

const now = Date.parse("2030-01-01T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const HOUR = 60 * 60 * 1000;

const snap = (
  pools: Record<string, QuotaPool>,
  observedAt = "2030-01-01T00:00:00Z",
): QuotaSnapshot => ({
  schemaVersion: QUOTA_SNAPSHOT_SCHEMA_VERSION,
  observedAt,
  pools,
});

const target = (provider: string, model: string, pool?: string) =>
  pool === undefined ? { provider, model } : { provider, model, pool };

test("usedPct reaches exhaustion at exactly 95 and stays normal just below", () => {
  expect(classifyPool({ usedPct: 95, resetsAt: iso(now + HOUR) }, now)).toEqual(
    { state: "exhausted", restoreAt: iso(now + HOUR) },
  );
  expect(classifyPool({ usedPct: 94.9 }, now)).toEqual({
    state: "normal",
  });
});

test("a live cooldown is exhausted with restoreAt, an expired one is ignored", () => {
  expect(classifyPool({ cooldownUntil: iso(now + 1000) }, now)).toEqual({
    state: "exhausted",
    restoreAt: iso(now + 1000),
  });
  expect(classifyPool({ usedPct: 50, cooldownUntil: iso(now) }, now)).toEqual({
    state: "normal",
  });
  expect(
    classifyPool({ usedPct: 50, cooldownUntil: iso(now - 1) }, now),
  ).toEqual({ state: "normal" });
});

test("pace over 1.15 is hot, exactly 1.15 is not", () => {
  expect(classifyPool({ usedPct: 58, windowElapsedPct: 50 }, now).state).toBe(
    "hot",
  );
  expect(classifyPool({ usedPct: 57.5, windowElapsedPct: 50 }, now)).toEqual({
    state: "normal",
    paceRatio: 1.15,
  });
});

test("pace under 0.80 is surplus, exactly 0.80 is normal", () => {
  expect(classifyPool({ usedPct: 39, windowElapsedPct: 50 }, now)).toEqual({
    state: "surplus",
    paceRatio: 0.78,
  });
  expect(classifyPool({ usedPct: 40, windowElapsedPct: 50 }, now)).toEqual({
    state: "normal",
    paceRatio: 0.8,
  });
});

test("hot needs usedPct above 75 with windowElapsedPct below 70", () => {
  expect(classifyPool({ usedPct: 76, windowElapsedPct: 69 }, now).state).toBe(
    "hot",
  );
  expect(classifyPool({ usedPct: 75, windowElapsedPct: 69 }, now).state).toBe(
    "normal",
  );
  expect(classifyPool({ usedPct: 76, windowElapsedPct: 70 }, now).state).toBe(
    "normal",
  );
});

test("surplus needs reset within 24h and usedPct below 75", () => {
  expect(
    classifyPool(
      { usedPct: 50, windowElapsedPct: 50, resetsAt: iso(now + 23 * HOUR) },
      now,
    ).state,
  ).toBe("surplus");
  expect(
    classifyPool(
      { usedPct: 50, windowElapsedPct: 50, resetsAt: iso(now + 25 * HOUR) },
      now,
    ).state,
  ).toBe("normal");
  expect(
    classifyPool({ usedPct: 75, resetsAt: iso(now + HOUR) }, now).state,
  ).toBe("normal");
});

test("resetsAt at or before now discards the usage entirely", () => {
  for (const resetsAt of [iso(now), iso(now - 1)])
    expect(classifyPool({ usedPct: 99, resetsAt }, now)).toEqual({
      state: "unknown",
    });
});

test("observedAt older than 6h discards usage on entry and snapshot", () => {
  const stale = iso(now - 6 * HOUR - 1);
  const fresh = iso(now - 6 * HOUR + 1);
  expect(classifyPool({ usedPct: 99, observedAt: stale }, now)).toEqual({
    state: "unknown",
  });
  expect(classifyPool({ usedPct: 50, observedAt: fresh }, now).state).toBe(
    "normal",
  );
  expect(classifyPool({ usedPct: 99 }, now, stale)).toEqual({
    state: "unknown",
  });
  expect(classifyPool({ usedPct: 50 }, now, fresh).state).toBe("normal");
});

test("windowElapsedPct zero never yields a paceRatio", () => {
  expect(classifyPool({ usedPct: 50, windowElapsedPct: 0 }, now)).toEqual({
    state: "normal",
  });
  const hot = classifyPool({ usedPct: 76, windowElapsedPct: 0 }, now);
  expect(hot.state).toBe("hot");
  expect(hot.paceRatio).toBeUndefined();
});

test("poolKeyFor prefers pool, then provider/model, then provider", () => {
  const snapshot = snap({
    named: { usedPct: 10 },
    "claude/alpha": { usedPct: 20 },
    claude: { usedPct: 30 },
  });
  expect(poolKeyFor(target("claude", "alpha", "named"), snapshot)).toBe(
    "named",
  );
  expect(poolKeyFor(target("claude", "alpha"), snapshot)).toBe("claude/alpha");
  expect(poolKeyFor(target("claude", "beta"), snapshot)).toBe("claude");
  expect(poolKeyFor(target("codex", "alpha"), snapshot)).toBeUndefined();
});

test("parseQuotaSnapshot fails open on every invalid shape", () => {
  for (const value of [
    "nonsense",
    42,
    null,
    [],
    {},
    {
      schemaVersion: "forge.quota-snapshot/2",
      observedAt: iso(now),
      pools: {},
    },
    { schemaVersion: QUOTA_SNAPSHOT_SCHEMA_VERSION, pools: {} },
    {
      schemaVersion: QUOTA_SNAPSHOT_SCHEMA_VERSION,
      observedAt: "not-a-date",
      pools: {},
    },
    {
      schemaVersion: QUOTA_SNAPSHOT_SCHEMA_VERSION,
      observedAt: iso(now),
      pools: {},
      extra: 1,
    },
    {
      schemaVersion: QUOTA_SNAPSHOT_SCHEMA_VERSION,
      observedAt: iso(now),
      pools: { a: { usedPct: 101 } },
    },
    {
      schemaVersion: QUOTA_SNAPSHOT_SCHEMA_VERSION,
      observedAt: iso(now),
      pools: { a: { usedPct: 10, mystery: true } },
    },
    {
      schemaVersion: QUOTA_SNAPSHOT_SCHEMA_VERSION,
      observedAt: iso(now),
      pools: { a: "nope" },
    },
    {
      schemaVersion: QUOTA_SNAPSHOT_SCHEMA_VERSION,
      observedAt: iso(now),
      pools: Object.fromEntries(
        Array.from({ length: 257 }, (_, i) => [`p${i}`, {}]),
      ),
    },
  ]) {
    const result = parseQuotaSnapshot(value);
    expect(result.snapshot).toBeUndefined();
    expect(typeof result.warning).toBe("string");
  }
});

test("parseQuotaSnapshot accepts a full document", () => {
  const value = {
    schemaVersion: QUOTA_SNAPSHOT_SCHEMA_VERSION,
    observedAt: iso(now),
    pools: {
      "claude/alpha": {
        usedPct: 50,
        windowElapsedPct: 40,
        resetsAt: iso(now + 5 * HOUR),
        cooldownUntil: iso(now - HOUR),
        observedAt: iso(now),
      },
    },
  };
  const result = parseQuotaSnapshot(value);
  expect(result.warning).toBeUndefined();
  expect(result.snapshot).toEqual(value);
});

const ORDER_POOLS = {
  claude: { usedPct: 10, windowElapsedPct: 50 },
  codex: { usedPct: 50, windowElapsedPct: 50 },
  opencode: { usedPct: 90, windowElapsedPct: 60 },
  pi: { usedPct: 96, resetsAt: iso(now + 2 * HOUR) },
};
const orderChain = [
  target("opencode", "beta"),
  target("pi", "delta"),
  target("antigravity", "gamma"),
  target("claude", "alpha"),
  target("codex", "alpha"),
];

test("small and normal order surplus, normal, unknown, hot and drop exhausted", () => {
  for (const size of ["small", "normal"] as const) {
    const result = paceChain(orderChain, snap(ORDER_POOLS), { size, now });
    expect(result.chain.map((t) => t.provider)).toEqual([
      "claude",
      "codex",
      "antigravity",
      "opencode",
    ]);
    expect(result.candidates.map((c) => c.action)).toEqual([
      "demoted",
      "excluded",
      "kept",
      "promoted",
      "promoted",
    ]);
    expect(result.candidates.map((c) => c.state)).toEqual([
      "hot",
      "exhausted",
      "unknown",
      "surplus",
      "normal",
    ]);
    expect(result.retryAt).toBeUndefined();
  }
});

test("hard puts surplus first and keeps the rest in input order", () => {
  const result = paceChain(orderChain, snap(ORDER_POOLS), {
    size: "hard",
    now,
  });
  expect(result.chain.map((t) => t.provider)).toEqual([
    "claude",
    "opencode",
    "antigravity",
    "codex",
  ]);
});

test("ordering is stable inside one state group", () => {
  const snapshot = snap({
    a: { usedPct: 10, windowElapsedPct: 50 },
    b: { usedPct: 20, windowElapsedPct: 50 },
  });
  const chain = [
    target("a", "m1"),
    target("missing", "m2"),
    target("b", "m3"),
    target("missing", "m4"),
  ];
  const result = paceChain(chain, snapshot, { size: "normal", now });
  expect(result.chain.map((t) => `${t.provider}/${t.model}`)).toEqual([
    "a/m1",
    "b/m3",
    "missing/m2",
    "missing/m4",
  ]);
});

test("all excluded returns an empty chain and the earliest restoreAt", () => {
  const snapshot = snap({
    a: { cooldownUntil: iso(now + 3 * HOUR) },
    b: { usedPct: 96, resetsAt: iso(now + HOUR) },
  });
  const chain = [target("a", "m1"), target("b", "m2")];
  const result = paceChain(chain, snapshot, { size: "normal", now });
  expect(result.chain).toEqual([]);
  expect(result.retryAt).toBe(iso(now + HOUR));
  expect(result.candidates.every((c) => c.action === "excluded")).toBe(true);
});

test("exhausted entries without a restore time leave retryAt unset", () => {
  const snapshot = snap({ a: { usedPct: 99 } });
  const result = paceChain([target("a", "m")], snapshot, {
    size: "normal",
    now,
  });
  expect(result.chain).toEqual([]);
  expect(result.retryAt).toBeUndefined();
});

test("no snapshot returns the chain unchanged with unknown kept candidates", () => {
  const chain = [target("a", "m1"), target("b", "m2")];
  const result = paceChain(chain, undefined, { size: "normal", now });
  expect(result.chain).toEqual(chain);
  expect(result.candidates.map((c) => [c.state, c.action])).toEqual([
    ["unknown", "kept"],
    ["unknown", "kept"],
  ]);
});

test("an empty chain never gains a retryAt", () => {
  const result = paceChain([], snap({ a: { usedPct: 99 } }), {
    size: "normal",
    now,
  });
  expect(result.chain).toEqual([]);
  expect(result.candidates).toEqual([]);
  expect(result.retryAt).toBeUndefined();
});

test("candidate diagnostics carry pool usage and restore fields", () => {
  const snapshot = snap({
    "claude/alpha": {
      usedPct: 96,
      windowElapsedPct: 50,
      resetsAt: iso(now + HOUR),
    },
  });
  const result = paceChain(
    [target("claude", "alpha", "claude/alpha")],
    snapshot,
    { size: "small", now },
  );
  expect(result.candidates).toEqual([
    {
      provider: "claude",
      model: "alpha",
      pool: "claude/alpha",
      state: "exhausted",
      paceRatio: 1.92,
      usedPct: 96,
      windowElapsedPct: 50,
      restoreAt: iso(now + HOUR),
      action: "excluded",
    },
  ]);
});

test("restoreAt is the later of a live cooldown and a quota reset", () => {
  expect(
    classifyPool(
      {
        usedPct: 96,
        cooldownUntil: iso(now + 60_000),
        resetsAt: iso(now + HOUR),
      },
      now,
    ),
  ).toEqual({ state: "exhausted", restoreAt: iso(now + HOUR) });
  expect(
    classifyPool(
      {
        usedPct: 96,
        cooldownUntil: iso(now + 2 * HOUR),
        resetsAt: iso(now + HOUR),
      },
      now,
    ),
  ).toEqual({ state: "exhausted", restoreAt: iso(now + 2 * HOUR) });
});

test("all-excluded retryAt reaches past a shorter cooldown to the reset", () => {
  const snapshot = snap({
    a: {
      usedPct: 96,
      cooldownUntil: iso(now + 60_000),
      resetsAt: iso(now + HOUR),
    },
  });
  const result = paceChain([target("a", "m")], snapshot, {
    size: "normal",
    now,
  });
  expect(result.chain).toEqual([]);
  expect(result.retryAt).toBe(iso(now + HOUR));
});

test("timestamps must be full RFC 3339 date-time", () => {
  const doc = (observedAt: string, pools = {}) => ({
    schemaVersion: QUOTA_SNAPSHOT_SCHEMA_VERSION,
    observedAt,
    pools,
  });
  for (const bad of [
    "9999",
    "2030-01-02",
    "2030-01-01T00:00",
    "2030-01-01T00:00:00",
    "2030-13-01T00:00:00Z",
  ]) {
    const result = parseQuotaSnapshot(doc(bad));
    expect(result.snapshot).toBeUndefined();
    expect(typeof result.warning).toBe("string");
  }
  for (const good of [
    "2030-01-01T00:00:00Z",
    "2030-01-01T00:00:00.5Z",
    "2030-01-01T02:00:00+02:00",
    "2030-01-01T00:00:00-05:30",
  ])
    expect(parseQuotaSnapshot(doc(good)).snapshot).toBeDefined();
  const result = parseQuotaSnapshot(
    doc(iso(now), { a: { usedPct: 96, resetsAt: "9999" } }),
  );
  expect(result.snapshot).toBeUndefined();
  expect(typeof result.warning).toBe("string");
});

test("snapshot observedAt staleness applies through paceChain", () => {
  const snapshot = snap({ a: { usedPct: 99 } }, iso(now - 6 * HOUR - 1));
  const result = paceChain([target("a", "m")], snapshot, {
    size: "normal",
    now,
  });
  expect(result.chain.map((t) => t.provider)).toEqual(["a"]);
  expect(result.candidates[0]?.state).toBe("unknown");
});
