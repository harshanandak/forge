import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";
import type { MemberRole } from "../../cloud/src/auth/directory.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  PREFLIGHT_MAX_BYTES,
  type PreflightPacket,
} from "../../src/blocks/work/project-preflight.ts";
import { runCommand } from "../../cloud/src/issue-commands.ts";
import { MAX_SCAN_BYTES } from "../../cloud/src/issue-list.ts";
import {
  preflightV3Project,
  assertSnapshotRev,
  activeDecisionSnapshot,
} from "../../cloud/src/v3-preflight.ts";
import { commandV3 } from "../../cloud/src/v3-commands.ts";
import { mcpCommandV3 } from "../../cloud/src/v3-orient-claim.ts";
import {
  resolveSnapshotRev,
  SNAPSHOT_REV_INVALID_MESSAGE,
} from "../../cloud/src/mcp-idempotency.ts";
import { observeV3Work, type V3Image } from "../../cloud/src/v3-store.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { rsaFixture } from "./clerk-mcp.fixture.ts";
import {
  fixture,
  guardFixture,
  newKey,
  noWrites,
  probe,
  recovered,
} from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const time = Date.parse("2026-11-20T12:00:00.000Z");
const owner = "oauth-owner:pf";
const at = (ms: number) => new Date(time + ms).toISOString();

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Reply = { status: number; body: unknown };

const resultOf = <T>(reply: Reply): T => {
  expect(reply.status).toBe(200);
  return (reply.body as { result: T }).result;
};

const refusalCode = (run: () => unknown): string | undefined => {
  try {
    run();
  } catch (error) {
    return (error as { error?: { code?: string } }).error?.code;
  }
  return undefined;
};

const seedNote = (
  image: V3Image,
  number: number,
  text: string,
  updatedAt = at(1_000 + number),
) =>
  image.entries.memory.set(`note-${number}`, {
    value: {
      id: `note-${number}`,
      kind: "note",
      text,
      tags: [],
      links: [],
      createdAt: at(0),
      updatedAt,
    },
  });

const seedDecision = (
  image: V3Image,
  number: number,
  title: string,
  status: "adopted" | "proposed" = "adopted",
) =>
  image.entries.memory.set(`decision-${number}`, {
    value: {
      id: `ADR-${String(number).padStart(3, "0")}`,
      number,
      title,
      text: `${title} text`,
      status,
      proposedAt: at(0),
      updatedAt: at(2_000 + number),
    },
  });

const seedIssue = (
  image: V3Image,
  number: number,
  fields: { title?: string; labels?: string[]; status?: string } = {},
) =>
  image.entries.record.set(`r${number}`, {
    revision: 1,
    updatedAt: at(3_000 + number),
    value: {
      id: `work-${number}`,
      title: fields.title ?? `Issue ${number}`,
      status: fields.status ?? "open",
      labels: fields.labels ?? [],
      createdAt: at(0),
      dependsOn: [],
    },
  });

type Packet = PreflightPacket;

async function openImage() {
  const f = fixture();
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const work = observeV3Work(db);
  const image = recovered(db, f.seal());
  return { f, db, image, work };
}

test("preflight packs one v3 snapshot in the local packet contract", async () => {
  const { f, db, image } = await openImage();
  try {
    seedDecision(image, 1, "Adopt v3 prefix");
    seedDecision(image, 2, "Draft gate", "proposed");
    seedNote(image, 1, "newest note");
    seedNote(image, 2, "older note");
    seedIssue(image, 1, { title: "Fix preflight", labels: ["p0"] });
    seedIssue(image, 2, { title: "Second", labels: ["priority:p2"] });
    seedIssue(image, 3, { title: "Closed one", status: "closed" });
    const packet = preflightV3Project(db, image, {}, time, "forge", "a");
    expect(packet.project).toBe("a");
    expect(packet.incarnation).toBe(image.root.incarnation as string);
    expect(packet.visibility).toBe("cloud");
    expect(packet.snapshot_rev).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(packet.decisions.map((d) => d.id)).toEqual(["ADR-001"]);
    expect(packet.decisions[0]?.title.kind).toBe("untrusted");
    expect(packet.notes.map((n) => n.id)).toEqual(["note-2", "note-1"]);
    expect(packet.notes[0]?.text.kind).toBe("untrusted");
    expect(packet.notes[0]?.text.source).toBe("memory:note-2");
    expect(packet.priorities.map((p) => [p.id, p.priority])).toEqual([
      ["forge-1", 0],
      ["forge-2", 2],
    ]);
    expect(packet.priorities[0]?.title.kind).toBe("untrusted");
    expect(packet.doc_drift).toEqual([]);
    expect(packet.mandatoryRules).toEqual([]);
    expect(packet.reorient).toBe(false);
    expect(packet.pack).toContain("# Project preflight: a");
  } finally {
    f.db.close();
  }
});

test("preflight refuses a project that is not the bound one", async () => {
  const { f, db, image } = await openImage();
  try {
    expect(
      refusalCode(() =>
        preflightV3Project(db, image, { project: "b" }, time, "forge", "a"),
      ),
    ).toBe("WRONG_SCOPE");
    expect(
      refusalCode(() =>
        preflightV3Project(db, image, { project: 5 }, time, "forge", "a"),
      ),
    ).toBe("INPUT_INVALID");
    expect(
      refusalCode(() =>
        preflightV3Project(db, image, { other: "x" }, time, "forge", "a"),
      ),
    ).toBe("INPUT_INVALID");
    const packet = preflightV3Project(
      db,
      image,
      { project: "a" },
      time,
      "forge",
      "a",
    );
    expect(packet.project).toBe("a");
  } finally {
    f.db.close();
  }
});

test("preflight reports notes and priorities over the caps as omissions", async () => {
  const { f, db, image } = await openImage();
  try {
    for (const n of [1, 2, 3, 4, 5]) seedNote(image, n, `note ${n}`);
    for (const n of [1, 2, 3, 4, 5])
      seedIssue(image, n, { labels: [`p${n % 5}`] });
    const packet = preflightV3Project(db, image, {}, time, "forge", "a");
    expect(packet.notes).toHaveLength(3);
    expect(packet.priorities).toHaveLength(3);
    expect(packet.omissions).toEqual([
      { section: "notes", reason: "count_cap", count: 2, bytes: 12 },
      { section: "priorities", reason: "count_cap", count: 2, bytes: 14 },
    ]);
  } finally {
    f.db.close();
  }
});

test("preflight reports rows over the byte cap as omissions", async () => {
  const { f, db, image } = await openImage();
  try {
    for (const n of [1, 2, 3]) seedNote(image, n, "x".repeat(3000));
    const packet = preflightV3Project(db, image, {}, time, "forge", "a");
    expect(new TextEncoder().encode(packet.pack).length).toBeLessThanOrEqual(
      PREFLIGHT_MAX_BYTES,
    );
    expect(packet.notes).toHaveLength(3);
    const omitted = packet.omissions.find(
      (row) => row.section === "notes" && row.reason === "byte_cap",
    );
    expect(omitted?.count).toBeGreaterThanOrEqual(1);
  } finally {
    f.db.close();
  }
});

test("preflight refuses memory scans over MAX_SCAN_BYTES before reading bodies", async () => {
  const { f, db, image, work } = await openImage();
  try {
    image.entries.memory.set("note-1", {
      page: "missing",
      offset: 0,
      length: MAX_SCAN_BYTES + 1,
      digest: "sha256:" + "0".repeat(64),
    });
    seedIssue(image, 1);
    work.reset();
    expect(
      refusalCode(() => preflightV3Project(db, image, {}, time, "forge", "a")),
    ).toBe("UNAVAILABLE");
    expect(work.snapshot().reads ?? 0).toBe(0);
  } finally {
    f.db.close();
  }
});

test("preflight refuses inline memory scans over MAX_SCAN_BYTES", async () => {
  const { f, db, image, work } = await openImage();
  try {
    const count = Math.ceil((MAX_SCAN_BYTES + 1) / 8000);
    for (let n = 1; n <= count; n += 1) seedNote(image, n, "x".repeat(8000));
    work.reset();
    expect(
      refusalCode(() => preflightV3Project(db, image, {}, time, "forge", "a")),
    ).toBe("UNAVAILABLE");
    expect(work.snapshot().reads).toBeLessThanOrEqual(count);
  } finally {
    f.db.close();
  }
});

test("preflight reads each stored slot once, at small and large sizes", async () => {
  const { f, db, image, work } = await openImage();
  try {
    for (const n of [1, 2, 3, 4, 5]) seedNote(image, n, `note ${n}`);
    for (const n of [1, 2, 3]) seedDecision(image, n, `decision ${n}`);
    for (const n of [1, 2, 3, 4]) seedIssue(image, n);
    work.reset();
    preflightV3Project(db, image, {}, time, "forge", "a");
    expect(work.snapshot().reads).toBe(12);
    for (let n = 6; n <= 60; n += 1) seedNote(image, n, `note ${n}`);
    for (let n = 4; n <= 20; n += 1) seedDecision(image, n, `decision ${n}`);
    for (let n = 5; n <= 40; n += 1) seedIssue(image, n);
    work.reset();
    preflightV3Project(db, image, {}, time, "forge", "a");
    expect(work.snapshot().reads).toBe(120);
  } finally {
    f.db.close();
  }
});

type OwnerMcp = (
  op: string,
  input: object,
  requestId?: string,
) => Promise<Reply>;

async function openProjectFixture() {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    ADMIN_TOKEN: newKey(),
  });
  expect((await f.send(probe, {})).status).toBe(200);
  let sequence = 0;
  const mcp: OwnerMcp = (op, input, requestId) => {
    sequence += 1;
    return f.send(
      "mcp",
      {
        op,
        requestId: requestId ?? `preflight-${sequence}`,
        input,
        context: {
          actor: { kind: "agent", id: owner },
          session: { id: owner },
        },
      },
      {
        "X-Forge-Owner": owner,
        "X-Forge-Owner-Expires": String(Date.now() + 60_000),
      },
    );
  };
  return { f, mcp };
}

test("issue.preflight on the pinned DO route serves the bound project only", async () => {
  const { mcp } = await openProjectFixture();
  resultOf(await mcp("memory.add", { text: "Wire note" }));
  resultOf(await mcp("issue.create", { title: "Wire issue" }));
  const packet = resultOf<Packet>(await mcp("issue.preflight", {}));
  expect(packet.project).toBe("a");
  expect(packet.snapshot_rev).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(packet.priorities.map((p) => p.id)).toEqual(["forge-1"]);
  const named = resultOf<Packet>(
    await mcp("issue.preflight", { project: "a" }),
  );
  expect(named.project).toBe("a");
  const foreign = await mcp("issue.preflight", { project: "b" });
  expect(foreign.status).toBe(403);
  expect((foreign.body as { error: { code: string } }).error.code).toBe(
    "WRONG_SCOPE",
  );
  const invalid = await mcp("issue.preflight", { extra: 1 });
  expect(invalid.status).toBe(400);
  expect((invalid.body as { error: { code: string } }).error.code).toBe(
    "INPUT_INVALID",
  );
});

test("issue.preflight is a read: a repeated call writes nothing", async () => {
  const { f, mcp } = await openProjectFixture();
  resultOf(await mcp("memory.add", { text: "Wire note" }));
  const observed = f.observeEffects();
  const first = resultOf<Packet>(await mcp("issue.preflight", {}));
  const second = resultOf<Packet>(await mcp("issue.preflight", {}));
  expect(observed()).toEqual(noWrites);
  expect(second).toEqual(first);
});

test("issue.preflight p50 and p95 over a warm pinned route", async () => {
  const { mcp } = await openProjectFixture();
  for (const n of [1, 2, 3, 4, 5])
    resultOf(await mcp("memory.add", { text: `Note ${n}` }));
  for (const n of [1, 2, 3])
    resultOf(await mcp("issue.create", { title: `Issue ${n}` }));
  const cold = performance.now();
  const first = await mcp("issue.preflight", {});
  const coldMs = performance.now() - cold;
  expect(first.status).toBe(200);
  const times: number[] = [];
  for (let i = 0; i < 40; i += 1) {
    const started = performance.now();
    const reply = await mcp("issue.preflight", {});
    times.push(performance.now() - started);
    expect(reply.status).toBe(200);
  }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length / 2)]!;
  const p95 = times[Math.floor(times.length * 0.95)]!;
  const bytes = new TextEncoder().encode(JSON.stringify(first.body)).length;
  console.info(
    `preflight measure: cold=${coldMs.toFixed(1)}ms p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms response=${bytes}B`,
  );
});

const ORIGIN = "https://w.example";
const FRONTEND = "https://clerk.example.com";
const RESOURCE = `${ORIGIN}/mcp`;
const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;

const rpc = (method: string, params?: unknown, id: number | null = 1) =>
  JSON.stringify({
    jsonrpc: "2.0",
    ...(id === null ? {} : { id }),
    method,
    ...(params === undefined ? {} : { params }),
  });

const callTool = (name: string, args: unknown) =>
  rpc("tools/call", { name, arguments: args });

interface ToolReply {
  readonly result: {
    readonly isError: boolean;
    readonly structuredContent?: unknown;
    readonly content: readonly { readonly text: string }[];
  };
  readonly error?: { readonly code: number; readonly message: string };
}

async function setupEdge(
  options: {
    membership?: Readonly<Record<string, readonly string[]>>;
    roles?: Readonly<Record<string, Readonly<Record<string, MemberRole>>>>;
  } = {},
) {
  const { pem, sign } = await rsaFixture();
  const membership = new Map(
    Object.entries(options.membership ?? { a: ["user_member"] }).map(
      ([project, subjects]) => [project, new Set(subjects)] as const,
    ),
  );
  const backend = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_V3_PROJECTS: "a,b",
    FORGE_CLOUD_ID_PREFIX: "forge",
  });
  expect((await backend.send(probe, {})).status).toBe(200);
  const env = {
    FORGE_CLOUD_PROJECT: "a",
    FORGE_V3_PROJECTS: "a,b",
    CLERK_PUBLISHABLE_KEY: publishableKey,
    CLERK_SECRET_KEY: "fixture-secret",
    CLERK_ISSUER: FRONTEND,
    CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
    FORGE_OWNER_SUBJECT: "user_owner",
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (request: Request) => backend.fetch(request),
      }),
    },
    DIRECTORY: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (request: Request) => {
          const url = new URL(request.url);
          const project = url.searchParams.get("project") ?? "";
          const subject = url.searchParams.get("subject") ?? "";
          const active = membership.get(project)?.has(subject) ?? false;
          const role = options.roles?.[project]?.[subject];
          return Promise.resolve(
            Response.json({
              ok: true,
              value: {
                active,
                ...(active && role !== undefined ? { role } : {}),
              },
            }),
          );
        },
      }),
    },
  };
  const port = createClerkMcpPort(publishableKey, "sk_test_x", { jwtKey: pem });
  const worker = createWorker(undefined, undefined, false, () => port);
  const call = (request: Request) => worker.fetch(request, env);
  const post = (token: string, body: string) =>
    call(
      new Request(RESOURCE, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body,
      }),
    );
  const postPinned = (project: string, token: string, body: string) =>
    call(
      new Request(`${ORIGIN}/p/${project}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body,
      }),
    );
  const token = (sub = "user_member") => sign({ aud: RESOURCE, sub });
  const pinnedToken = (project: string, sub = "user_member") =>
    sign({ aud: `${ORIGIN}/p/${project}/mcp`, sub });
  return { call, post, postPinned, token, pinnedToken, backend };
}

test("unified /mcp: project_preflight serves the single authorized project without a project arg", async () => {
  const f = await setupEdge({ membership: { a: ["user_member"] } });
  const response = await f.post(
    await f.token(),
    callTool("project_preflight", {}),
  );
  expect(response.status).toBe(200);
  const reply = (await response.json()) as ToolReply;
  expect(reply.result.isError).toBe(false);
  const packet = reply.result.structuredContent as Packet;
  expect(packet.project).toBe("a");
  expect(packet.snapshot_rev).toMatch(/^sha256:[0-9a-f]{64}$/);
});

test("unified /mcp: several authorized projects require project, unknown and unauthorized are refused", async () => {
  const f = await setupEdge({
    membership: { a: ["user_member"], b: ["user_member"] },
  });
  const token = await f.token();
  const replyOf = async (args: unknown) => {
    const response = await f.post(token, callTool("project_preflight", args));
    expect(response.status).toBe(200);
    return (await response.json()) as ToolReply;
  };
  const required = await replyOf({});
  expect(required.result.isError).toBe(true);
  expect(required.result.content[0]?.text).toMatch(/^PROJECT_REQUIRED:/);
  const missing = await replyOf({ project: "z" });
  expect(missing.result.isError).toBe(true);
  expect(missing.result.content[0]?.text).toBe(
    "PROJECT_NOT_FOUND: Project z is not admitted",
  );
  const memberless = await setupEdge({
    membership: { a: ["user_member"] },
  });
  const forbidden = await memberless.post(
    await memberless.token(),
    callTool("project_preflight", { project: "b" }),
  );
  const refused = (await forbidden.json()) as ToolReply;
  expect(refused.result.isError).toBe(true);
  expect(refused.result.content[0]?.text).toBe(
    "PROJECT_FORBIDDEN: Project b is not authorized",
  );
});

test("unified /mcp: a caller without membership gets the common 403", async () => {
  const f = await setupEdge({ membership: {} });
  const response = await f.post(
    await f.token(),
    callTool("project_preflight", {}),
  );
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: "forbidden" });
});

test("pinned /mcp: project_preflight names the pinned project and refuses another", async () => {
  const f = await setupEdge({ membership: { a: ["user_member"] } });
  const token = await f.pinnedToken("a");
  const named = await f.postPinned(
    "a",
    token,
    callTool("project_preflight", { project: "a" }),
  );
  const settled = (await named.json()) as ToolReply;
  expect(settled.result.isError).toBe(false);
  expect((settled.result.structuredContent as Packet).project).toBe("a");
  const foreign = await f.postPinned(
    "a",
    token,
    callTool("project_preflight", { project: "b" }),
  );
  const refused = (await foreign.json()) as ToolReply;
  expect(refused.result.isError).toBe(true);
  expect(refused.result.content[0]?.text).toMatch(/^WRONG_SCOPE:/);
});

const hostOf = (overrides: Record<string, unknown> = {}) => ({
  project: "a",
  device: owner,
  principal: ["owner", owner, owner] as const,
  prefix: "forge",
  expiresAt: time + 3_600_000,
  now: time,
  mcp: true as const,
  fillHeldLease: true as const,
  ...overrides,
});

const cmdBody = (
  op: string,
  input: Record<string, unknown>,
  requestId: string,
  snapshotRev?: string,
  context: Record<string, unknown> = {},
) =>
  JSON.stringify({
    requestId,
    op,
    input,
    ...(snapshotRev === undefined ? {} : { snapshotRev }),
    context: {
      actor: { kind: "agent", id: owner },
      session: { id: owner },
      ...context,
    },
  });

const failureOf = (
  run: () => unknown,
): {
  code?: string | undefined;
  message?: string | undefined;
  observed?: unknown;
} => {
  try {
    run();
  } catch (error) {
    const e = (
      error as {
        error?: { code?: string; message?: string; observed?: unknown };
      }
    ).error;
    return { code: e?.code, message: e?.message, observed: e?.observed };
  }
  return {};
};

const asyncFailureOf = async (
  run: () => Promise<unknown>,
): Promise<{
  code?: string | undefined;
  message?: string | undefined;
  observed?: unknown;
}> => {
  try {
    await run();
  } catch (error) {
    const e = (
      error as {
        error?: { code?: string; message?: string; observed?: unknown };
      }
    ).error;
    return { code: e?.code, message: e?.message, observed: e?.observed };
  }
  return {};
};

test("snapshot_rev refuses stale write with active decision ids and succeeds after fresh preflight", async () => {
  const { f, db, image } = await openImage();
  try {
    seedDecision(image, 1, "Initial rule");
    const first = preflightV3Project(db, image, {}, time, "forge", "a");
    seedDecision(image, 2, "Second rule");
    const headBefore = image.head;
    const stagedBefore = image.staged.length;
    const stale = failureOf(() =>
      commandV3(
        db,
        f.seal(),
        image,
        cmdBody(
          "issue.create",
          { title: "Outdated write" },
          "snap-1",
          first.snapshot_rev,
        ),
        hostOf(),
      ),
    );
    expect(stale.code).toBe("STALE_SNAPSHOT");
    expect(stale.message).toContain("ADR-001");
    expect(stale.message).toContain("ADR-002");
    expect(stale.message).toContain("project_preflight");
    expect(image.head).toBe(headBefore);
    expect(image.staged.length).toBe(stagedBefore);
    expect(image.stale).toBe(false);
    expect(image.entries.record.size).toBe(0);
    const fresh = preflightV3Project(db, image, {}, time, "forge", "a");
    expect(fresh.snapshot_rev).not.toBe(first.snapshot_rev);
    const ok = commandV3(
      db,
      f.seal(),
      image,
      cmdBody(
        "issue.create",
        { title: "Fresh write" },
        "snap-2",
        fresh.snapshot_rev,
      ),
      hostOf(),
    );
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { result: { id: string } }).result.id).toBe(
      "forge-1",
    );
  } finally {
    f.db.close();
  }
});

test("snapshot_rev rejects malformed values at adapter and command layers", async () => {
  for (const bad of [
    "",
    "sha256:short",
    "SHA256:" + "a".repeat(64),
    "sha256:" + "g".repeat(64),
    42,
    null,
  ]) {
    const resolved = resolveSnapshotRev("issue.create", {
      title: "x",
      snapshot_rev: bad,
    });
    expect(resolved).toEqual({
      kind: "invalid",
      message: SNAPSHOT_REV_INVALID_MESSAGE,
    });
  }
  const f = await setupEdge({ membership: { a: ["user_member"] } });
  const response = await f.post(
    await f.token(),
    callTool("issue_create", { title: "bad rev", snapshot_rev: "not-a-sha" }),
  );
  const reply = (await response.json()) as ToolReply;
  expect(reply.result.isError).toBe(true);
  expect(reply.result.content[0]?.text).toContain("INPUT_INVALID");
  const { f: local, db, image } = await openImage();
  try {
    const refused = failureOf(() =>
      commandV3(
        db,
        local.seal(),
        image,
        cmdBody("issue.create", { title: "x" }, "snap-bad", "sha256:bad"),
        hostOf(),
      ),
    );
    expect(refused.code).toBe("INPUT_INVALID");
    const onRead = failureOf(() =>
      commandV3(
        db,
        local.seal(),
        image,
        cmdBody("issue.list", {}, "snap-read", "sha256:" + "0".repeat(64)),
        hostOf(),
      ),
    );
    expect(onRead.code).toBe("INPUT_INVALID");
  } finally {
    local.db.close();
  }
});

test("a stale write that would also be refused records nothing, so a fresh retry can reuse its id", async () => {
  const { f, db, image } = await openImage();
  try {
    seedDecision(image, 1, "Initial rule");
    const first = preflightV3Project(db, image, {}, time, "forge", "a");
    seedDecision(image, 2, "Second rule");
    const headBefore = image.head;
    const comment = (snapshotRev: string) =>
      failureOf(() =>
        commandV3(
          db,
          f.seal(),
          image,
          cmdBody(
            "issue.comment",
            { id: "forge-99", body: "On a missing issue" },
            "snap-missing",
            snapshotRev,
          ),
          hostOf(),
        ),
      );
    expect(comment(first.snapshot_rev).code).toBe("STALE_SNAPSHOT");
    expect(image.head).toBe(headBefore);
    const fresh = preflightV3Project(db, image, {}, time, "forge", "a");
    expect(comment(fresh.snapshot_rev).code).toBe("NOT_FOUND");
    expect(image.head).toBe(headBefore + 1);
  } finally {
    f.db.close();
  }
});

test("a project on the older store refuses snapshot_rev instead of ignoring it", () => {
  const opened: string[] = [];
  const refused = failureOf(() =>
    runCommand(
      cmdBody(
        "issue.create",
        { title: "Unchecked" },
        "snap-older",
        `sha256:${"a".repeat(64)}`,
      ),
      {
        ...hostOf(),
        idPrefix: "forge",
        recheck: () => undefined,
        open: () => {
          opened.push("store");
          throw new Error("The store must stay closed");
        },
      } as never,
    ),
  );
  expect(refused.code).toBe("INPUT_INVALID");
  expect(refused.message).toContain("snapshot_rev");
  expect(opened).toEqual([]);
});

test("committed replay still replays after active decisions move on", async () => {
  const { f, db, image } = await openImage();
  try {
    seedDecision(image, 1, "Initial rule");
    const first = preflightV3Project(db, image, {}, time, "forge", "a");
    const created = commandV3(
      db,
      f.seal(),
      image,
      cmdBody(
        "issue.create",
        { title: "Replayable" },
        "snap-replay",
        first.snapshot_rev,
      ),
      hostOf(),
    );
    expect(created.status).toBe(200);
    const createdResult = (await created.json()) as { result: { id: string } };
    const next = recovered(db, f.seal());
    seedDecision(next, 2, "Moved rule");
    const replayed = commandV3(
      db,
      f.seal(),
      next,
      cmdBody(
        "issue.create",
        { title: "Replayable" },
        "snap-replay",
        first.snapshot_rev,
      ),
      hostOf(),
    );
    expect(replayed.status).toBe(200);
    const replayedResult = (await replayed.json()) as {
      result: { id: string };
    };
    expect(replayedResult.result.id).toBe(createdResult.result.id);
    const conflict = failureOf(() =>
      commandV3(
        db,
        f.seal(),
        next,
        cmdBody("issue.create", { title: "Replayable" }, "snap-replay"),
        hostOf(),
      ),
    );
    expect(conflict.code).toBe("INPUT_CONFLICT");
  } finally {
    f.db.close();
  }
});

test("orient_and_claim returns STALE_SNAPSHOT as an error instead of claimed:false", async () => {
  const { f, db, image } = await openImage();
  try {
    seedDecision(image, 1, "Initial rule");
    seedIssue(image, 1, { title: "Claim target" });
    const first = preflightV3Project(db, image, {}, time, "forge", "a");
    seedDecision(image, 2, "New rule");
    const stale = await asyncFailureOf(() =>
      mcpCommandV3(
        db,
        f.seal(),
        image,
        cmdBody(
          "cloud.orient-and-claim",
          { id: "forge-1" },
          "oc-stale",
          first.snapshot_rev,
        ),
        hostOf(),
      ),
    );
    expect(stale.code).toBe("STALE_SNAPSHOT");
    expect(stale.message).toContain("ADR-002");
    expect(image.entries.lease.size).toBe(0);
    const fresh = preflightV3Project(db, image, {}, time, "forge", "a");
    const claimed = await mcpCommandV3(
      db,
      f.seal(),
      image,
      cmdBody(
        "cloud.orient-and-claim",
        { id: "forge-1" },
        "oc-fresh",
        fresh.snapshot_rev,
      ),
      hostOf(),
    );
    expect(claimed.status).toBe(200);
    const body = (await claimed.json()) as { result: { claimed: boolean } };
    expect(body.result.claimed).toBe(true);
  } finally {
    f.db.close();
  }
});

test("two writers racing on snapshot_rev: stale writer refuses and omission still succeeds", async () => {
  const { f, db, image } = await openImage();
  try {
    seedDecision(image, 1, "Rule one");
    const snap1 = preflightV3Project(db, image, {}, time, "forge", "a");
    const w1 = commandV3(
      db,
      f.seal(),
      image,
      cmdBody(
        "issue.create",
        { title: "Winner" },
        "race-1",
        snap1.snapshot_rev,
      ),
      hostOf(),
    );
    expect(w1.status).toBe(200);
    const next = recovered(db, f.seal());
    seedDecision(next, 2, "Rule two");
    const loser = failureOf(() =>
      commandV3(
        db,
        f.seal(),
        next,
        cmdBody(
          "issue.create",
          { title: "Loser" },
          "race-2",
          snap1.snapshot_rev,
        ),
        hostOf(),
      ),
    );
    expect(loser.code).toBe("STALE_SNAPSHOT");
    expect(next.entries.record.size).toBe(1);
    const omitted = commandV3(
      db,
      f.seal(),
      next,
      cmdBody("issue.create", { title: "No snapshot_rev" }, "race-3"),
      hostOf(),
    );
    expect(omitted.status).toBe(200);
  } finally {
    f.db.close();
  }
});

test("assertSnapshotRev caps active decision ids and matches activeDecisionSnapshot", async () => {
  const { f, db, image } = await openImage();
  try {
    for (let n = 1; n <= 25; n += 1) seedDecision(image, n, `Rule ${n}`);
    const snap = activeDecisionSnapshot(
      db,
      image,
      image.root.incarnation as string,
    );
    expect(snap.activeDecisionIds).toHaveLength(25);
    const packet = preflightV3Project(db, image, {}, time, "forge", "a");
    expect(snap.snapshotRev).toBe(packet.snapshot_rev);
    const refused = failureOf(() =>
      assertSnapshotRev(
        db,
        image,
        image.root.incarnation as string,
        "sha256:" + "0".repeat(64),
      ),
    );
    expect(refused.code).toBe("STALE_SNAPSHOT");
    const observed = refused.observed as {
      active_decision_ids: string[];
      omitted: number;
    };
    expect(observed.active_decision_ids).toHaveLength(20);
    expect(observed.omitted).toBe(5);
    expect(refused.message).toContain("(+5 more)");
  } finally {
    f.db.close();
  }
});

import { hosted } from "../../cloud/src/hosted-registration.ts";
import { packProjectPreflight } from "../../src/blocks/work/project-preflight.ts";
import {
  activeOrderedDecisions,
  computeSnapshotRev,
} from "../../src/blocks/work/project-preflight-rev.ts";
import { preflightRows } from "../../src/blocks/work/project-preflight-rows.ts";

test("registered overview and snapshot preserve direct bytes across ordering, ties and omissions", () => {
  const work = hosted.records("work");
  const large = "x".repeat(PREFLIGHT_MAX_BYTES + 1);
  const decisions = Array.from({ length: 64 }, (_, i) => {
    const n = (i * 17) % 64;
    return {
      id: "ADR-" + n,
      revision: n + 1,
      title: "Rule " + n,
      status: n % 5 ? "adopted" : "proposed",
      updatedAt: at(n % 7),
      pendingDocTargets: ["doc-" + n],
    };
  });
  const empty = { decisionRows: [], noteRows: [], issueRows: [] };
  for (const rows of [
    empty,
    { ...empty, decisionRows: decisions },
    {
      ...empty,
      noteRows: [{ id: "note-1", text: large }],
      issueRows: [{ id: "work-1", title: large, status: "open" }],
    },
  ]) {
    const { decisions, docDrift, notes, priorities } = preflightRows(rows);
    const adopted = decisions.flatMap((d) =>
      d.status === "adopted" ? [{ ...d, status: d.status }] : [],
    );
    const active = activeOrderedDecisions(adopted);
    const expected = packProjectPreflight({
      project: "a",
      incarnation: "root",
      visibility: "cloud",
      decisions,
      notes,
      priorities,
      doc_drift: docDrift,
      mandatoryRules: [],
    });
    expect(JSON.stringify(work.pack("a", "root", rows))).toBe(
      JSON.stringify(expected),
    );
    expect(JSON.stringify(work.snapshot("root", adopted))).toBe(
      JSON.stringify({
        snapshotRev: computeSnapshotRev("root", "cloud", active),
        activeDecisionIds: active.map((d) => d.id),
      }),
    );
  }
}, 5000);

function withoutWork() {
  const original = hosted.workRecords;
  hosted.workRecords = undefined;
  return {
    [Symbol.dispose]() {
      hosted.workRecords = original;
    },
  };
}

test("missing tracker refuses overview and snapshot guarded write without effects", async () => {
  const f = guardFixture();
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const image = recovered(db, f.seal());
  try {
    const overview = () =>
      preflightV3Project(db, image, {}, time, "forge", "a");
    const rev = overview().snapshot_rev;
    const observed = f.observeEffects();
    using _work = withoutWork();
    const read = failureOf(overview);
    const write = failureOf(() =>
      commandV3(
        db,
        f.seal(),
        image,
        cmdBody("memory.add", { text: "Blocked" }, "blocked", rev),
        hostOf(),
      ),
    );
    expect(observed()).toEqual(noWrites);
    for (const refusal of [read, write]) {
      expect(refusal.code).toBe("UNAVAILABLE");
      expect(refusal.message).toContain("issue tracker");
    }
  } finally {
    f.db.close();
  }
}, 10000);
