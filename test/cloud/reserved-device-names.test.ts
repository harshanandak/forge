import { timingSafeEqual } from "node:crypto";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  approverOf,
  authorizeToken,
  issueToken,
  mint,
  sha256,
  TOKEN_APPROVER_MIGRATION,
  TOKEN_MIGRATION,
  tokenParts,
  TOKENS,
} from "../../cloud/src/tokens.ts";
import { archivedCheck } from "../../cloud/src/v3-checkpoint.ts";
import {
  sealOf,
  signToken,
  type TokenFields,
} from "../../cloud/src/v3-seal.ts";
import {
  provisionV3,
  unavailable,
  V3_TOKENS,
} from "../../cloud/src/v3-store.ts";
import { authorizeV3Token, issueV3Token } from "../../cloud/src/v3-tokens.ts";
import { Project } from "../../cloud/src/project.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { SqlDatabase, SqlRow } from "../../src/ports/store.ts";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 15_000;
const HOUR = 3_600_000;
const NOW = 1_700_000_000_000;
const OWNER_LABEL = `oauth-owner:${"a".repeat(64)}`;
const V3_TOKEN_TABLE = `CREATE TABLE IF NOT EXISTS ${V3_TOKENS} (id TEXT PRIMARY KEY, hash TEXT NOT NULL, device TEXT NOT NULL, session TEXT NOT NULL, agent TEXT, harness TEXT, expires_at INTEGER NOT NULL, revoked_at INTEGER, mac TEXT NOT NULL, approver TEXT) WITHOUT ROWID`;

function memoryDb(): { readonly db: SqlDatabase; readonly close: () => void } {
  const raw = new Database(":memory:");
  const db: SqlDatabase = {
    exec: (sql: string) => {
      raw.exec(sql);
    },
    get(sql: string, params: readonly unknown[] = []) {
      const row = raw
        .query(sql)
        .get(...(params as Parameters<ReturnType<typeof raw.query>["get"]>));
      return row === null ? undefined : (row as SqlRow);
    },
    all(sql: string, params: readonly unknown[] = []) {
      return raw
        .query(sql)
        .all(
          ...(params as Parameters<ReturnType<typeof raw.query>["all"]>),
        ) as SqlRow[];
    },
    run(sql: string, params: readonly unknown[] = []) {
      const result = raw
        .query(sql)
        .run(...(params as Parameters<ReturnType<typeof raw.query>["run"]>));
      return {
        changes: result.changes,
        lastInsertRowid: result.lastInsertRowid,
      };
    },
    transaction<T>(fn: () => T): T {
      return raw.transaction(fn)();
    },
  };
  return { db, close: () => raw.close() };
}

function initV2(db: SqlDatabase): void {
  for (const sql of TOKEN_MIGRATION.statements) db.exec(sql);
  for (const sql of TOKEN_APPROVER_MIGRATION.statements) db.exec(sql);
}

function initV3(db: SqlDatabase) {
  const seal = sealOf(
    { V3_SEAL_KEY: newKey() },
    { toString: () => "project-reserved-test" },
  );
  provisionV3(
    db,
    seal,
    false,
    archivedCheck(db, {
      admit: () => {
        throw new Error("unused");
      },
      failure: unavailable,
    }),
  );
  return seal;
}

async function expectFailure(
  run: () => unknown,
  code: string,
  forbidden: readonly string[] = [],
): Promise<ForgeFailure> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ForgeFailure);
  const failure = caught as ForgeFailure;
  expect(failure.error.code).toBe(code);
  for (const text of forbidden) {
    expect(failure.error.message).not.toContain(text);
  }
  return failure;
}

test(
  "v2 issueToken refuses reserved oauth-owner labels without creating rows",
  async () => {
    const { db, close } = memoryDb();
    try {
      initV2(db);
      for (const device of [OWNER_LABEL, "oauth-owner:", "oauth-owner:x"]) {
        const failure = await expectFailure(
          () =>
            issueToken(
              db,
              {
                device,
                session: "s1",
                agent: null,
                harness: null,
                ttlMs: HOUR,
              },
              NOW,
            ),
          "INPUT_INVALID",
          ["fct_", device],
        );
        expect(failure.error.message).toMatch(/reserved/i);
      }
      expect(db.all(`SELECT id FROM ${TOKENS}`)).toEqual([]);
    } finally {
      close();
    }
  },
  { timeout },
);

test(
  "v2 authorizeToken refuses an already stored colliding token row without revealing secret",
  async () => {
    const { db, close } = memoryDb();
    try {
      initV2(db);
      const { id, secret } = mint();
      const hash = await sha256(secret);
      db.run(
        `INSERT INTO ${TOKENS} (id, hash, device, session, agent, harness, expires_at, approver) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, hash, OWNER_LABEL, "s1", null, null, NOW + HOUR, null],
      );
      const parts = await tokenParts(`fct_${id}.${secret}`);
      await expectFailure(
        () => authorizeToken(db, parts, NOW),
        "AUTH_INVALID",
        [secret, `fct_${id}`, OWNER_LABEL],
      );
    } finally {
      close();
    }
  },
  { timeout },
);

test(
  "v2 issueToken and authorizeToken allow normal labels",
  async () => {
    const { db, close } = memoryDb();
    try {
      initV2(db);
      for (const device of ["laptop", "my-oauth-owner:abc"]) {
        const issued = await issueToken(
          db,
          { device, session: "s1", agent: null, harness: null, ttlMs: HOUR },
          NOW,
        );
        const parts = await tokenParts(String(issued.token));
        const authorized = authorizeToken(db, parts, NOW);
        expect(authorized.device).toBe(device);
      }
    } finally {
      close();
    }
  },
  { timeout },
);

test(
  "v3 issueV3Token refuses reserved oauth-owner labels without creating rows",
  async () => {
    const { db, close } = memoryDb();
    try {
      const seal = initV3(db);
      for (const device of [OWNER_LABEL, "oauth-owner:", "oauth-owner:x"]) {
        const failure = await expectFailure(
          () =>
            issueV3Token(
              db,
              seal,
              {
                device,
                session: "s1",
                agent: null,
                harness: null,
                ttlMs: HOUR,
              },
              NOW,
            ),
          "INPUT_INVALID",
          ["fct_", device],
        );
        expect(failure.error.message).toMatch(/reserved/i);
      }
      expect(
        db.get(
          `SELECT name FROM sqlite_master WHERE type='table' AND name='${V3_TOKENS}'`,
        ),
      ).toBeUndefined();
    } finally {
      close();
    }
  },
  { timeout },
);

test(
  "v3 authorizeV3Token refuses an already stored colliding token row without revealing secret",
  async () => {
    const { db, close } = memoryDb();
    try {
      const seal = initV3(db);
      db.exec(V3_TOKEN_TABLE);
      const { id, secret } = mint();
      const fields: TokenFields = {
        id,
        hash: await sha256(secret),
        device: OWNER_LABEL,
        session: "s1",
        agent: null,
        harness: null,
        expiresAt: NOW + HOUR,
        revokedAt: null,
        approver: null,
      };
      db.run(
        `INSERT INTO ${V3_TOKENS} (id, hash, device, session, agent, harness, expires_at, revoked_at, mac, approver) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
        [
          id,
          fields.hash,
          fields.device,
          fields.session,
          fields.agent,
          fields.harness,
          fields.expiresAt,
          signToken(seal, fields),
        ],
      );
      const parts = await tokenParts(`fct_${id}.${secret}`);
      await expectFailure(
        () => authorizeV3Token(db, seal, parts, NOW),
        "AUTH_INVALID",
        [secret, `fct_${id}`, OWNER_LABEL],
      );
    } finally {
      close();
    }
  },
  { timeout },
);

test(
  "v3 issueV3Token and authorizeV3Token allow normal labels",
  async () => {
    const { db, close } = memoryDb();
    try {
      const seal = initV3(db);
      for (const device of ["laptop", "my-oauth-owner:abc"]) {
        const issued = await issueV3Token(
          db,
          seal,
          { device, session: "s1", agent: null, harness: null, ttlMs: HOUR },
          NOW,
        );
        const parts = await tokenParts(String(issued.token));
        const authorized = authorizeV3Token(db, seal, parts, NOW);
        expect(authorized.device).toBe(device);
      }
    } finally {
      close();
    }
  },
  { timeout },
);

test(
  "v3 project HTTP devices route refuses reserved labels and hosted owner writes still work",
  async () => {
    const f = guardFixture({
      FORGE_CLOUD_PROJECT: "a",
      FORGE_CLOUD_ID_PREFIX: "forge",
      ADMIN_TOKEN: newKey(),
    });
    expect((await f.send(probe, {})).status).toBe(200);
    const refused = await f.send("devices", {
      device: OWNER_LABEL,
      session: "s1",
      ttlMs: HOUR,
    });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
    const project = new Project(f.context, f.env);
    const owner = `oauth-owner:${await approverOf({
      issuer: "https://clerk.example.com",
      subject: "user_owner",
    })}`;
    const response = await project.fetch(
      new Request("https://project.internal/p/a/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forge-Owner": owner,
          "X-Forge-Owner-Expires": String(Date.now() + 60_000),
        },
        body: JSON.stringify({
          op: "issue.create",
          requestId: "owner-write-1",
          input: { title: "Owner write" },
          context: {
            actor: { kind: "agent", id: owner },
            session: { id: owner },
          },
        }),
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok?: boolean };
    expect(body.ok).toBe(true);
  },
  { timeout },
);
