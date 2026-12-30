import { timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { createCloudLogin } from "../../src/assembly/cloud-login.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { createV3Host, type V3Call } from "../../cloud/src/serve-bridge.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { isV3Held, readV3Hold, setV3Hold } from "../../cloud/src/v3-hold.ts";
import { sealOf } from "../../cloud/src/v3-seal.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { makeDatabase } from "../serve/support.ts";
import { guardFixture, newKey, noWrites, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-12-15T03:00:00.000Z");
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const actor = { kind: "agent", id: "fixture" };
const owner = {
  "X-Forge-Owner": "laptop",
  "X-Forge-Owner-Expires": String(time + 7_200_000),
};
const subject = "issue:hold-1";
const holder = {
  actor,
  session: { id: "lease-session" },
};

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Reply = Awaited<ReturnType<Fixture["send"]>>;

const value = <T>(reply: Reply): T => (reply.body as { value: T }).value;
const errorOf = (reply: Reply) =>
  (reply.body as { error: { code: string; message: string } }).error;

async function provision(f: Fixture) {
  expect((await f.send(probe, {})).status).toBe(200);
}

async function command(f: Fixture, requestId: string, title = "Held write") {
  return f.send(
    `${probe}/command`,
    {
      op: "issue.create",
      requestId,
      input: { title },
      context: { actor },
    },
    owner,
  );
}

async function claim(f: Fixture) {
  const reply = await f.send(
    `${probe}/claim`,
    { requestId: "hold-claim", subject, holder, ttlMs: 3_600_000 },
    owner,
  );
  expect(reply.status).toBe(200);
}

async function releaseLease(f: Fixture) {
  return f.send(
    `${probe}/release`,
    { requestId: "hold-release", subject, holder, generation: 1 },
    owner,
  );
}

async function hold(f: Fixture, action: "hold" | "release") {
  const reply = await f.send("hold", { action });
  expect(reply.status).toBe(200);
  return value<{ held: boolean }>(reply).held;
}

async function checkpoint(f: Fixture) {
  for (let i = 0; i < 8; i++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    if (!value<{ more: boolean }>(reply).more) break;
  }
}

async function exportBackup(f: Fixture) {
  const response = await f.fetch(
    new Request("https://fixture.example/p/a/export", { method: "POST" }),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { ok: boolean; value: unknown };
}

test(
  "a hold refuses an ordinary write without writing and still allows lease release",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    await claim(f);
    expect(await hold(f, "hold")).toBe(true);
    const effects = f.observeEffects();
    const refused = await command(f, "held-create");
    expect(refused.status).toBe(409);
    expect(errorOf(refused)).toMatchObject({
      code: "INPUT_CONFLICT",
      message: "The project is held for migration",
    });
    expect(effects()).toEqual(noWrites);
    expect((await f.send("status")).status).toBe(200);
    expect((await f.send(`${probe}/checkpoint`, {})).status).toBe(200);
    expect((await releaseLease(f)).status).toBe(200);
    const stillRefused = await command(f, "held-create-after-release");
    expect(stillRefused.status).toBe(409);
    expect(errorOf(stillRefused).code).toBe("INPUT_CONFLICT");
  },
  timeout,
);

test(
  "release restores writes and both hold actions are idempotent",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    expect(await hold(f, "release")).toBe(false);
    expect(await hold(f, "release")).toBe(false);
    expect(await hold(f, "hold")).toBe(true);
    expect(await hold(f, "hold")).toBe(true);
    expect(await hold(f, "release")).toBe(false);
    expect(await hold(f, "release")).toBe(false);
    expect((await command(f, "restored-create")).status).toBe(200);
    for (const body of [
      {},
      { action: "stop" },
      { action: "hold", extra: true },
    ]) {
      const refused = await f.send("hold", body);
      expect(refused.status).toBe(400);
      expect(errorOf(refused).code).toBe("INPUT_INVALID");
    }
  },
  timeout,
);

test(
  "token revocation keeps working while the project is held",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    const issued = await f.send("devices", {
      device: "laptop",
      session: "lease-session",
      agent: "agent-a",
      harness: "test",
      ttlMs: 3_600_000,
    });
    expect(issued.status).toBe(200);
    const token = value<{ id: string }>(issued);
    await claim(f);
    expect(await hold(f, "hold")).toBe(true);
    const revoked = await f.send("revoke", { id: token.id });
    expect(revoked.status).toBe(200);
  },
  timeout,
);

test(
  "export bytes and digest are identical before and after a hold",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    expect((await command(f, "export-create")).status).toBe(200);
    await checkpoint(f);
    const before = await exportBackup(f);
    const headBefore = f.db
      .query<{ head: number }, []>(
        "SELECT COALESCE(MAX(sequence), 0) AS head FROM cloud_v3_commits",
      )
      .get()!.head;
    expect(await hold(f, "hold")).toBe(true);
    const after = await exportBackup(f);
    const headAfter = f.db
      .query<{ head: number }, []>(
        "SELECT COALESCE(MAX(sequence), 0) AS head FROM cloud_v3_commits",
      )
      .get()!.head;
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
    expect(headAfter).toBe(headBefore);
  },
  timeout,
);

test(
  "the worker refuses a device token on the hold route and admits the admin token",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    let calls = 0;
    const forward = (request: Request) => {
      calls += 1;
      return f.fetch(request);
    };
    const worker = createWorker();
    const bindings = {
      ADMIN_TOKEN: "fixture-admin",
      FORGE_CLOUD_PROJECT: "a",
      PROJECTS: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: forward }),
      },
    };
    const device = `fct_${"0".repeat(16)}.${"A".repeat(43)}`;
    const refused = await worker.fetch(
      new Request("https://fixture.example/p/a/hold", {
        method: "POST",
        headers: { authorization: `Bearer ${device}` },
        body: JSON.stringify({ action: "hold" }),
      }),
      bindings,
    );
    expect(refused.status).toBe(401);
    expect(calls).toBe(0);
    const admitted = await worker.fetch(
      new Request("https://fixture.example/p/a/hold", {
        method: "POST",
        headers: { authorization: "Bearer fixture-admin" },
        body: JSON.stringify({ action: "hold" }),
      }),
      bindings,
    );
    expect(admitted.status).toBe(200);
    expect(calls).toBe(1);
    const show = (token?: string) =>
      worker.fetch(
        new Request("https://fixture.example/p/a/hold", {
          headers: token ? { authorization: `Bearer ${token}` } : {},
        }),
        bindings,
      );
    expect((await show()).status).toBe(401);
    expect((await show(device)).status).toBe(401);
    expect(calls).toBe(1);
    expect((await show("fixture-admin")).status).toBe(200);
  },
  timeout,
);

test.each([
  ["tampered", "UPDATE cloud_v3_hold SET mac='tampered' WHERE id=1"],
  ["missing", "DELETE FROM cloud_v3_hold WHERE id=1"],
])(
  "a %s hold row fails closed without writes",
  async (_name, damage) => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    expect(await hold(f, "hold")).toBe(true);
    f.db.run(damage);
    const effects = f.observeEffects();
    const refused = await command(f, "tampered-create");
    expect(refused.status).toBe(503);
    expect(errorOf(refused).code).toBe("UNAVAILABLE");
    expect(effects()).toEqual(noWrites);
    const release = await f.send("hold", { action: "release" });
    expect(release.status).toBe(503);
    expect(errorOf(release).code).toBe("UNAVAILABLE");
  },
  timeout,
);

test(
  "a hold row signed by the previous seal key verifies and re-signs",
  () => {
    const f = guardFixture(env);
    using _db = f.db;
    const db = writableStore(f.storage);
    const scope = { toString: () => "rotated" };
    const first = newKey();
    const second = newKey();
    const code = (run: () => void) => {
      try {
        run();
      } catch (error) {
        return error instanceof ForgeFailure ? error.error.code : "other";
      }
      return "ok";
    };
    const onlyFirst = { V3_SEAL_KEY: first };
    const onlySecond = { V3_SEAL_KEY: second };
    const rotated = { V3_SEAL_KEY: second, V3_SEAL_KEY_PREVIOUS: first };
    setV3Hold(db, sealOf(onlyFirst, scope), true);
    expect(code(() => void isV3Held(db, sealOf(onlySecond, scope)))).toBe(
      "UNAVAILABLE",
    );
    expect(code(() => void setV3Hold(db, sealOf(rotated, scope), true))).toBe(
      "ok",
    );
    expect(
      code(() => void setV3Hold(db, sealOf(onlySecond, scope), true)),
    ).toBe("ok");
    expect(isV3Held(db, sealOf(onlySecond, scope))).toBe(true);
  },
  timeout,
);

interface Answer {
  readonly value?: unknown;
  readonly code?: string;
  readonly message?: string;
}
interface HoldHost {
  show(): Promise<Answer>;
  hold(body: unknown, device?: string): Promise<Answer>;
  write(requestId: string): Promise<Answer>;
  checkpoint(): Promise<void>;
  exported(): Promise<unknown>;
  rows(sql: string): readonly unknown[];
  run(sql: string, params: string[]): void;
  reopen(): Promise<void>;
  close(): Promise<void>;
}

const answerOf = (body: unknown): Answer => {
  const reply = body as {
    value?: unknown;
    error?: { code: string; message: string };
  };
  return reply.error === undefined
    ? { value: reply.value }
    : { code: reply.error.code, message: reply.error.message };
};

const deviceHeader = (device?: string): Record<string, string> =>
  device === undefined ? {} : { "x-forge-hold-device": device };

async function cloudHost(): Promise<HoldHost> {
  const f = guardFixture(env);
  await provision(f);
  return {
    show: async () => answerOf((await f.send("hold")).body),
    hold: async (body, device) =>
      answerOf((await f.send("hold", body, deviceHeader(device))).body),
    write: async (requestId) => answerOf((await command(f, requestId)).body),
    checkpoint: () => checkpoint(f),
    exported: () => exportBackup(f),
    rows: (sql) => f.db.query(sql).all(),
    run: (sql, params) => void f.db.run(sql, params),
    reopen: () => Promise.resolve(f.restart()),
    close: () => Promise.resolve(f.db.close()),
  };
}

const moveA = {
  id: "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d",
  origin: "https://target.example",
  project: "moved",
};

async function serveHost(): Promise<HoldHost> {
  const root = mkdtempSync(join(tmpdir(), "forge-hold-"));
  const path = join(root, "project.sqlite");
  const seal = newKey();
  let db = makeDatabase(path);
  let host = createV3Host();
  const issued = await host.tokens.issue(
    db,
    seal,
    { device: "laptop", session: "lease-session", ttlMs: 3_600_000 },
    Date.now(),
  );
  const send = async (
    route: string,
    body: unknown,
    extra: Partial<V3Call> = {},
  ): Promise<Answer> => {
    try {
      const reply = await host.handler({
        project: "proj",
        route,
        state: false,
        body: JSON.stringify(body),
        db,
        seal,
        auth: { kind: "admin" },
        now: Date.now(),
        method: "POST",
        search: "",
        presented: undefined,
        ...extra,
      });
      const text =
        reply.stream === undefined
          ? undefined
          : await new Response(reply.stream).text();
      return answerOf(
        text === undefined ? reply.body : (JSON.parse(text) as unknown),
      );
    } catch (error) {
      if (!(error instanceof ForgeFailure)) throw error;
      return { code: error.error.code, message: error.error.message };
    }
  };
  return {
    show: () => send("hold", {}, { method: "GET", body: "" }),
    hold: (body, holdDevice) =>
      send("hold", body, {
        method: "POST",
        ...(holdDevice === undefined ? {} : { holdDevice }),
      }),
    write: (requestId) =>
      send(
        "command",
        {
          op: "issue.create",
          requestId,
          input: { title: "Held write" },
          context: { actor },
        },
        {
          auth: {
            kind: "device",
            tokenId: issued.tokenId,
            device: issued.device,
            session: issued.session,
            expiresAt: issued.expiresAt,
          },
          presented: issued.token,
        },
      ),
    checkpoint: async () => {
      for (let i = 0; i < 8; i++) {
        const { value } = await send("test-v3/checkpoint", {});
        if (!(value as { more: boolean }).more) break;
      }
    },
    exported: async () => {
      const reply = await send("export", { projectIdentity: moveA.id });
      expect(reply.code).toBeUndefined();
      return reply.value;
    },
    rows: (sql) => db.all(sql),
    run: (sql, params) => void db.run(sql, params),
    reopen: async () => {
      await host.close();
      db.close();
      db = makeDatabase(path);
      host = createV3Host();
    },
    close: async () => {
      await host.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const competitors = [
  ["id", { ...moveA, id: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d" }],
  ["origin", { ...moveA, origin: "https://other.example" }],
  ["project", { ...moveA, project: "elsewhere" }],
] as const;
const reservedA = { value: { held: true, move: moveA } };
const placedAt = new Date(time).toISOString();
const later = time + 60_000;
const withoutDevice = `The hold was placed at ${placedAt}; device not reported.`;
const fromLaptop = `The hold was placed at ${placedAt} from device "laptop" (reported by the client, not verified).`;
const notRecorded = "Who placed the hold was not recorded.";
const unverified = "The record of who placed the hold could not be verified.";
const refusalNaming = (move: unknown, placed = withoutDevice) => ({
  code: "INPUT_CONFLICT",
  message: `The project is reserved for the move ${JSON.stringify(move)}. ${placed} Send release with exactly that move to cancel it`,
});
const free = { value: { held: false } };
const MOVE_ROWS = "SELECT * FROM cloud_v3_hold_move";
const stored = (host: HoldHost) => [
  host.rows("SELECT name FROM sqlite_schema ORDER BY name"),
  host.rows("SELECT * FROM cloud_v3_hold"),
];

async function reserveThenReleaseAsOlderHost(host: HoldHost) {
  await host.hold({ action: "hold" });
  await host.hold({ action: "release" });
  const [released] = host.rows("SELECT mac FROM cloud_v3_hold") as [
    { mac: string },
  ];
  expect(await host.hold({ action: "hold", move: moveA })).toEqual(reservedA);
  host.run("UPDATE cloud_v3_hold SET held=0, mac=? WHERE id=1", [released.mac]);
}

test(
  "a reservation sealed for another project with the same key is refused",
  async () => {
    const key = newKey();
    const source = guardFixture(env, { key });
    const target = guardFixture(env, { key });
    using _source = source.db;
    using _target = target.db;
    for (const f of [source, target]) {
      await provision(f);
      expect(
        (await f.send("hold", { action: "hold", move: moveA })).body,
      ).toEqual({ ok: true, ...reservedA });
    }
    const { mac } = source.db
      .query<{ mac: string }, []>("SELECT mac FROM cloud_v3_hold_move")
      .get()!;
    target.db.run("UPDATE cloud_v3_hold_move SET mac=?", [mac]);
    const refused = await target.send("hold", {
      action: "release",
      move: moveA,
    });
    expect(errorOf(refused).code).toBe("UNAVAILABLE");
  },
  timeout,
);

describe.each([
  ["Forge Cloud", cloudHost],
  ["forge serve", serveHost],
] as const)("a move reservation on %s", (_host, open) => {
  let host: HoldHost;
  beforeEach(async () => {
    host = await open();
  });
  afterEach(() => host.close());

  const secret = "private-admin-example";
  const input = {
    url: "https://source.example",
    project: "proj",
    adminTokenEnv: "ADMIN",
  };
  const release = { ...input, release: true, confirmStopped: true };
  const calls: string[] = [];
  const command = (mode = "normal") => {
    calls.length = 0;
    const service = createCloudLogin({
      root: ".",
      home: undefined,
      deviceRoot: ".",
      env: { ADMIN: secret },
      readTokenFile: () => secret + "\n",
      signal: new AbortController().signal,
      fetch: async (url, init) => {
        calls.push(init.method);
        expect(url).toBe(input.url + "/p/proj/hold");
        expect(init.redirect).toBe("manual");
        expect(init.headers.authorization).toBe("Bearer " + secret);
        if (mode === "redirect")
          return Response.redirect("https://other.example");
        if (mode === "UNKNOWN_COMMAND" || mode === "AUTH_INVALID")
          return Response.json(
            { ok: false, error: { code: mode, message: secret } },
            { status: 403 },
          );
        if (init.method === "POST") {
          expect(init.body).toBe('{"action":"release"}');
          if (mode === "race") {
            await host.hold({ action: "release" });
            await host.hold({ action: "hold", move: moveA });
          }
        }
        const reply =
          init.method === "GET"
            ? await host.show()
            : await host.hold(JSON.parse(init.body ?? ""));
        return reply.code
          ? Response.json({ ok: false, error: reply }, { status: 409 })
          : Response.json({ ok: true, value: reply.value });
      },
    });
    return (options: unknown) => service.remoteHold(options);
  };

  test(
    "remote hold shows free and skips release",
    async () => {
      const run = command();
      expect(await run(input)).toEqual({
        host: input.url,
        project: "proj",
        state: "free",
      });
      expect(await run(release)).toHaveProperty(
        "message",
        expect.stringContaining("nothing was held"),
      );
      expect(calls).toEqual(["GET", "GET"]);
    },
    timeout,
  );

  test(
    "remote hold shows and releases an anonymous hold",
    async () => {
      await host.hold({ action: "hold" });
      const run = command();
      const result = await run(input);
      expect(result.state).toBe("held");
      expect(result.message).toBe(withoutDevice);
      expect(JSON.stringify(result)).not.toContain(secret);
      const { adminTokenEnv: _env, ...options } = release;
      expect(await run({ ...options, adminTokenFile: "admin" })).toEqual({
        host: input.url,
        project: "proj",
        state: "free",
        message: "Hold released.",
      });
      expect(calls).toEqual(["GET", "GET", "POST"]);
      expect(await host.show()).toEqual({ value: { state: "free" } });
    },
    timeout,
  );

  test(
    "remote hold names a reservation and never cancels it",
    async () => {
      await host.hold({ action: "hold", move: moveA });
      const run = command();
      expect<unknown>(await run(input)).toEqual({
        host: input.url,
        project: "proj",
        state: "reserved",
        move: moveA,
        placedAt,
        message: withoutDevice,
      });
      await expect(run(release)).rejects.toThrow(moveA.id);
      expect(calls).toEqual(["GET", "GET"]);
    },
    timeout,
  );

  test(
    "remote hold surfaces a new reservation at release",
    async () => {
      await host.hold({ action: "hold" });
      await expect(command("race")(release)).rejects.toThrow(/reserved/);
      expect(calls).toEqual(["GET", "POST"]);
      expect(await host.show()).toEqual({
        value: { state: "reserved", move: moveA, placement: { placedAt } },
      });
    },
    timeout,
  );

  test(
    "remote hold requires confirmation and exactly one credential source",
    async () => {
      const run = command();
      await expect(run({ ...input, release: true })).rejects.toThrow(
        /stopped.*lose writes.*target.*accepting writes.*stay held/,
      );
      const { adminTokenEnv: _env, ...missing } = release;
      for (const options of [
        missing,
        { ...release, adminTokenFile: "admin" },
        { ...release, adminToken: secret },
      ])
        await expect(run(options)).rejects.toThrow(/admin-token/);
      expect(calls).toEqual([]);
    },
    timeout,
  );

  test(
    "remote hold refuses old hosts, non-admins and redirects without echoing credentials",
    async () => {
      for (const [mode, reason] of [
        ["UNKNOWN_COMMAND", /upgrade/i],
        ["AUTH_INVALID", /admin/i],
        ["redirect", /redirect/i],
      ] as const) {
        const error = await command(mode)(release).catch(
          (cause: ForgeFailure) => cause.error,
        );
        expect(error.message ?? "").toMatch(reason);
        expect(JSON.stringify(error)).not.toContain(secret);
        expect(calls).toEqual(["GET"]);
      }
    },
    timeout,
  );

  test(
    "GET reports free without creating tables",
    async () => {
      const schema = "SELECT name FROM sqlite_schema ORDER BY name";
      const before = host.rows(schema);
      expect(await host.show()).toEqual({ value: { state: "free" } });
      expect(host.rows(schema)).toEqual(before);
    },
    timeout,
  );

  test(
    "GET distinguishes a plain hold from a release",
    async () => {
      await host.hold({ action: "hold" });
      expect(await host.show()).toEqual({
        value: { state: "held", placement: { placedAt } },
      });
      await host.hold({ action: "release" });
      expect(await host.show()).toEqual({ value: { state: "free" } });
    },
    timeout,
  );

  test(
    "GET reports the reserved move without changing it",
    async () => {
      await host.hold({ action: "hold", move: moveA });
      const before = host.rows(MOVE_ROWS);
      expect(await host.show()).toEqual({
        value: { state: "reserved", move: moveA, placement: { placedAt } },
      });
      expect(host.rows(MOVE_ROWS)).toEqual(before);
    },
    timeout,
  );

  test(
    "GET respects a reservation after an older release",
    async () => {
      await reserveThenReleaseAsOlderHost(host);
      expect(await host.show()).toEqual({
        value: { state: "reserved", move: moveA, placement: "not-recorded" },
      });
    },
    timeout,
  );

  test.each(["cloud_v3_hold", "cloud_v3_hold_move"])(
    "GET refuses a damaged signature in %s",
    async (table) => {
      await host.hold({ action: "hold", move: moveA });
      host.run(`UPDATE ${table} SET mac=?`, ["damaged"]);
      expect((await host.show()).code).toBe("UNAVAILABLE");
    },
    timeout,
  );

  test.each(competitors)(
    "of two reservations with a different %s exactly one wins",
    async (_field, rival) => {
      const moves = [moveA, rival];
      const answers = await Promise.all(
        moves.map((move) => host.hold({ action: "hold", move })),
      );
      const won = answers.findIndex(({ code }) => code === undefined);
      const winner = { value: { held: true, move: moves[won] } };
      expect(answers[won]).toEqual(winner);
      expect(answers[1 - won]?.code).toBe("INPUT_CONFLICT");
      const cancel = { action: "release", move: moves[1 - won] };
      expect((await host.hold(cancel)).code).toBe("INPUT_CONFLICT");
      expect(await host.hold({ action: "hold" })).toEqual(
        refusalNaming(moves[won]),
      );
      expect((await host.write("competing")).code).toBe("INPUT_CONFLICT");
    },
    timeout,
  );

  test(
    "the same move repeated gives the same answer and changes nothing",
    async () => {
      const reserve = { action: "hold", move: moveA };
      expect(await host.hold(reserve)).toEqual(reservedA);
      const before = [stored(host), host.rows(MOVE_ROWS)];
      expect(await host.hold(reserve)).toEqual(reservedA);
      expect([stored(host), host.rows(MOVE_ROWS)]).toEqual(before);
    },
    timeout,
  );

  test.each([
    [
      "still held",
      (open: HoldHost) => open.hold({ action: "hold", move: moveA }),
      withoutDevice,
    ],
    ["released by an older host", reserveThenReleaseAsOlderHost, notRecorded],
  ] as const)(
    "a plain hold on a reserved project %s writes nothing and names the move that cancels it",
    async (_state, reserve, placed) => {
      await reserve(host);
      const before = [stored(host), host.rows(MOVE_ROWS)];
      const refused = await host.hold({ action: "hold" });
      expect(refused).toEqual(refusalNaming(moveA, placed));
      expect([stored(host), host.rows(MOVE_ROWS)]).toEqual(before);
      const named = /\{.*\}/.exec(refused.message ?? "")?.[0] ?? "null";
      const move: unknown = JSON.parse(named);
      expect(await host.hold({ action: "release", move })).toEqual(free);
      expect((await host.write("cancelled")).code).toBeUndefined();
      expect(await host.hold({ action: "hold" })).toEqual({
        value: { held: true },
      });
    },
    timeout,
  );

  test(
    "a reservation survives reopening and only the matching cancel releases it",
    async () => {
      expect(await host.hold({ action: "hold" })).toEqual({
        value: { held: true },
      });
      const before = stored(host);
      const refused = await host.hold({ action: "hold", move: moveA });
      expect(refused.code).toBe("INPUT_CONFLICT");
      expect(refused.message).toContain("earlier move may still be running");
      expect(refused.message).toContain("a project admin");
      expect(refused.message).toContain("forge remote hold");
      expect(stored(host)).toEqual(before);
      expect(await host.hold({ action: "release" })).toEqual(free);
      expect(await host.hold({ action: "hold", move: moveA })).toEqual(
        reservedA,
      );
      await host.reopen();
      const plain = await host.hold({ action: "release" });
      expect(plain.code).toBe("INPUT_CONFLICT");
      expect(plain.message).toContain("reserved");
      expect((await host.write("still-held")).code).toBe("INPUT_CONFLICT");
      expect(await host.hold({ action: "hold" })).toEqual(refusalNaming(moveA));
      const cancel = { action: "release", move: moveA };
      expect(await host.hold(cancel)).toEqual(free);
      expect(await host.hold(cancel)).toEqual(free);
      expect((await host.write("released")).code).toBeUndefined();
      const move = competitors[0][1];
      expect(await host.hold({ action: "hold", move })).toEqual({
        value: { held: true, move },
      });
    },
    timeout,
  );

  test(
    "a hold and release without a move behave as before and store no reservation",
    async () => {
      const held = { value: { held: true } };
      expect(await host.hold({ action: "release" })).toEqual(free);
      expect(await host.hold({ action: "hold" })).toEqual(held);
      expect((await host.hold({ action: "release", move: moveA })).code).toBe(
        "INPUT_CONFLICT",
      );
      expect(await host.hold({ action: "hold" })).toEqual(held);
      expect(JSON.stringify(stored(host))).not.toContain("cloud_v3_hold_move");
      expect(await host.hold({ action: "release" })).toEqual(free);
    },
    timeout,
  );

  test(
    "a hold released by an older host keeps writes refused and the move can only be cancelled",
    async () => {
      await reserveThenReleaseAsOlderHost(host);
      const before = [stored(host), host.rows(MOVE_ROWS)];
      await host.reopen();
      for (const attempt of ["first", "second"]) {
        expect((await host.write(attempt)).code).toBe("INPUT_CONFLICT");
        expect(await host.hold({ action: "hold" })).toEqual(
          refusalNaming(moveA, notRecorded),
        );
        for (const body of [
          { action: "hold", move: moveA },
          { action: "hold", move: competitors[0][1] },
          { action: "release" },
        ])
          expect((await host.hold(body)).code).toBe("INPUT_CONFLICT");
        expect([stored(host), host.rows(MOVE_ROWS)]).toEqual(before);
      }
      expect(await host.hold({ action: "release", move: moveA })).toEqual(free);
      expect((await host.write("recovered")).code).toBeUndefined();
      const move = competitors[0][1];
      expect(await host.hold({ action: "hold", move })).toEqual({
        value: { held: true, move },
      });
    },
    timeout,
  );

  test.each([
    ["tampered", "UPDATE cloud_v3_hold_move SET mac='tampered'"],
    ["missing", "DELETE FROM cloud_v3_hold_move"],
  ])(
    "a %s reservation refuses writes even when the hold row says released",
    async (_damage, sql) => {
      await reserveThenReleaseAsOlderHost(host);
      host.run(sql, []);
      expect((await host.write("damaged-released")).code).toBe("UNAVAILABLE");
    },
    timeout,
  );

  test(
    "a write that fails between the hold and the reservation leaves neither",
    async () => {
      await host.hold({ action: "hold" });
      await host.hold({ action: "release" });
      host.run("CREATE VIEW cloud_v3_hold_move AS SELECT 1 AS body", []);
      const before = stored(host);
      const failed = await host
        .hold({ action: "hold", move: moveA })
        .catch(() => ({ code: "THROWN" }));
      expect(failed.code).toBeDefined();
      expect(stored(host)).toEqual(before);
      host.run("DROP VIEW cloud_v3_hold_move", []);
      expect((await host.write("rolled-back")).code).toBeUndefined();
      expect(await host.hold({ action: "hold" })).toEqual({
        value: { held: true },
      });
    },
    timeout,
  );

  test(
    "a damaged or foreign-sealed reservation is refused and the project stays held",
    async () => {
      await host.hold({ action: "hold", move: moveA });
      const other = await open();
      let foreign: string[];
      try {
        await other.hold({ action: "hold", move: moveA });
        const [row] = other.rows(MOVE_ROWS) as [{ body: string; mac: string }];
        foreign = [row.body, row.mac];
      } finally {
        await other.close();
      }
      const change = "UPDATE cloud_v3_hold_move SET body=?, mac=?";
      const damages: [string, string[]][] = [
        [change, foreign],
        [change, ["{}", "tampered"]],
        ["DELETE FROM cloud_v3_hold_move", []],
      ];
      for (const [sql, params] of damages) {
        host.run(sql, params);
        for (const body of [
          { action: "hold" },
          { action: "release" },
          { action: "hold", move: moveA },
          { action: "release", move: moveA },
        ])
          expect((await host.hold(body)).code).toBe("UNAVAILABLE");
        expect((await host.write("damaged")).code).toBe("UNAVAILABLE");
      }
    },
    timeout,
  );

  test(
    "malformed moves are refused and change nothing",
    async () => {
      await host.hold({ action: "hold" });
      const before = stored(host);
      const { project: _project, ...partial } = moveA;
      const bodies = [
        null,
        "move",
        [moveA],
        {},
        partial,
        { ...moveA, extra: true },
        { ...moveA, id: "not-a-uuid" },
        { ...moveA, id: 1 },
        { ...moveA, project: "../other" },
        { ...moveA, project: "" },
        { ...moveA, origin: "target.example" },
        { ...moveA, origin: "https://target.example/" },
        { ...moveA, origin: "https://target.example/path" },
        { ...moveA, origin: "https://user@target.example" },
        { ...moveA, origin: "HTTPS://target.example" },
        { ...moveA, origin: "ftp://target.example" },
        { ...moveA, origin: `https://${"a.".repeat(300)}example` },
      ].flatMap((move) => [
        { action: "hold", move },
        { action: "release", move },
      ]);
      for (const body of [
        ...bodies,
        { move: moveA },
        { action: "hold", move: moveA, extra: true },
      ])
        expect((await host.hold(body)).code).toBe("INPUT_INVALID");
      expect(stored(host)).toEqual(before);
    },
    timeout,
  );

  test(
    "an export is identical before and after a reservation",
    async () => {
      expect((await host.write("exported")).code).toBeUndefined();
      await host.checkpoint();
      const before = JSON.stringify(await host.exported());
      expect(await host.hold({ action: "hold", move: moveA })).toEqual(
        reservedA,
      );
      expect(JSON.stringify(await host.exported())).toBe(before);
    },
    timeout,
  );

  const plainHold = { action: "hold" };
  const reserve = { action: "hold", move: moveA };
  const laptop = { placedAt, reportedDevice: "laptop" };
  const holdMac = () =>
    (host.rows("SELECT mac FROM cloud_v3_hold") as [{ mac: string }])[0].mac;
  const olderHostSets = (held: 0 | 1, mac: string) =>
    host.run(`UPDATE cloud_v3_hold SET held=${held}, mac=? WHERE id=1`, [mac]);
  const placement = async () =>
    ((await host.show()).value as { placement?: unknown }).placement;

  test.each([
    ["plain", plainHold, "held"],
    ["reserved", reserve, "reserved"],
  ] as const)(
    "a %s hold shows the host time and the reported device as not verified",
    async (_kind, body, state) => {
      await host.hold(body, "laptop");
      await host.reopen();
      setSystemTime(later);
      const moving = state === "reserved" ? { move: moveA } : {};
      expect(await host.show()).toEqual({
        value: { state, ...moving, placement: laptop },
      });
      expect(await command()(input)).toEqual({
        host: input.url,
        project: "proj",
        state,
        ...moving,
        ...laptop,
        message: fromLaptop,
      });
    },
    timeout,
  );

  test(
    "refusals for a held project and for another move name the recorded holder",
    async () => {
      await host.hold(plainHold, "laptop");
      const held = await host.hold(reserve, "desktop");
      expect(held.code).toBe("INPUT_CONFLICT");
      expect(held.message).toContain(fromLaptop);
      expect(held.message).not.toContain("desktop");
      await host.hold({ action: "release" });
      await host.hold(reserve, "laptop");
      const rival = { action: "hold", move: competitors[0][1] };
      const reserved = await host.hold(rival, "desktop");
      expect(reserved.code).toBe("INPUT_CONFLICT");
      expect(reserved.message).toContain(fromLaptop);
      expect(await host.hold(plainHold, "desktop")).toEqual(
        refusalNaming(moveA, fromLaptop),
      );
    },
    timeout,
  );

  test(
    "a hold written by the old SQL says not recorded and can be released",
    async () => {
      await host.hold(plainHold);
      const mac = holdMac();
      host.run("DROP TABLE cloud_v3_hold", []);
      host.run("DROP TABLE IF EXISTS cloud_v3_hold_placement", []);
      host.run(
        "CREATE TABLE cloud_v3_hold (id INTEGER PRIMARY KEY CHECK(id=1), held INTEGER NOT NULL CHECK(held IN (0,1)), mac TEXT NOT NULL) WITHOUT ROWID",
        [],
      );
      host.run("INSERT INTO cloud_v3_hold VALUES (1, 1, ?)", [mac]);
      expect(await host.hold(plainHold, "laptop")).toEqual({
        value: { held: true },
      });
      expect(await host.show()).toEqual({
        value: { state: "held", placement: "not-recorded" },
      });
      expect((await host.hold(reserve)).message).toContain(notRecorded);
      const run = command();
      expect(await run(input)).toHaveProperty("message", notRecorded);
      expect(await run(release)).toHaveProperty("state", "free");
      await host.hold(plainHold, "laptop");
      expect(await placement()).toEqual(laptop);
    },
    timeout,
  );

  test(
    "an older host changing held clears the attribution and re-signing keeps it",
    async () => {
      await host.hold(plainHold);
      const heldMac = holdMac();
      await host.hold({ action: "release" });
      const freeMac = holdMac();
      await host.hold(plainHold, "laptop");
      olderHostSets(1, heldMac);
      expect(await placement()).toEqual(laptop);
      olderHostSets(0, freeMac);
      olderHostSets(1, heldMac);
      expect(await placement()).toBe("not-recorded");
      await host.hold({ action: "release" });
      await host.hold(plainHold, "laptop");
      expect(await placement()).toEqual(laptop);
      host.run("DELETE FROM cloud_v3_hold", []);
      host.run("INSERT INTO cloud_v3_hold VALUES (1, 1, ?)", [heldMac]);
      expect(await placement()).toBe("not-recorded");
    },
    timeout,
  );

  test.each([
    ["plain hold", plainHold, { action: "release" }],
    ["reservation", reserve, { action: "release", move: moveA }],
  ] as const)(
    "repeating a %s keeps the first attribution and release clears it",
    async (_kind, body, cancel) => {
      await host.hold(body, "laptop");
      setSystemTime(later);
      expect((await host.hold(body, "desktop")).code).toBeUndefined();
      expect(await placement()).toEqual(laptop);
      expect(await host.hold(cancel)).toEqual(free);
      expect(host.rows("SELECT * FROM cloud_v3_hold_placement")).toEqual([]);
      await host.hold(body, "desktop");
      expect(await placement()).toEqual({
        placedAt: new Date(later).toISOString(),
        reportedDevice: "desktop",
      });
    },
    timeout,
  );

  test.each([
    ["signature", "mac='tampered'"],
    ["body", "body=replace(body, 'laptop', 'forged')"],
    ["shape", "body='{'"],
  ])(
    "an attribution with a damaged %s is not shown and does not block release",
    async (_part, change) => {
      await host.hold(plainHold, "laptop");
      host.run(`UPDATE cloud_v3_hold_placement SET ${change}`, []);
      expect(await host.show()).toEqual({
        value: { state: "held", placement: "unverified" },
      });
      const { message } = await host.hold(reserve);
      expect(message).toContain(unverified);
      expect(message).not.toMatch(/laptop|forged|not recorded/);
      const run = command();
      expect(await run(input)).toEqual({
        host: input.url,
        project: "proj",
        state: "held",
        message: unverified,
      });
      expect(await run(release)).toHaveProperty("state", "free");
      await host.hold(plainHold, "laptop");
      expect(await placement()).toEqual(laptop);
    },
    timeout,
  );

  test.each([
    ["a sentence", "laptop. Send release"],
    ["a quote", 'laptop"'],
    ["a tab", "lap\ttop"],
    ["an email address", "person@example.com"],
    ["a path", "/home/example"],
    ["too many characters", "x".repeat(129)],
    ["nothing", ""],
  ])(
    "a device header with %s counts as not reported and the hold goes through",
    async (_flaw, device) => {
      expect(await host.hold(plainHold, device)).toEqual({
        value: { held: true },
      });
      expect(await placement()).toEqual({ placedAt });
      const { message } = await host.hold(reserve);
      expect(message).toContain(withoutDevice);
    },
    timeout,
  );
});

test(
  "forge serve treats a device with a line break as not reported",
  async () => {
    const host = await serveHost();
    try {
      await host.hold({ action: "hold" }, "laptop\nforged");
      expect(await host.show()).toEqual({
        value: { state: "held", placement: { placedAt } },
      });
    } finally {
      await host.close();
    }
  },
  timeout,
);

test(
  "the worker passes the reported device to the project",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    const reply = await createWorker().fetch(
      new Request("https://fixture.example/p/a/hold", {
        method: "POST",
        headers: {
          authorization: "Bearer fixture-admin",
          ...deviceHeader("laptop"),
        },
        body: JSON.stringify({ action: "hold" }),
      }),
      {
        ADMIN_TOKEN: "fixture-admin",
        FORGE_CLOUD_PROJECT: "a",
        PROJECTS: {
          idFromName: (name: string) => name,
          get: () => ({ fetch: (request: Request) => f.fetch(request) }),
        },
      },
    );
    expect(reply.status).toBe(200);
    expect(value<unknown>(await f.send("hold"))).toEqual({
      state: "held",
      placement: { placedAt, reportedDevice: "laptop" },
    });
  },
  timeout,
);

test(
  "remote hold shows no attribution a host made up",
  async () => {
    const credential = "example-admin-credential";
    const show = (placement: unknown) =>
      createCloudLogin({
        root: ".",
        home: undefined,
        deviceRoot: ".",
        env: { ADMIN: credential },
        signal: new AbortController().signal,
        fetch: () =>
          Promise.resolve(
            Response.json({ ok: true, value: { state: "held", placement } }),
          ),
      }).remoteHold({
        url: "https://source.example",
        project: "proj",
        adminTokenEnv: "ADMIN",
      });
    for (const placement of [
      "forged text",
      null,
      { placedAt: "forged text" },
      { placedAt, reportedDevice: "forged text" },
      { placedAt, reportedDevice: credential },
    ])
      expect(await show(placement)).toEqual({
        host: "https://source.example",
        project: "proj",
        state: "held",
        message: unverified,
      });
    expect(await show(undefined)).toHaveProperty("message", notRecorded);
  },
  timeout,
);

test(
  "repeating a hold re-signs its attribution after a key rotation",
  () => {
    const f = guardFixture(env);
    using _db = f.db;
    const db = writableStore(f.storage);
    const scope = { toString: () => "rotated" };
    const first = newKey();
    const second = newKey();
    const rotated = { V3_SEAL_KEY: second, V3_SEAL_KEY_PREVIOUS: first };
    setV3Hold(db, sealOf({ V3_SEAL_KEY: first }, scope), true);
    setSystemTime(later);
    setV3Hold(db, sealOf(rotated, scope), true);
    const shown: unknown = readV3Hold(
      db,
      sealOf({ V3_SEAL_KEY: second }, scope),
    );
    expect(shown).toEqual({ state: "held", placement: { placedAt } });
  },
  timeout,
);

test(
  "repeating the reserved move re-signs a reservation sealed by the previous key",
  () => {
    const f = guardFixture(env);
    using _db = f.db;
    const db = writableStore(f.storage);
    const scope = { toString: () => "rotated" };
    const first = newKey();
    const second = newKey();
    const rotated = { V3_SEAL_KEY: second, V3_SEAL_KEY_PREVIOUS: first };
    setV3Hold(db, sealOf({ V3_SEAL_KEY: first }, scope), true, moveA);
    setV3Hold(db, sealOf(rotated, scope), true, moveA);
    expect(
      setV3Hold(db, sealOf({ V3_SEAL_KEY: second }, scope), false, moveA),
    ).toEqual({ held: false });
  },
  timeout,
);
