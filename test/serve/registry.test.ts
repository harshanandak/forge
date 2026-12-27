import { expect, test } from "bun:test";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { Registry, sha256Hex } from "../../src/serve/registry.ts";
import {
  localDeviceTokenIssuer,
  MAX_DEVICE_TTL_MS,
} from "../../src/serve/tokens.ts";
import { makeDatabase, type TestDatabase } from "./support.ts";

const codeOf = (body: () => unknown): string => {
  try {
    body();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error.code;
    throw error;
  }
  throw new Error("expected a refusal");
};

const codeOfAsync = async (body: () => Promise<unknown>): Promise<string> => {
  try {
    await body();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error.code;
    throw error;
  }
  throw new Error("expected a refusal");
};

test("init stores only the admin hash and later inits conflict", () => {
  const db = makeDatabase();
  const registry = new Registry(db);
  const token = registry.init();
  const row = db.get("SELECT value FROM serve_meta WHERE key='admin_hash'");
  expect(String(row?.value)).toBe(sha256Hex(token));
  expect(String(row?.value)).not.toBe(token);
  expect(registry.isAdmin(token)).toBeTrue();
  expect(registry.isAdmin(`${token}x`)).toBeFalse();
  expect(registry.isAdmin(undefined)).toBeFalse();
  expect(codeOf(() => registry.init())).toBe("INPUT_CONFLICT");
}, 30_000);

test("the per-project seal is stable across registry reopen and differs per project", () => {
  const db = makeDatabase();
  const registry = new Registry(db);
  registry.register("alpha", "/data/alpha.sqlite", 100);
  registry.register("beta", "/data/beta.sqlite", 100);
  const seal = registry.sealFor("alpha");
  expect(new Registry(db).sealFor("alpha")).toBe(seal);
  expect(registry.sealFor("beta")).not.toBe(seal);
  expect(seal.length).toBeGreaterThanOrEqual(32);
}, 30_000);

test("register refuses traversal names, separators, uppercase and duplicates", () => {
  const registry = new Registry(makeDatabase());
  for (const bad of ["..", "a..b", "a/b", "", "-x", "Proj", "PROJ", "aB"])
    expect(codeOf(() => registry.register(bad, "/data/x.sqlite", 1))).toBe(
      "INPUT_INVALID",
    );
  registry.register("proj", "/data/proj.sqlite", 1);
  expect(codeOf(() => registry.register("proj", "/data/proj.sqlite", 2))).toBe(
    "INPUT_CONFLICT",
  );
  expect(registry.project("proj")?.path).toBe("/data/proj.sqlite");
  expect(registry.project("missing")).toBeUndefined();
}, 30_000);

test("device tokens are stored as hashes only and revoke takes effect at once", async () => {
  const db = makeDatabase();
  const issued = await localDeviceTokenIssuer.issue(
    db,
    "seal",
    { device: "laptop", session: "s1", ttlMs: 60_000 },
    1_000,
  );
  expect(issued.token).toMatch(/^fct_[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/);
  const secret = issued.token.split(".")[1]!;
  const lines = db
    .all(
      "SELECT id, hash, device, session, expires_at FROM domain_serve_tokens",
    )
    .map((row) => Object.values(row).join(":"));
  expect(lines.join("\n")).not.toContain(secret);
  expect(lines.join("\n")).not.toContain(issued.token);
  expect(lines.join("\n")).toContain(sha256Hex(secret));
  const identity = await localDeviceTokenIssuer.authorize(
    db,
    "seal",
    issued.token,
    2_000,
  );
  expect(identity.device).toBe("laptop");
  localDeviceTokenIssuer.revoke(db, "seal", issued.id, 3_000);
  expect(
    await codeOfAsync(() =>
      localDeviceTokenIssuer.authorize(db, "seal", issued.token, 4_000),
    ),
  ).toBe("AUTH_REVOKED");
}, 30_000);

test("a wrong secret for a real token id refuses as AUTH_INVALID", async () => {
  const db = makeDatabase();
  const issued = await localDeviceTokenIssuer.issue(
    db,
    "seal",
    { device: "laptop", session: "s1", ttlMs: 60_000 },
    1_000,
  );
  const secret = issued.token.split(".")[1]!;
  const wrongSecret = `${secret.startsWith("A") ? "B" : "A"}${secret.slice(1)}`;
  expect(wrongSecret).not.toBe(secret);
  expect(
    await codeOfAsync(() =>
      localDeviceTokenIssuer.authorize(
        db,
        "seal",
        `fct_${issued.id}.${wrongSecret}`,
        2_000,
      ),
    ),
  ).toBe("AUTH_INVALID");
  expect(
    (await localDeviceTokenIssuer.authorize(db, "seal", issued.token, 2_000))
      .device,
  ).toBe("laptop");
}, 30_000);

test("device expiry and over-long ttl refuse with their own codes", async () => {
  const db = makeDatabase();
  const issued = await localDeviceTokenIssuer.issue(
    db,
    "seal",
    { device: "laptop", session: "s1", ttlMs: 1_000 },
    0,
  );
  expect(
    await codeOfAsync(() =>
      localDeviceTokenIssuer.authorize(db, "seal", issued.token, 2_000),
    ),
  ).toBe("AUTH_EXPIRED");
  let caught = "";
  try {
    await localDeviceTokenIssuer.issue(
      db,
      "seal",
      { device: "laptop", session: "s1", ttlMs: MAX_DEVICE_TTL_MS + 1 },
      0,
    );
  } catch (error) {
    caught = error instanceof ForgeFailure ? error.error.code : "other";
  }
  expect(caught).toBe("INPUT_INVALID");
}, 30_000);

test("init maps a concurrent unique constraint violation to INPUT_CONFLICT", () => {
  const db = makeDatabase();
  new Registry(db).init();
  let hideAdminRow = true;
  const hiding: TestDatabase = {
    execLog: db.execLog,
    exec: (sql) => db.exec(sql),
    run: (sql, params) => db.run(sql, params),
    get: (sql, params) => {
      if (hideAdminRow && sql.includes("serve_meta")) return undefined;
      return db.get(sql, params);
    },
    all: (sql, params) => db.all(sql, params),
    transaction: (body) => db.transaction(body),
    close: () => db.close(),
  };
  const racing = new Registry(hiding);
  expect(codeOf(() => racing.init())).toBe("INPUT_CONFLICT");
  hideAdminRow = false;
}, 30_000);

test("register maps a concurrent unique constraint violation to INPUT_CONFLICT", () => {
  const db = makeDatabase();
  const registry = new Registry(db);
  registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  let hideProjectRow = true;
  const hiding: TestDatabase = {
    execLog: db.execLog,
    exec: (sql) => db.exec(sql),
    run: (sql, params) => db.run(sql, params),
    get: (sql, params) => {
      if (hideProjectRow && sql.includes("FROM serve_projects"))
        return undefined;
      return db.get(sql, params);
    },
    all: (sql, params) => db.all(sql, params),
    transaction: (body) => db.transaction(body),
    close: () => db.close(),
  };
  const racing = new Registry(hiding);
  expect(codeOf(() => racing.register("proj", "/data/proj.sqlite", 2))).toBe(
    "INPUT_CONFLICT",
  );
  hideProjectRow = false;
}, 30_000);

const pathRefusal = {
  code: "INPUT_CONFLICT",
  message: "Path is already registered",
};

const refusalOf = (body: () => unknown): unknown => {
  try {
    body();
  } catch (error) {
    if (error instanceof ForgeFailure)
      return { code: error.error.code, message: error.error.message };
    throw error;
  }
  throw new Error("expected a refusal");
};

const storedIds = (db: TestDatabase, table: string): unknown[] =>
  db
    .all(`SELECT project_id FROM ${table} ORDER BY project_id`)
    .map((row) => row.project_id);

test.each(["/data/a.sqlite", "/data/x/../a.sqlite"])(
  "register refuses a second project on the held path spelled %s and stores nothing",
  (path) => {
    const db = makeDatabase();
    const registry = new Registry(db);
    registry.register("alpha", "/data/a.sqlite", 1);
    expect(refusalOf(() => registry.register("beta", path, 2))).toEqual(
      pathRefusal,
    );
    expect(storedIds(db, "serve_projects")).toEqual(["alpha"]);
    expect(storedIds(db, "serve_seals")).toEqual(["alpha"]);
  },
  30_000,
);

test("register refuses a path another project took just before the transaction", () => {
  const db = makeDatabase();
  const registry = new Registry(db);
  const racing = new Registry({
    ...db,
    transaction: (body) => {
      registry.register("alpha", "/data/a.sqlite", 1);
      return db.transaction(body);
    },
  });
  expect(refusalOf(() => racing.register("beta", "/data/a.sqlite", 2))).toEqual(
    pathRefusal,
  );
  expect(storedIds(db, "serve_projects")).toEqual(["alpha"]);
}, 30_000);

test("register keeps the project message when the same project returns on its own path", () => {
  const registry = new Registry(makeDatabase());
  registry.register("alpha", "/data/a.sqlite", 1);
  expect(
    refusalOf(() => registry.register("alpha", "/data/a.sqlite", 2)),
  ).toEqual({
    code: "INPUT_CONFLICT",
    message: "Project is already registered",
  });
}, 30_000);

test("register accepts different paths and folds letter case only on Windows", () => {
  const db = makeDatabase();
  const registry = new Registry(db);
  registry.register("alpha", "/data/a.sqlite", 1);
  registry.register("beta", "/data/b.sqlite", 1);
  expect(storedIds(db, "serve_projects")).toEqual(["alpha", "beta"]);
  const recased = () => registry.register("gamma", "/data/A.sqlite", 1);
  if (process.platform === "win32")
    expect(refusalOf(recased)).toEqual(pathRefusal);
  else expect(recased().path).toBe("/data/A.sqlite");
}, 30_000);

test("registry construction accepts minimum reader version 1", () => {
  const db = makeDatabase();
  try {
    new Registry(db).init();
    db.exec("INSERT INTO serve_meta VALUES ('min_reader_version', '1')");
    expect(new Registry(db).initialized).toBeTrue();
  } finally {
    db.close();
  }
}, 30_000);

test("invalid reader values including BLOB and embedded NUL refuse without upgrade advice", () => {
  const db = makeDatabase();
  try {
    new Registry(db).init();
    const invalid = ["", "abc", "0", "-1", "1.5", "1e0", " 1", "1\0x"];
    for (const value of [...invalid, Buffer.from("1")]) {
      db.run(
        "INSERT OR REPLACE INTO serve_meta (key, value) VALUES ('min_reader_version', ?)",
        [value],
      );
      db.execLog.length = 0;
      expect(() => new Registry(db)).toThrow(/data folder is not valid\.$/);
      expect(db.execLog).toEqual([]);
    }
  } finally {
    db.close();
  }
}, 30_000);

test("even very large positive versions require a newer Forge before schema writes", () => {
  const db = makeDatabase();
  try {
    new Registry(db).init();
    db.run("INSERT INTO serve_meta VALUES ('min_reader_version', ?)", [
      "9".repeat(400),
    ]);
    db.execLog.length = 0;
    expect(() => new Registry(db)).toThrow("newer Forge");
    expect(db.execLog).toEqual([]);
  } finally {
    db.close();
  }
}, 30_000);

test("policy and reader floor commit together or neither changes", () => {
  const db = makeDatabase();
  try {
    const registry = new Registry(db);
    registry.init();
    db.exec(
      "CREATE TRIGGER reject_policy BEFORE INSERT ON serve_meta WHEN NEW.key='device_policy' BEGIN SELECT RAISE(ABORT,'policy failed'); END",
    );
    expect(() => registry.setDevicePolicy("on")).toThrow("policy failed");
    expect(registry.approvalRequired).toBeFalse();
    expect(
      db.get("SELECT value FROM serve_meta WHERE key='min_reader_version'"),
    ).toBeUndefined();
  } finally {
    db.close();
  }
}, 5000);
