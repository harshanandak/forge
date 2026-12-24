import { createHash, timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { createV3Host, type V3Call } from "../../cloud/src/serve-bridge.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { approverOf } from "../../cloud/src/tokens.ts";
import { type Seal, sealOf } from "../../cloud/src/v3-seal.ts";
import { readV3Value } from "../../cloud/src/v3-store.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { makeDatabase } from "../serve/support.ts";
import {
  guardFixture,
  newKey,
  probe,
  recovered,
} from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-12-15T03:00:00.000Z");
const session = "lease-session";
const actor = { kind: "agent", id: "fixture" };
const owner = { issuer: "https://issuer.example", subject: "user_owner" };
const move = {
  id: "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d",
  origin: "https://target.example",
  project: "moved",
};

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

interface Answer {
  readonly value?: unknown;
  readonly code?: string;
}
interface Host {
  readonly db: SqlDatabase;
  readonly seal: Seal;
  send(route: string, body?: unknown, token?: string): Promise<Answer>;
  close(): void;
}

const answerOf = (body: unknown): Answer => {
  const reply = body as { value?: unknown; error?: { code: string } };
  return reply.error === undefined
    ? { value: reply.value }
    : { code: reply.error.code };
};

async function cloudHost(): Promise<Host> {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
  });
  expect((await f.send(probe, {})).status).toBe(200);
  return {
    db: writableStore(f.storage),
    seal: f.seal(),
    send: async (route, body, token) => {
      const headers: Record<string, string> =
        token === undefined ? {} : { authorization: `Bearer ${token}` };
      return answerOf((await f.send(route, body, headers)).body);
    },
    close: () => f.db.close(),
  };
}

function serveHost(): Promise<Host> {
  const db = makeDatabase();
  const key = newKey();
  const scope = createHash("sha256").update(key, "utf8").digest("hex");
  const host = createV3Host({
    prefix: "forge",
    env: { CLERK_ISSUER: owner.issuer, FORGE_OWNER_SUBJECT: owner.subject },
  });
  return Promise.resolve({
    db,
    seal: sealOf({ V3_SEAL_KEY: key }, { toString: () => scope }),
    send: async (route, body, token) => {
      const call: V3Call = {
        project: "proj",
        route,
        state: false,
        body: body === undefined ? "" : JSON.stringify(body),
        db,
        seal: key,
        auth: { kind: "admin" },
        now: Date.now(),
        method: body === undefined ? "GET" : "POST",
        search: "",
        presented: token,
      };
      try {
        return answerOf((await host.handler(call)).body);
      } catch (error) {
        if (!(error instanceof ForgeFailure)) throw error;
        return { code: error.error.code };
      }
    },
    close: () => {
      void host.close();
      db.close();
    },
  });
}

const write = (host: Host, token: string, requestId: string) =>
  host.send(
    "command",
    {
      op: "issue.create",
      requestId,
      input: { title: "Held write" },
      context: { actor },
    },
    token,
  );

const lease = (host: Host) =>
  readV3Value(host.db, recovered(host.db, host.seal), "lease", "issue:work-1");

const revokedAt = async (host: Host, id: string) => {
  const { value } = await host.send("devices");
  const { tokens } = value as {
    tokens: { id: string; revokedAt: number | null }[];
  };
  return tokens.find((token) => token.id === id)?.revokedAt;
};

const contents = (host: Host) =>
  host.db
    .all(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .map(({ name }) => String(name))
    .map((name) => ({ name, rows: host.db.all(`SELECT * FROM "${name}"`) }));

const holdRows = (host: Host) =>
  contents(host).filter(({ name }) => name.startsWith("cloud_v3_hold"));

async function holdWithLiveLease(
  host: Host,
  reserved: typeof move | undefined,
  damage: string | undefined,
) {
  const approver = await approverOf(owner);
  const issued = await host.send("devices", {
    device: "laptop",
    session,
    ttlMs: 3_600_000,
    approver,
  });
  const { id, token } = issued.value as { id: string; token: string };
  expect((await write(host, token, "create")).code).toBeUndefined();
  const claimed = await host.send(
    "command",
    {
      op: "issue.claim",
      requestId: "claim",
      input: { id: "forge-1", ttlSeconds: 600 },
      context: { actor, session: { id: session } },
    },
    token,
  );
  expect(claimed.code).toBeUndefined();
  const live = lease(host);
  expect(live?.holder.session).toMatchObject({ id: session, device: "laptop" });
  expect(live?.releasedAt).toBeUndefined();
  expect(Date.parse(live!.expiresAt)).toBeGreaterThan(Date.now());
  expect(await revokedAt(host, id)).toBeNull();
  const reservation = reserved && { move: reserved };
  const { value } = await host.send("hold", { action: "hold", ...reservation });
  expect(value).toEqual({ held: true, ...reservation });
  if (reserved !== undefined) {
    const rows = host.db.all("SELECT body FROM cloud_v3_hold_move");
    expect(rows).toEqual([{ body: JSON.stringify(move) }]);
  }
  if (damage !== undefined) host.db.run(damage);
  return { id, token, approver };
}

const tampered = "UPDATE cloud_v3_hold SET mac='tampered' WHERE id=1";
const deleted = "DELETE FROM cloud_v3_hold WHERE id=1";
const moveTampered = "UPDATE cloud_v3_hold_move SET mac='tampered'";
const moveDeleted = "DELETE FROM cloud_v3_hold_move";
const states = [
  ["an intact hold row", undefined, undefined, "INPUT_CONFLICT"],
  ["a tampered hold row", undefined, tampered, "UNAVAILABLE"],
  ["a deleted hold row", undefined, deleted, "UNAVAILABLE"],
  ["an intact reservation", move, undefined, "INPUT_CONFLICT"],
  ["a tampered reservation", move, moveTampered, "UNAVAILABLE"],
  ["a deleted reservation", move, moveDeleted, "UNAVAILABLE"],
] as const;

describe.each([
  ["Forge Cloud", cloudHost],
  ["forge serve", serveHost],
] as const)("%s", (_host, open) => {
  describe.each(states)("with %s", (_state, reserved, damage, code) => {
    test(
      "an ordinary write is refused and changes nothing",
      async () => {
        const host = await open();
        const { token } = await holdWithLiveLease(host, reserved, damage);
        const before = contents(host);
        expect((await write(host, token, "held")).code).toBe(code);
        expect(contents(host)).toEqual(before);
        host.close();
      },
      timeout,
    );

    test.each(["id", "approver"] as const)(
      "revoking by %s revokes the token and releases its lease",
      async (by) => {
        const host = await open();
        const held = await holdWithLiveLease(host, reserved, damage);
        const hold = holdRows(host);
        const reply = await host.send("revoke", { [by]: held[by] });
        expect(reply.code).toBeUndefined();
        expect(await revokedAt(host, held.id)).toBe(time);
        expect(lease(host)?.releasedAt).toBeDefined();
        expect(holdRows(host)).toEqual(hold);
        host.close();
      },
      timeout,
    );
  });
});
