import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { expect, setSystemTime, test } from "bun:test";
import { createV3Host, type V3Call } from "../../cloud/src/serve-bridge.ts";
import {
  appendStreams,
  initializeStreams,
  readStreams,
  type StreamItem,
} from "../../cloud/src/stream-store.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { validateWithSchema } from "../../src/contract/schema.ts";
import {
  migrateCloudToServe,
  type RemoteMigrationJournalEntry,
} from "../../src/assembly/remote-migrate.ts";
import { conflict } from "../../src/assembly/remote-migrate-protocol.ts";
import { createCloudLogin } from "../../src/assembly/cloud-login.ts";
import { resolveCredential } from "../../src/assembly/cloud-credential.ts";
import {
  credentialStore,
  openCloudFiles,
} from "../../src/assembly/cloud-profile.ts";
import type { ForgeHandleStore } from "../../src/ports/secret-provider.ts";
import { statusOf } from "../../src/serve/errors.ts";
import { guardFixture, probe } from "../cloud/v3-project.fixture.ts";
import { makeDatabase, type TestDatabase } from "../serve/support.ts";

const timeout = 30_000;
const identity = "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d";
const otherIdentity = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const sourceSeal = "A".repeat(43);
const targetSeal = "B".repeat(43);
const sourceAdmin = "source-admin-secret";
const targetAdmin = "target-admin-secret";
type Host = ReturnType<typeof createV3Host>;
type Json = Record<string, unknown>;

interface Rig {
  readonly host: Host;
  readonly source: TestDatabase;
  readonly target: TestDatabase;
  readonly sourceToken: string;
  readonly fetch: typeof fetch;
  readonly calls: string[];
  close(): Promise<void>;
}

const admin = (
  db: TestDatabase,
  seal: string,
  route: string,
  method: string,
  body = "",
): V3Call => ({
  project: "proj",
  route,
  state: false,
  body,
  db,
  seal,
  auth: { kind: "admin" },
  now: Date.now(),
  method,
  search: "",
  presented: undefined,
});

async function checkpointed(host: Host, db: TestDatabase, seal: string) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const checkpoint = await host.handler(
      admin(db, seal, "test-v3/checkpoint", "POST", "{}"),
    );
    expect(checkpoint.status).toBe(200);
    if ((checkpoint.body as { value: { more: unknown } }).value.more !== true)
      return;
  }
  throw new Error("checkpoint did not finish");
}

async function command(
  host: Host,
  db: TestDatabase,
  seal: string,
  token: string,
  body: Json,
  project = "proj",
) {
  const granted = await host.tokens.authorize(db, seal, token, Date.now());
  try {
    return await host.handler({
      ...admin(db, seal, "command", "POST", JSON.stringify(body)),
      project,
      auth: {
        kind: "device",
        tokenId: granted.tokenId,
        device: granted.device,
        session: granted.session,
        expiresAt: granted.expiresAt,
      },
      presented: token,
    });
  } catch (error) {
    const failure =
      error instanceof ForgeFailure
        ? error.error
        : {
            code: "INTERNAL",
            message: "Internal error",
            retry: "never" as const,
          };
    return {
      status: statusOf(failure.code),
      body: { ok: false, error: failure },
    };
  }
}

async function populate(host: Host, db: TestDatabase, token: string) {
  const created = await command(host, db, sourceSeal, token, {
    requestId: "create",
    op: "issue.create",
    input: { title: "Portable" },
    context: { actor: { kind: "agent", id: "agent-1" } },
  });
  expect(created.status).toBe(200);
  const issueId = (created.body as { result: { id: string } }).result.id;
  const commented = await command(host, db, sourceSeal, token, {
    requestId: "comment",
    op: "issue.comment",
    input: { id: issueId, body: "A portable comment" },
    context: { actor: { kind: "agent", id: "agent-1" } },
  });
  expect(commented.status).toBe(200);
  const noted = await command(host, db, sourceSeal, token, {
    requestId: "memory",
    op: "memory.add",
    input: { text: "A portable memory", scope: "forge", tags: ["decision"] },
    context: { actor: { kind: "agent", id: "agent-1" } },
  });
  expect(noted.status).toBe(200);
  await checkpointed(host, db, sourceSeal);
  return issueId;
}

function failureBody(error: unknown): Response {
  const failure =
    error instanceof ForgeFailure
      ? error.error
      : { code: "INTERNAL", message: "Internal error", retry: "never" };
  return Response.json(
    { ok: false, error: failure },
    { status: statusOf(failure.code) },
  );
}

function hostFetch(
  host: Host,
  dbs: Record<
    string,
    {
      db: TestDatabase;
      seal: string;
      admin: string;
      devices: readonly string[];
    }
  >,
  calls: string[],
  fault?: (route: string, count: number) => void,
): typeof fetch {
  const counts = new Map<string, number>();
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    if (url.pathname === "/healthz") return Response.json({ ok: true });
    const parts = url.pathname.split("/");
    const key = `${url.origin}/${parts[2]}`;
    const route = parts.slice(3).join("/");
    const state = dbs[key];
    if (state === undefined)
      return Response.json({ ok: false }, { status: 404 });
    const count = (counts.get(route) ?? 0) + 1;
    counts.set(route, count);
    fault?.(route, count);
    const presented = String(
      (init?.headers as Record<string, string>).authorization ?? "",
    ).replace(/^Bearer /, "");
    const adminRoute = route !== "command";
    if (adminRoute && presented !== state.admin)
      return Response.json(
        {
          ok: false,
          error: {
            code: "AUTH_INVALID",
            message: "An admin token is required",
            retry: "never",
          },
        },
        { status: 401 },
      );
    if (!adminRoute && !state.devices.includes(presented))
      return Response.json(
        {
          ok: false,
          error: {
            code: "AUTH_INVALID",
            message: "Token is not valid",
            retry: "never",
          },
        },
        { status: 401 },
      );
    calls.push(`${key}/${route}`);
    try {
      const reply = await host.handler({
        project: parts[2]!,
        route,
        state: false,
        body: typeof init?.body === "string" ? init.body : "",
        db: state.db,
        seal: state.seal,
        auth: adminRoute
          ? { kind: "admin" }
          : {
              kind: "device",
              tokenId: "token",
              device: "laptop",
              session: "s1",
              expiresAt: Date.now() + 1000,
            },
        now: Date.now(),
        method: init?.method ?? "GET",
        search: url.search,
        presented,
        ...(init?.headers &&
        "x-forge-manifest-digest" in (init.headers as Record<string, string>)
          ? {
              manifestDigest: (init.headers as Record<string, string>)[
                "x-forge-manifest-digest"
              ],
            }
          : {}),
      });
      if (reply.stream !== undefined)
        return new Response(reply.stream, {
          status: reply.status,
          ...(reply.headers === undefined ? {} : { headers: reply.headers }),
        });
      return Response.json(reply.body, { status: reply.status });
    } catch (error) {
      return failureBody(error);
    }
  }) as typeof fetch;
}

async function createRig(
  fault?: (route: string, count: number) => void,
  origins = { source: "http://source.test", target: "http://target.test" },
  targetProject = "proj",
): Promise<Rig> {
  const host = createV3Host();
  const source = makeDatabase();
  const target = makeDatabase();
  const calls: string[] = [];
  const provision = await host.handler(
    admin(
      source,
      sourceSeal,
      "provision",
      "POST",
      JSON.stringify({ projectIdentity: identity }),
    ),
  );
  expect(provision.status).toBe(200);
  const issued = await host.tokens.issue(
    source,
    sourceSeal,
    { device: "laptop", session: "s1", ttlMs: 3_600_000 },
    Date.now(),
  );
  const fetcher = hostFetch(
    host,
    {
      [`${origins.source}/proj`]: {
        db: source,
        seal: sourceSeal,
        admin: sourceAdmin,
        devices: [issued.token],
      },
      [`${origins.target}/${targetProject}`]: {
        db: target,
        seal: targetSeal,
        admin: targetAdmin,
        devices: [],
      },
    },
    calls,
    fault,
  );
  return {
    host,
    source,
    target,
    sourceToken: issued.token,
    fetch: fetcher,
    calls,
    async close() {
      await host.close();
      source.close();
      target.close();
    },
  };
}

const migrationInput = (rig: Rig) => ({
  checkout: { identity, origin: "http://source.test", project: "proj" },
  source: {
    origin: "http://source.test",
    project: "proj",
    adminToken: sourceAdmin,
  },
  target: {
    origin: "http://target.test",
    project: "proj",
    adminToken: targetAdmin,
  },
  journal: memoryJournal().journal,
  fetch: rig.fetch,
  wait: () => Promise.resolve(),
});

function memoryJournal() {
  let entry: RemoteMigrationJournalEntry | undefined;
  return {
    read: () => entry,
    journal: {
      read: () => entry,
      write(next: RemoteMigrationJournalEntry) {
        entry = next;
      },
    },
  };
}

function loseResponse(
  fetcher: typeof fetch,
  origin: string,
  route: string,
): typeof fetch {
  let lost = false;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await fetcher(input, init);
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    if (!lost && url.origin === origin && url.pathname === `/p/proj/${route}`) {
      lost = true;
      throw new Error("injected lost reply");
    }
    return response;
  }) as typeof fetch;
}

test(
  "cloud to serve migration keeps issues comments and memory and holds source writes",
  async () => {
    const rig = await createRig();
    try {
      const issueId = await populate(rig.host, rig.source, rig.sourceToken);
      const result = await migrateCloudToServe(migrationInput(rig));
      expect(result).toMatchObject({
        status: "migrated",
        projectIdentity: identity,
      });
      expect(JSON.stringify(result)).not.toContain(sourceAdmin);
      expect(JSON.stringify(result)).not.toContain(targetAdmin);
      expect(JSON.stringify(result)).not.toContain(rig.sourceToken);
      const refused = await command(
        rig.host,
        rig.source,
        sourceSeal,
        rig.sourceToken,
        {
          requestId: "after-stop",
          op: "issue.create",
          input: { title: "Too late" },
          context: { actor: { kind: "agent", id: "agent-1" } },
        },
      );
      expect(refused.status).toBe(409);
      expect((refused.body as { error: { code: string } }).error.code).toBe(
        "INPUT_CONFLICT",
      );
      const targetDevice = await rig.host.tokens.issue(
        rig.target,
        targetSeal,
        { device: "laptop", session: "s1", ttlMs: 3_600_000 },
        Date.now(),
      );
      const shown = await command(
        rig.host,
        rig.target,
        targetSeal,
        targetDevice.token,
        {
          requestId: "show",
          op: "issue.show",
          input: { id: issueId },
          context: { actor: { kind: "agent", id: "agent-1" } },
        },
      );
      expect(shown.status).toBe(200);
      expect((shown.body as { result: { title: string } }).result.title).toBe(
        "Portable",
      );
      const comments = await command(
        rig.host,
        rig.target,
        targetSeal,
        targetDevice.token,
        {
          requestId: "comments",
          op: "issue.comments",
          input: { id: issueId },
          context: { actor: { kind: "agent", id: "agent-1" } },
        },
      );
      expect(comments.status).toBe(200);
      expect(JSON.stringify(comments.body)).toContain("A portable comment");
      const memory = await command(
        rig.host,
        rig.target,
        targetSeal,
        targetDevice.token,
        {
          requestId: "memory-show",
          op: "memory.show",
          input: { id: "note-1" },
          context: { actor: { kind: "agent", id: "agent-1" } },
        },
      );
      expect(memory.status).toBe(200);
      expect((memory.body as { result: { text: string } }).result.text).toBe(
        "A portable memory",
      );
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "an activated source awaiting promotion is refused before any write",
  async () => {
    const rig = await createRig();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const input = migrationInput(rig);
      const staged = await migrateCloudToServe({
        ...input,
        journal: {
          read: () => undefined,
          write() {
            throw new Error("stop before promotion");
          },
        },
      }).catch((error: unknown) => error);
      expect(staged).toBeInstanceOf(ForgeFailure);
      expect((staged as ForgeFailure).error.message).toContain(
        "target is restored but not promoted",
      );
      const source = input.target;
      const target = { ...input.target, origin: "http://next.test" };
      const writes: string[] = [];
      const recording = (async (
        request: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(request instanceof Request ? request.url : request);
        if (init?.method !== "GET") writes.push(`${init?.method} ${url.href}`);
        if (url.href === `${target.origin}/p/proj/restore/verify`)
          return Response.json({
            ok: true,
            value: { activated: false, pin: null },
          });
        return rig.fetch(request, init);
      }) as typeof fetch;
      const failure = await migrateCloudToServe({
        ...input,
        checkout: { identity, origin: source.origin, project: source.project },
        source,
        target,
        fetch: recording,
        exportTimeoutMs: 0,
      }).catch((error: unknown) => error);
      expect(writes).toEqual([]);
      expect(input.journal.read()).toBeUndefined();
      expect(failure).toBeInstanceOf(ForgeFailure);
      const { code, repair } = (failure as ForgeFailure).error;
      expect(code).toBe("INPUT_CONFLICT");
      expect(repair).toContain("Finish promoting");
      expect(repair).not.toContain("release");
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "a non-empty target is refused before the source is held",
  async () => {
    const rig = await createRig();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      await rig.host.tokens.issue(
        rig.target,
        targetSeal,
        { device: "other", session: "s1", ttlMs: 3_600_000 },
        Date.now(),
      );
      const failure = await migrateCloudToServe(migrationInput(rig)).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ error: { code: "INPUT_CONFLICT" } });
      const write = await command(
        rig.host,
        rig.source,
        sourceSeal,
        rig.sourceToken,
        {
          requestId: "still-running",
          op: "issue.create",
          input: { title: "Still running" },
          context: { actor: { kind: "agent", id: "agent-1" } },
        },
      );
      expect(write.status).toBe(200);
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "a wrong project identity is refused without a migration result",
  async () => {
    const rig = await createRig();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const input = migrationInput(rig);
      const failure = await migrateCloudToServe({
        ...input,
        checkout: { ...input.checkout, identity: otherIdentity },
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ForgeFailure);
      expect(JSON.stringify(failure)).not.toContain(sourceAdmin);
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "an interrupted upload continues on rerun without duplicating pages",
  async () => {
    let armed = true;
    const rig = await createRig((route, count) => {
      if (armed && route === "restore" && count === 2) {
        armed = false;
        throw new Error("injected upload interruption");
      }
    });
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const first = await migrateCloudToServe(migrationInput(rig)).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(first).toBeInstanceOf(Error);
      const result = await migrateCloudToServe(migrationInput(rig));
      expect(result.status).toBe("migrated");
      expect(
        rig.calls.filter((call) => call.endsWith("/restore")).length,
      ).toBeGreaterThan(result.pages);
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "a lost promote reply reruns only the resume with the journal digest",
  async () => {
    const rig = await createRig();
    const journal = memoryJournal();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const first = await migrateCloudToServe({
        ...migrationInput(rig),
        journal: journal.journal,
        fetch: loseResponse(rig.fetch, "http://target.test", "restore/promote"),
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(first).toBeInstanceOf(ForgeFailure);
      expect((first as ForgeFailure).error.repair).toContain(
        "http://target.test/p/proj may already be accepting writes",
      );
      const entry = journal.read();
      expect(entry).toMatchObject({ projectIdentity: identity });
      const at = rig.calls.length;
      const result = await migrateCloudToServe({
        ...migrationInput(rig),
        journal: journal.journal,
      });
      expect(result.activationDigest).toBe(entry!.activationDigest);
      const rerun = rig.calls.slice(at);
      expect(rerun.filter((call) => call.endsWith("/restore"))).toEqual([]);
      expect(rerun.filter((call) => call.endsWith("/restore/promote"))).toEqual(
        [],
      );
      expect(
        rerun.filter((call) => call.endsWith("/restore/resume")),
      ).toHaveLength(1);
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "a journal naming another target refuses a second migration before any network call",
  async () => {
    const rig = await createRig();
    const journal = memoryJournal();
    try {
      journal.journal.write({
        sourceOrigin: "http://source.test",
        sourceProject: "proj",
        targetOrigin: "http://earlier.test",
        targetProject: "proj",
        projectIdentity: identity,
        envelopeDigest: `sha256:${"a".repeat(64)}`,
        activationDigest: `sha256:${"b".repeat(64)}`,
      });
      const failure = await migrateCloudToServe({
        ...migrationInput(rig),
        journal: journal.journal,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ForgeFailure);
      expect((failure as ForgeFailure).error.code).toBe("INPUT_CONFLICT");
      expect((failure as ForgeFailure).error.message).toContain(
        "http://earlier.test/p/proj may already be live",
      );
      expect(rig.calls).toEqual([]);
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "stopping before resume reruns only the resume with the journal digest",
  async () => {
    let armed = true;
    const rig = await createRig((route, count) => {
      if (armed && route === "restore/resume" && count === 1) {
        armed = false;
        throw new Error("injected stop before resume");
      }
    });
    const journal = memoryJournal();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const first = await migrateCloudToServe({
        ...migrationInput(rig),
        journal: journal.journal,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(first).toBeInstanceOf(ForgeFailure);
      const entry = journal.read();
      expect(entry).toMatchObject({ projectIdentity: identity });
      const at = rig.calls.length;
      const result = await migrateCloudToServe({
        ...migrationInput(rig),
        journal: journal.journal,
      });
      expect(result.activationDigest).toBe(entry!.activationDigest);
      const rerun = rig.calls.slice(at);
      expect(rerun.filter((call) => call.endsWith("/restore"))).toEqual([]);
      expect(rerun.filter((call) => call.endsWith("/restore/promote"))).toEqual(
        [],
      );
      expect(
        rerun.filter((call) => call.endsWith("/restore/resume")),
      ).toHaveLength(1);
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "a lost resume reply succeeds on rerun after the receipt expires",
  async () => {
    const start = Date.parse("2026-12-15T04:00:00.000Z");
    setSystemTime(start);
    const rig = await createRig();
    const journal = memoryJournal();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const first = await migrateCloudToServe({
        ...migrationInput(rig),
        journal: journal.journal,
        fetch: loseResponse(rig.fetch, "http://target.test", "restore/resume"),
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(first).toBeInstanceOf(ForgeFailure);
      expect((first as ForgeFailure).error.repair).toContain(
        "http://target.test/p/proj may already be accepting writes",
      );
      const entry = journal.read();
      expect(entry).toMatchObject({ projectIdentity: identity });
      setSystemTime(start + 601_000);
      const result = await migrateCloudToServe({
        ...migrationInput(rig),
        journal: journal.journal,
      });
      expect(result).toMatchObject({
        status: "migrated",
        activationDigest: entry!.activationDigest,
      });
    } finally {
      setSystemTime();
      await rig.close();
    }
  },
  timeout,
);

test(
  "changing the source after release conflicts with the journaled export",
  async () => {
    const rig = await createRig();
    const journal = memoryJournal();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const input = { ...migrationInput(rig), journal: journal.journal };
      expect((await migrateCloudToServe(input)).status).toBe("migrated");
      const released = await rig.host.handler(
        admin(
          rig.source,
          sourceSeal,
          "hold",
          "POST",
          JSON.stringify({ action: "release" }),
        ),
      );
      expect(released.status).toBe(200);
      const write = await command(
        rig.host,
        rig.source,
        sourceSeal,
        rig.sourceToken,
        {
          requestId: "after-release",
          op: "issue.create",
          input: { title: "After release" },
          context: { actor: { kind: "agent", id: "agent-1" } },
        },
      );
      expect(write.status).toBe(200);
      await checkpointed(rig.host, rig.source, sourceSeal);
      const failure = await migrateCloudToServe(input).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({
        error: {
          code: "INPUT_CONFLICT",
          message: "The source export changed after the target restore started",
        },
      });
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "an unreachable or malformed target at preflight never holds the source",
  async () => {
    for (const mode of ["unreachable", "malformed"] as const) {
      const rig = await createRig();
      try {
        const blocking = (async (
          input: string | URL | Request,
          init?: RequestInit,
        ) => {
          const url = new URL(
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url,
          );
          if (
            url.origin === "http://target.test" &&
            url.pathname === "/p/proj/restore/verify"
          ) {
            if (mode === "unreachable") throw new Error("injected outage");
            return Response.json({ ok: true, value: { unexpected: true } });
          }
          return rig.fetch(input, init);
        }) as typeof fetch;
        const failure = await migrateCloudToServe({
          ...migrationInput(rig),
          fetch: blocking,
        }).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure).toMatchObject({ error: { code: "UNAVAILABLE" } });
        expect(rig.calls.some((call) => call.endsWith("/hold"))).toBe(false);
      } finally {
        await rig.close();
      }
    }
  },
  timeout,
);

test.each(["forge serve", "Forge Cloud"] as const)(
  "a client is stopped before it writes to its target when the source on %s is reserved for another move",
  async (kind) => {
    const rig = await createRig();
    const cloud = guardFixture({
      FORGE_CLOUD_PROJECT: "a",
      FORGE_CLOUD_ID_PREFIX: "forge",
    });
    const holdUrl = "http://source.test/p/proj/hold";
    const fetcher = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) =>
      kind === "Forge Cloud" && input === holdUrl
        ? cloud.fetch(
            new Request("https://fixture.example/p/a/hold", {
              method: "POST",
              body: init?.body as string,
            }),
          )
        : rig.fetch(input, init)) as typeof fetch;
    const holdRows = () =>
      ["cloud_v3_hold", "cloud_v3_hold_move"].map((table) =>
        kind === "Forge Cloud"
          ? cloud.db.query(`SELECT * FROM ${table}`).all()
          : rig.source.all(`SELECT * FROM ${table}`),
      );
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      expect((await cloud.send(probe, {})).status).toBe(200);
      const move = {
        id: otherIdentity,
        origin: "https://reserved.example",
        project: "moved",
      };
      const reserved = await fetcher(holdUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${sourceAdmin}` },
        body: JSON.stringify({ action: "hold", move }),
      });
      expect(reserved.status).toBe(200);
      const before = holdRows();
      rig.calls.length = 0;
      const failure = await migrateCloudToServe({
        ...migrationInput(rig),
        fetch: fetcher,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(rig.calls.filter((call) => !call.endsWith("/hold"))).toEqual([
        "http://target.test/proj/restore/verify",
        "http://source.test/proj/restore/verify",
      ]);
      expect(failure).toBeInstanceOf(ForgeFailure);
      const { code, message } = (failure as ForgeFailure).error;
      expect(code).toBe("INPUT_CONFLICT");
      expect(message).toStartWith("The project is reserved for ");
      expect(holdRows()).toEqual(before);
    } finally {
      cloud.db.close();
      await rig.close();
    }
  },
  timeout,
);

test(
  "a lost hold reply includes the source release instruction",
  async () => {
    const rig = await createRig();
    try {
      const failure = await migrateCloudToServe({
        ...migrationInput(rig),
        fetch: loseResponse(rig.fetch, "http://source.test", "hold"),
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ForgeFailure);
      expect((failure as ForgeFailure).error.repair).not.toContain(
        "may already be accepting writes",
      );
      expect((failure as ForgeFailure).error.repair).toContain(
        '{"action":"release"}',
      );
      expect(JSON.stringify(failure)).not.toContain(sourceAdmin);
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "a tampered page stops before promotion and leaves the binding bytes unchanged",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-remote-migrate-"));
    const binding = join(dir, "cloud.json");
    writeFileSync(binding, '{"schema":1}\n');
    const before = readFileSync(binding);
    let tampered = false;
    const rig = await createRig();
    const base = rig.fetch;
    const wrapping = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (
        !tampered &&
        typeof init?.body === "string" &&
        init.body.includes('"page":1')
      ) {
        tampered = true;
        init = {
          ...init,
          body: init.body.replace(
            /"body":"([^"\\]|\\.)*"/,
            '"body":"tampered"',
          ),
        };
      }
      return base(input, init);
    }) as typeof fetch;
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const failure = await migrateCloudToServe({
        ...migrationInput(rig),
        fetch: wrapping,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect((failure as ForgeFailure).error.repair).toContain(
        '{"action":"release"}',
      );
      expect(JSON.stringify(failure)).not.toContain(sourceAdmin);
      expect(readFileSync(binding)).toEqual(before);
      const promoted = rig.target.get(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name='cloud_v3_commits'",
      );
      expect(promoted).toBeUndefined();
    } finally {
      await rig.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  timeout,
);

test(
  "an export that is not checkpointed yet is retried within the bounded wait",
  async () => {
    const rig = await createRig();
    let refused = 0;
    const delaying = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      if (url.pathname === "/p/proj/export" && refused === 0) {
        refused += 1;
        return Response.json(
          {
            ok: false,
            error: {
              code: "INPUT_CONFLICT",
              message:
                "Cloud v3 export requires a completed checkpoint: commits follow the covered head",
              retry: "reconcile_first",
            },
          },
          { status: 409 },
        );
      }
      return rig.fetch(input, init);
    }) as typeof fetch;
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const result = await migrateCloudToServe({
        ...migrationInput(rig),
        fetch: delaying,
      });
      expect(result.status).toBe("migrated");
      expect(refused).toBe(1);
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "a failed journal write stops before promotion and the same migration rerun finishes",
  async () => {
    const rig = await createRig();
    let entry: RemoteMigrationJournalEntry | undefined;
    let failWrite = true;
    const journal = {
      read: () => entry,
      write(next: RemoteMigrationJournalEntry) {
        if (failWrite)
          throw new Error(
            "injected ENOSPC while writing sensitive journal bytes",
          );
        entry = next;
      },
    };
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const input = { ...migrationInput(rig), journal };
      const failure = await migrateCloudToServe(input).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ForgeFailure);
      expect((failure as ForgeFailure).error).toMatchObject({
        code: "UNAVAILABLE",
      });
      expect((failure as ForgeFailure).error.message).toContain(
        "target is restored but not promoted",
      );
      expect((failure as ForgeFailure).error.message).toContain(
        "rerunning the same command is safe",
      );
      expect((failure as ForgeFailure).error.repair).toContain(
        '{"action":"release"}',
      );
      expect(String(failure)).not.toContain("sensitive journal bytes");
      expect(JSON.stringify(failure)).not.toContain(sourceAdmin);
      expect(JSON.stringify(failure)).not.toContain(targetAdmin);
      expect(rig.calls.some((call) => call.endsWith("/restore/promote"))).toBe(
        false,
      );
      expect(rig.calls.some((call) => call.endsWith("/restore/resume"))).toBe(
        false,
      );
      failWrite = false;
      const result = await migrateCloudToServe(input);
      expect(result.status).toBe("migrated");
      expect(entry).toMatchObject({ projectIdentity: identity });
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "an abort after the source hold stays cancelled and keeps the release guidance",
  async () => {
    const rig = await createRig();
    const controller = new AbortController();
    const delaying = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      if (url.pathname === "/p/proj/export")
        return Response.json(
          {
            ok: false,
            error: {
              code: "INPUT_CONFLICT",
              message:
                "Cloud v3 export requires a completed checkpoint: commits follow the covered head",
              retry: "reconcile_first",
            },
          },
          { status: 409 },
        );
      return rig.fetch(input, init);
    }) as typeof fetch;
    try {
      const failure = await migrateCloudToServe({
        ...migrationInput(rig),
        fetch: delaying,
        signal: controller.signal,
        wait: () => {
          controller.abort();
          return Promise.reject(new Error("aborted"));
        },
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ForgeFailure);
      expect((failure as ForgeFailure).error.code).toBe("INVOCATION_CANCELLED");
      expect((failure as ForgeFailure).error.repair).toContain(
        '{"action":"release"}',
      );
    } finally {
      await rig.close();
    }
  },
  timeout,
);

const cliOrigins = {
  source: "http://192.168.30.10:8787",
  target: "http://192.168.30.20:8787",
};

function memoryHandles(): ForgeHandleStore {
  const values = new Map<string, string>();
  return {
    backend: "memory",
    get: (name) => Promise.resolve(values.get(name)),
    set: (name, value) => {
      values.set(name, value);
      return Promise.resolve(true);
    },
    delete: (name) => {
      values.delete(name);
      return Promise.resolve(true);
    },
  };
}

async function seedCredential(
  checkout: ReturnType<typeof cliCheckout>,
  handles: ForgeHandleStore,
  origin: string,
  id: string,
): Promise<void> {
  await credentialStore(openCloudFiles(checkout.home), { handles }).save({
    origin,
    identity,
    project: "proj",
    localDevice: "dev-1",
    device: "dev-1",
    id,
    token: `fct_${id}.${"C".repeat(43)}`,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
}

function cliCheckout() {
  const dir = mkdtempSync(join(tmpdir(), "forge-remote-migrate-cli-"));
  const root = join(dir, "project");
  const home = join(dir, "home");
  const deviceRoot = join(dir, "device");
  mkdirSync(join(root, ".forge"), { recursive: true });
  mkdirSync(home);
  mkdirSync(deviceRoot);
  writeFileSync(
    join(root, ".forge", "project.json"),
    `${JSON.stringify({ schema: 1, id: identity })}\n`,
  );
  writeFileSync(
    join(root, ".forge", "cloud.json"),
    `${JSON.stringify({ schema: 1, identity, origin: cliOrigins.source, project: "proj" }, null, 2)}\n`,
  );
  writeFileSync(join(root, "source-admin.txt"), sourceAdmin);
  writeFileSync(join(root, "target-admin.txt"), targetAdmin);
  return {
    dir,
    root,
    home,
    deviceRoot,
    journalPath: join(root, ".forge", "remote-migrate.json"),
    bindingPath: join(root, ".forge", "cloud.json"),
    localBindingPath: join(root, ".forge", "local.json"),
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function cliService(
  checkout: ReturnType<typeof cliCheckout>,
  rig: Rig,
  handles: ForgeHandleStore,
  fetcher: typeof fetch = rig.fetch,
  device = "dev-1",
  session?: string,
) {
  return createCloudLogin({
    root: checkout.root,
    home: checkout.home,
    deviceRoot: checkout.deviceRoot,
    env: {
      FORGE_DEVICE_ID: device,
      FORGE_NO_BROWSER: "1",
      ...(session === undefined ? {} : { FORGE_SESSION: session }),
    },
    signal: new AbortController().signal,
    fetch: fetcher,
    handles,
    readTokenFile: (path) => readFileSync(path, "utf8"),
  });
}

const cliInput = {
  url: cliOrigins.target,
  sourceAdminTokenFile: "source-admin.txt",
  targetAdminTokenFile: "target-admin.txt",
};

test.each([
  ["dev-1", "dev-1"],
  [
    "person@example.com",
    `device-${createHash("sha256").update("person@example.com").digest("hex")}`,
  ],
])(
  "remote migrate reports device %s only on the hold, in its login form",
  async (local, wire) => {
    const rig = await createRig(undefined, cliOrigins);
    const checkout = cliCheckout();
    const reported: [string, string, unknown][] = [];
    const recording = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = input instanceof Request ? input.url : String(input);
      const device = new Headers(init?.headers).get("x-forge-hold-device");
      if (device !== null) reported.push([url, device, init?.body]);
      return rig.fetch(input, init);
    }) as typeof fetch;
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const handles = memoryHandles();
      await cliService(checkout, rig, handles, recording, local).remoteMigrate(
        cliInput,
      );
      expect(reported).toEqual([
        [`${cliOrigins.source}/p/proj/hold`, wire, '{"action":"hold"}'],
      ]);
    } finally {
      await rig.close();
      checkout.close();
    }
  },
  timeout,
);

test(
  "remote migrate switches the binding and credential to the serve host after verification",
  async () => {
    const rig = await createRig(undefined, cliOrigins);
    const checkout = cliCheckout();
    try {
      const issueId = await populate(rig.host, rig.source, rig.sourceToken);
      const handles = memoryHandles();
      const result = await cliService(checkout, rig, handles).remoteMigrate(
        cliInput,
      );
      expect(result).toMatchObject({
        status: "migrated",
        projectIdentity: identity,
        origin: cliOrigins.target,
        project: "proj",
        device: "dev-1",
        transport: "direct",
      });
      if (result.status !== "migrated") throw new Error("expected a migration");
      expect(result.tokenId).toMatch(/^[0-9a-f]{16}$/);
      const tokenTtl = Date.parse(result.expiresAt) - Date.now();
      expect(tokenTtl).toBeGreaterThan(604_799_000);
      expect(tokenTtl).toBeLessThanOrEqual(604_800_000);
      expect(existsSync(checkout.journalPath)).toBe(false);
      const shown = JSON.stringify(result);
      expect(shown).not.toContain(sourceAdmin);
      expect(shown).not.toContain(targetAdmin);
      expect(JSON.parse(readFileSync(checkout.bindingPath, "utf8"))).toEqual({
        schema: 1,
        identity,
        origin: cliOrigins.source,
        project: "proj",
      });
      expect(
        JSON.parse(readFileSync(checkout.localBindingPath, "utf8")),
      ).toEqual({
        schema: 1,
        identity,
        origin: cliOrigins.target,
        project: "proj",
      });
      const store = credentialStore(openCloudFiles(checkout.home), {
        handles,
      });
      const found = await resolveCredential(
        store,
        { origin: cliOrigins.target, identity, project: "proj" },
        Date.now(),
      );
      expect(found.token).toMatch(/^fct_/);
      expect(typeof found.session).toBe("string");
      expect(JSON.stringify(result)).not.toContain(found.token);
      const shownIssue = await command(
        rig.host,
        rig.target,
        targetSeal,
        found.token,
        {
          requestId: "minted-show",
          op: "issue.show",
          input: { id: issueId },
          context: { actor: { kind: "agent", id: "agent-1" } },
        },
      );
      expect(shownIssue.status).toBe(200);
      expect(
        (shownIssue.body as { result: { title: string } }).result.title,
      ).toBe("Portable");
      expect(
        store.lookup(
          { origin: cliOrigins.source, identity, project: "proj" },
          Date.now(),
        ),
      ).toBeUndefined();
      const write = await command(
        rig.host,
        rig.source,
        sourceSeal,
        rig.sourceToken,
        {
          requestId: "after-switch",
          op: "issue.create",
          input: { title: "Too late" },
          context: { actor: { kind: "agent", id: "agent-1" } },
        },
      );
      expect(write.status).toBe(409);
    } finally {
      await rig.close();
      checkout.close();
    }
  },
  timeout,
);

for (const [name, configured, sent] of [
  ["the default CLI session", undefined, "local-cli"],
  ["a configured session", "lane-7", "lane-7"],
] as const)
  test(
    `after remote migrate a normal command from ${name} is accepted`,
    async () => {
      const rig = await createRig(undefined, cliOrigins);
      const checkout = cliCheckout();
      try {
        const issueId = await populate(rig.host, rig.source, rig.sourceToken);
        const handles = memoryHandles();
        await cliService(
          checkout,
          rig,
          handles,
          rig.fetch,
          "dev-1",
          configured,
        ).remoteMigrate(cliInput);
        const found = await resolveCredential(
          credentialStore(openCloudFiles(checkout.home), { handles }),
          { origin: cliOrigins.target, identity, project: "proj" },
          Date.now(),
        );
        const shown = await command(
          rig.host,
          rig.target,
          targetSeal,
          found.token,
          {
            requestId: "cli-show",
            op: "issue.show",
            input: { id: issueId },
            context: {
              actor: { kind: "human", id: "local-cli" },
              session: {
                id: sent,
                harness: "local-cli",
                agent: "local-cli",
              },
            },
          },
        );
        expect(shown.body).toMatchObject({ result: { title: "Portable" } });
        expect(shown.status).toBe(200);
      } finally {
        await rig.close();
        checkout.close();
      }
    },
    timeout,
  );

test(
  "remote migrate refuses an unusable session before contacting either host",
  async () => {
    const rig = await createRig(undefined, cliOrigins);
    const checkout = cliCheckout();
    try {
      const failure = await cliService(
        checkout,
        rig,
        memoryHandles(),
        rig.fetch,
        "dev-1",
        "not a session",
      )
        .remoteMigrate(cliInput)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect((failure as ForgeFailure).error.code).toBe("INPUT_INVALID");
      expect((failure as ForgeFailure).error.message).toContain(
        "FORGE_SESSION",
      );
      expect(rig.calls).toEqual([]);
    } finally {
      await rig.close();
      checkout.close();
    }
  },
  timeout,
);

test(
  "remote migrate to a different project name ends with the new binding",
  async () => {
    const rig = await createRig(undefined, cliOrigins, "other");
    const checkout = cliCheckout();
    try {
      const issueId = await populate(rig.host, rig.source, rig.sourceToken);
      const handles = memoryHandles();
      const result = await cliService(checkout, rig, handles).remoteMigrate({
        ...cliInput,
        project: "other",
      });
      expect(result).toMatchObject({
        status: "migrated",
        project: "other",
        targetProject: "other",
      });
      expect(
        JSON.parse(readFileSync(checkout.localBindingPath, "utf8")),
      ).toEqual({
        schema: 1,
        identity,
        origin: cliOrigins.target,
        project: "other",
      });
      const found = await resolveCredential(
        credentialStore(openCloudFiles(checkout.home), { handles }),
        { origin: cliOrigins.target, identity, project: "other" },
        Date.now(),
      );
      const shownIssue = await command(
        rig.host,
        rig.target,
        targetSeal,
        found.token,
        {
          requestId: "renamed-show",
          op: "issue.show",
          input: { id: issueId },
          context: { actor: { kind: "agent", id: "agent-1" } },
        },
        "other",
      );
      expect(shownIssue.status).toBe(200);
      expect(existsSync(checkout.journalPath)).toBe(false);
    } finally {
      await rig.close();
      checkout.close();
    }
  },
  timeout,
);

test(
  "a remote migrate rerun after a lost promote reply uses the checkout journal",
  async () => {
    const rig = await createRig(undefined, cliOrigins);
    const checkout = cliCheckout();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const handles = memoryHandles();
      const first = await cliService(
        checkout,
        rig,
        handles,
        loseResponse(rig.fetch, cliOrigins.target, "restore/promote"),
      )
        .remoteMigrate(cliInput)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(first).toBeInstanceOf(ForgeFailure);
      expect(existsSync(checkout.journalPath)).toBe(true);
      expect(
        JSON.parse(readFileSync(checkout.bindingPath, "utf8")),
      ).toMatchObject({
        origin: cliOrigins.source,
      });
      const result = await cliService(checkout, rig, handles).remoteMigrate(
        cliInput,
      );
      expect(result.status).toBe("migrated");
      expect(existsSync(checkout.journalPath)).toBe(false);
      expect(
        JSON.parse(readFileSync(checkout.localBindingPath, "utf8")),
      ).toMatchObject({
        origin: cliOrigins.target,
      });
      expect(
        await resolveCredential(
          credentialStore(openCloudFiles(checkout.home), { handles }),
          { origin: cliOrigins.target, identity, project: "proj" },
          Date.now(),
        ),
      ).toMatchObject({ device: "dev-1" });
    } finally {
      await rig.close();
      checkout.close();
    }
  },
  timeout,
);

test(
  "a remote migrate rerun stopped before resume uses the checkout journal",
  async () => {
    let armed = true;
    const rig = await createRig((route, count) => {
      if (armed && route === "restore/resume" && count === 1) {
        armed = false;
        throw new Error("injected stop before resume");
      }
    }, cliOrigins);
    const checkout = cliCheckout();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const handles = memoryHandles();
      const first = await cliService(checkout, rig, handles)
        .remoteMigrate(cliInput)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(first).toBeInstanceOf(ForgeFailure);
      expect(existsSync(checkout.journalPath)).toBe(true);
      const result = await cliService(checkout, rig, handles).remoteMigrate(
        cliInput,
      );
      expect(result.status).toBe("migrated");
      expect(existsSync(checkout.journalPath)).toBe(false);
      expect(
        JSON.parse(readFileSync(checkout.localBindingPath, "utf8")),
      ).toMatchObject({
        origin: cliOrigins.target,
      });
    } finally {
      await rig.close();
      checkout.close();
    }
  },
  timeout,
);

test(
  "a remote migrate rerun after a lost resume reply outlives the receipt",
  async () => {
    const start = Date.parse("2026-12-15T06:00:00.000Z");
    setSystemTime(start);
    const rig = await createRig(undefined, cliOrigins);
    const checkout = cliCheckout();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const handles = memoryHandles();
      const first = await cliService(
        checkout,
        rig,
        handles,
        loseResponse(rig.fetch, cliOrigins.target, "restore/resume"),
      )
        .remoteMigrate(cliInput)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(first).toBeInstanceOf(ForgeFailure);
      expect(existsSync(checkout.journalPath)).toBe(true);
      setSystemTime(start + 601_000);
      const result = await cliService(checkout, rig, handles).remoteMigrate(
        cliInput,
      );
      expect(result.status).toBe("migrated");
      expect(existsSync(checkout.journalPath)).toBe(false);
      expect(
        JSON.parse(readFileSync(checkout.localBindingPath, "utf8")),
      ).toMatchObject({
        origin: cliOrigins.target,
      });
    } finally {
      setSystemTime();
      await rig.close();
      checkout.close();
    }
  },
  timeout,
);

test(
  "a migration failure after the hold leaves the local remote unchanged and names the release call",
  async () => {
    let armed = true;
    const rig = await createRig((route, count) => {
      if (armed && route === "restore" && count === 2) {
        armed = false;
        throw new Error("injected upload interruption");
      }
    }, cliOrigins);
    const checkout = cliCheckout();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const before = readFileSync(checkout.bindingPath);
      const failure = await cliService(checkout, rig, memoryHandles())
        .remoteMigrate(cliInput)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(failure).toBeInstanceOf(ForgeFailure);
      const repair = (failure as ForgeFailure).error.repair ?? "";
      expect(repair).toContain(`POST ${cliOrigins.source}/p/proj/hold`);
      expect(repair).toContain('{"action":"release"}');
      expect(JSON.stringify(failure)).not.toContain(sourceAdmin);
      expect(JSON.stringify(failure)).not.toContain(targetAdmin);
      expect(readFileSync(checkout.bindingPath)).toEqual(before);
      expect(
        credentialStore(openCloudFiles(checkout.home), {
          handles: memoryHandles(),
        }).lookup(
          { origin: cliOrigins.target, identity, project: "proj" },
          Date.now(),
        ),
      ).toBeUndefined();
      const held = await command(
        rig.host,
        rig.source,
        sourceSeal,
        rig.sourceToken,
        {
          requestId: "still-held",
          op: "issue.create",
          input: { title: "Held" },
          context: { actor: { kind: "agent", id: "agent-1" } },
        },
      );
      expect(held.status).toBe(409);
    } finally {
      await rig.close();
      checkout.close();
    }
  },
  timeout,
);

test(
  "remote migrate rejects removed token input and missing admin files before any network call",
  async () => {
    const rig = await createRig(undefined, cliOrigins);
    const checkout = cliCheckout();
    try {
      const service = cliService(checkout, rig, memoryHandles());
      for (const input of [
        { ...cliInput, tokenFile: "device-token.txt" },
        { ...cliInput, sourceAdminTokenFile: "missing.txt" },
      ]) {
        const failure = await service.remoteMigrate(input).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(ForgeFailure);
      }
      expect(rig.calls).toEqual([]);
    } finally {
      await rig.close();
      checkout.close();
    }
  },
  timeout,
);

test(
  "an unusable device id or authority lock stops remote migrate before any network call",
  async () => {
    const rig = await createRig(undefined, cliOrigins);
    const checkout = cliCheckout();
    try {
      const attempt = (device: string) =>
        cliService(checkout, rig, memoryHandles(), rig.fetch, device)
          .remoteMigrate(cliInput)
          .then(
            () => undefined,
            (error: unknown) => error,
          );
      const identityFailure = await attempt("not a device id");
      expect(identityFailure).toBeInstanceOf(ForgeFailure);
      expect((identityFailure as ForgeFailure).error.code).toBe(
        "CONTEXT_MISSING",
      );
      mkdirSync(join(checkout.root, ".forge", "authority.lock"));
      const lockFailure = await attempt("dev-1");
      expect(lockFailure).toBeInstanceOf(ForgeFailure);
      expect((lockFailure as ForgeFailure).error.message).toContain(
        "authority",
      );
      expect(rig.calls).toEqual([]);
    } finally {
      await rig.close();
      checkout.close();
    }
  },
  timeout,
);

test(
  "remote migrate holds the checkout write lock from before promotion to the local switch",
  async () => {
    const checkout = cliCheckout();
    const lockIsFree = () => {
      const lock = new Database(
        join(checkout.root, ".forge", "authority.lock"),
      );
      try {
        lock.run("PRAGMA busy_timeout=0");
        lock.run("BEGIN IMMEDIATE");
        lock.run("ROLLBACK");
        return true;
      } catch {
        return false;
      } finally {
        lock.close();
      }
    };
    const free = new Map<string, boolean>();
    const rig = await createRig((route) => {
      if (checking) free.set(route, lockIsFree());
    }, cliOrigins);
    let checking = false;
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      checking = true;
      const result = await cliService(
        checkout,
        rig,
        memoryHandles(),
      ).remoteMigrate(cliInput);
      checking = false;
      expect(result.status).toBe("migrated");
      expect(free.get("restore/verify")).toBe(false);
      expect(free.get("devices")).toBe(false);
      expect([...free.values()]).not.toContain(true);
      expect(lockIsFree()).toBe(true);
    } finally {
      await rig.close();
      checkout.close();
    }
  },
  timeout,
);

test(
  "a binding changed before the local switch is left with its newer credential",
  async () => {
    const rig = await createRig(undefined, cliOrigins);
    const checkout = cliCheckout();
    const newerOrigin = "http://192.168.30.30:8787";
    const newerId = "ddddeeeeffff0000";
    const handles = memoryHandles();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      await seedCredential(checkout, handles, newerOrigin, newerId);
      let switched = false;
      const racing = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const response = await rig.fetch(input, init);
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        if (!switched && url.pathname === "/p/proj/devices") {
          switched = true;
          writeFileSync(
            checkout.bindingPath,
            `${JSON.stringify({ schema: 1, identity, origin: newerOrigin, project: "proj" }, null, 2)}\n`,
          );
        }
        return response;
      }) as typeof fetch;
      const failure = await cliService(checkout, rig, handles, racing)
        .remoteMigrate(cliInput)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(failure).toBeInstanceOf(ForgeFailure);
      expect(JSON.parse(readFileSync(checkout.bindingPath, "utf8"))).toEqual({
        schema: 1,
        identity,
        origin: newerOrigin,
        project: "proj",
      });
      const newer = await resolveCredential(
        credentialStore(openCloudFiles(checkout.home), { handles }),
        { origin: newerOrigin, identity, project: "proj" },
        Date.now(),
      );
      expect(newer.id).toBe(newerId);
    } finally {
      await rig.close();
      checkout.close();
    }
  },
  timeout,
);

test(
  "a failure after the target is live directs a rerun and the rerun finishes",
  async () => {
    let armed = true;
    const rig = await createRig((route, count) => {
      if (armed && route === "devices" && count === 1) {
        armed = false;
        throw new Error("injected mint outage");
      }
    }, cliOrigins);
    const checkout = cliCheckout();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const handles = memoryHandles();
      const input = cliInput;
      const failure = await cliService(checkout, rig, handles)
        .remoteMigrate(input)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(failure).toBeInstanceOf(ForgeFailure);
      const error = (failure as ForgeFailure).error;
      expect(error.message).toContain(
        `target is live at ${cliOrigins.target}/p/proj`,
      );
      expect(error.message).toContain("only the local switch failed");
      expect(error.repair).toContain("Rerun the same command");
      expect(error.repair).toContain("source must not be released");
      expect(error.repair ?? "").not.toContain('{"action":"release"}');
      expect(error.observed).toMatchObject({
        status: "migrated",
        projectIdentity: identity,
        sourceProject: "proj",
        targetProject: "proj",
      });
      expect(JSON.stringify(failure)).not.toContain(sourceAdmin);
      expect(JSON.stringify(failure)).not.toContain(targetAdmin);
      expect(
        JSON.parse(readFileSync(checkout.bindingPath, "utf8")),
      ).toMatchObject({
        origin: cliOrigins.source,
      });
      const result = await cliService(checkout, rig, handles).remoteMigrate(
        input,
      );
      expect(result.status).toBe("migrated");
      expect(
        JSON.parse(readFileSync(checkout.localBindingPath, "utf8")),
      ).toMatchObject({
        origin: cliOrigins.target,
      });
      expect(existsSync(checkout.journalPath)).toBe(false);
    } finally {
      await rig.close();
      checkout.close();
    }
  },
  timeout,
);

test(
  "a journal deletion failure after a successful switch still returns migration success",
  async () => {
    const rig = await createRig(undefined, cliOrigins);
    const checkout = cliCheckout();
    const backing = memoryHandles();
    let sabotaged = false;
    const handles: ForgeHandleStore = {
      ...backing,
      delete: (name) => {
        if (!sabotaged && existsSync(checkout.journalPath)) {
          sabotaged = true;
          rmSync(checkout.journalPath);
          mkdirSync(checkout.journalPath);
        }
        return backing.delete(name);
      },
    };
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      await seedCredential(
        checkout,
        handles,
        cliOrigins.source,
        "aaaabbbbccccdddd",
      );
      const result = await cliService(checkout, rig, handles).remoteMigrate(
        cliInput,
      );
      expect(result.status).toBe("migrated");
      expect(sabotaged).toBe(true);
      expect(
        JSON.parse(readFileSync(checkout.localBindingPath, "utf8")),
      ).toMatchObject({
        origin: cliOrigins.target,
      });
    } finally {
      await rig.close();
      checkout.close();
    }
  },
  timeout,
);

test(
  "remote migrate documentation describes the journal as local nonsecret and removed",
  () => {
    const text = readFileSync(
      new URL("../../src/blocks/cloud/README.md", import.meta.url),
      "utf8",
    );
    expect(text).toContain("local file without secrets");
    expect(text).toContain("removed when migration succeeds");
    expect(text).not.toContain("ignored");
  },
  timeout,
);

const liveCloud = {
  initialized: true,
  v3: { coveredHead: 4, activated: false },
  selected: true,
};
const freshCloud = { initialized: false, dump: {} };
const sha = (digit: string) => `sha256:${digit.repeat(64)}`;
const previewSchema = JSON.parse(
  readFileSync(
    new URL(
      "../../src/blocks/cloud/schemas/remote-migrate-output.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as Json;

function filesUnder(dir: string): Json {
  const found: Json = {};
  for (const entry of readdirSync(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    const path = join(entry.parentPath, entry.name);
    found[path] = entry.isFile() ? readFileSync(path, "utf8") : "folder";
  }
  return found;
}

async function previewMove(options: {
  readonly cloud?: Partial<Record<"source" | "target", Json>>;
  readonly journal?: Json;
  readonly input?: Json;
  readonly occupied?: boolean;
  readonly respond?: (url: URL) => Response | undefined;
}) {
  const rig = await createRig(undefined, cliOrigins);
  const checkout = cliCheckout();
  const requests: string[] = [];
  const recording = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push(`${init?.method ?? "GET"} ${url.origin}${url.pathname}`);
    const answered = options.respond?.(url);
    if (answered !== undefined) return answered;
    const reported =
      options.cloud?.[url.origin === cliOrigins.source ? "source" : "target"];
    if (url.pathname === "/p/proj/status" && reported !== undefined)
      return Response.json({ ok: true, value: reported });
    return rig.fetch(input, init);
  }) as typeof fetch;
  try {
    if (options.occupied === true)
      await rig.host.handler(
        admin(rig.target, targetSeal, "provision", "POST", "{}"),
      );
    if (options.journal !== undefined)
      writeFileSync(checkout.journalPath, JSON.stringify(options.journal));
    const before = filesUnder(checkout.dir);
    const outcome: unknown = await cliService(
      checkout,
      rig,
      memoryHandles(),
      recording,
    )
      .remoteMigrate({ ...cliInput, preview: true, ...options.input })
      .catch((error: unknown) => error);
    expect(filesUnder(checkout.dir)).toEqual(before);
    expect(requests.filter((sent) => !sent.startsWith("GET "))).toEqual([]);
    const shown = JSON.stringify(outcome) + String(outcome);
    expect(shown).not.toContain(sourceAdmin);
    expect(shown).not.toContain(targetAdmin);
    expect(shown).not.toContain(checkout.dir);
    return { outcome, requests };
  } finally {
    await rig.close();
    checkout.close();
  }
}

const journalFor = (target: string) => ({
  sourceOrigin: cliOrigins.source,
  sourceProject: "proj",
  targetOrigin: target,
  targetProject: "proj",
  projectIdentity: identity,
  envelopeDigest: sha("a"),
  activationDigest: sha("b"),
});

test(
  "a cloud to serve preview reads both hosts and changes nothing",
  async () => {
    const { outcome, requests } = await previewMove({
      cloud: { source: liveCloud },
    });
    expect(outcome).toMatchObject({
      status: "preview",
      projectIdentity: identity,
      source: {
        origin: cliOrigins.source,
        project: "proj",
        kind: "forge-cloud",
        state: "in-use",
        support: { status: "served", restoreVerify: "served", hold: "unknown" },
      },
      target: {
        origin: cliOrigins.target,
        kind: "unknown",
        state: "empty",
        support: { status: "not-served", restoreVerify: "served" },
      },
      blockers: [],
    });
    expect((outcome as { steps: string[] }).steps[0]).toContain("Hold");
    expect(validateWithSchema(previewSchema, outcome)).toEqual([]);
    expect(requests).toHaveLength(4);
  },
  timeout,
);

test(
  "a serve to cloud preview says the move cannot be carried out yet and names the owner approvals",
  async () => {
    const { outcome } = await previewMove({ cloud: { target: freshCloud } });
    expect(outcome).toMatchObject({
      source: { kind: "unknown", state: "in-use" },
      target: { kind: "forge-cloud", state: "empty" },
      blockers: [
        "A move to Forge Cloud cannot be carried out yet; it can only be previewed.",
      ],
    });
    expect(
      JSON.stringify((outcome as { approvals: unknown }).approvals),
    ).toContain("project owner");
    expect(validateWithSchema(previewSchema, outcome)).toEqual([]);
  },
  timeout,
);

test(
  "a preview names why the target cannot take the project",
  async () => {
    const used = await previewMove({
      cloud: { source: liveCloud },
      occupied: true,
    });
    expect(used.outcome).toMatchObject({
      target: { state: "in-use" },
      blockers: ["The target already holds a project."],
    });
    const older = await previewMove({
      cloud: { source: liveCloud },
      respond: (url) =>
        url.origin === cliOrigins.target
          ? failureBody(
              new ForgeFailure({
                code: "UNKNOWN_COMMAND",
                message: "No such route",
                retry: "never",
              }),
            )
          : undefined,
    });
    expect(older.outcome).toMatchObject({
      target: { state: "unknown", support: { restoreVerify: "not-served" } },
      blockers: [
        "The target does not serve restore verification, which a move needs.",
      ],
    });
    const legacy = await previewMove({
      cloud: { target: { initialized: true, dump: {} } },
    });
    expect(legacy.outcome).toMatchObject({ target: { state: "in-use" } });
  },
  timeout,
);

test(
  "a preview says a deselected cloud source cannot be held or exported",
  async () => {
    const { selected: _selected, ...unreported } = liveCloud;
    const refused = (url: URL) =>
      url.href === `${cliOrigins.source}/p/proj/restore/verify`
        ? failureBody(conflict("Cloud v3 projects cannot use v2 routes"))
        : undefined;
    const deselected = await previewMove({
      cloud: { source: { ...liveCloud, selected: false } },
      respond: refused,
    });
    expect(deselected.outcome).toMatchObject({
      source: { state: "in-use", support: { selected: false } },
      target: { kind: "unknown", state: "empty" },
      blockers: [
        "The source is not selected on its Forge Cloud, so it cannot be held or exported.",
      ],
    });
    const selected = await previewMove({ cloud: { source: liveCloud } });
    expect(selected.outcome).toMatchObject({
      source: { support: { selected: true } },
      blockers: [],
    });
    const silent = await previewMove({ cloud: { source: unreported } });
    expect(silent.outcome).toMatchObject({
      source: { support: { selected: "unknown" } },
      blockers: [],
    });
  },
  timeout,
);

test(
  "a preview offers a cloud source only when its status shows a finished v3 project",
  async () => {
    const pin = sha("c");
    const notServed = new ForgeFailure({
      code: "UNKNOWN_COMMAND",
      message: "No such route",
      retry: "never",
    });
    const partial = { ...freshCloud, restore: { staged: 1, next: 1, pin } };
    const awaiting = { ...liveCloud, v3: { coveredHead: 4, activated: true } };
    const cases: [string, Json, Json | ForgeFailure | undefined][] = [
      ["legacy", { initialized: true, dump: {} }, undefined],
      ["empty", freshCloud, notServed],
      ["partly restored", partial, { activated: false, pin }],
      ["awaiting promotion", awaiting, { envelopeDigest: pin }],
    ];
    const seen: Json = {};
    for (const [name, source, verify] of cases) {
      const { outcome } = await previewMove({
        cloud: { source },
        respond: (url) => {
          if (url.href !== `${cliOrigins.source}/p/proj/restore/verify`)
            return undefined;
          if (verify instanceof ForgeFailure) return failureBody(verify);
          return verify && Response.json({ ok: true, value: verify });
        },
      });
      expect(outcome).toMatchObject({ target: { state: "empty" } });
      expect(validateWithSchema(previewSchema, outcome)).toEqual([]);
      seen[name] = (outcome as Json).blockers;
    }
    const blocked = ["The source holds no finished project to move."];
    expect(seen).toEqual({
      legacy: blocked,
      empty: blocked,
      "partly restored": blocked,
      "awaiting promotion": blocked,
    });
  },
  timeout,
);

test(
  "a preview reports an unfinished earlier move and a partly restored target",
  async () => {
    const same = await previewMove({
      cloud: { source: liveCloud },
      occupied: true,
      journal: journalFor(cliOrigins.target),
    });
    expect(same.outcome).toMatchObject({
      earlierMove: {
        relation: "this-move",
        target: `${cliOrigins.target}/p/proj`,
      },
      blockers: [],
    });
    const other = await previewMove({
      cloud: { source: liveCloud },
      journal: journalFor("http://192.168.30.30:8787"),
      respond: (url) =>
        url.href === `${cliOrigins.target}/p/proj/restore/verify`
          ? Response.json({
              ok: true,
              value: { activated: false, pin: sha("c") },
            })
          : undefined,
    });
    expect(other.outcome).toMatchObject({
      target: { state: "partly-restored" },
      earlierMove: { relation: "another-target" },
      blockers: [
        "An earlier move to http://192.168.30.30:8787/p/proj may already be live.",
      ],
    });
  },
  timeout,
);

test(
  "a preview fails clearly on an unreachable host, a refused token, a redirect and one shared host",
  async () => {
    const cases: [Response | "down", string, string][] = [
      ["down", "UNAVAILABLE", "could not be reached"],
      [
        Response.json(
          {
            ok: false,
            error: {
              code: "AUTH_INVALID",
              message: `${targetAdmin} was refused`,
            },
          },
          { status: 401 },
        ),
        "AUTH_INVALID",
        "[token] was refused",
      ],
      [
        new Response(null, {
          status: 302,
          headers: { location: "https://elsewhere.test" },
        }),
        "INPUT_CONFLICT",
        "redirected",
      ],
    ];
    for (const [reply, code, message] of cases) {
      const { outcome } = await previewMove({
        cloud: { source: liveCloud },
        respond: (url) => {
          if (url.origin !== cliOrigins.target) return undefined;
          if (reply === "down") throw new Error(`down ${targetAdmin}`);
          return reply;
        },
      });
      expect(outcome).toBeInstanceOf(ForgeFailure);
      const { error } = outcome as ForgeFailure;
      expect(error.code).toBe(code);
      expect(error.message).toContain("target host");
      expect(error.message).toContain(message);
    }
    const shared = await previewMove({ input: { url: cliOrigins.source } });
    expect((shared.outcome as ForgeFailure).error).toMatchObject({
      code: "INPUT_CONFLICT",
      message: "The source and target are the same project on the same host.",
    });
    expect(shared.requests).toEqual([]);
  },
  timeout,
);

const streamsOn = { FORGE_HOME_STREAMS: "1" };

function pruneStreamFixture(db: TestDatabase) {
  return db.transaction(() => {
    const removed = db.all(
      "DELETE FROM stream_changes WHERE deleted=1 OR (revision>0 AND txSeq NOT IN (SELECT txSeq FROM stream_heads)) RETURNING txSeq, item",
    );
    for (const row of removed) {
      db.run("UPDATE stream_home SET floor=max(floor,?), bytes=bytes-?", [
        Number(row.txSeq),
        Buffer.byteLength(String(row.item)),
      ]);
    }
    return removed.length;
  });
}
const streamRecord: StreamItem = {
  scope: "project",
  block: "io.example/test",
  name: "some-keys",
  device: "dev-a",
  sequence: 1,
  author: "owner",
  body: JSON.stringify({ state: "v1" }),
  kind: "record",
  key: "k1",
  base: 0,
};

test(
  "cloud to serve migration moves records, logs, sequences and deletion floor with streams",
  async () => {
    const rig = await createRig();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const firstReceipt = appendStreams(rig.source, streamsOn, [
        streamRecord,
        {
          ...streamRecord,
          sequence: 2,
          base: 1,
          body: JSON.stringify({ state: "v2" }),
        },
        {
          scope: "user",
          block: "io.example/test",
          name: "events",
          device: "dev-b",
          sequence: 1,
          author: "owner",
          body: JSON.stringify({ event: "kept" }),
          kind: "log",
        },
        {
          ...streamRecord,
          key: "gone",
          sequence: 3,
          base: 0,
          deleted: true,
          body: "null",
        },
      ]);
      expect(pruneStreamFixture(rig.source)).toBe(2);
      const sourceHome = rig.source.get("SELECT * FROM stream_home")!;
      const sourceLive = readStreams(rig.source);
      expect(sourceLive.restart).toBe(false);
      if (sourceLive.restart) throw new Error("unexpected restart");

      let lastPage: { page: number; id: string; body: string } | undefined;
      let replayedBeforePromote: number | undefined;
      let replayError: unknown;
      let homeBeforeReplay: Record<string, unknown> | undefined;
      let homeAfterReplay: Record<string, unknown> | undefined;
      const intercept = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        if (
          url.origin === "http://target.test" &&
          url.pathname === "/p/proj/restore" &&
          typeof init?.body === "string"
        ) {
          const parsed = JSON.parse(init.body) as {
            page: number;
            id: string;
            body: string;
          };
          lastPage = {
            page: parsed.page,
            id: parsed.id,
            body: parsed.body,
          };
        }
        if (
          url.origin === "http://target.test" &&
          url.pathname === "/p/proj/restore/promote" &&
          lastPage !== undefined &&
          replayedBeforePromote === undefined
        ) {
          homeBeforeReplay = rig.target.get("SELECT * FROM stream_home");
          try {
            const replay = await rig.host.handler(
              admin(
                rig.target,
                targetSeal,
                "restore",
                "POST",
                JSON.stringify(lastPage),
              ),
            );
            replayedBeforePromote = replay.status;
            homeAfterReplay = rig.target.get("SELECT * FROM stream_home");
          } catch (error) {
            replayError = error;
          }
        }
        return rig.fetch(input, init);
      }) as typeof fetch;

      const result = await migrateCloudToServe({
        ...migrationInput(rig),
        fetch: intercept,
      });
      expect(result.status).toBe("migrated");
      expect(replayError).toBeUndefined();
      expect(replayedBeforePromote).toBe(200);
      expect(homeAfterReplay).toEqual({
        ...homeBeforeReplay,
        epoch: String(homeAfterReplay!.epoch),
      });

      const targetHome = rig.target.get("SELECT * FROM stream_home")!;
      expect(targetHome).toEqual({
        ...sourceHome,
        epoch: String(targetHome.epoch),
      });
      expect(targetHome.epoch).not.toBe(sourceHome.epoch);

      const targetLive = readStreams(rig.target);
      expect(targetLive.restart).toBe(false);
      if (targetLive.restart) throw new Error("unexpected restart");
      expect(targetLive.changes).toEqual(sourceLive.changes);
      expect(targetLive.tombstoneWatermarkSeq).toBe(
        sourceLive.tombstoneWatermarkSeq,
      );
      expect(readStreams(rig.target, firstReceipt[0])).toEqual({
        restart: true,
        tombstoneWatermarkSeq: sourceLive.tombstoneWatermarkSeq,
      });

      for (const table of [
        "stream_kinds",
        "stream_changes",
        "stream_heads",
        "stream_requests",
      ]) {
        const columns =
          table === "stream_requests"
            ? "device,sequence,digest,txSeq,revision"
            : "*";
        const query = `SELECT ${columns} FROM ${table} ORDER BY rowid`;
        expect(rig.target.all(query)).toEqual(rig.source.all(query));
      }
      expect(appendStreams(rig.target, streamsOn, [streamRecord])).toEqual([
        firstReceipt[0]!,
      ]);
      expect(
        rig.target.get(
          "SELECT value FROM domain_cloud_pragma WHERE name='min_reader_version'",
        )?.value,
      ).toBe(5);

      expect(lastPage).toBeDefined();
      const afterPromote = await rig.host
        .handler(
          admin(
            rig.target,
            targetSeal,
            "restore",
            "POST",
            JSON.stringify(lastPage),
          ),
        )
        .catch((error: unknown) => error);
      expect(afterPromote).toBeInstanceOf(ForgeFailure);
      expect((afterPromote as ForgeFailure).error.code).toBe(
        "RESTORE_TARGET_NOT_EMPTY",
      );
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "cloud to serve migration moves an empty stream home",
  async () => {
    const rig = await createRig();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      initializeStreams(rig.source);
      const sourceHome = rig.source.get("SELECT * FROM stream_home")!;

      const result = await migrateCloudToServe(migrationInput(rig));
      expect(result.status).toBe("migrated");

      const targetHome = rig.target.get("SELECT * FROM stream_home")!;
      expect(targetHome).toEqual({
        epoch: String(targetHome.epoch),
        txSeq: 0,
        floor: 0,
        owner: null,
        bytes: 0,
      });
      expect(targetHome.epoch).not.toBe(sourceHome.epoch);
      expect(rig.target.all("SELECT * FROM stream_changes")).toEqual([]);
      expect(readStreams(rig.target)).toMatchObject({
        restart: false,
        changes: [],
        tombstoneWatermarkSeq: 0,
        more: false,
      });
      expect(
        rig.target.get(
          "SELECT value FROM domain_cloud_pragma WHERE name='min_reader_version'",
        )?.value,
      ).toBe(5);
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "cloud to serve migration refuses a cut stream page before writing to target",
  async () => {
    const rig = await createRig();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      appendStreams(rig.source, streamsOn, [streamRecord]);
      const cutFetch = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        if (
          url.origin === "http://target.test" &&
          url.pathname === "/p/proj/restore" &&
          typeof init?.body === "string"
        ) {
          const parsed = JSON.parse(init.body) as {
            id: string;
            body: string;
          };
          if (parsed.id.startsWith("stream:"))
            return rig.fetch(input, {
              ...init,
              body: JSON.stringify({ ...parsed, body: parsed.body.slice(1) }),
            });
        }
        return rig.fetch(input, init);
      }) as typeof fetch;

      const failure = await migrateCloudToServe({
        ...migrationInput(rig),
        fetch: cutFetch,
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ForgeFailure);
      expect((failure as ForgeFailure).error.code).toBe("RESTORE_INVALID_ROW");
      expect((failure as ForgeFailure).error.message).toContain(
        "damaged stream",
      );
      expect(
        rig.target.all(
          "SELECT name FROM sqlite_schema WHERE name IN ('stream_home','cloud_v3_root','cloud_v3_restore')",
        ),
      ).toEqual([]);
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "cloud to serve migration leaves a home without streams unchanged",
  async () => {
    const rig = await createRig();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      let exportPages: { id: string }[] = [];
      let verifyPages: { id: string }[] = [];
      const observe = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const response = await rig.fetch(input, init);
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        if (
          url.origin === "http://source.test" &&
          url.pathname === "/p/proj/export"
        ) {
          const text = await response.text();
          exportPages = (
            JSON.parse(text) as {
              value: { manifest: { pages: { id: string }[] } };
            }
          ).value.manifest.pages;
          return new Response(text, {
            status: response.status,
            headers: response.headers,
          });
        }
        if (
          url.origin === "http://target.test" &&
          url.pathname === "/p/proj/restore/verify" &&
          response.status === 200
        ) {
          const text = await response.text();
          const body = JSON.parse(text) as {
            value: { pages?: { id: string }[] };
          };
          if (body.value.pages !== undefined) verifyPages = body.value.pages;
          return new Response(text, {
            status: response.status,
            headers: response.headers,
          });
        }
        return response;
      }) as typeof fetch;

      const result = await migrateCloudToServe({
        ...migrationInput(rig),
        fetch: observe,
      });
      expect(result.status).toBe("migrated");
      expect(exportPages.some(({ id }) => id.startsWith("stream:"))).toBe(
        false,
      );
      expect(verifyPages).toEqual(exportPages);
      expect(
        rig.target.all(
          "SELECT name FROM sqlite_schema WHERE name='stream_home'",
        ),
      ).toEqual([]);
      const hasPragma = rig.target.get(
        "SELECT name FROM sqlite_schema WHERE name='domain_cloud_pragma'",
      );
      expect(
        hasPragma === undefined
          ? undefined
          : rig.target.get(
              "SELECT value FROM domain_cloud_pragma WHERE name='min_reader_version'",
            )?.value,
      ).not.toBe(5);
    } finally {
      await rig.close();
    }
  },
  timeout,
);
