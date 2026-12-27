import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { Project } from "../../cloud/src/project.ts";
import { Directory } from "../../cloud/src/adapters/workers-oauth/directory.ts";
import { ORGS, durableDirectory } from "../../cloud/src/auth/directory.ts";
import { browserStorage } from "../cloud/browser-storage.fixture.ts";
import { spawnCapture } from "../spawn-capture.ts";

setDefaultTimeout(60_000);

const bin = resolve(import.meta.dirname, "../../dist/bin/forge.js");
const admin = crypto.randomUUID();
const cwd = mkdtempSync(join(tmpdir(), "forge-remote-bind-"));
const databases: Database[] = [];
const storageOf = () => {
  const db = new Database(":memory:");
  databases.push(db);
  return { db, state: browserStorage(db) };
};
const directoryDb = storageOf();
const directoryObject = new Directory(directoryDb.state);
const directory = durableDirectory({
  idFromName: (name: string) => name,
  get: () => directoryObject,
});
const vars = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_V3_PROJECTS: "a,b,ghost",
  FORGE_CLOUD_ID_PREFIX: "work",
  V3_SEAL_KEY: Buffer.alloc(32, 9).toString("base64url"),
  PROJECTS: { idFromName: (name: string) => name },
};
const hosted = new Map(
  ["a", "b", "ghost"].map((name) => [
    name,
    new Project(
      { storage: storageOf().state.storage, id: { toString: () => name } },
      vars,
      { directory },
    ),
  ]),
);
const seen: { path: string; body: unknown }[] = [];
let stub: (() => Response) | undefined;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const text = await request.clone().text();
    seen.push({ path, body: text === "" ? undefined : JSON.parse(text) });
    if (stub !== undefined) return stub();
    if (request.headers.get("authorization") !== `Bearer ${admin}`)
      return new Response(null, { status: 401 });
    return hosted.get(path.split("/")[2]!)!.fetch(request);
  },
});

async function run(command: string, project: string, ...flags: string[]) {
  seen.length = 0;
  const child = await spawnCapture(
    "node",
    [
      bin,
      "remote",
      command,
      server.url.origin,
      "--project",
      project,
      "--admin-token-file",
      "admin",
      "--json",
      ...flags,
    ],
    { cwd, env: { ...process.env, FORGE_DAEMON: "0" } },
  );
  expect(child.stdout + child.stderr).not.toContain(admin);
  const reply = JSON.parse(child.stdout) as {
    ok: boolean;
    result?: Record<string, unknown>;
    error?: { code: string; message: string };
  };
  return { ...reply, message: reply.error?.message ?? "" };
}
const create = (project: string, slug: string) =>
  run("bind", project, "--create-org", slug);
const organization = async (project: string) =>
  (await run("status", project)).result?.organization;
const refusal =
  (status: number, code: string, message = "x") =>
  () =>
    Response.json({ ok: false, error: { code, message } }, { status });
const answer = (value: unknown) => () => Response.json({ ok: true, value });

beforeAll(async () => {
  if (process.platform === "win32")
    privateFileGuard(windowsPrivateFiles()).directory(cwd, true);
  writeFileSync(join(cwd, "admin"), admin, { mode: 0o600 });
  for (const name of ["a", "b"]) {
    const response = await hosted.get(name)!.fetch(
      new Request(`https://w.example/p/${name}/provision`, {
        method: "POST",
        body: "{}",
      }),
    );
    expect(response.status).toBe(200);
  }
});
afterAll(async () => {
  await server.stop(true);
  for (const db of databases) db.close();
  rmSync(cwd, { recursive: true, force: true });
});

test("binds against the hosted handlers, repeats safely and names each refusal", async () => {
  expect(await organization("a")).toEqual({ state: "unbound" });
  const first = await create("a", "acme");
  const orgId = String(first.result?.orgId);
  const org = { orgId, slug: "acme", assignmentGeneration: 1 };
  expect(first.result).toEqual({
    project: "a",
    ...org,
    changed: true,
    status: "set",
  });
  expect(seen).toEqual([
    {
      path: "/p/a/org/bind",
      body: { createSlug: "acme", expectedGeneration: 0 },
    },
  ]);
  expect(await organization("a")).toEqual({ state: "bound", ...org });
  const again = { project: "a", ...org, changed: false, status: "already set" };
  expect(await create("a", "acme")).toMatchObject({ ok: true, result: again });

  for (const [reply, code, message] of [
    [await create("a", "other"), "INPUT_CONFLICT", "already has another"],
    [await create("b", "acme"), "INPUT_CONFLICT", "already uses this slug"],
    [await create("b", "Not A Slug"), "INPUT_INVALID", "as invalid"],
    [
      await run("bind", "b", "--org", "org_missing"),
      "NOT_FOUND",
      "no organization with that id",
    ],
    [await create("ghost", "new"), "NOT_FOUND", "no such project"],
  ] as const) {
    expect(reply).toMatchObject({ ok: false, error: { code } });
    expect(reply.message).toContain(message);
    expect(seen).toHaveLength(1);
  }
  expect(await organization("b")).toEqual({ state: "unbound" });

  const joined = await run("bind", "b", "--org", orgId);
  expect(joined.result).toMatchObject({ project: "b", ...org, changed: true });
  expect(seen[0]?.body).toEqual({ orgId, expectedGeneration: 0 });
  directoryDb.db.run(`UPDATE ${ORGS} SET slug='Damaged Slug'`);
  expect(await organization("a")).toEqual({ state: "unavailable" });
});

test("neither, both or a token in place of a value is refused before any request", async () => {
  const both = ["--create-org", "acme", "--org", "org_a"];
  for (const flags of [[], both, ["--create-org", admin]]) {
    const reply = await run("bind", "a", ...flags);
    expect(reply).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
    expect(seen).toEqual([]);
  }
});

test("an older server, a refusal and an unclear answer each get one request and a clear message", async () => {
  const bound = {
    project: "a",
    orgId: "org_a",
    slug: "acme",
    assignmentGeneration: 1,
    changed: true,
  };
  try {
    for (const [reply, message] of [
      [refusal(404, "UNKNOWN_COMMAND"), "too old"],
      [refusal(401, "AUTH_INVALID", admin), "Check host and credential"],
      [
        refusal(
          409,
          "INPUT_CONFLICT",
          "The project had an organisation before",
        ),
        "had an organization before",
      ],
      [refusal(409, "INPUT_CONFLICT", admin), "forge remote status"],
    ] as const) {
      stub = reply;
      expect((await create("a", "acme")).message).toContain(message);
      expect(seen).toHaveLength(1);
    }
    for (const reply of [
      refusal(503, "UNAVAILABLE", admin),
      () => new Response(admin, { status: 502 }),
      () => Response.redirect(`${server.url.origin}/elsewhere`),
      answer({ ...bound, project: "b" }),
      answer({ ...bound, slug: "other" }),
      answer({ ...bound, assignmentGeneration: 0 }),
      answer({ ...bound, orgId: `org_${admin}` }),
      answer({ ...bound, changed: "yes" }),
    ]) {
      stub = reply;
      const unclear = await create("a", "acme");
      expect(unclear.message).toContain("same command again is safe");
      expect(seen).toHaveLength(1);
    }
    stub = answer(bound);
    const wrongOrg = await run("bind", "a", "--org", "org_b");
    expect(wrongOrg.message).toContain("same command again is safe");
  } finally {
    stub = undefined;
  }
});

test("status tells an older server from a malformed organization", async () => {
  const org = { orgId: "org_a", slug: "acme", assignmentGeneration: 2 };
  const status = {
    initialized: true,
    selected: true,
    v3: { coveredHead: 0, activated: false },
  };
  try {
    stub = answer(status);
    expect(await organization("a")).toEqual({ state: "not-reported" });
    stub = answer({
      ...status,
      organization: { state: "bound", ...org, extra: admin },
    });
    expect(await organization("a")).toEqual({ state: "bound", ...org });
    for (const organization of [
      null,
      "bound",
      { state: "other" },
      { state: "bound", slug: "acme" },
      { state: "bound", ...org, slug: "Not A Slug" },
      { state: "bound", ...org, assignmentGeneration: 1.5 },
      { state: "bound", ...org, orgId: `org_${admin}` },
    ]) {
      stub = answer({ ...status, organization });
      const reply = await run("status", "a");
      expect(reply.message).toBe("Invalid admin response.");
    }
  } finally {
    stub = undefined;
  }
});
