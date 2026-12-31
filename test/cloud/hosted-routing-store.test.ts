import {
  createSqliteHostedRoutingStore,
  registerHosted,
  hosted,
} from "../../cloud/src/hosted-registration.ts";
import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  hostedRoutingRowId,
  HOSTED_ROUTING_KIND,
  HOSTED_ROUTING_TABLE,
} from "../../cloud/src/hosted-routing-store.ts";
import {
  canonicalHostedRoutingJson,
  HOSTED_ROUTING_BODY_BYTES,
  HOSTED_ROUTING_INPUT_VERSION,
  loadHostedRoutingInput,
  refreshHostedRoutingInput,
  resolveHostedRoute,
  type HostedRoutingInput,
} from "../../src/blocks/routing/hosted.ts";
import { Project } from "../../cloud/src/project.ts";
import { inheritRowStore, writableStore } from "../../cloud/src/store.ts";
import { exportV3 } from "./v3-export-helper.ts";
import {
  plaintextRowsRemain,
  resealPlaintextRows,
} from "../../cloud/src/v3-reseal.ts";
import {
  bindStorageRowCipher,
  sealBody,
  type RowCipher,
} from "../../cloud/src/v3-rows.ts";
import { hasPriorV3RestoreState } from "../../cloud/src/v3-store.ts";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { browserStorage } from "./browser-storage.fixture.ts";
import { guardFixture, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const NOW = Date.parse("2030-01-01T00:00:00Z");
const UPDATED_AT = "2030-01-01T00:00:00Z";
const EXPIRES_AT = "2030-01-01T06:00:00Z";
const ADMIN = { tenant: "acme", project: "sample", isAdmin: true } as const;
const SAM = { tenant: "acme", project: "sample", user: "sam" } as const;

function makeInput(
  overrides: Partial<HostedRoutingInput> & {
    readonly user?: string;
    readonly model?: string;
  } = {},
): HostedRoutingInput {
  const { user = "sam", model = "alpha", ...rest } = overrides;
  const project = rest.project ?? "sample";
  return {
    schemaVersion: HOSTED_ROUTING_INPUT_VERSION,
    revision: 1,
    tenant: "acme",
    project,
    scope: {
      user,
      zoneOrOrg: "personal",
      project,
      placements: {
        base: { provider: "claude", model, zoneOrOrg: "personal" },
      },
      restrictions: { user: {}, zoneOrOrg: {}, project: {} },
    },
    policy: {
      schemaVersion: "forge.routing-policy/2",
      providers: {},
      targets: {
        base: { provider: "claude", model, options: { effort: "high" } },
      },
      roles: { build: { target: "base" } },
    },
    expiresAt: EXPIRES_AT,
    updatedAt: UPDATED_AT,
    ...rest,
  };
}

const makeCipher = (key: Uint8Array = randomBytes(32)): RowCipher => ({
  project: "sample",
  scope: "do-sample",
  version: 1,
  key,
  kekId: "kek-test",
  cacheDeadline: undefined,
});

function setup(cipher: RowCipher | null = makeCipher()) {
  const sqlite = new Database(":memory:");
  const { storage } = browserStorage(sqlite);
  const db = writableStore(storage);
  bindStorageRowCipher(storage, cipher);
  return { sqlite, storage, db };
}

const tableExists = (db: SqlDatabase): boolean =>
  db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", [
    HOSTED_ROUTING_TABLE,
  ]) !== undefined;

test("hosted routing input survives a restart of the project object", () => {
  const { sqlite, storage, db } = setup();
  try {
    const first = createSqliteHostedRoutingStore(db, "epoch-1");
    expect(
      refreshHostedRoutingInput(first, ADMIN, makeInput({ revision: 3 }), NOW),
    ).toEqual({ ok: true, revision: 3, expiresAt: EXPIRES_AT });

    const reopened = writableStore(storage);
    const restarted = createSqliteHostedRoutingStore(reopened, "epoch-1");
    const resolved = resolveHostedRoute(restarted, SAM, "build", NOW);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.revision).toBe(3);
      expect(resolved.primary.model).toBe("alpha");
    }
    const row = reopened.get(
      `SELECT typeof(body) AS kind FROM ${HOSTED_ROUTING_TABLE}`,
    );
    expect(row?.kind).toBe("blob");
  } finally {
    sqlite.close();
  }
});

test("two members of one project read only their own input while another project or tenant reads nothing", () => {
  const { sqlite, db } = setup();
  try {
    const store = createSqliteHostedRoutingStore(db, "epoch-1");
    expect(
      refreshHostedRoutingInput(
        store,
        ADMIN,
        makeInput({ user: "sam", model: "alpha" }),
        NOW,
      ).ok,
    ).toBe(true);
    expect(
      refreshHostedRoutingInput(
        store,
        ADMIN,
        makeInput({ user: "kai", model: "beta" }),
        NOW,
      ).ok,
    ).toBe(true);

    const sam = resolveHostedRoute(store, SAM, "build", NOW);
    const kai = resolveHostedRoute(
      store,
      { tenant: "acme", project: "sample", user: "kai" },
      "build",
      NOW,
    );
    expect(sam.ok && sam.primary.model).toBe("alpha");
    expect(kai.ok && kai.primary.model).toBe("beta");
    expect(
      resolveHostedRoute(
        store,
        { tenant: "acme", project: "other", user: "sam" },
        "build",
        NOW,
      ),
    ).toMatchObject({ ok: false, code: "MISSING_POLICY" });
    expect(
      resolveHostedRoute(
        store,
        { tenant: "other", project: "sample", user: "sam" },
        "build",
        NOW,
      ),
    ).toMatchObject({ ok: false, code: "MISSING_POLICY" });
  } finally {
    sqlite.close();
  }
});

test("revisions strictly increase in one synchronous transaction and exactly one equal concurrent refresh succeeds", () => {
  const { sqlite, db } = setup();
  try {
    let transactions = 0;
    const counted: SqlDatabase = {
      exec: (...args) => db.exec(...args),
      run: (...args) => db.run(...args),
      get: (...args) => db.get(...args),
      all: (...args) => db.all(...args),
      transaction: (body) => {
        transactions += 1;
        return db.transaction(body);
      },
    };
    inheritRowStore(counted, db);
    const store = createSqliteHostedRoutingStore(counted, "epoch-1");
    const first = refreshHostedRoutingInput(
      store,
      ADMIN,
      makeInput({ revision: 2 }),
      NOW,
    );
    const second = refreshHostedRoutingInput(
      store,
      ADMIN,
      makeInput({ revision: 2, model: "beta" }),
      NOW,
    );
    const older = refreshHostedRoutingInput(
      store,
      ADMIN,
      makeInput({ revision: 1, model: "gamma" }),
      NOW,
    );
    expect(transactions).toBe(3);
    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    expect(second).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(older).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    const resolved = resolveHostedRoute(store, SAM, "build", NOW);
    expect(resolved.ok && resolved.primary.model).toBe("alpha");
  } finally {
    sqlite.close();
  }
});

test("expired input is refused on refresh and on read while still blocking an older revision", () => {
  const { sqlite, db } = setup();
  try {
    const store = createSqliteHostedRoutingStore(db, "epoch-1");
    expect(
      refreshHostedRoutingInput(
        store,
        ADMIN,
        makeInput({ revision: 5, expiresAt: "2030-01-01T00:01:00Z" }),
        NOW,
      ).ok,
    ).toBe(true);

    const later = Date.parse("2030-01-01T00:02:00Z");
    expect(
      refreshHostedRoutingInput(
        store,
        ADMIN,
        makeInput({ revision: 6, expiresAt: "2030-01-01T00:01:00Z" }),
        later,
      ),
    ).toMatchObject({ ok: false, code: "EXPIRED_INPUT" });
    expect(resolveHostedRoute(store, SAM, "build", later)).toMatchObject({
      ok: false,
      code: "EXPIRED_INPUT",
    });
    expect(
      refreshHostedRoutingInput(
        store,
        ADMIN,
        makeInput({ revision: 4 }),
        later,
      ),
    ).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(
      refreshHostedRoutingInput(
        store,
        ADMIN,
        makeInput({ revision: 6 }),
        later,
      ),
    ).toEqual({ ok: true, revision: 6, expiresAt: EXPIRES_AT });
  } finally {
    sqlite.close();
  }
});

test("refused refresh leaves the previous input unchanged and read without table creates nothing", () => {
  const { sqlite, db } = setup();
  try {
    const store = createSqliteHostedRoutingStore(db, "epoch-1");
    expect(resolveHostedRoute(store, SAM, "build", NOW)).toMatchObject({
      ok: false,
      code: "MISSING_POLICY",
    });
    expect(tableExists(db)).toBe(false);
    expect(
      refreshHostedRoutingInput(
        store,
        { ...ADMIN, isAdmin: false },
        makeInput(),
        NOW,
      ),
    ).toMatchObject({ ok: false, code: "ADMIN_REQUIRED" });
    expect(tableExists(db)).toBe(false);
    expect(
      refreshHostedRoutingInput(store, ADMIN, makeInput({ revision: 2 }), NOW)
        .ok,
    ).toBe(true);
    expect(
      refreshHostedRoutingInput(
        store,
        ADMIN,
        makeInput({ revision: 3, model: "beta", project: "wrong" }),
        NOW,
      ),
    ).toMatchObject({ ok: false, code: "SCOPE_MISMATCH" });
    const loaded = loadHostedRoutingInput(store, SAM, NOW);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.input.revision).toBe(2);
      expect(loaded.input.scope.placements.base?.model).toBe("alpha");
    }
  } finally {
    sqlite.close();
  }
});

test("corrupted ciphertext, envelope revision mismatch, and missing key refuse instead of returning missing policy", () => {
  const { sqlite, storage, db } = setup();
  try {
    const store = createSqliteHostedRoutingStore(db, "epoch-1");
    const id = hostedRoutingRowId("acme", "sample", "epoch-1", "sam");
    refreshHostedRoutingInput(store, ADMIN, makeInput({ revision: 2 }), NOW);

    const row = db.get(`SELECT body FROM ${HOSTED_ROUTING_TABLE} WHERE id=?`, [
      id,
    ]);
    const corrupted = new Uint8Array(row!.body as Uint8Array);
    corrupted[corrupted.length - 1] =
      (corrupted[corrupted.length - 1] ?? 0) ^ 1;
    db.run(`UPDATE ${HOSTED_ROUTING_TABLE} SET body=? WHERE id=?`, [
      corrupted,
      id,
    ]);
    expect(() => resolveHostedRoute(store, SAM, "build", NOW)).toThrow();

    const mismatched = sealBody(
      db,
      HOSTED_ROUTING_KIND,
      id,
      canonicalJson(makeInput({ revision: 9 })),
    );
    db.run(`UPDATE ${HOSTED_ROUTING_TABLE} SET body=? WHERE id=?`, [
      mismatched,
      id,
    ]);
    expect(() => resolveHostedRoute(store, SAM, "build", NOW)).toThrow();

    const valid = sealBody(
      db,
      HOSTED_ROUTING_KIND,
      id,
      canonicalJson(makeInput({ revision: 2 })),
    );
    db.run(`UPDATE ${HOSTED_ROUTING_TABLE} SET body=? WHERE id=?`, [valid, id]);
    bindStorageRowCipher(storage, null);
    expect(() => resolveHostedRoute(store, SAM, "build", NOW)).toThrow();
  } finally {
    sqlite.close();
  }
});

test("canonical stored body over 64 KiB is refused on refresh and on read", () => {
  const { sqlite, db } = setup();
  try {
    const store = createSqliteHostedRoutingStore(db, "epoch-1");
    const big = makeInput({
      scope: {
        user: "sam",
        zoneOrOrg: "personal",
        project: "sample",
        placements: {
          base: { provider: "claude", model: "alpha", zoneOrOrg: "personal" },
        },
        restrictions: {
          user: { deniedTargets: ["x".repeat(HOSTED_ROUTING_BODY_BYTES)] },
          zoneOrOrg: {},
          project: {},
        },
      },
    });
    expect(refreshHostedRoutingInput(store, ADMIN, big, NOW)).toMatchObject({
      ok: false,
      code: "INVALID_INPUT",
    });
    expect(tableExists(db)).toBe(false);

    const id = hostedRoutingRowId("acme", "sample", "epoch-1", "sam");
    db.exec(
      `CREATE TABLE ${HOSTED_ROUTING_TABLE} (id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision>0), body BLOB NOT NULL) WITHOUT ROWID`,
    );
    db.run(`INSERT INTO ${HOSTED_ROUTING_TABLE} VALUES (?, 1, ?)`, [
      id,
      sealBody(db, HOSTED_ROUTING_KIND, id, canonicalJson(big)),
    ]);
    expect(() => resolveHostedRoute(store, SAM, "build", NOW)).toThrow();
  } finally {
    sqlite.close();
  }
});

test("pre-restore input is unreadable after restore epoch change, restore target check detects table, and reseal seals plaintext rows", () => {
  const { sqlite, storage, db } = setup(null);
  try {
    expect(hasPriorV3RestoreState(db)).toBe(false);
    const before = createSqliteHostedRoutingStore(db, "epoch-1");
    expect(refreshHostedRoutingInput(before, ADMIN, makeInput(), NOW).ok).toBe(
      true,
    );
    expect(hasPriorV3RestoreState(db)).toBe(true);
    expect(plaintextRowsRemain(db)).toBe(true);

    bindStorageRowCipher(storage, makeCipher());
    expect(resealPlaintextRows(db)).toBe(false);
    expect(plaintextRowsRemain(db)).toBe(false);
    expect(
      db.get(`SELECT typeof(body) AS kind FROM ${HOSTED_ROUTING_TABLE}`)?.kind,
    ).toBe("blob");

    const after = createSqliteHostedRoutingStore(db, "epoch-2");
    expect(resolveHostedRoute(after, SAM, "build", NOW)).toMatchObject({
      ok: false,
      code: "MISSING_POLICY",
    });
  } finally {
    sqlite.close();
  }
});

test("one resolution performs exactly one indexed row read and no writes", () => {
  const { sqlite, db } = setup();
  try {
    const writer = createSqliteHostedRoutingStore(db, "epoch-1");
    expect(refreshHostedRoutingInput(writer, ADMIN, makeInput(), NOW).ok).toBe(
      true,
    );
    const counts = { get: 0, all: 0, run: 0, exec: 0 };
    const metered: SqlDatabase = {
      get: (...args) => ((counts.get += 1), db.get(...args)),
      all: (...args) => ((counts.all += 1), db.all(...args)),
      run: (...args) => ((counts.run += 1), db.run(...args)),
      exec: (...args) => ((counts.exec += 1), db.exec(...args)),
      transaction: (body) => db.transaction(body),
    };
    inheritRowStore(metered, db);
    const reader = createSqliteHostedRoutingStore(metered, "epoch-1");
    expect(resolveHostedRoute(reader, SAM, "build", NOW).ok).toBe(true);
    expect(counts).toEqual({ get: 1, all: 0, run: 0, exec: 0 });
  } finally {
    sqlite.close();
  }
});

test("undefined properties at top level and nested inside scope round-trip durably without turning into null", () => {
  const { sqlite, db } = setup();
  try {
    const store = createSqliteHostedRoutingStore(db, "epoch-1");
    const input = makeInput({
      scope: {
        user: "sam",
        zoneOrOrg: "personal",
        project: "sample",
        placements: {
          base: { provider: "claude", model: "alpha", zoneOrOrg: "personal" },
        },
        restrictions: {
          user: {
            deniedProviders: undefined,
            deniedTargets: undefined,
          } as unknown as Record<string, string[]>,
          zoneOrOrg: {},
          project: {},
        },
      },
    });
    (input as Record<string, unknown>).quota = undefined;
    expect(canonicalHostedRoutingJson(input)).not.toContain("null");
    expect(refreshHostedRoutingInput(store, ADMIN, input, NOW)).toEqual({
      ok: true,
      revision: 1,
      expiresAt: EXPIRES_AT,
    });
    const loaded = loadHostedRoutingInput(store, SAM, NOW);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.input.quota).toBeUndefined();
    expect(resolveHostedRoute(store, SAM, "build", NOW).ok).toBe(true);
  } finally {
    sqlite.close();
  }
});

test("exportV3 omits cloud_hosted_routing and its stored input", async () => {
  const time = Date.parse("2026-12-15T02:00:00.000Z");
  setSystemTime(time);
  try {
    const f = guardFixture({
      FORGE_CLOUD_PROJECT: "a",
      FORGE_CLOUD_ID_PREFIX: "forge",
    });
    expect((await f.send(probe, {})).status).toBe(200);
    expect(
      (
        await f.send(
          `${probe}/command`,
          {
            op: "issue.create",
            requestId: "create",
            input: { title: "Before", body: "Details" },
            context: { actor: { kind: "agent", id: "fixture" } },
          },
          {
            "X-Forge-Owner": "laptop",
            "X-Forge-Owner-Expires": String(time + 7_200_000),
          },
        )
      ).status,
    ).toBe(200);
    for (let i = 0; i < 8; i++) {
      const reply = await f.send(`${probe}/checkpoint`, {});
      expect(reply.status).toBe(200);
      if (!(reply.body as { value: { more: boolean } }).value.more) break;
    }
    const db = writableStore(f.storage);
    const store = createSqliteHostedRoutingStore(db, "epoch-1");
    expect(
      refreshHostedRoutingInput(
        store,
        ADMIN,
        makeInput({ model: "sentinel-routing-model" }),
        NOW,
      ).ok,
    ).toBe(true);
    const exported = exportV3(
      db,
      f.seal(),
      String(f.context.id),
      Project.admitLeaseRequest,
    );
    const dump = canonicalJson({
      manifest: exported.manifest,
      pages: exported.pages,
    });
    expect(dump).not.toContain(HOSTED_ROUTING_TABLE);
    expect(dump).not.toContain("hosted-routing");
    expect(dump).not.toContain("sentinel-routing-model");
  } finally {
    setSystemTime();
  }
});

test("quota pool named __proto__ survives durable round-trip as an own key", () => {
  const { sqlite, db } = setup();
  try {
    const store = createSqliteHostedRoutingStore(db, "epoch-1");
    const quota = JSON.parse(
      `{"schemaVersion":"forge.quota-snapshot/1","observedAt":"${UPDATED_AT}","pools":{"__proto__":{"usedPct":100}}}`,
    ) as HostedRoutingInput["quota"];
    expect(
      refreshHostedRoutingInput(store, ADMIN, makeInput({ quota: quota! }), NOW)
        .ok,
    ).toBe(true);
    const loaded = loadHostedRoutingInput(store, SAM, NOW);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      const pools = loaded.input.quota!.pools;
      expect(Object.hasOwn(pools, "__proto__")).toBe(true);
      expect(pools["__proto__"]).toEqual({ usedPct: 100 });
    }
  } finally {
    sqlite.close();
  }
});

test("disabling resolution preserves the stored record", () => {
  const { sqlite, db, storage } = setup();
  try {
    const input = makeInput();
    const store = hosted.routingRecords(db, "epoch-1");
    expect(hosted.routing?.refresh(store, ADMIN, input, NOW).ok).toBe(true);
    const disabled = registerHosted({ routing: false, feedback: true });
    expect(disabled.routing).toBeUndefined();
    const records = disabled.routingRecords(writableStore(storage), "epoch-1");
    expect(JSON.stringify(records.get("acme\0sample\0sam"))).toBe(
      canonicalHostedRoutingJson(input),
    );
    for (const role of ["build", "unknown"])
      expect(
        JSON.stringify(hosted.routing?.resolve(store, SAM, role, NOW)),
      ).toBe(JSON.stringify(resolveHostedRoute(store, SAM, role, NOW)));
  } finally {
    sqlite.close();
  }
}, 30000);

test("hosted routes preserve primary and fallback account IDs", () => {
  const { sqlite, db } = setup();
  try {
    const store = createSqliteHostedRoutingStore(db, "epoch-1");
    const { scope } = makeInput();
    const entry = { provider: "claude", model: "alpha" };
    const input = makeInput({
      scope: {
        ...scope,
        placements: { ...scope.placements, second: scope.placements.base! },
      },
      policy: {
        schemaVersion: "forge.routing-policy/2",
        providers: {},
        roles: { build: { target: "base" } },
        targets: {
          base: { ...entry, account: "One.1", fallbacks: ["second"] },
          second: { ...entry, account: "two_2" },
        },
      },
    });
    expect(refreshHostedRoutingInput(store, ADMIN, input, NOW).ok).toBe(true);
    expect(resolveHostedRoute(store, SAM, "build", NOW)).toMatchObject({
      primary: { account: "One.1" },
      fallbacks: [{ account: "two_2" }],
    });
  } finally {
    sqlite.close();
  }
});
