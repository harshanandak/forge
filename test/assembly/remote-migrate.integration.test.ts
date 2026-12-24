import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { expect, setSystemTime, test } from "bun:test";
import { createV3Host, type V3Call } from "../../cloud/src/serve-bridge.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  migrateCloudToServe,
  type RemoteMigrationJournalEntry,
} from "../../src/assembly/remote-migrate.ts";
import { createCloudLogin } from "../../src/assembly/cloud-login.ts";
import { resolveCredential } from "../../src/assembly/cloud-credential.ts";
import {
  credentialStore,
  openCloudFiles,
} from "../../src/assembly/cloud-profile.ts";
import type { ForgeHandleStore } from "../../src/ports/secret-provider.ts";
import { statusOf } from "../../src/serve/errors.ts";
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
      remove() {
        entry = undefined;
      },
    },
  };
}

const moveOf = (entry: RemoteMigrationJournalEntry | undefined) => ({
  id: entry?.moveId,
  origin: entry?.targetOrigin,
  project: entry?.targetProject,
});

const releaseCall = (
  entry: RemoteMigrationJournalEntry | undefined,
  source = "http://source.test",
) => {
  expect(entry?.moveId).toMatch(/^[0-9a-f-]{36}$/);
  const body = JSON.stringify({ action: "release", move: moveOf(entry) });
  return `Release it only when migration will not be rerun: POST ${source}/p/proj/hold with body ${body} using the source admin token, then delete .forge/remote-migrate.json.`;
};

async function failureOf(run: Promise<unknown>) {
  const failure = await run.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(ForgeFailure);
  const { error } = failure as ForgeFailure;
  expect(JSON.stringify(error)).not.toContain(sourceAdmin);
  expect(JSON.stringify(error)).not.toContain(targetAdmin);
  return error;
}

async function holdSource(rig: Rig, body: Json) {
  const reply = await rig.host.handler(
    admin(rig.source, sourceSeal, "hold", "POST", JSON.stringify(body)),
  );
  expect(reply.status).toBe(200);
  return (reply.body as { value: unknown }).value;
}

async function writeSource(rig: Rig, requestId: string) {
  const reply = await command(
    rig.host,
    rig.source,
    sourceSeal,
    rig.sourceToken,
    {
      requestId,
      op: "issue.create",
      input: { title: requestId },
      context: { actor: { kind: "agent", id: "agent-1" } },
    },
  );
  return reply.status;
}

function answering(
  fetcher: typeof fetch,
  answer: (url: URL, body: string) => Response | undefined,
): typeof fetch {
  return (async (input: string, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : "";
    return answer(new URL(input), body) ?? (await fetcher(input, init));
  }) as typeof fetch;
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
      const input = migrationInput(rig);
      const first = await migrateCloudToServe(input).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(first).toBeInstanceOf(Error);
      const result = await migrateCloudToServe(input);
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
      expect(result.activationDigest).toBe(entry!.activationDigest!);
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
      expect(result.activationDigest).toBe(entry!.activationDigest!);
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
          JSON.stringify({ action: "release", move: moveOf(journal.read()) }),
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

test(
  "a lost hold reply includes the source release instruction",
  async () => {
    const rig = await createRig();
    try {
      const input = migrationInput(rig);
      const failure = await migrateCloudToServe({
        ...input,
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
        releaseCall(input.journal.read()),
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
      const input = migrationInput(rig);
      const failure = await migrateCloudToServe({
        ...input,
        fetch: wrapping,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect((failure as ForgeFailure).error.repair).toContain(
        releaseCall(input.journal.read()),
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
        if (failWrite && next.activationDigest !== undefined)
          throw new Error(
            "injected ENOSPC while writing sensitive journal bytes",
          );
        entry = next;
      },
      remove() {
        entry = undefined;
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
        releaseCall(journal.read()),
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
      const input = migrationInput(rig);
      const failure = await migrateCloudToServe({
        ...input,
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
        releaseCall(input.journal.read()),
      );
    } finally {
      await rig.close();
    }
  },
  timeout,
);

const elsewhere = "http://elsewhere.test";
const toElsewhere = (rig: Rig) => ({
  ...migrationInput(rig),
  target: { origin: elsewhere, project: "proj", adminToken: targetAdmin },
  fetch: answering(rig.fetch, (url) =>
    url.origin === elsewhere
      ? Response.json({ ok: true, value: { activated: false, pin: null } })
      : undefined,
  ),
});

async function refusesAnotherTarget(
  rig: Rig,
  journal: ReturnType<typeof memoryJournal>,
) {
  const move = moveOf(journal.read());
  expect(move).toMatchObject({ origin: "http://target.test", project: "proj" });
  const requests = rig.calls.length;
  const here = await failureOf(
    migrateCloudToServe({ ...toElsewhere(rig), journal: journal.journal }),
  );
  expect(here.code).toBe("INPUT_CONFLICT");
  expect(here.repair).toContain(releaseCall(journal.read()));
  expect(rig.calls).toHaveLength(requests);
  const another = memoryJournal();
  const there = await failureOf(
    migrateCloudToServe({ ...toElsewhere(rig), journal: another.journal }),
  );
  expect(there.message).toContain("reserved for a different move");
  expect(there.repair).toContain("This run held nothing");
  expect(another.read()).toBeUndefined();
  expect(await holdSource(rig, { action: "hold" })).toEqual({
    held: true,
    move,
  });
}

const phases = [
  ["the target check", "restore/verify", 1],
  ["the hold", "hold", 1],
  ["the export", "export", 1],
  ["the first page", "restore", 1],
  ["the second page", "restore", 2],
  ["the last page", "restore", "last"],
  ["the verification", "restore/verify", 2],
  ["the promotion", "restore/promote", 1],
  ["the resume", "restore/resume", 1],
] as const;
const interruptions = ["the process stops", "the reply is lost"] as const;

for (const [phase, route, at] of phases)
  for (const mode of interruptions)
    test(
      `when ${mode} after ${phase} the same command finishes the same move`,
      async () => {
        const rig = await createRig();
        const journal = memoryJournal();
        try {
          await populate(rig.host, rig.source, rig.sourceToken);
          const input = { ...migrationInput(rig), journal: journal.journal };
          const reached = Promise.withResolvers<void>();
          let seen = 0;
          const interrupted = (async (url: string, init?: RequestInit) => {
            const response = await rig.fetch(url, init);
            if (!url.endsWith(`/p/proj/${route}`)) return response;
            seen += 1;
            const reply = (await response.clone().json()) as {
              value?: { verified?: unknown };
            };
            const last = reply.value?.verified === true;
            if (at === "last" ? !last : seen !== at) return response;
            reached.resolve();
            if (mode === "the reply is lost")
              throw new Error("injected lost reply");
            return new Promise<Response>(() => {});
          }) as typeof fetch;
          const first = migrateCloudToServe({ ...input, fetch: interrupted });
          if (mode === "the reply is lost") await failureOf(first);
          else await Promise.race([reached.promise, first]);
          await reached.promise;

          const saved = journal.read();
          if (phase === "the target check") {
            expect(saved).toBeUndefined();
            expect(rig.calls.some((call) => call.endsWith("/hold"))).toBe(
              false,
            );
          } else {
            expect(JSON.stringify(saved)).not.toContain(sourceAdmin);
            expect(JSON.stringify(saved)).not.toContain(targetAdmin);
            expect(await writeSource(rig, "while-stopped")).toBe(409);
            await refusesAnotherTarget(rig, journal);
          }

          const result = await migrateCloudToServe(input);
          expect(result.status).toBe("migrated");
          expect(journal.read()).toMatchObject({
            ...saved,
            activationDigest: result.activationDigest,
          });
          expect(await writeSource(rig, "after-move")).toBe(409);
        } finally {
          await rig.close();
        }
      },
      timeout,
    );

const refusing = (code: string, message: string) =>
  Response.json(
    { ok: false, error: { code, message, retry: "never" } },
    { status: statusOf(code) },
  );

function replyBeforeReservations(body: string): Response | undefined {
  const input = JSON.parse(body) as Json;
  const { action } = input;
  return Object.keys(input).length !== 1 ||
    (action !== "hold" && action !== "release")
    ? refusing("INPUT_INVALID", 'action must be "hold" or "release"')
    : undefined;
}

test(
  "a host from before reservations refuses the move with nothing held or remembered",
  async () => {
    const rig = await createRig();
    const journal = memoryJournal();
    const holds: string[] = [];
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const input = { ...migrationInput(rig), journal: journal.journal };
      const older = answering(rig.fetch, (url, body) => {
        if (url.pathname !== "/p/proj/hold") return undefined;
        holds.push(body);
        return replyBeforeReservations(body);
      });
      const error = await failureOf(
        migrateCloudToServe({ ...input, fetch: older }),
      );
      expect(error.message).toBe(
        "The source host is too old to reserve a move destination, so this run held nothing.",
      );
      expect(error.repair).toBe(
        "Update the source host to Forge 0.0.18 or later, then rerun the same command.",
      );
      expect(holds).toHaveLength(1);
      expect(journal.read()).toBeUndefined();
      expect(
        rig.source.get(
          "SELECT name FROM sqlite_schema WHERE name LIKE 'cloud_v3_hold%'",
        ),
      ).toBeUndefined();
      expect(await writeSource(rig, "still-running")).toBe(200);
      await checkpointed(rig.host, rig.source, sourceSeal);
      expect((await migrateCloudToServe(input)).status).toBe("migrated");
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "a source released by an older host is refused until the named cancel is sent",
  async () => {
    const rig = await createRig();
    const journal = memoryJournal();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      await holdSource(rig, { action: "hold" });
      await holdSource(rig, { action: "release" });
      const released = rig.source.get("SELECT mac FROM cloud_v3_hold");
      const input = { ...migrationInput(rig), journal: journal.journal };
      await failureOf(
        migrateCloudToServe({
          ...input,
          fetch: loseResponse(rig.fetch, "http://source.test", "hold"),
        }),
      );
      rig.source.run("UPDATE cloud_v3_hold SET held=0, mac=? WHERE id=1", [
        String(released?.mac),
      ]);
      const error = await failureOf(migrateCloudToServe(input));
      expect(error.code).toBe("INPUT_CONFLICT");
      const named = / with body (.+) using /.exec(error.repair ?? "")?.[1];
      const cancel = JSON.parse(named ?? "{}") as Json;
      expect(cancel).toEqual({
        action: "release",
        move: moveOf(journal.read()),
      });
      expect(await holdSource(rig, cancel)).toEqual({ held: false });
      expect(error.repair).toContain("then delete .forge/remote-migrate.json");
      journal.journal.remove();
      expect((await migrateCloudToServe(input)).status).toBe("migrated");
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "a source changed after a cancelled move does not match the restore already started",
  async () => {
    const rig = await createRig();
    const journal = memoryJournal();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const input = { ...migrationInput(rig), journal: journal.journal };
      await failureOf(
        migrateCloudToServe({
          ...input,
          fetch: loseResponse(rig.fetch, "http://target.test", "restore"),
        }),
      );
      const move = moveOf(journal.read());
      await holdSource(rig, { action: "release", move });
      expect(await writeSource(rig, "changed")).toBe(200);
      await checkpointed(rig.host, rig.source, sourceSeal);
      const error = await failureOf(migrateCloudToServe(input));
      expect(error.message).toBe(
        "The source export changed after the target restore started",
      );
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "a journal written before reservations still finishes its move",
  async () => {
    const rig = await createRig();
    const journal = memoryJournal();
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const input = { ...migrationInput(rig), journal: journal.journal };
      const lost = loseResponse(
        rig.fetch,
        "http://target.test",
        "restore/promote",
      );
      await failureOf(migrateCloudToServe({ ...input, fetch: lost }));
      const move = moveOf(journal.read());
      const { moveId: _moveId, ...old } = journal.read()!;
      await holdSource(rig, { action: "release", move });
      await holdSource(rig, { action: "hold" });
      journal.journal.write(old);
      const result = await migrateCloudToServe(input);
      expect(result.activationDigest).toBe(old.activationDigest!);
      expect(journal.read()?.moveId).toBeDefined();
      expect(await holdSource(rig, { action: "hold" })).toEqual({
        held: true,
        move: moveOf(journal.read()),
      });
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "a move that cannot be recorded in the checkout never holds the source",
  async () => {
    const rig = await createRig();
    try {
      const write = () => {
        throw new Error("injected sensitive disk failure");
      };
      const journal = { ...memoryJournal().journal, write };
      const error = await failureOf(
        migrateCloudToServe({ ...migrationInput(rig), journal }),
      );
      expect(error.message).toContain("this run held nothing");
      expect(JSON.stringify(error)).not.toContain("sensitive");
      expect(rig.calls.some((call) => call.endsWith("/hold"))).toBe(false);
    } finally {
      await rig.close();
    }
  },
  timeout,
);

test(
  "an admin token repeated in a host refusal is not shown",
  async () => {
    const rig = await createRig();
    try {
      for (const [route, token] of [
        ["restore/verify", targetAdmin],
        ["hold", sourceAdmin],
      ] as const) {
        const echo = answering(rig.fetch, (url) =>
          url.pathname === `/p/proj/${route}`
            ? refusing("AUTH_INVALID", `Refused ${token}`)
            : undefined,
        );
        const error = await failureOf(
          migrateCloudToServe({ ...migrationInput(rig), fetch: echo }),
        );
        expect(error.message).toBe("Refused [token]");
      }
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
      expect(JSON.parse(readFileSync(checkout.bindingPath, "utf8"))).toEqual({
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
        JSON.parse(readFileSync(checkout.bindingPath, "utf8")),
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
  "the checkout file records the move without tokens before the source is held",
  async () => {
    const rig = await createRig(undefined, cliOrigins);
    const checkout = cliCheckout();
    const files: string[] = [];
    const moves: unknown[] = [];
    try {
      await populate(rig.host, rig.source, rig.sourceToken);
      const watching = answering(rig.fetch, (url, body) => {
        if (url.pathname === "/p/proj/hold") {
          files.push(readFileSync(checkout.journalPath, "utf8"));
          moves.push((JSON.parse(body) as Json).move);
        }
        return undefined;
      });
      const service = cliService(checkout, rig, memoryHandles(), watching);
      await service.remoteMigrate(cliInput);
      expect(files).toHaveLength(1);
      expect(files[0]).not.toContain(sourceAdmin);
      expect(files[0]).not.toContain(targetAdmin);
      const saved = JSON.parse(files[0]!) as RemoteMigrationJournalEntry;
      expect(saved.moveId).toBeDefined();
      expect(moves).toEqual([moveOf(saved)]);
      expect(existsSync(checkout.journalPath)).toBe(false);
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
        JSON.parse(readFileSync(checkout.bindingPath, "utf8")),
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
        JSON.parse(readFileSync(checkout.bindingPath, "utf8")),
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
      const saved = JSON.parse(
        readFileSync(checkout.journalPath, "utf8"),
      ) as RemoteMigrationJournalEntry;
      expect(repair).toContain(releaseCall(saved, cliOrigins.source));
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
      expect(error.repair ?? "").not.toContain('"action":"release"');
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
        JSON.parse(readFileSync(checkout.bindingPath, "utf8")),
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
        JSON.parse(readFileSync(checkout.bindingPath, "utf8")),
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
