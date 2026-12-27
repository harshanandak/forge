import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { writableStore } from "../../cloud/src/store.ts";
import { Project } from "../../cloud/src/project.ts";
import { promoteV3 } from "../../cloud/src/v3-promote.ts";
import { revokeV3Token } from "../../cloud/src/v3-tokens.ts";
import { signRow } from "../../cloud/src/v3-seal.ts";
import { append, readV3Value } from "../../cloud/src/v3-store.ts";
import { canonicalJson, digestValue } from "../../src/core/config/pointer.ts";
import {
  guardFixture,
  portableOf,
  portableUpload,
  probe,
  recovered,
} from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const time = Date.parse("2026-11-20T12:00:00.000Z");
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const actor = { kind: "agent", id: "fixture" } as const;
const session = { id: "fixture" } as const;
const holder = { actor, session };
const ownerHeaders = {
  "X-Forge-Owner": "laptop",
  "X-Forge-Owner-Expires": String(time + 7_200_000),
};
const create = {
  op: "issue.create",
  requestId: "create",
  input: { title: "Before" },
  context: { actor },
};
const claim = {
  op: "issue.claim",
  requestId: "claim",
  input: { id: "forge-1", ttlSeconds: 60 },
  context: { actor, session },
};
const comment = {
  op: "issue.comment",
  requestId: "comment",
  input: { id: "forge-1", body: "A comment" },
  context: { actor },
};
const close = {
  op: "issue.close",
  requestId: "close",
  input: { id: "forge-2", withoutReceipt: "manual" },
  context: { actor, session, leaseGeneration: 1 },
};

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Json = Record<string, unknown>;
type CommitRow = { sequence: number; body: string };
const value = <T>(reply: { body: unknown }) =>
  (reply.body as { value: T }).value;
const typed = (f: Fixture, call: object) =>
  f.send(`${probe}/command`, call, ownerHeaders);
const commitRows = (f: Fixture) =>
  f.db
    .query<CommitRow, []>(
      "SELECT sequence, body FROM cloud_v3_commits ORDER BY sequence",
    )
    .all();
const frameOf = (row: CommitRow) => JSON.parse(row.body) as Json;

async function provision(f: Fixture) {
  expect((await f.send(probe, {})).status).toBe(200);
}

async function checkpoint(f: Fixture) {
  for (let i = 0; i < 8; i++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    if (!value<{ more: boolean }>(reply).more) break;
  }
  expect(commitRows(f)).toEqual([]);
}

async function activatedTarget() {
  const source = guardFixture(env);
  await provision(source);
  for (const call of [
    create,
    { ...create, requestId: "create-second", input: { title: "Second" } },
    claim,
  ])
    expect((await typed(source, call)).status).toBe(200);
  await checkpoint(source);
  const target = guardFixture(env);
  const upload = portableUpload(target, portableOf(source));
  for (const page of [0, 1, 2]) expect((await upload(page)).status).toBe(200);
  source.db.close();
  return target;
}

async function postPromotionLease(sequence: number) {
  const scratch = guardFixture(env);
  await provision(scratch);
  const reply = await scratch.send(
    `${probe}/claim`,
    {
      subject: "issue:work-2",
      holder,
      requestId: "post-promote-claim",
      ttlMs: 3_600_000,
    },
    ownerHeaders,
  );
  expect(reply.status).toBe(200);
  const row = scratch.db
    .query<{ body: string }, []>(
      "SELECT body FROM cloud_v3_commits WHERE sequence=1",
    )
    .get();
  scratch.db.close();
  if (!row) throw new Error("missing scratch lease frame");
  return { ...(JSON.parse(row.body) as Json), sequence };
}

async function installPromotedRoot(
  f: Fixture,
  options: { lease?: boolean } = {},
) {
  const db = writableStore(f.storage);
  const seal = f.seal();
  const image = recovered(db, seal);
  const root = image.root;
  const approval = {
    id: "00000000-0000-4000-8000-000000000001",
    operationDigest: digestValue(["restore.promote", root.activationDigest]),
    approver: digestValue(["owner", "fixture"]),
    approvedAt: time + 1,
    expiresAt: time + 600_000,
  };
  const { sequence: promoteSequence } = promoteV3({
    db,
    seal,
    image,
    project: "a",
    admit: Project.admitLeaseRequest,
    now: time + 2,
    authority: {
      approval,
      receiptInput: approval,
      retryUntil: time + 3_600_000,
      spend: () => undefined,
    },
  });
  if (options.lease === true) {
    const sequence = promoteSequence + 1;
    const lease = canonicalJson(await postPromotionLease(sequence));
    f.db.run("INSERT INTO cloud_v3_commits VALUES (?, ?, ?)", [
      sequence,
      lease,
      signRow(f.seal(), root.incarnation, sequence, lease),
    ]);
  }
  f.restart();
}

async function promotedFixture(options: {
  checkpoint?: boolean;
  lease?: boolean;
}) {
  const f = await activatedTarget();
  await installPromotedRoot(f, options);
  if (options.checkpoint === true) await checkpoint(f);
  return f;
}

function expectStopped(reply: { status: number; body: unknown }) {
  expect(reply.status).toBe(409);
  expect(reply.body).toMatchObject({
    error: {
      code: "INPUT_CONFLICT",
      message: "The project is stopped",
    },
  });
}

async function postExport(f: Fixture) {
  const response = await f.fetch(
    new Request("https://fixture.example/p/a/export", { method: "POST" }),
  );
  return { status: response.status, body: (await response.json()) as Json };
}

test("v3 stop fence refuses typed commands comments closes lease claims and fixture frames without appending", async () => {
  const f = await promotedFixture({ lease: true });
  using _db = f.db;
  const before = commitRows(f).map(({ body }) => body);
  const writes = [
    () => typed(f, { ...create, requestId: "stopped-create" }),
    () => typed(f, { ...comment, requestId: "stopped-comment" }),
    () => typed(f, { ...close, requestId: "stopped-close" }),
    () =>
      f.send(
        `${probe}/claim`,
        {
          subject: "issue:work-other",
          holder,
          requestId: "stopped-lease-claim",
          ttlMs: 3_600_000,
        },
        ownerHeaders,
      ),
    () =>
      f.send(`${probe}/commits`, {
        frames: [{ operation: "fixture.note", time, events: [] }],
      }),
  ];
  for (const write of writes) expectStopped(await write());
  expect(commitRows(f).map(({ body }) => body)).toEqual(before);
});

test("v3 stop fence admits a release-only batch when token revocation releases a lease", async () => {
  const f = await promotedFixture({ lease: true });
  using _db = f.db;
  const issued = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: 3_600_000,
  });
  expect(issued.status).toBe(200);
  const before = commitRows(f).length;
  const reply = await f.send("revoke", {
    id: value<{ id: string }>(issued).id,
  });
  expect(reply.status).toBe(200);
  expect(value<{ released: string[] }>(reply).released).toEqual([
    "issue:work-2",
  ]);
  const rows = commitRows(f);
  expect(rows).toHaveLength(before + 1);
  expect(frameOf(rows.at(-1)!)).toMatchObject({ operation: "lease.release" });
});

test("v3 stop fence still allows checkpointing and token issue", async () => {
  const f = await promotedFixture({ lease: true });
  using _db = f.db;
  const issued = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: 3_600_000,
  });
  expect(issued.status).toBe(200);
  await checkpoint(f);
});

test("v3 stop fence leaves ordinary roots without a control slot unchanged", async () => {
  const f = guardFixture(env);
  using _db = f.db;
  await provision(f);
  expect(
    recovered(writableStore(f.storage), f.seal()).entries.control.size,
  ).toBe(0);
  expect((await typed(f, create)).status).toBe(200);
  expect(
    (
      await typed(f, {
        ...create,
        requestId: "create-second",
        input: { title: "Second" },
      })
    ).status,
  ).toBe(200);
  expect((await typed(f, comment)).status).toBe(200);
  expect((await typed(f, claim)).status).toBe(200);
  expect(
    (
      await f.send(
        `${probe}/claim`,
        {
          subject: "issue:work-2",
          holder,
          requestId: "ordinary-lease-claim",
          ttlMs: 3_600_000,
        },
        ownerHeaders,
      )
    ).status,
  ).toBe(200);
  expect((await typed(f, close)).status).toBe(200);
  expect(
    (
      await f.send(`${probe}/commits`, {
        frames: [{ operation: "fixture.note", time, events: [] }],
      })
    ).status,
  ).toBe(200);
});

test("v3 stop fence is admission-only: the fold still accepts an ordinary frame after promote", async () => {
  const f = await activatedTarget();
  using _db = f.db;
  await installPromotedRoot(f, { lease: true });
  expect(commitRows(f).map((row) => frameOf(row).operation)).toEqual([
    "restore.activate",
    "restore.promote",
    "lease.claim",
  ]);
  const db = writableStore(f.storage);
  const image = recovered(db, f.seal());
  expect(image.root.activationDigest).toBeUndefined();
  expect(readV3Value(db, image, "lease", "issue:work-2")).toMatchObject({
    generation: 1,
    subject: "issue:work-2",
  });
});

test("v3 status after promotion returns stopped from control with a retained restore stage", async () => {
  const f = await promotedFixture({ lease: true });
  using _db = f.db;
  const db = writableStore(f.storage);
  const image = recovered(db, f.seal());
  const control = readV3Value(db, image, "control", "global") as {
    stopAll: string | null;
  };
  expect(control.stopAll).not.toBeNull();
  const stage = f.db
    .query<{ pin: string }, []>(
      "SELECT pin FROM cloud_v3_restore WHERE id='directory:0'",
    )
    .get();
  if (!stage) throw new Error("missing retained restore stage");
  const reply = await f.send("status");
  expect(reply.status).toBe(200);
  expect(reply.body).toMatchObject({
    ok: true,
    value: {
      initialized: true,
      stopped: true,
      v3: { activated: false, coveredHead: image.root.coveredHead },
      restore: { staged: 3, next: 3, pin: stage.pin },
    },
  });
});

test("v3 export refuses while activated then succeeds after promotion and checkpoint", async () => {
  const f = await activatedTarget();
  using _db = f.db;
  const activated = await postExport(f);
  expect(activated.status).toBe(409);
  expect(activated.body.error).toMatchObject({
    code: "INPUT_CONFLICT",
  });
  expect(String((activated.body.error as Json).message)).toContain(
    "the root is an activated restore",
  );
  await installPromotedRoot(f, { lease: true });
  await checkpoint(f);
  const reply = await postExport(f);
  expect(reply.status).toBe(200);
  const exported = value<{
    manifest: { format: string; head: number };
    pages: unknown[];
  }>(reply);
  expect(exported.manifest.format).toBe("forge-cloud-portable/5");
  expect(exported.manifest.head).toBe(
    recovered(writableStore(f.storage), f.seal()).head,
  );
  expect(exported.pages).toHaveLength(3);
});

test("revoke releases a lease without reading a damaged global control slot", async () => {
  const f = await promotedFixture({ lease: true });
  using _db = f.db;
  const issued = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: 3_600_000,
  });
  const db = writableStore(f.storage);
  const image = recovered(db, f.seal());
  image.entries.control.get = () => {
    throw new Error("damaged control");
  };
  const result = revokeV3Token(
    db,
    f.seal(),
    value<{ id: string }>(issued).id,
    time,
    () => image,
  );
  expect(result).toMatchObject({ released: ["issue:work-2"] });
});

test("a stopped root refuses a mixed release batch after checking image freshness", async () => {
  const f = await promotedFixture({ lease: true });
  using _db = f.db;
  const db = writableStore(f.storage);
  const image = recovered(db, f.seal());
  const batch = ["lease.release", "fixture.note"].map((operation) => ({
    operation,
    time,
    events: [],
  }));
  const write = () => append(db, f.seal(), image, batch);
  const before = commitRows(f);
  expect(write).toThrow("The project is stopped");
  expect(commitRows(f)).toEqual(before);
  const releaseImage = recovered(db, f.seal());
  releaseImage.head--;
  expect(() => append(db, f.seal(), releaseImage, batch.slice(0, 1))).toThrow(
    "Cloud v3 root is unavailable",
  );
  expect(releaseImage.stale).toBe(true);
  image.head--;
  expect(write).toThrow("Cloud v3 root is unavailable");
  expect(image.stale).toBe(true);
});

test("a promoted root with an unretained stage blocks export and status", async () => {
  const f = await promotedFixture({ checkpoint: true });
  using _db = f.db;
  f.db.run("UPDATE cloud_v3_restore SET verified=0");
  expect((await postExport(f)).status).toBe(409);
  expect((await f.send("status")).status).toBe(503);
});
