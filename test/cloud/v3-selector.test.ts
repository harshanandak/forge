import { expect, setDefaultTimeout, test } from "bun:test";
import { REPORT_UNTIL } from "../../cloud/src/report-app.ts";
import { isAdminRoute } from "../../cloud/src/worker.ts";
import {
  admittedProjects,
  idPrefixOf,
  isAdmitted,
  parseV3Projects,
} from "../../cloud/src/v3-selector.ts";
import {
  guardFixture,
  noWrites,
  portableOf,
  portableUpload,
  probe,
} from "./v3-project.fixture.ts";

setDefaultTimeout(30_000);

const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const conflict = {
  code: "INPUT_CONFLICT",
  message: "Cloud v3 projects cannot use v2 routes",
};
const value = <T>(reply: { body: unknown }): T =>
  (reply.body as { value: T }).value;

test("FORGE_V3_PROJECTS parses a strict comma-separated list or fails closed", () => {
  expect(parseV3Projects(undefined)).toEqual({ names: [] });
  expect(parseV3Projects("")).toEqual({ names: [] });
  expect(parseV3Projects("a,b-2.c_d")).toEqual({ names: ["a", "b-2.c_d"] });
  for (const [input, reason] of [
    [1, "FORGE_V3_PROJECTS must be a comma-separated string"],
    ["a,a", "FORGE_V3_PROJECTS has a duplicate project name"],
    ["a,A", "FORGE_V3_PROJECTS has a duplicate project name"],
    ["Alpha,alpha", "FORGE_V3_PROJECTS has a duplicate project name"],
    ["a,,b", "FORGE_V3_PROJECTS has an invalid project name"],
    ["a b", "FORGE_V3_PROJECTS has an invalid project name"],
  ] as const)
    expect(parseV3Projects(input)).toEqual({ names: [], reason });
});

test("admittedProjects admits the parsed list, falls back only on an empty selector, and refuses all on a parse error", () => {
  expect(admittedProjects({ FORGE_CLOUD_PROJECT: "a" })).toEqual(["a"]);
  expect(
    admittedProjects({ FORGE_CLOUD_PROJECT: "a", FORGE_V3_PROJECTS: "" }),
  ).toEqual(["a"]);
  expect(admittedProjects({})).toEqual([]);
  expect(admittedProjects({ FORGE_CLOUD_PROJECT: "" })).toEqual([]);
  expect(admittedProjects({ FORGE_CLOUD_PROJECT: 7 })).toEqual([]);
  const multi = {
    FORGE_CLOUD_PROJECT: "alpha",
    FORGE_V3_PROJECTS: "alpha,beta",
  };
  expect(admittedProjects(multi)).toEqual(["alpha", "beta"]);
  expect(isAdmitted(multi, "alpha")).toBe(true);
  expect(isAdmitted(multi, "beta")).toBe(true);
  expect(isAdmitted(multi, "gamma")).toBe(false);
  expect(isAdmitted(multi, "Beta")).toBe(false);
  expect(isAdmitted(multi, undefined)).toBe(false);
  for (const bad of ["bad name", "alpha,alpha", "alpha,ALPHA", 7]) {
    const env = { FORGE_CLOUD_PROJECT: "alpha", FORGE_V3_PROJECTS: bad };
    expect(admittedProjects(env)).toEqual([]);
    expect(isAdmitted(env, "alpha")).toBe(false);
  }
});

test("a listed project gets its own id prefix, others keep the shared one, and a malformed list gives none", () => {
  const listed = {
    FORGE_CLOUD_ID_PREFIX: "forge",
    FORGE_CLOUD_ID_PREFIXES: "alpha=one,beta=two",
  };
  expect(idPrefixOf(listed, "alpha")).toBe("one");
  expect(idPrefixOf(listed, "beta")).toBe("two");
  expect(idPrefixOf(listed, "gamma")).toBe("forge");
  expect(idPrefixOf(listed, undefined)).toBe("forge");
  expect(idPrefixOf({ FORGE_CLOUD_ID_PREFIX: "forge" }, "alpha")).toBe("forge");
  for (const bad of [7, "alpha", "alpha=one=two", "alpha=one,alpha=two"])
    expect(
      idPrefixOf({ ...listed, FORGE_CLOUD_ID_PREFIXES: bad }, "alpha"),
    ).toBeUndefined();
});

test("the selector matrix keeps fresh objects on v2, serves selected v3, and fails closed after deselection", async () => {
  for (const selected of [true, false]) {
    const fresh = guardFixture(
      selected ? env : { ...env, FORGE_V3_PROJECTS: "deselected" },
    );
    using _fresh = fresh.db;
    const issued = await fresh.send("devices", {
      device: "laptop",
      ttlMs: 60_000,
    });
    expect(issued.status).toBe(200);
  }

  const f = guardFixture(env);
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  expect(
    await f.send("devices", {
      device: "laptop",
      session: "run-1",
      ttlMs: 60_000,
    }),
  ).toMatchObject({ status: 200, body: { ok: true } });

  f.restart(false);
  const armed = [...f.alarms];
  for (const [route, body] of [
    ["devices", { device: "tablet", ttlMs: 60_000 }],
    ["revoke", { id: "0".repeat(16) }],
    ["upgrade", {}],
  ] as const) {
    const reply = await f.send(route, body);
    expect(reply.status).toBe(409);
    expect(reply.body).toMatchObject({ ok: false, error: conflict });
  }
  expect(await f.send("dump")).toMatchObject({
    status: 409,
    body: { ok: false, error: conflict },
  });
  const status = await f.send("status");
  expect(status.status).toBe(200);
  expect(value<Record<string, unknown>>(status)).toMatchObject({
    initialized: true,
    selected: false,
    v3: { coveredHead: 0, activated: false },
  });
  for (const request of [
    f.request("loginstart", { device: "laptop", session: "run-1" }),
    new Request("https://fixture.example/device"),
    new Request("https://fixture.example/__forge/report?issue=forge-1", {
      headers: { [REPORT_UNTIL]: String(Date.now() + 60_000) },
    }),
  ]) {
    const response = await f.fetch(request);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: {
        code: "AUTH_FORBIDDEN",
        message: "Login is not available for this project",
      },
    });
  }
  const effects = f.observeEffects();
  await f.alarm();
  expect(effects()).toEqual(noWrites);
  expect(f.alarms).toEqual(armed);
});

test("a malformed selector behaves as empty and keeps its reason in status and refusals", async () => {
  const f = guardFixture({ ...env, FORGE_V3_PROJECTS: "bad name" });
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  const status = await f.send("status");
  expect(status.status).toBe(200);
  expect(value<Record<string, unknown>>(status)).toMatchObject({
    selected: false,
    selectionReason: "FORGE_V3_PROJECTS has an invalid project name",
  });
  const devices = await f.send("devices", { device: "laptop", ttlMs: 60_000 });
  expect(devices.status).toBe(409);
  expect(devices.body).toMatchObject({ ok: false, error: conflict });
});

test("a selected stage keeps restore-in-progress refusals and a deselected stage fails closed", async () => {
  const source = guardFixture(env);
  using _source = source.db;
  expect((await source.send(probe, {})).status).toBe(200);
  expect(
    (
      await source.send(`${probe}/commits`, {
        frames: [{ operation: "fixture.note", time: 1, events: [] }],
      })
    ).status,
  ).toBe(200);
  expect((await source.send(`${probe}/checkpoint`, {})).status).toBe(200);
  const target = guardFixture(env);
  using _target = target.db;
  expect((await portableUpload(target, portableOf(source))(0)).status).toBe(
    200,
  );
  expect(await target.send("dump")).toMatchObject({
    status: 409,
    body: {
      ok: false,
      error: {
        code: "INPUT_CONFLICT",
        message: "An admin restore is under way",
      },
    },
  });
  target.restart(false);
  expect(await target.send("dump")).toMatchObject({
    status: 409,
    body: { ok: false, error: conflict },
  });
  const status = await target.send("status");
  expect(status.status).toBe(200);
  expect(value<Record<string, unknown>>(status)).toMatchObject({
    initialized: false,
    selected: false,
    restore: { staged: 1, next: 1 },
  });
});

const forgedBearer = `fct_${"0123456789abcdef"}.${"A".repeat(43)}`;
const tokenRoutes = ["state/read", "state/commit", "command"];

test("state and command routes keep main's 401 answers on selected and deselected v3 roots and the report view stays refused when selected", async () => {
  for (const selected of [true, false]) {
    const f = guardFixture(env);
    using _db = f.db;
    expect((await f.send(probe, {})).status).toBe(200);
    if (!selected) f.restart(false);
    for (const route of tokenRoutes) {
      const bare = await f.send(route, {});
      expect(bare.status).toBe(401);
      expect(bare.body).toMatchObject({
        ok: false,
        error: { code: "AUTH_REQUIRED" },
      });
    }
    for (const route of ["state/read", "state/commit"]) {
      const forged = await f.send(
        route,
        {},
        { authorization: `Bearer ${forgedBearer}` },
      );
      expect(forged.status).toBe(401);
      expect(forged.body).toMatchObject({
        ok: false,
        error: { code: "AUTH_INVALID" },
      });
    }
  }
  const report = guardFixture(env);
  using _report = report.db;
  expect((await report.send(probe, {})).status).toBe(200);
  const response = await report.fetch(
    new Request("https://fixture.example/__forge/report?issue=forge-1", {
      headers: { [REPORT_UNTIL]: String(Date.now() + 60_000) },
    }),
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ ok: false, error: conflict });
});

test("a forged well-formed bearer on a state or command route of a deselected v3 root answers exactly main's status and code", async () => {
  const f = guardFixture(env);
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  f.restart(false);
  for (const route of tokenRoutes) {
    const reply = await f.send(
      route,
      {},
      { authorization: `Bearer ${forgedBearer}` },
    );
    expect([
      reply.status,
      (reply.body as { error: { code: string } }).error.code,
    ]).toEqual([401, "AUTH_INVALID"]);
  }
});

test("every admin route including hold gets the same refusal on an unselected v3 root", async () => {
  const routes = [
    "devices",
    "revoke",
    "status",
    "dump",
    "export",
    "restore",
    "restore/verify",
    "upgrade",
    "invites",
    "members",
    "invites/revoke",
    "members/revoke",
    "provision",
    "hold",
  ];
  const f = guardFixture(env);
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  f.restart(false);
  for (const route of routes) {
    expect(isAdminRoute(route)).toBe(true);
    const reply = await f.send(route, {});
    expect({ route, status: reply.status, body: reply.body }).toMatchObject({
      route,
      status: 409,
      body: { ok: false, error: conflict },
    });
  }
});

test("a selected project holding v2 data and no v3 root accepts an admin v2 restore exactly as an unselected one does", async () => {
  const source = guardFixture(env);
  using _source = source.db;
  await source.send("devices", { device: "laptop", ttlMs: 60_000 });
  const dump = value<object>(await source.send("dump"));
  const replies = [];
  for (const selection of [env, { ...env, FORGE_V3_PROJECTS: "other" }]) {
    const target = guardFixture(selection);
    using _target = target.db;
    await target.send("devices", { device: "laptop", ttlMs: 60_000 });
    replies.push(await target.send("restore", dump));
  }
  expect(replies[0]).toEqual(replies[1]);
  expect(replies[0]).toMatchObject({
    status: 409,
    body: { ok: false, error: { code: "RESTORE_TARGET_NOT_EMPTY" } },
  });
});

test("reselecting a v3 project re-arms checkpoint maintenance on the first selected request", async () => {
  const f = guardFixture(env);
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  const frames = Array.from({ length: 100 }, (_, sequence) => ({
    operation: "fixture.note",
    time: sequence + 1,
    events: [],
  }));
  for (const offset of [0, 100, 200])
    expect(
      (
        await f.send(`${probe}/commits`, {
          frames: frames.map((frame, index) => ({
            ...frame,
            time: offset + index + 1,
          })),
        })
      ).status,
    ).toBe(200);
  expect(f.alarms.length).toBeGreaterThan(0);
  f.alarms.length = 0;
  f.restart(false);
  expect((await f.send("status")).status).toBe(200);
  expect(f.alarms).toEqual([]);
  f.restart();
  expect((await f.send("status")).status).toBe(200);
  expect(f.alarms).toHaveLength(1);
});
