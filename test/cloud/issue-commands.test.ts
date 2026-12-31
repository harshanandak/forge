import { createHash } from "node:crypto";
import { transactionalKv } from "../../cloud/conformance/storage.ts";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DUMP_MIGRATION,
  IMPORT_MIGRATION,
  DUMP_USAGE_SQL,
  limitsFrom,
} from "../../cloud/src/dump.ts";
import { Project, domain } from "../../cloud/src/project.ts";
import {
  readOnlyStore,
  durableStore,
  PRAGMA_TABLE,
  TABLE_PROBE,
  type DurableStorage,
} from "../../cloud/src/store.ts";
import { GUARD_TABLE_PROBE, stripGuardReads } from "./format-guard-reads.ts";
import { TOKEN_LOOKUP, TOKENS } from "../../cloud/src/tokens.ts";
import { prepareCommand, runCommand } from "../../cloud/src/issue-commands.ts";
import {
  PRE_WATERMARK,
  WATERMARK_SCHEMA,
  OLD_SCHEMA,
  setupCalls,
} from "./old-schema.ts";
import {
  commit as stateCommit,
  read as stateRead,
} from "./state-input.fixture.ts";
import {
  receiptScope,
  scopeRequestId,
} from "../../cloud/src/issue-request-id.ts";
import { MAX_RECEIPTS } from "../../cloud/src/issue-receipts.ts";
import { commandWrite, prepareReceipt } from "../../cloud/src/command-write.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { canonicalJson, digestValue } from "../../src/core/config/pointer.ts";
import { listIssues } from "../../cloud/src/issue-list.ts";
import { commentIssue } from "../../cloud/src/issue-comment.ts";
import { createIssue } from "../../cloud/src/issue-create.ts";
import { updateIssue } from "../../cloud/src/issue-update.ts";
import { depIssue } from "../../cloud/src/issue-dep.ts";
import { linkIssue } from "../../cloud/src/issue-link.ts";
import { closeIssue } from "../../cloud/src/issue-close.ts";
import { claimIssue } from "../../cloud/src/issue-claim.ts";
import { releaseIssue, renewIssue } from "../../cloud/src/issue-lease.ts";
import {
  LEASE_READS,
  MAX_RECORD_BYTES,
  parseBody,
  RECORD_READS,
  ROWS,
  SCAN,
  shownItem,
  type IssueViews,
} from "../../cloud/src/issue-read.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { stockIngress } from "./stock-ingress.fixture.ts";
import manifest from "../../src/blocks/work/forge.block.json" with { type: "json" };
import { createStateClient } from "../../src/assembly/state-client.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import type {
  StateCommitRequest,
  StateCommitResult,
  StateQuery,
  StateReadResult,
  StateReadVersion,
} from "../../src/ports/state-protocol.ts";
import { restoredTables, stoppedTables } from "./restore-expect.fixture.ts";
import { releasedTables } from "../../cloud/conformance/restored.ts";
import { refuse } from "../../src/core/trust/index.ts";
import { migrate, stateMigrations } from "../../src/core/state/migrations.ts";
import type { SqlDatabase, SqlRow, SqlValue } from "../../src/ports/store.ts";
import { exitCode } from "../../src/surface/result.ts";
import { issueStoreSnapshot } from "./issue-command-storage.fixture.ts";
import {
  BODY,
  DUMP,
  maxCalls,
  legacySource,
  receiptResult,
  pagesOf,
  tablesOf,
  type Tables,
} from "../../cloud/conformance/max-source.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: crypto.timingSafeEqual.bind(crypto),
  });
await mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
afterEach(() => mock.restore());
const { createConfiguredWorker } =
  await import("../../cloud/src/adapters/workers-oauth/compose.ts");

afterAll(() => mock.restore());

const start = 1_800_000_000_000,
  day = 86_400_000,
  limit = 512 * 1024;
const vars = {
  FORGE_CLOUD_PROJECT: "p",
  ADMIN_TOKEN: "admin-secret",
  FORGE_CLOUD_ID_PREFIX: "forge",
};
const needsId = "input must be { id } with a valid issue id";
const commentNeedsId =
  "input must be { id, limit?, cursor? } with a valid issue id";
interface Envelope {
  ok: boolean;
  status?: string;
  op?: string;
  result?: unknown;
  error?: { code: string; message: string };
  value?: { token: string };
}
interface AdminEnvelope {
  ok: boolean;
  value?: {
    initialized?: boolean;
    done?: boolean;
    page?: number;
    next?: string | null;
    tables: Tables;
  };
  error?: { code: string; message?: string };
}
type Fetcher = { fetch: (request: Request, env: never) => Promise<Response> };
type Options = {
  ingress?: ReturnType<typeof stockIngress>;
  token?: string;
  headers?: Record<string, string>;
  name?: string;
  via?: Fetcher | "direct";
  method?: string;
  /** The route under the project: `command` unless a raw lease route is meant. */
  path?: string;
};

// Fixtures that share a registry are projects of one deployment: the id a name maps to picks the object.
function fixture(
  settings: Record<string, unknown> = vars,
  name = "p",
  registry = new Map<string, () => Project>(),
) {
  const env = { ...settings, FORGE_CLOUD_PROJECT: name };
  let t = start;
  spyOn(Date, "now").mockImplementation(() => t);
  const db = new Database(":memory:"),
    values = new Map<string, unknown>(),
    calls: string[] = [],
    probes: string[] = [];
  // Opt-in (`on`): what the work-record statements hand back, as the Worker would receive it. A row of
  // numbers only is an aggregate counter; every other column of a row counts, as UTF-8 bytes of its text.
  const meter = { on: false, bytes: 0, cells: [] as string[] };
  const storage: DurableStorage = {
    sql: {
      exec: (sql, ...bindings) => {
        calls.push(sql);
        if (sql === TABLE_PROBE) probes.push(bindings[0] as string);
        const rows = db
          .query(sql)
          .all(
            ...bindings.map((value) =>
              value instanceof ArrayBuffer ? new Uint8Array(value) : value,
            ),
          ) as Record<string, unknown>[];
        if (meter.on && sql.includes("state_records") && sql !== TABLE_PROBE)
          for (const row of rows) {
            const cells = Object.values(row).filter((v) => v !== null);
            if (cells.every((v) => typeof v === "number")) continue;
            for (const cell of cells) {
              const text =
                typeof cell === "string" ? cell : JSON.stringify(cell);
              meter.cells.push(text);
              meter.bytes += new TextEncoder().encode(text).length;
            }
          }
        return { toArray: () => rows };
      },
    },
    ...transactionalKv(
      values,
      (body) => {
        calls.push("transaction");
        return db.transaction(body)();
      },
      (key) => calls.push(`put ${key}`),
    ),
    get: (key) => {
      calls.push(`get ${key}`);
      return Promise.resolve(values.get(key));
    },
    delete: (key) => {
      calls.push(`delete ${key}`);
      return Promise.resolve(values.delete(key));
    },
  };
  let project = new Project({ storage }, env);
  registry.set(name, () => project);
  const reached: string[] = [];
  const bindings = {
    ...env,
    PROJECTS: {
      idFromName: (name: string) => name,
      get: (id: unknown) => {
        reached.push(String(id));
        return registry.get(String(id))!();
      },
    },
  };
  const receiptKeys = new Map<string, string>();
  const receiptKey = (id: string) => receiptKeys.get(id) ?? `request:${id}`;
  const receiptRows = () =>
    db.query("SELECT 1 FROM sqlite_master WHERE name='state_records'").get()
      ? rowsOf(db, "forge/cloud")
      : [];
  async function send(body: unknown, o: Options = {}) {
    const beforeKeys = new Set(receiptRows().map((r) => r.key));
    const request = new Request(
      `https://w.example/p/${o.name ?? name}/${o.path ?? "command"}`,
      {
        method: o.method ?? "POST",
        headers: {
          ...(o.token === undefined
            ? {}
            : { authorization: `Bearer ${o.token}` }),
          ...o.headers,
        },
        ...(o.method === "GET"
          ? {}
          : {
              body:
                typeof body === "string" ||
                body instanceof ReadableStream ||
                body instanceof Uint8Array
                  ? body
                  : JSON.stringify(body),
              duplex: "half",
            }),
      },
    );
    calls.length = 0;
    probes.length = 0;
    const response =
      (await o.ingress?.observe(request, bindings)) ??
      (o.via === "direct"
        ? await project.fetch(request)
        : await (o.via ?? createWorker()).fetch(request, bindings as never));
    const text = await response.text();
    const json = JSON.parse(text) as Envelope;
    const raw =
      typeof body === "object" && body !== null && "requestId" in body
        ? String(body.requestId)
        : undefined;
    const added = receiptRows().filter(
      (r) =>
        !beforeKeys.has(r.key) &&
        JSON.stringify(receiptResult(r)) ===
          JSON.stringify(json.ok ? json.result : json.error),
    );
    if (raw !== undefined && added.length === 1 && !receiptKeys.has(raw))
      receiptKeys.set(raw, added[0]!.key);
    return {
      status: response.status,
      text,
      bytes: new TextEncoder().encode(text).length,
      type: response.headers.get("content-type"),
      probes: [...probes],
      json,
      code: json.error?.code,
      exit: exitCode(json as never),
      touched: [...calls],
    };
  }
  const device = async (ttlMs = day, who = "laptop", session?: string) => {
    const response = await createWorker().fetch(
      new Request(`https://w.example/p/${name}/devices`, {
        method: "POST",
        headers: { authorization: `Bearer ${vars.ADMIN_TOKEN}` },
        body: JSON.stringify({
          device: who,
          ttlMs,
          ...(session === undefined ? {} : { session }),
        }),
      }),
      bindings,
    );
    reached.length = 0;
    return ((await response.json()) as Envelope).value!.token;
  };
  // An admin route through the real Worker: a GET without a body, a POST with one.
  const admin = async (route: string, body?: string) => {
    const response = await createWorker().fetch(
      new Request(`https://w.example/p/${name}/${route}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${vars.ADMIN_TOKEN}` },
        ...(body === undefined ? {} : { body }),
      }),
      bindings,
    );
    const text = await response.text();
    return {
      status: response.status,
      text,
      json: JSON.parse(text) as AdminEnvelope,
    };
  };
  const dump = async () => (await admin("dump")).text;
  return {
    send,
    receiptKey,
    device,
    admin,
    dump,
    snapshot: () => issueStoreSnapshot(db, values),
    reached,
    meter,
    db,
    storage,
    calls,
    // The work tables, from the state owner's own migrations, and rows the way the owner stores them.
    tables: () => {
      const applied = new Set(
        db
          .query("SELECT name FROM sqlite_master WHERE name='state_migrations'")
          .get()
          ? (
              db.query("SELECT id FROM state_migrations").all() as {
                id: string;
              }[]
            ).map((row) => row.id)
          : [],
      );
      migrate(durableStore(storage), [
        ...stateMigrations,
        ...domain.migrations.filter((m) => applied.has(m.id)),
      ]);
    },
    put: (
      value: unknown,
      over: object = {},
      key = "issue:work-1",
      ns = "forge/work",
    ) => {
      db.run(
        "INSERT INTO state_records(namespace,key,revision,body) VALUES (?,?,3,?)",
        [
          ns,
          key,
          JSON.stringify({
            namespace: ns,
            key,
            revision: 3,
            value,
            updatedAt: iso(start - 500),
            updatedBy: actor,
            ...over,
          }),
        ],
      );
      if (
        db
          .query(
            "SELECT 1 FROM sqlite_master WHERE name='state_allocation_keys'",
          )
          .get()
      )
        db.query(
          "INSERT OR IGNORE INTO state_allocation_keys VALUES (?,?)",
        ).run(ns, key);
    },
    lease: (over: object = {}, subject = "issue:work-1") => {
      const body = grant({ subject, ...over });
      db.run("DELETE FROM state_leases WHERE subject=?", [subject]);
      db.run(
        "INSERT INTO state_leases(namespace,subject,generation,body) VALUES (?,?,?,?)",
        [
          "forge/work",
          subject,
          Number.isInteger(body.generation) ? body.generation : 2,
          JSON.stringify(body),
        ],
      );
    },
    reopen: () => {
      project = new Project({ storage }, env);
    },
    advance: (ms: number) => {
      t += ms;
    },
    now: () => t,
  };
}
const stateNamespaces = ["forge/memory"];
test("old-schema command and state writes apply historical setup after read-only admission", async () => {
  for (const state of [false, true]) {
    const f = fixture({ ...vars, FORGE_STATE_NAMESPACES: ["forge/memory"] });
    const token = await f.device(day, "laptop", "s1");
    for (const sql of [...OLD_SCHEMA, ...PRE_WATERMARK]) f.db.run(sql);
    f.reopen();
    const was = f.snapshot();
    const read = await f.send(
      state
        ? {
            ...stateRead,
            namespace: "forge/memory",
            policyRevision: statePolicy,
            query: { kind: "get", key: "x" },
          }
        : {
            ...call,
            context: { actor, session: { id: "s1", device: "laptop" } },
            op: "issue.list",
            input: {},
          },
      { token, ...(state ? { path: "state/read" } : {}) },
    );
    expect([
      read.status,
      setupCalls(read.touched),
      f.snapshot() === was,
    ]).toEqual([200, [], true]);
    expect(f.db.query(WATERMARK_SCHEMA).get()).toBeNull();
    const write = await f.send(
      state
        ? {
            ...stateCommit,
            namespace: "forge/memory",
            policyRevision: statePolicy,
            readVersion: (read.json.result as StateReadResult).readVersion,
            readSet: [],
            entries: [{ key: "x", value: 1, expectRevision: 0 }],
          }
        : {
            ...call,
            context: { actor, session: { id: "s1", device: "laptop" } },
            op: "issue.create",
            input: { title: "Migration admission" },
            requestId: "opener-write",
          },
      { token, ...(state ? { path: "state/commit" } : {}) },
    );
    expect(write.status).toBe(200);
    expect(setupCalls(write.touched).length).toBeGreaterThan(0);
    expect(
      f.db
        .query("SELECT id FROM state_migrations WHERE id='003_cloud_login'")
        .get(),
    ).not.toBeNull();
    expect(f.db.query(WATERMARK_SCHEMA).get()).not.toBeNull();
  }
}, 30_000);
const statePolicy = digestValue(stateNamespaces);
const stateEntries = (...keys: string[]) =>
  keys.map((key) => ({ key, value: { key }, expectRevision: 0 }));
const stateOutcome = (got: Awaited<ReturnType<F["send"]>>) => [
  got.status,
  got.code,
  got.exit,
];
async function stateFixture(namespaces = stateNamespaces) {
  const f = fixture({ ...vars, FORGE_STATE_NAMESPACES: namespaces });
  const token = await f.device(day, "laptop", "s1");
  const owner = new StateOwner(durableStore(f.storage), { now: f.now });
  const put = (key: string, value: unknown = key, namespace = "forge/memory") =>
    owner.put(namespace, key, value, actor, {
      expectRevision: owner.get(namespace, key)?.revision ?? 0,
    });
  const read = async (
    query: StateQuery,
    readVersion?: StateReadVersion,
    policyRevision = digestValue([...new Set(namespaces)].sort()),
  ) => {
    const before = f.snapshot();
    const got = await f.send(
      {
        ...stateRead,
        namespace: "forge/memory",
        policyRevision,
        query,
        ...(readVersion === undefined ? {} : { readVersion }),
      },
      { token, path: "state/read" },
    );
    expect(f.snapshot()).toBe(before);
    expect(
      got.touched.filter(
        (sql) => !sql.startsWith("SELECT ") && !sql.startsWith("get "),
      ),
    ).toEqual([]);
    return { ...got, value: got.json.result as StateReadResult };
  };
  const plan = async (
    entries: StateCommitRequest["entries"],
    namespace = "forge/memory",
    requestId = "state-1",
  ): Promise<StateCommitRequest> => {
    const got = await f.send(
      {
        ...stateRead,
        namespace,
        policyRevision: "discover",
        query: { kind: "get", key: "absent" },
      },
      { token, path: "state/read" },
    );
    expect(got.status).toBe(200);
    const version = got.json.result as StateReadResult;
    return {
      ...stateCommit,
      version: 1,
      kind: "commit",
      context: { actor, session: { id: "s1", device: "laptop" } },
      namespace,
      requestId,
      policyRevision: version.policyRevision,
      readVersion: version.readVersion,
      readSet: [],
      entries,
    };
  };
  const commit = async (input: unknown, options: Options = {}) => {
    const got = await f.send(input, {
      token,
      path: "state/commit",
      ...options,
    });
    if (got.json.ok) {
      const tables = (await f.admin("dump")).json.value!.tables;
      const floors = tables.state_records!.some(
        (row) => row.namespace === WORK && row.key === FLOOR,
      )
        ? []
        : [issueFloor(0)];
      for (const trip of ["whole", "paged"] as const) {
        const { t, got: restored } = await restoreInto(trip, tables, {
          per: 1,
        });
        try {
          expect(restored.status).toBe(200);
          await expectFloor(t, tables, floors);
        } finally {
          t.db.close();
          spyOn(Date, "now").mockImplementation(f.now);
        }
      }
    }
    return got;
  };
  const stable = () => {
    for (const sql of DUMP_USAGE_SQL) {
      const table = sql.split(" FROM ")[1]!;
      expect(
        f.db
          .query("SELECT rows AS n,bytes FROM state_usage WHERE table_name=?")
          .get(table),
      ).toEqual(f.db.query(sql).get());
    }
    const snapshot = JSON.parse(f.snapshot()) as {
      sql: [string, unknown][];
      kv: unknown;
    };
    return JSON.stringify({
      ...snapshot,
      sql: snapshot.sql
        .map(
          ([name, rows]) =>
            [
              name,
              name === "state_usage"
                ? (rows as { table_name: string }[]).filter(
                    (row) => row.table_name !== "domain_cloud_command_receipts",
                  )
                : rows,
            ] as [string, unknown],
        )
        .filter(
          ([name]) =>
            name !== "domain_cloud_command_receipts" &&
            name !== "domain_cloud_export",
        ),
    });
  };
  const successes = () =>
    JSON.stringify(
      f.db
        .query(
          "SELECT * FROM domain_cloud_command_receipts WHERE outcome='ok' ORDER BY request_id",
        )
        .all(),
    );
  return { ...f, token, owner, put, read, plan, commit, stable, successes };
}

test("state commit survives a DO reply lost inside the real Worker forwarding boundary", async () => {
  const f = await stateFixture();
  try {
    const input = await f.plan(stateEntries("worker-lost"));
    let acceptedText = "";
    const dropped: Fetcher = {
      fetch: (request, env) => {
        const bindings = env as Parameters<
          ReturnType<typeof createWorker>["fetch"]
        >[1];
        return createWorker().fetch(request, {
          ...bindings,
          PROJECTS: {
            ...bindings.PROJECTS,
            get: (id) => ({
              fetch: async (forwarded) => {
                const accepted =
                  await bindings.PROJECTS.get(id).fetch(forwarded);
                expect(accepted.status).toBe(200);
                acceptedText = await accepted.text();
                throw new Error("DO accepted; forwarding response lost");
              },
            }),
          },
        });
      },
    };
    expect(stateOutcome(await f.commit(input, { via: dropped }))).toEqual([
      503,
      "UNAVAILABLE",
      1,
    ]);
    expect(f.owner.get("forge/memory", "worker-lost")?.revision).toBe(1);
    const records = f.stable(),
      receipts = f.successes();
    expect(JSON.parse(receipts)).toHaveLength(1);
    const replay = await f.commit(input);
    expect([replay.status, replay.text]).toEqual([200, acceptedText]);
    expect([f.stable(), f.successes()]).toEqual([records, receipts]);
  } finally {
    f.db.close();
  }
}, 30_000);

for (const keys of [
  ["note:1", "counter"],
  ["decision:1", "index", "counter"],
])
  test(`state commit atomic/replay table: ${keys.length} entries`, async () => {
    const f = await stateFixture();
    try {
      f.put("foreign", "keep", "other/state");
      const foreign = rowsOf(f.db, "other/state");
      const input = await f.plan(stateEntries(...keys));
      const request = {
        ...input,
        readSet: [
          {
            namespace: input.namespace,
            key: "absent",
            expectRevision: 0,
            readVersion: input.readVersion,
          },
        ],
      };
      const got = await f.commit(request);
      expect([got.status, got.exit]).toEqual([200, 0]);
      const result = got.json.result as StateCommitResult;
      expect(
        result.records.map((r) => [r.key, r.revision, r.updatedBy]),
      ).toEqual(keys.map((key) => [key, 1, actor]));
      expect(result.readVersion.revision).toBe(
        f.owner.namespaceRevision(input.namespace),
      );
      expect(rowsOf(f.db, "other/state")).toEqual(foreign);
      const saved = f.snapshot();
      expect((await f.commit(request)).text).toBe(got.text);
      expect(f.snapshot()).toBe(saved);
      for (const changed of [
        { input: { changed: true } },
        { entries: [{ ...input.entries[0]!, value: "changed" }] },
        { operation: "record.other" },
        {
          context: {
            ...input.context,
            actor: { kind: "human", id: "different" },
          },
        },
      ]) {
        const refused = await f.commit({ ...request, ...changed });
        expect(stateOutcome(refused)).toEqual([409, "INPUT_CONFLICT", 4]);
        expect(f.snapshot()).toBe(saved);
      }
    } finally {
      f.db.close();
      mock.restore();
    }
  }, 30_000);

for (const mode of [
  "entry",
  "dependency",
  "phantom",
  "epoch",
  "config",
  "cross namespace",
  "credential",
  "namespace",
] as const)
  test(`state commit conflict table: ${mode}`, async () => {
    const f = await stateFixture(
      mode === "namespace" ? ["forge/memory", "forge/work"] : stateNamespaces,
    );
    try {
      f.put("existing");
      let input = await f.plan(stateEntries("one", "two"));
      if (mode === "entry")
        input = {
          ...input,
          entries: [
            { key: "existing", value: "stale", expectRevision: 0 },
            input.entries[1]!,
          ],
        };
      if (mode === "dependency" || mode === "cross namespace")
        input = {
          ...input,
          readSet: [
            {
              namespace:
                mode === "dependency" ? input.namespace : "other/state",
              key: "existing",
              expectRevision: 0,
              readVersion: input.readVersion,
            },
          ],
        };
      if (mode === "phantom") f.put("phantom");
      if (mode === "epoch") await f.storage.put("state:epoch", "new-epoch");
      if (mode === "config") input = { ...input, policyRevision: "old-policy" };
      if (mode === "credential") input = { ...input, requestId: fakeToken };
      if (mode === "namespace")
        input = {
          ...input,
          namespace: "forge/work",
          readVersion: { ...input.readVersion, revision: 0 },
        };
      const before = f.stable(),
        successes = f.successes();
      const got = await f.commit(input);
      expect(stateOutcome(got)).toEqual(
        mode === "namespace"
          ? [403, "AUTH_FORBIDDEN", 1]
          : mode === "cross namespace" || mode === "credential"
            ? [400, "INPUT_INVALID", 6]
            : [409, "REVISION_CONFLICT", 4],
      );
      expect(f.stable()).toBe(before);
      expect(f.successes()).toBe(successes);
      const receipts = f.db
        .query("SELECT outcome FROM domain_cloud_command_receipts")
        .all() as { outcome: string }[];
      expect(receipts.every((r) => r.outcome === "refused")).toBe(true);
    } finally {
      f.db.close();
      mock.restore();
    }
  }, 30_000);

test("state receipt keys isolate namespace, principal and typed command families", async () => {
  const f = await stateFixture(["forge/memory", "other/state"]);
  try {
    const answers: [StateCommitRequest, string][] = [];
    for (const namespace of ["forge/memory", "other/state"]) {
      const input = await f.plan(stateEntries("one"), namespace, "shared-1");
      const got = await f.commit(input);
      expect(got.status).toBe(200);
      answers.push([input, got.text]);
    }
    const typed = await f.send(
      {
        requestId: "shared-1",
        op: "issue.create",
        input: { title: "Typed" },
        context: { actor },
      },
      { token: f.token },
    );
    expect(typed.status).toBe(200);
    const otherToken = await f.device(day, "laptop", "s1");
    const input = await f.plan(stateEntries("two"), "forge/memory", "shared-1");
    expect((await f.commit(input, { token: otherToken })).status).toBe(200);
    const saved = f.snapshot();
    for (const [request, text] of answers)
      expect((await f.commit(request)).text).toBe(text);
    expect(f.snapshot()).toBe(saved);
    const ids = f.db
      .query("SELECT request_id FROM domain_cloud_command_receipts")
      .all() as { request_id: string }[];
    expect(new Set(ids.map((r) => r.request_id)).size).toBe(4);
    expect(ids.filter((r) => r.request_id.startsWith("s2:")).length).toBe(3);
    for (const [family, prefix] of [
      ["command", "c2:"],
      ["lease", "l2:"],
    ] as const)
      expect(scopeRequestId(family, receiptPrincipal, "raw")).toBe(
        prefix + digestValue([2, family, receiptPrincipal, "raw"]).slice(7),
      );
  } finally {
    f.db.close();
    mock.restore();
  }
}, 30_000);

for (const mode of [
  "valid",
  "expired fence",
  "replaced fence",
  "spoofed holder",
  "replay expired",
  "final revoke",
  "epoch expiry",
  "config changed",
  "transaction expiry",
] as const)
  test(`state commit final authority table: ${mode}`, async () => {
    const namespaces = ["forge/memory"];
    const f = await stateFixture(namespaces);
    try {
      const holder = { actor, session: { id: "s1", device: "laptop" } };
      const lease = f.owner.acquire(
        "forge/memory",
        "subject",
        mode === "spoofed holder"
          ? { actor, session: { id: "foreign", device: "other" } }
          : holder,
        1000,
        "held",
      );
      const fence = {
        subject: "subject",
        holder,
        generation: lease.generation,
      };
      const plan = await f.plan(stateEntries("one"));
      const input = {
        ...plan,
        fence: { subject: "subject", generation: lease.generation },
        input: { holder },
      };
      if (mode === "replay expired")
        expect((await f.commit(input)).status).toBe(200);
      if (mode === "expired fence" || mode === "replay expired")
        f.advance(1000);
      if (mode === "replaced fence") {
        f.owner.release(input.namespace, fence);
        f.owner.acquire(
          input.namespace,
          "subject",
          holder,
          1000,
          "replacement",
        );
      }
      if (mode === "epoch expiry") {
        const get = f.storage.get.bind(f.storage);
        spyOn(f.storage, "get").mockImplementation(async (key) => {
          const value = await get(key);
          if (key === "state:epoch") f.advance(2 * day);
          return value;
        });
      }
      let before = f.stable();
      const successes = f.successes();
      if (
        mode === "final revoke" ||
        mode === "config changed" ||
        mode === "transaction expiry"
      ) {
        const transaction = f.storage.transactionSync.bind(f.storage);
        spyOn(f.storage, "transactionSync").mockImplementation((run) => {
          if (mode === "final revoke") revoke(f, f.token);
          else if (mode === "config changed") namespaces.push("other/state");
          else f.advance(1000);
          before = f.stable();
          return transaction(run);
        });
      }
      const got = await f.commit(input);
      if (mode === "transaction expiry") expect(f.now()).toBe(start + 1000);
      const code =
        mode === "valid"
          ? undefined
          : mode === "replaced fence"
            ? "LEASE_STALE"
            : mode === "spoofed holder"
              ? "LEASE_NOT_HELD"
              : mode === "final revoke"
                ? "AUTH_REVOKED"
                : mode === "epoch expiry"
                  ? "AUTH_EXPIRED"
                  : mode === "config changed"
                    ? "REVISION_CONFLICT"
                    : "LEASE_EXPIRED";
      expect(stateOutcome(got)).toEqual(
        code === undefined
          ? [200, undefined, 0]
          : [
              code.startsWith("AUTH") ? 401 : 409,
              code,
              code.startsWith("AUTH") ? 1 : 4,
            ],
      );
      if (mode !== "valid") {
        expect(got.json.status).toBe("FAIL");
        expect(f.stable()).toBe(before);
        expect(f.successes()).toBe(successes);
      }
    } finally {
      f.db.close();
      mock.restore();
    }
  }, 30_000);

for (const fault of [
  "second record",
  "version result",
  "receipt",
  "full budget",
  "restore budget",
  "prune",
  "dropped reply",
] as const)
  test(`state commit transaction fault table: ${fault}`, async () => {
    const f = await stateFixture();
    try {
      const entries =
        fault === "restore budget"
          ? Array.from({ length: 256 }, (_, i) => ({
              key: String(i),
              value: Array(11).fill(0),
              expectRevision: 0,
            }))
          : stateEntries("one", "two");
      const input = await f.plan(entries);
      if (fault === "full budget" || fault === "prune") {
        const insert = f.db.query(
          "INSERT INTO domain_cloud_command_receipts(request_id,fingerprint,outcome,result,created_at,expires_at) VALUES (?,?, 'ok','{}',?,?)",
        );
        for (let i = 0; i < (fault === "prune" ? 1 : MAX_RECEIPTS); i++)
          insert.run(
            `seed-${i}`,
            "seed",
            f.now(),
            fault === "prune" ? f.now() - 1 : f.now() + day,
          );
      }
      const before = f.snapshot(),
        domain = f.stable(),
        successes = f.successes();
      const original = f.storage.sql.exec.bind(f.storage.sql);
      let versions = 0;
      const injected = spyOn(f.storage.sql, "exec").mockImplementation(
        (sql, ...bindings) => {
          if (
            (fault === "second record" &&
              sql.startsWith("INSERT INTO state_records") &&
              bindings[1] === "two") ||
            (fault === "version result" &&
              (sql.includes("MAX(sequence)") ||
                sql.includes("SELECT sequence AS revision")) &&
              bindings[0] === input.namespace &&
              ++versions === 2) ||
            (fault === "receipt" &&
              sql.startsWith("INSERT INTO domain_cloud_command_receipts"))
          )
            throw new Error("injected state commit failure");
          return original(sql, ...bindings);
        },
      );
      let acceptedText: string | undefined;
      const dropped: Fetcher = {
        fetch: async (request, env) => {
          const response = await createWorker().fetch(request, env);
          expect(response.status).toBe(200);
          acceptedText = await response.text();
          return Response.json(
            {
              ok: false,
              status: "FAIL",
              error: {
                code: "UNAVAILABLE",
                message: "Reply lost",
                retry: "reconcile_first",
              },
              warnings: [],
            },
            { status: 503 },
          );
        },
      };
      const got = await f.commit(
        input,
        fault === "dropped reply" ? { via: dropped } : {},
      );
      injected.mockRestore();
      if (fault !== "prune" && fault !== "dropped reply") {
        expect(stateOutcome(got)).toEqual(
          fault === "full budget" || fault === "restore budget"
            ? [503, "UNAVAILABLE", 1]
            : [500, "INTERNAL", 1],
        );
        if (fault === "full budget" || fault === "restore budget") {
          const denied = f.db
            .query(
              "SELECT outcome,result FROM domain_cloud_command_receipts WHERE outcome='refused'",
            )
            .all() as { outcome: string; result: string }[];
          expect(denied).toHaveLength(1);
          expect(JSON.parse(denied[0]!.result)).toHaveProperty(
            "code",
            "UNAVAILABLE",
          );
          const recorded = f.snapshot();
          const retried = await f.commit(input);
          expect(stateOutcome(retried)).toEqual([503, "UNAVAILABLE", 1]);
          expect(f.snapshot()).toBe(recorded);
        } else expect(f.snapshot()).toBe(before);
        expect(f.stable()).toBe(domain);
        expect(f.successes()).toBe(successes);
        if (fault === "restore budget")
          expect(
            got.touched.filter((sql) =>
              /^(INSERT|UPDATE).* (state_records|state_events)/.test(sql),
            ),
          ).toEqual([]);
      } else {
        expect(stateOutcome(got)).toEqual(
          fault === "dropped reply"
            ? [503, "UNAVAILABLE", 1]
            : [200, undefined, 0],
        );
        if (fault === "prune")
          expect(
            f.db
              .query(
                "SELECT * FROM domain_cloud_command_receipts WHERE request_id='seed-0'",
              )
              .all(),
          ).toEqual([]);
        const saved = f.snapshot();
        expect((await f.commit(input)).text).toBe(acceptedText ?? got.text);
        expect(f.snapshot()).toBe(saved);
      }
    } finally {
      f.db.close();
      mock.restore();
    }
  }, 30_000);
// Aggregate bodies must never be loaded by count/max.
function seedReadKeys(
  f: Awaited<ReturnType<typeof stateFixture>>,
  count: number,
  prefix: string,
) {
  f.db.transaction(() => {
    const insert = f.db.query(
      "INSERT INTO state_records VALUES ('forge/memory',?,1,'{}')",
    );
    for (let i = 1; i <= count; i++) insert.run(`${prefix}${i}`);
  })();
}

for (const kind of ["count", "max"] as const)
  for (const count of [0, 999, 1000, 1001, 2001])
    for (const prefix of ["", "note:", "\u{10ffff}"])
      test(`state aggregate work budget: ${kind}/${count}/${prefix}`, async () => {
        const f = await stateFixture();
        try {
          seedReadKeys(f, count, prefix);
          let examined = 0;
          f.db.function("examined", (_key: string) => {
            examined++;
            return 1;
          });
          const executeSql = f.storage.sql.exec.bind(f.storage.sql);
          const plans: string[] = [];
          const meter = spyOn(f.storage.sql, "exec").mockImplementation(
            (sql, ...bindings) => {
              if (
                sql.includes("FROM state_records") &&
                sql.includes(" AS total")
              ) {
                plans.push(
                  ...f.db
                    .query(`EXPLAIN QUERY PLAN ${sql}`)
                    .all(
                      ...bindings.map((v) =>
                        v instanceof ArrayBuffer ? new Uint8Array(v) : v,
                      ),
                    )
                    .map((row) => String((row as { detail: string }).detail)),
                );
                sql = sql.replace("key>=?", "key>=? AND examined(key)");
              }
              return executeSql(sql, ...bindings);
            },
          );
          const got = await f.read({ kind, prefix });
          meter.mockRestore();
          expect(examined).toBe(Math.min(count, 1001));
          expect(
            plans.some((p) =>
              /SEARCH state_records USING COVERING INDEX/.test(p),
            ),
          ).toBe(true);
          if (count > 1000) {
            expect(stateOutcome(got)).toEqual([400, "INPUT_INVALID", 6]);
            expect(got.json.result).toBeUndefined();
            expect(got.json.error?.message).toContain("1000");
            expect(got.json.error?.message).toContain("narrow the prefix");
            expect(got.json.error).toMatchObject({ retry: "never" });
          } else {
            expect(stateOutcome(got)).toEqual([200, undefined, 0]);
            expect(got.value.result).toEqual({ kind, value: count });
          }
        } finally {
          f.db.close();
          mock.restore();
        }
      }, 30_000);

test("state read query and cursor table returns facts without writes", async () => {
  const f = await stateFixture();
  try {
    f.put("note:1", { n: 1 });
    f.put("note:2", { n: 2 });
    f.put("note:1", { n: 3 });
    const holder = { actor, session: { id: "s1", device: "laptop" } };
    const lease = f.owner.acquire(
      "forge/memory",
      "lease:1",
      holder,
      1000,
      "history-lease",
    );
    const fence = { subject: "lease:1", holder, generation: lease.generation };
    f.owner.renew("forge/memory", fence, 2000);
    f.owner.release("forge/memory", fence);
    const rows: [StateQuery, unknown][] = [
      [
        { kind: "get", key: "note:1" },
        {
          kind: "get",
          record: { key: "note:1", revision: 2, value: { n: 3 } },
        },
      ],
      [
        { kind: "get", key: "absent" },
        { kind: "get", record: null },
      ],
      [
        { kind: "range", limit: 3 },
        {
          kind: "range",
          records: [{ key: "note:1" }, { key: "note:2" }],
          next: null,
        },
      ],
      [
        { kind: "range", limit: 1 },
        { kind: "range", records: [{ key: "note:1" }], next: "note:1\0" },
      ],
      [
        { kind: "range", limit: 1, from: "note:1\0" },
        { records: [{ key: "note:2" }], next: "note:2\0" },
      ],
      [
        { kind: "range", limit: 1, descending: true },
        { records: [{ key: "note:2" }], next: "note:2" },
      ],
      [
        { kind: "range", limit: 1, descending: true, to: "note:2" },
        { records: [{ key: "note:1" }], next: "note:1" },
      ],
      [
        { kind: "range", limit: 1, from: "z" },
        { records: [], next: null },
      ],
      ...(["count", "max"] as const).flatMap(
        (kind): [StateQuery, unknown][] => [
          [
            { kind, prefix: "note:" },
            { kind, value: 2 },
          ],
          [
            { kind, prefix: "absent" },
            { kind, value: 0 },
          ],
        ],
      ),
      [
        { kind: "history", key: "note:1", limit: 1 },
        { events: [{ revision: 2 }], next: 3 },
      ],
      [
        { kind: "history", key: "note:1", limit: 1, before: 3 },
        { events: [{ revision: 1 }], next: 1 },
      ],
      [
        { kind: "history", key: "note:1", limit: 1, before: 1 },
        { events: [], next: null },
      ],
      [
        { kind: "history", key: "lease:1", limit: 1 },
        {
          events: [{ revision: 1, type: "forge/memory:lease.released@1" }],
          next: 6,
        },
      ],
    ];
    for (const [query, want] of rows) {
      const got = await f.read(query, undefined, "discover");
      expect([got.status, got.exit]).toEqual([200, 0]);
      expect(got.value).toMatchObject({
        version: 1,
        project: "p",
        namespace: "forge/memory",
        policyRevision: statePolicy,
        readVersion: { revision: 6 },
      });
      expect(got.value.result).toMatchObject(want as object);
      if (query.kind === "history" && query.key === "lease:1") {
        let page = got;
        for (const [sequence, type] of [
          [6, "released"],
          [5, "renewed"],
          [4, "acquired"],
        ] as const) {
          const result = page.value.result;
          expect(result.kind).toBe("history");
          if (result.kind !== "history")
            throw new Error("Expected history page");
          expect(result.events).toHaveLength(1);
          expect([
            result.events[0]?.type,
            result.events[0]?.revision,
            result.next,
          ]).toEqual([`forge/memory:lease.${type}@1`, 1, sequence]);
          page = await f.read(
            { kind: "history", key: query.key, limit: 1, before: result.next! },
            got.value.readVersion,
          );
          expect(page.status).toBe(200);
        }
        expect(page.value.result).toEqual({
          kind: "history",
          events: [],
          next: null,
        });
      }
    }
  } finally {
    f.db.close();
    mock.restore();
  }
}, 30_000);

for (const mutation of [
  "insert",
  "update",
  "delete",
  "aba",
  "lease",
  "other namespace",
] as const)
  test(`state version table: ${mutation}`, async () => {
    const f = await stateFixture();
    try {
      f.put("note:1");
      f.put("note:2");
      const query: StateQuery =
        mutation === "aba"
          ? { kind: "get", key: "absent" }
          : { kind: "range", limit: 1 };
      const first = await f.read(query);
      expect(first.status).toBe(200);
      const nextQuery =
        query.kind === "range" && first.value.result.kind === "range"
          ? { ...query, from: first.value.result.next! }
          : query;
      if (mutation === "insert") f.put("note:0");
      if (mutation === "update") f.put("note:1", "updated");
      if (mutation === "delete")
        f.owner.delete("forge/memory", "note:2", actor, { expectRevision: 1 });
      if (mutation === "aba") {
        f.put("absent");
        f.owner.delete("forge/memory", "absent", actor, { expectRevision: 1 });
      }
      if (mutation === "lease")
        f.owner.acquire(
          "forge/memory",
          "subject",
          { actor, session: { id: "s1", device: "laptop" } },
          1000,
          "lease-request",
        );
      if (mutation === "other namespace")
        f.put("note:0", "foreign", "other/state");
      const got = await f.read(nextQuery, first.value.readVersion);
      expect([got.status, got.code, got.exit]).toEqual(
        mutation === "other namespace"
          ? [200, undefined, 0]
          : [409, "REVISION_CONFLICT", 4],
      );
      if (got.status === 200)
        expect(got.value.readVersion).toEqual(first.value.readVersion);
      else expect(got.json.result).toBeUndefined();
    } finally {
      f.db.close();
      mock.restore();
    }
  }, 30_000);

for (const mode of [
  "missing schema",
  "missing epoch",
  "old epoch",
  "reprovision",
  "cursor boundary",
  "expiry at epoch",
] as const)
  test(`state read metadata table: ${mode}`, async () => {
    const f = await stateFixture();
    try {
      if (mode === "missing schema") {
        f.db.run("DROP TABLE state_records");
        f.db.run("DROP TABLE state_events");
      }
      if (mode === "missing epoch") await f.storage.delete("state:epoch");
      if (mode === "old epoch")
        await f.storage.put("state:epoch", "new-target-epoch");
      if (mode === "reprovision") {
        const epoch = await f.storage.get("state:epoch");
        expect(typeof epoch).toBe("string");
        await f.device();
        expect(await f.storage.get("state:epoch")).toBe(epoch);
      }
      if (mode === "cursor boundary") f.put("z".repeat(500));
      if (mode === "expiry at epoch") {
        const get = f.storage.get.bind(f.storage);
        spyOn(f.storage, "get").mockImplementation(async (key) => {
          const value = await get(key);
          if (key === "state:epoch") f.advance(2 * day);
          return value;
        });
      }
      const version =
        mode === "old epoch"
          ? { epoch: "previous-epoch", revision: 0 }
          : undefined;
      const got = await f.read(
        mode === "cursor boundary"
          ? { kind: "range", limit: 1 }
          : { kind: "get", key: "absent" },
        version,
      );
      expect([got.status, got.code, got.exit]).toEqual(
        mode === "missing epoch"
          ? [503, "UNAVAILABLE", 1]
          : mode === "old epoch"
            ? [409, "REVISION_CONFLICT", 4]
            : mode === "expiry at epoch"
              ? [401, "AUTH_EXPIRED", 1]
              : [200, undefined, 0],
      );
      if (mode === "missing epoch")
        expect(got.json.error?.message).toMatch(/provision|device.*token/i);
      if (mode === "missing schema") {
        expect(got.value.result).toEqual({ kind: "get", record: null });
        expect(
          f.db
            .query(
              "SELECT name FROM sqlite_schema WHERE name IN ('state_records','state_events')",
            )
            .all(),
        ).toEqual([]);
      }
      if (mode === "cursor boundary") {
        const result = got.value.result;
        expect(result.kind).toBe("range");
        if (result.kind === "range") {
          expect(result.next).toBe("z".repeat(500) + "\0");
          const end = await f.read(
            { kind: "range", limit: 1, from: result.next! },
            got.value.readVersion,
          );
          expect(end.status).toBe(200);
          expect(end.value.result).toEqual({
            kind: "range",
            records: [],
            next: null,
          });
        }
      }
    } finally {
      f.db.close();
      mock.restore();
    }
  }, 30_000);

for (const bad of [
  "huge record",
  "huge page",
  "huge event",
  "bad wrapper",
  "duplicate wrapper",
  "nonfinite value",
  "wrong namespace",
  "wrong key",
  "wrong revision",
  "bad event",
  "duplicate event",
  "wrong type event",
] as const)
  test(`state stored-data bounds table: ${bad}`, async () => {
    const f = await stateFixture();
    try {
      const record = f.put("note:1");
      if (bad === "duplicate event") {
        const event = f.owner.history("forge/memory", {
          key: "note:1",
          limit: 1,
        })[0]!;
        f.db.run("UPDATE state_events SET body=? WHERE namespace=?", [
          JSON.stringify(event).replace(
            '"revision":1',
            '"revision":99,"revision":1',
          ),
          "forge/memory",
        ]);
      }
      if (bad === "nonfinite value")
        f.db.run("UPDATE state_records SET body=? WHERE namespace=?", [
          JSON.stringify({ ...record, value: "NONFINITE" }).replace(
            '"NONFINITE"',
            "1e400",
          ),
          "forge/memory",
        ]);
      if (bad === "huge record")
        f.db.run("UPDATE state_records SET body=? WHERE namespace=?", [
          JSON.stringify({ ...record, value: "x".repeat(1_048_576) }),
          "forge/memory",
        ]);
      if (bad === "huge event" || bad === "wrong type event") {
        const event = f.owner.history("forge/memory", {
          key: "note:1",
          limit: 1,
        })[0]!;
        f.db.run("UPDATE state_events SET body=? WHERE namespace=? AND key=?", [
          JSON.stringify(
            bad === "huge event"
              ? { ...event, value: "x".repeat(1_048_576) }
              : { ...event, type: "~builtin/example:record.updated@1" },
          ),
          "forge/memory",
          "note:1",
        ]);
      }
      if (bad === "huge page") {
        f.put("note:1", "x".repeat(600_000));
        f.put("note:2", "x".repeat(600_000));
      }
      if (bad === "bad event")
        f.db.run("UPDATE state_events SET body='{}' WHERE namespace=?", [
          "forge/memory",
        ]);
      if (bad === "bad wrapper")
        f.db.run("UPDATE state_records SET body='{}' WHERE namespace=?", [
          "forge/memory",
        ]);
      if (bad === "duplicate wrapper")
        f.db.run("UPDATE state_records SET body=? WHERE namespace=?", [
          JSON.stringify(record).replace(
            '"revision":1',
            '"revision":1,"revision":1',
          ),
          "forge/memory",
        ]);
      for (const [mode, changed] of [
        ["wrong namespace", { namespace: "other/state" }],
        ["wrong key", { key: "other" }],
        ["wrong revision", { revision: 9 }],
      ] as const)
        if (bad === mode)
          f.db.run("UPDATE state_records SET body=? WHERE namespace=?", [
            JSON.stringify({ ...record, ...changed }),
            "forge/memory",
          ]);
      f.meter.on = true;
      const changes = f.db.query("SELECT total_changes() AS n");
      const before = changes.get();
      const got = await f.read(
        bad.endsWith("event")
          ? {
              kind: "history",
              key: "note:1",
              limit: 1,
              ...(bad === "duplicate event" ? { before: 2 } : {}),
            }
          : bad === "huge page"
            ? { kind: "range", limit: 2 }
            : { kind: "get", key: "note:1" },
      );
      expect([got.status, got.code, got.exit]).toEqual(
        bad.startsWith("huge") ? [503, "UNAVAILABLE", 1] : [500, "INTERNAL", 1],
      );
      expect(got.json.result).toBeUndefined();
      expect(changes.get()).toEqual(before);
      if (bad.startsWith("huge")) {
        expect(f.meter.cells).toEqual([]);
        expect(
          got.touched.some(
            (sql) =>
              sql.startsWith("SELECT key,") && sql.includes(", body FROM"),
          ),
        ).toBe(false);
      }
    } finally {
      f.db.close();
      mock.restore();
    }
  }, 30_000);

for (const trip of ["whole", "paged"] as const)
  test(`state restore epoch table: ${trip}`, async () => {
    const source = await stateFixture();
    const target = fixture({
      ...vars,
      FORGE_STATE_NAMESPACES: stateNamespaces,
    });
    try {
      source.put("note:1");
      const before = await source.read({ kind: "get", key: "note:1" });
      expect(before.status).toBe(200);
      const tables = (
        JSON.parse(await source.dump()) as { value: { tables: Tables } }
      ).value.tables;
      expect(JSON.stringify(tables)).not.toContain(
        before.value.readVersion.epoch,
      );
      const parts =
        trip === "whole" ? [{ format: DUMP, tables }] : pagesOf(tables, 1);
      for (let i = 0; i < parts.length; i++) {
        const restored = await target.admin(
          "restore",
          JSON.stringify(parts[i]),
        );
        expect(restored.status).toBe(200);
        if (i < parts.length - 1) {
          expect(await target.storage.get("state:epoch")).toBeUndefined();
          const saved = target.snapshot();
          const refused = await target.send(
            { ...stateRead, namespace: "forge/memory" },
            { token: fakeToken, path: "state/read" },
          );
          expect(refused.code).toBe("AUTH_INVALID");
          expect(target.snapshot()).toBe(saved);
        }
      }
      const epoch = await target.storage.get("state:epoch");
      expect(typeof epoch).toBe("string");
      expect(epoch).not.toBe(before.value.readVersion.epoch);
      const token = await target.device(day, "laptop", "s1");
      expect(await target.storage.get("state:epoch")).toBe(epoch);
      const saved = target.snapshot();
      const request = {
        ...stateRead,
        namespace: "forge/memory",
        policyRevision: statePolicy,
        query: { kind: "get", key: "note:1" },
      };
      const fresh = await target.send(request, { token, path: "state/read" });
      expect(fresh.status).toBe(200);
      expect((fresh.json.result as StateReadResult).readVersion.revision).toBe(
        before.value.readVersion.revision,
      );
      const stale = await target.send(
        { ...request, readVersion: before.value.readVersion },
        { token, path: "state/read" },
      );
      expect([stale.status, stale.code, stale.exit]).toEqual([
        409,
        "REVISION_CONFLICT",
        4,
      ]);
      expect(target.snapshot()).toBe(saved);
    } finally {
      source.db.close();
      target.db.close();
      mock.restore();
    }
  }, 30_000);
for (const kind of ["read", "commit"] as const)
  test(`state ${kind}: device admission and refusal table`, async () => {
    const input = {
      ...(kind === "read" ? stateRead : stateCommit),
      namespace: "forge/memory",
      policyRevision: statePolicy,
      ...(kind === "read" ? {} : { readSet: [] }),
    };
    type Row = [
      string,
      unknown,
      Record<string, unknown>,
      Options,
      number,
      string,
    ];
    const invalidUtf8 = new TextEncoder()
      .encode(
        JSON.stringify({
          ...input,
          ...(kind === "read"
            ? { query: { kind: "get", key: "bad\u007futf8" } }
            : { input: "bad\u007futf8" }),
        }),
      )
      .map((byte) => (byte === 0x7f ? 0xff : byte));
    const rows: Row[] = [
      ["admitted", input, {}, {}, 503, "UNAVAILABLE"],
      ["invalid UTF-8 in string", invalidUtf8, {}, {}, 400, "INPUT_INVALID"],
      [
        "canonical config",
        { ...input, policyRevision: digestValue(["a/state", "forge/memory"]) },
        { FORGE_STATE_NAMESPACES: ["forge/memory", "a/state", "forge/memory"] },
        {},
        503,
        "UNAVAILABLE",
      ],
      [
        "discovery",
        { ...input, policyRevision: "discover" },
        {},
        {},
        kind === "read" ? 503 : 400,
        kind === "read" ? "UNAVAILABLE" : "INPUT_INVALID",
      ],
      [
        "config missing",
        input,
        { FORGE_STATE_NAMESPACES: undefined },
        {},
        503,
        "UNAVAILABLE",
      ],
      [
        "config malformed",
        input,
        { FORGE_STATE_NAMESPACES: "[" },
        {},
        503,
        "UNAVAILABLE",
      ],
      [
        "config wrong shape",
        input,
        { FORGE_STATE_NAMESPACES: {} },
        {},
        503,
        "UNAVAILABLE",
      ],
      [
        "config invalid entry",
        input,
        { FORGE_STATE_NAMESPACES: [1] },
        {},
        503,
        "UNAVAILABLE",
      ],
      [
        "config wildcard",
        input,
        { FORGE_STATE_NAMESPACES: ["forge/*"] },
        {},
        503,
        "UNAVAILABLE",
      ],
      [
        "config empty",
        input,
        { FORGE_STATE_NAMESPACES: [] },
        {},
        403,
        "AUTH_FORBIDDEN",
      ],
      [
        "not listed",
        input,
        { FORGE_STATE_NAMESPACES: ["other/state"] },
        {},
        403,
        "AUTH_FORBIDDEN",
      ],
      ...[
        "forge/work",
        "forge/cloud",
        "forge/core-project",
        "forge/core-trust",
      ].map((namespace): Row => [
        "fixed deny",
        { ...input, namespace },
        { FORGE_STATE_NAMESPACES: [namespace] },
        {},
        403,
        "AUTH_FORBIDDEN",
      ]),
      [
        "old config revision",
        { ...input, policyRevision: "old" },
        {},
        {},
        409,
        "REVISION_CONFLICT",
      ],
      ["wrong project", input, {}, { name: "other" }, 403, "AUTH_FORBIDDEN"],
      [
        "owner header",
        input,
        {},
        { headers: { "X-Forge-Owner": "owner" } },
        403,
        "AUTH_FORBIDDEN",
      ],
      [
        "owner expiry",
        input,
        {},
        { headers: { "X-Forge-Owner-Expires": "9999999999999" } },
        403,
        "AUTH_FORBIDDEN",
      ],
      ["admin", input, {}, { token: vars.ADMIN_TOKEN }, 403, "AUTH_FORBIDDEN"],
      ["OAuth", input, {}, { token: oauthToken }, 403, "AUTH_FORBIDDEN"],
      ["missing token", input, {}, { token: "" }, 401, "AUTH_REQUIRED"],
      ["invalid token", input, {}, { token: fakeToken }, 401, "AUTH_INVALID"],
      ["wrong method", input, {}, { method: "GET" }, 404, "UNKNOWN_COMMAND"],
      [
        "suffix",
        input,
        {},
        { path: `state/${kind}/extra` },
        404,
        "UNKNOWN_COMMAND",
      ],
      ["bare state", input, {}, { path: "state" }, 404, "UNKNOWN_COMMAND"],
      ...[vars.ADMIN_TOKEN, oauthToken].flatMap((token) =>
        [
          { method: "GET" },
          { method: "PUT" },
          { path: `state/${kind}/extra` },
          { path: "state" },
        ].map((options): Row => [
          "non-device bearer on malformed state route",
          input,
          {},
          { ...options, token },
          404,
          "UNKNOWN_COMMAND",
        ]),
      ),
      [
        "wrong kind",
        {
          ...(kind === "read" ? stateCommit : stateRead),
          namespace: "forge/memory",
          policyRevision: statePolicy,
          readSet: undefined,
          ...(kind === "read" ? { readSet: [] } : {}),
        },
        {},
        {},
        400,
        "INPUT_INVALID",
      ],
      [
        "extra field",
        { ...input, owner: "owner" },
        {},
        {},
        400,
        "INPUT_INVALID",
      ],
      [
        "unknown version",
        { ...input, version: 2 },
        {},
        {},
        400,
        "INPUT_INVALID",
      ],
      [
        "duplicate key",
        JSON.stringify(input).replace('"version":1', '"version":1,"version":1'),
        {},
        {},
        400,
        "INPUT_INVALID",
      ],
      ...(
        [
          ["project mismatch", { project: { id: "other" } }, "INPUT_INVALID"],
          ["root", { project: { id: "p", root: "/tmp" } }, "INPUT_INVALID"],
          [
            "device mismatch",
            { device: { id: "other" } },
            "AUTH_DEVICE_MISMATCH",
          ],
          [
            "session device",
            { session: { id: "s1", device: "other" } },
            "AUTH_DEVICE_MISMATCH",
          ],
          [
            "session mismatch",
            { session: { id: "other" } },
            "AUTH_DEVICE_MISMATCH",
          ],
          ["missing actor", { actor: undefined }, "CONTEXT_MISSING"],
        ] as const
      ).map(([name, context, code]): Row => [
        name,
        { ...input, context: { ...input.context, ...context } },
        {},
        {},
        code === "AUTH_DEVICE_MISMATCH" ? 403 : 400,
        code,
      ]),
    ];
    for (const via of ["direct", createWorker(), configured()] as const)
      for (const [name, body, settings, options, status, code] of rows) {
        const f = fixture({
          ...vars,
          FORGE_STATE_NAMESPACES: stateNamespaces,
          ...settings,
        });
        try {
          const token = await f.device(day, "laptop", "s1");
          // Keep the admission matrix at the provisioning gate; read results have their own tables.
          await f.storage.delete("state:epoch");
          const before = f.snapshot();
          const got = await f.send(body, {
            token,
            path: `state/${kind}`,
            ...options,
            via,
          });
          expect([got.status, got.code], name).toEqual([status, code]);
          expect((got.json as { status?: string }).status, name).toBe("FAIL");
          expect(got.exit, name).toBe(
            code === "UNKNOWN_COMMAND"
              ? 3
              : code === "INPUT_INVALID" || code === "CONTEXT_MISSING"
                ? 6
                : code === "REVISION_CONFLICT"
                  ? 4
                  : 1,
          );
          expect(f.snapshot(), name).toBe(before);
          expect(
            strayCalls(got.touched).filter(
              (call) => call !== "get state:epoch",
            ),
            name,
          ).toEqual([]);
          expect(probeCalls(got.touched), name).toEqual(
            via === "direct" || f.reached.length > 0
              ? [V3_ROOT_OR_STAGE_PROBE]
              : [],
          );
          if (
            via !== "direct" &&
            (options.name ||
              options.headers ||
              options.method ||
              options.path ||
              ["admin", "OAuth", "missing token"].includes(name))
          )
            expect(f.reached, name).toEqual([]);
        } finally {
          f.db.close();
          mock.restore();
        }
      }
  }, 30_000);

for (const kind of ["read", "commit"] as const)
  test(`state ${kind}: cold, expired, revoked and sessionless admission table`, async () => {
    for (const mode of [
      "cold",
      "expired",
      "revoked",
      "expire during read",
      "revoke during read",
      "sessionless",
      "sessionless fence",
    ] as const) {
      if (mode === "sessionless fence" && kind === "read") continue;
      const f = fixture({ ...vars, FORGE_STATE_NAMESPACES: stateNamespaces });
      try {
        const body = {
          ...(kind === "read" ? stateRead : stateCommit),
          namespace: "forge/memory",
          policyRevision: statePolicy,
          ...(kind === "commit"
            ? {
                readSet: [],
                ...(mode === "sessionless fence"
                  ? { fence: { subject: "record:1", generation: 1 } }
                  : {}),
              }
            : {}),
        };
        const token =
          mode === "cold"
            ? fakeToken
            : await f.device(
                day,
                "laptop",
                mode.startsWith("sessionless") ? undefined : "s1",
              );
        const change = () =>
          mode.startsWith("expire") ? f.advance(2 * day) : revoke(f, token);
        if (mode === "expired" || mode === "revoked") change();
        await f.storage.delete("state:epoch");
        let before = f.snapshot();
        const text = JSON.stringify(body);
        const input = !mode.endsWith("during read")
          ? body
          : new ReadableStream(
              {
                start: (c) =>
                  c.enqueue(new TextEncoder().encode(text.slice(0, 9))),
                pull(c) {
                  change();
                  before = f.snapshot();
                  c.enqueue(new TextEncoder().encode(text.slice(9)));
                  c.close();
                },
              },
              { highWaterMark: 0 },
            );
        const got = await f.send(input, { token, path: `state/${kind}` });
        const code =
          mode === "cold"
            ? "AUTH_INVALID"
            : mode.startsWith("expire")
              ? "AUTH_EXPIRED"
              : mode.startsWith("revoke")
                ? "AUTH_REVOKED"
                : mode === "sessionless fence"
                  ? "AUTH_DEVICE_MISMATCH"
                  : "UNAVAILABLE";
        expect([got.status, got.code, got.exit], mode).toEqual([
          code === "UNAVAILABLE"
            ? 503
            : code === "AUTH_DEVICE_MISMATCH"
              ? 403
              : 401,
          code,
          1,
        ]);
        expect(f.snapshot(), mode).toBe(before);
        expect(
          strayCalls(got.touched).filter((call) => call !== "get state:epoch"),
          mode,
        ).toEqual([]);
        expect(probeCalls(got.touched), mode).toEqual([V3_ROOT_OR_STAGE_PROBE]);
        if (mode === "cold")
          expect(got.touched, mode).toEqual([
            GUARD_TABLE_PROBE,
            V3_ROOT_OR_STAGE_PROBE,
            "get provisioned",
          ]);
      } finally {
        f.db.close();
        mock.restore();
      }
    }
  }, 30_000);

const actor = { kind: "agent", id: "tester" } as const;
const receiptPrincipal = ["token", "fixture", "laptop"] as const;
const iso = (ms: number) => new Date(ms).toISOString();
const stored = (over: object = {}) => ({
  id: "work-1",
  title: "Issue 1",
  status: "open",
  labels: ["a"],
  dependsOn: [],
  createdAt: iso(start - 1000),
  ...over,
});
const shown = (over: object = {}) => ({
  ...stored({ id: "forge-1" }),
  updatedAt: iso(start - 500),
  revision: 3,
  ...over,
});
const grant = (over: object = {}) => ({
  subject: "issue:work-1",
  holder: { actor, session: { id: "s1" } },
  generation: 2,
  expiresAt: iso(start + 1000),
  ...over,
});
const call = {
  requestId: "r-1",
  op: "issue.show",
  input: { id: "forge-1" },
  context: { actor },
};

test("issue writes ignore runtime tables and refuse unregistered user tables", async () => {
  const f = fixture();
  const token = await f.device();
  const create = (title: string, requestId: string) =>
    f.send(
      { ...call, op: "issue.create", input: { title }, requestId },
      { token },
    );

  expect(await create("Before metadata", "before-metadata")).toMatchObject({
    status: 200,
    json: { ok: true, result: { id: "forge-1" } },
  });
  f.db.run("CREATE TABLE _cf_METADATA (key TEXT PRIMARY KEY)");
  f.reopen();
  expect(await create("With metadata", "with-metadata")).toMatchObject({
    status: 200,
    json: { ok: true, result: { id: "forge-2" } },
  });

  f.db.run("CREATE TABLE _CF_EXTERNALS (key TEXT PRIMARY KEY)");
  f.db.run("CREATE TABLE xcf_METADATA (key TEXT PRIMARY KEY)");
  f.reopen();
  expect(await create("With a user table", "with-user-table")).toMatchObject({
    status: 400,
    json: {
      ok: false,
      error: {
        code: "INPUT_INVALID",
        message: "Unregistered user table: xcf_METADATA",
      },
    },
  });
}, 30_000);

const configured = (forward?: () => Promise<Response>) =>
  createConfiguredWorker(undefined, forward ? { forward } : {});
const fakeToken = `fct_0123456789abcdef.${"A".repeat(43)}`;
const oauthToken = "eyJhbGciOi.e30.sig";
const TOKEN_PROBE = [PRAGMA_TABLE, TOKENS];
const V3_ROOT_OR_STAGE_PROBE =
  "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('cloud_v3_root','cloud_v3_restore','cloud_v3_backing','cloud_v3_dek')";
// A show read adds only the two work-table probes and readIssue's own fixed statements.
const readCalls = (touched: string[]) =>
  strayCalls(touched).filter(
    (sql) =>
      !(RECORD_READS as readonly string[]).includes(sql) &&
      !(LEASE_READS as readonly string[]).includes(sql),
  );
// A refusal reads only the token row and the provisioned flag: no work state, write or setup.
const strayCalls = (touched: string[]) => {
  const probe = touched.indexOf(V3_ROOT_OR_STAGE_PROBE);
  const withoutProbe =
    probe === -1 ? touched : touched.filter((_, at) => at !== probe);
  return stripGuardReads(withoutProbe).filter(
    (call) =>
      call !== "get provisioned" &&
      !/^SELECT (name FROM sqlite_schema WHERE type='table' AND name=\?|\* FROM domain_cloud_tokens WHERE id=\?)$/.test(
        call,
      ),
  );
};
const probeCalls = (touched: string[]) =>
  touched.filter((call) => call === V3_ROOT_OR_STAGE_PROBE);
// Makes the object older than the login migrations and reopens it with nothing set up; returns its snapshot.
function goCold(f: F): string {
  for (const sql of OLD_SCHEMA) f.db.query(sql).run();
  f.reopen();
  return f.snapshot();
}

for (const [layer, via] of [
  ["Worker", () => createWorker()],
  ["configured Worker without OAuth settings", () => configured()],
] as const)
  test(`${layer} refuses a command before any object or OAuth setting is read`, async () => {
    const f = fixture();
    const token = await f.device();
    const cases: [string, Options, number, string][] = [
      ["other project", { token, name: "other" }, 403, "AUTH_FORBIDDEN"],
      [
        "owner header",
        { token, headers: { "X-Forge-Owner": "phone" } },
        403,
        "AUTH_FORBIDDEN",
      ],
      [
        "owner expiry header",
        { token, headers: { "X-Forge-Owner-Expires": "1" } },
        403,
        "AUTH_FORBIDDEN",
      ],
      ["no bearer", {}, 401, "AUTH_REQUIRED"],
      ["admin token", { token: vars.ADMIN_TOKEN }, 403, "AUTH_FORBIDDEN"],
      ["oauth bearer", { token: oauthToken }, 403, "AUTH_FORBIDDEN"],
    ];
    const before = f.snapshot();
    for (const [name, options, status, code] of cases) {
      const got = await f.send(call, { ...options, via: via() });
      expect([name, got.status, got.code]).toEqual([name, status, code]);
      expect(strayCalls(got.touched)).toEqual([]);
    }
    expect(f.reached).toEqual([]);
    expect(f.snapshot()).toBe(before);
    const ok = await f.send(call, { token, via: via() });
    expect([ok.status, ok.code, ok.exit, f.reached]).toEqual([
      404,
      "NOT_FOUND",
      3,
      ["p"],
    ]);
    expect(ok.json.error?.message).toBe("Issue forge-1 was not found");
    expect(readCalls(ok.touched)).toEqual([]);
    expect(ok.probes).toEqual([PRAGMA_TABLE, TOKENS, "state_records"]);
    expect(f.snapshot()).toBe(before);
  }, 30_000);

test("an owner-forwarded OAuth request never reaches the command handler", async () => {
  const f = fixture();
  const forward = mock(() => Promise.resolve(new Response("forwarded")));
  const got = await f.send(call, {
    token: oauthToken,
    via: configured(forward),
  });
  expect([got.status, forward.mock.calls.length, f.reached]).toEqual([
    403,
    0,
    [],
  ]);
}, 30_000);

test("the object refuses on its own when reached directly", async () => {
  const f = fixture();
  const token = await f.device();
  const cases: [string, Options, number, string][] = [
    [
      "owner header with token",
      { token, headers: { "X-Forge-Owner": "phone" } },
      403,
      "AUTH_FORBIDDEN",
    ],
    [
      "owner header alone",
      { headers: { "X-Forge-Owner": "phone" } },
      403,
      "AUTH_FORBIDDEN",
    ],
    ["other project", { token, name: "other" }, 403, "AUTH_FORBIDDEN"],
    ["no bearer", {}, 401, "AUTH_REQUIRED"],
    ["admin token", { token: vars.ADMIN_TOKEN }, 403, "AUTH_FORBIDDEN"],
    ["wrong secret", { token: `${token}x` }, 403, "AUTH_FORBIDDEN"],
    ["unknown token", { token: fakeToken }, 401, "AUTH_INVALID"],
    ["wrong method", { token, method: "GET" }, 404, "UNKNOWN_COMMAND"],
  ];
  for (const [name, options, status, code] of cases) {
    const got = await f.send(call, { via: "direct", ...options });
    expect([name, got.status, got.code]).toEqual([name, status, code]);
    expect(strayCalls(got.touched)).toEqual([]);
  }
}, 30_000);

test("an unprovisioned project runs no SQL for a command", async () => {
  const f = fixture();
  const got = await f.send(call, { via: "direct", token: fakeToken });
  expect([got.status, got.code]).toEqual([401, "AUTH_INVALID"]);
  expect(strayCalls(got.touched)).toEqual([]);
  expect(f.snapshot()).toBe('{"sql":[],"kv":[]}');
}, 30_000);

test("an expired or revoked token ends the command, also during the body read", async () => {
  const f = fixture();
  const token = await f.device();
  const text = JSON.stringify(call);
  const slow = (between: () => void) =>
    new ReadableStream({
      start: (c) => c.enqueue(new TextEncoder().encode(text.slice(0, 9))),
      pull(c) {
        between();
        c.enqueue(new TextEncoder().encode(text.slice(9)));
        c.close();
      },
    });
  const revoke = () =>
    f.db
      .query("UPDATE domain_cloud_tokens SET revoked_at=? WHERE id=?")
      .run(f.now(), token.slice(4, 20));
  const during = await f.send(slow(revoke), { token });
  expect([during.status, during.code]).toEqual([401, "AUTH_REVOKED"]);
  expect(strayCalls(during.touched)).toEqual([]);
  const fresh = await f.device();
  const late = await f.send(
    slow(() => f.advance(2 * day)),
    { token: fresh },
  );
  expect([late.status, late.code]).toEqual([401, "AUTH_EXPIRED"]);
  expect(strayCalls(late.touched)).toEqual([]);
  const after = await f.send(call, { token: fresh });
  expect([after.status, after.code]).toEqual([401, "AUTH_EXPIRED"]);
  expect(strayCalls(after.touched)).toEqual([]);
}, 30_000);

test("a body over 512 KiB is refused at the limit and nothing is written", async () => {
  const f = fixture();
  const token = await f.device();
  const before = f.snapshot();
  const padded = (size: number) => `{"pad":"${"x".repeat(size)}"}`;
  const at = padded(limit - 10);
  expect(at.length).toBe(limit);
  for (const body of [padded(limit - 9), padded(limit * 2)]) {
    const got = await f.send(body, { token });
    expect([got.status, got.code, got.exit]).toEqual([400, "INPUT_INVALID", 6]);
    expect(got.json.error?.message).toContain(`${limit} bytes`);
    expect(strayCalls(got.touched)).toEqual([]);
  }
  for (const [body, message] of [
    [at, "body must be { requestId"],
    ["{not json", "body must be JSON"],
    ["", "body must be JSON"],
  ] as const) {
    const got = await f.send(body, { token });
    expect([got.status, got.code]).toEqual([400, "INPUT_INVALID"]);
    expect(got.json.error?.message).toContain(message);
    expect(strayCalls(got.touched)).toEqual([]);
  }
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("a refused command on a cold object older than the login migration writes nothing", async () => {
  const f = fixture();
  const token = await f.device();
  for (const sql of OLD_SCHEMA) f.db.query(sql).run();
  const before = f.snapshot();
  expect(before).not.toContain("domain_cloud_login");
  for (const absent of [
    "domain_cloud_browser_attempts",
    "003_cloud_login",
    "004_cloud_browser_attempts",
  ])
    expect(before).not.toContain(absent);
  f.reopen();
  for (const [name, bearer, status, code] of [
    ["invented token", fakeToken, 401, "AUTH_INVALID"],
    ["valid token", token, 404, "NOT_FOUND"],
  ] as const)
    for (const via of ["direct", createWorker()] as const) {
      const got = await f.send(call, { token: bearer, via });
      expect([name, got.status, got.code]).toEqual([name, status, code]);
      expect(readCalls(got.touched)).toEqual([]);
      expect(f.snapshot()).toBe(before);
    }
  f.db.query("DROP TABLE domain_cloud_tokens").run();
  const gone = f.snapshot();
  const got = await f.send(call, { token, via: "direct" });
  expect([got.status, got.code]).toEqual([401, "AUTH_INVALID"]);
  expect(strayCalls(got.touched)).toEqual([]);
  expect(f.snapshot()).toBe(gone);
}, 30_000);

test("a streamed body is cut off at the limit before the rest is read", async () => {
  const f = fixture();
  const token = await f.device();
  const before = f.snapshot();
  const chunks = 20;
  for (const headers of [{}, { "content-length": "100" }]) {
    const seen = { pulled: 0, cancelled: false };
    const stream = new ReadableStream({
      pull(c) {
        if (seen.pulled++ < chunks) c.enqueue(new Uint8Array(65_536).fill(120));
        else c.close();
      },
      cancel() {
        seen.cancelled = true;
      },
    });
    const got = await f.send(stream, { token, headers });
    expect([got.status, got.code, got.exit]).toEqual([400, "INPUT_INVALID", 6]);
    expect(got.json.error?.message).toContain(`${limit} bytes`);
    expect(seen.cancelled).toBe(true);
    expect(seen.pulled).toBeLessThan(chunks);
    expect(strayCalls(got.touched)).toEqual([]);
    expect(f.snapshot()).toBe(before);
  }
}, 30_000);

const refusal = (
  name: string,
  got: {
    status: number;
    code?: string | undefined;
    exit: number;
    touched: string[];
  },
  want: [number, string, number],
) => {
  expect([name, got.status, got.code, got.exit]).toEqual([name, ...want]);
  expect(strayCalls(got.touched)).toEqual([]);
};
async function begin() {
  const f = fixture();
  return { f, token: await f.device(), before: f.snapshot() };
}
const marker = "leak-me";
const deep = (levels: number) => {
  let value: unknown = [];
  for (let i = 1; i < levels; i++) value = [value];
  return value;
};

test("issue.comments passes the envelope and context checks and is answered, not refused", async () => {
  const { f, token, before } = await begin();
  const named = {
    actor,
    session: { id: "s1", device: "laptop" },
    device: { id: "laptop" },
    project: { id: "p" },
  };
  for (const context of [{ actor }, named]) {
    const got = await f.send(
      { ...call, op: "issue.comments", context },
      { token },
    );
    expect([got.status, got.code, got.exit]).toEqual([404, "NOT_FOUND", 3]);
    expect(got.json.error?.message).toBe("Issue forge-1 was not found");
    // A missing issue is a work read, not a refusal before one: exactly the issue's own row from the fixed
    // read-only set, no comment scan, no lease table (as show's NOT_FOUND above).
    expect(strayCalls(got.touched)).toHaveLength(1);
    expect(readCalls(got.touched)).toEqual([]);
    expect(got.touched).not.toContain(SCAN);
    expect(got.touched).not.toContain(ROWS);
    expect(got.probes).toEqual([PRAGMA_TABLE, TOKENS, "state_records"]);
  }
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("a malformed or hostile envelope or context is refused and never echoed", async () => {
  const { f, token, before } = await begin();
  const { input: _input, ...noInput } = call;
  const { context: _context, ...noContext } = call;
  const context = (extra: Record<string, unknown>) => ({
    ...call,
    context: { actor, ...extra },
  });
  const cases: [string, unknown][] = [
    ["unknown field", { ...call, extra: marker }],
    ["array body", [marker]],
    ["bad request id", { ...call, requestId: `${marker} !` }],
    ["op not a string", { ...call, op: [marker] }],
    ["op named constructor", { ...call, op: "constructor" }],
    ["op named __proto__", { ...call, op: "__proto__" }],
    ["no input", noInput],
    ["no context", noContext],
    ["dryRun not a boolean", { ...call, dryRun: marker }],
    ["different project", context({ project: { id: marker } })],
    ["project root", context({ project: { id: "p", root: marker } })],
    ...["namespace", "clock", "variant", "leaseSubject"].map(
      (key): [string, unknown] => [
        `context ${key}`,
        context({ [key]: marker }),
      ],
    ),
  ];
  for (const [name, body] of cases) {
    const got = await f.send(body, { token });
    refusal(name, got, [400, "INPUT_INVALID", 6]);
    expect(got.json.error?.message).toContain("must be");
    expect(JSON.stringify(got.json)).not.toContain(marker);
  }
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("an op that is excluded, undeclared or prototype-like is unknown, even as a dry run", async () => {
  const { f, token, before } = await begin();
  const ops = ["issue.delete", "lane.show", "constructor.constructor"];
  for (const op of ops)
    for (const dryRun of [false, true])
      refusal(op, await f.send({ ...call, op, dryRun }, { token }), [
        404,
        "UNKNOWN_COMMAND",
        3,
      ]);
  expect(f.snapshot()).toBe(before);
}, 30_000);

for (const [path, status, code, exit] of [
  ["state/read", 400, "INPUT_INVALID", 6],
  ["state/commit", 400, "INPUT_INVALID", 6],
  ["command/extra", 404, "UNKNOWN_COMMAND", 3],
] as const)
  test(`${path} refuses an empty envelope through the Worker and the object`, async () => {
    const { f, token, before } = await begin();
    for (const via of [createWorker(), "direct"] as const) {
      const got = await f.send({}, { token, path, via });
      refusal(path, got, [status, code, exit]);
      expect(f.snapshot()).toBe(before);
    }
  }, 30_000);

test("a device the token does not name is refused without repeating it", async () => {
  const { f, token, before } = await begin();
  for (const context of [
    { actor, session: { id: "s1", device: marker } },
    { actor, device: { id: marker } },
  ]) {
    const got = await f.send({ ...call, context }, { token });
    refusal("device", got, [403, "AUTH_DEVICE_MISMATCH", 1]);
    expect(JSON.stringify(got.json)).not.toContain(marker);
  }
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("a missing declared context is refused as CONTEXT_MISSING", async () => {
  const { f, token } = await begin();
  for (const [op, context] of [
    ["issue.show", {}],
    ["issue.update", { actor, session: { id: "s1" } }],
    ["issue.update", { actor, leaseGeneration: 3 }],
    ["issue.claim", { actor }],
    ["issue.renew", { actor, session: { id: "s1" } }],
    ["issue.release", { actor, leaseGeneration: 3 }],
    ["issue.link", { actor, session: { id: "s1" } }],
    ["issue.link", { actor, leaseGeneration: 3 }],
  ] as const)
    refusal(op, await f.send({ ...call, op, context }, { token }), [
      400,
      "CONTEXT_MISSING",
      6,
    ]);
}, 30_000);

test("nesting and value limits hold at the boundary and name the limit", async () => {
  const { f, token, before } = await begin();
  // The envelope is level 1 and holds 8 values of its own: the root, the request id, the op, the
  // input, the context, the actor and its two fields.
  const cases: [string, unknown, string][] = [
    ["32 levels", deep(31), commentNeedsId],
    ["33 levels", deep(32), "maxDepth limit of 32"],
    ["5000 values", new Array(4992).fill(0), commentNeedsId],
    ["5001 values", new Array(4993).fill(0), "maxNodes limit of 5000"],
    ["brackets inside a string", `${"[".repeat(100)}\\"{`, commentNeedsId],
  ];
  for (const [name, input, message] of cases) {
    const got = await f.send(
      { ...call, op: "issue.comments", input },
      { token },
    );
    refusal(name, got, [400, "INPUT_INVALID", 6]);
    expect(got.json.error?.message).toContain(message);
  }
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("a dry run is unavailable before its context is bound and runs nothing", async () => {
  const { f, token, before } = await begin();
  for (const [op, context] of [
    ["issue.show", { actor }],
    ["issue.create", { actor }],
    ["issue.comment", { actor }],
    ["issue.comments", { actor }],
    ["issue.links", { actor }],
    ["issue.update", {}],
    ["issue.claim", { actor, session: { id: "s1" } }],
    ["issue.renew", {}],
    ["issue.release", { actor, session: { id: "s1" } }],
  ] as const)
    refusal(
      op,
      await f.send({ ...call, op, context, dryRun: true }, { token }),
      [503, "UNAVAILABLE", 1],
    );
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("an exposed op missing from the manifest fails closed as UNKNOWN_COMMAND", async () => {
  const { f, token, before } = await begin();
  // No await while the shared manifest is changed: the whole mutation is synchronous.
  const operations = manifest.operations as unknown as Record<string, unknown>;
  const declared = { ...operations };
  delete operations["issue.show"];
  try {
    // Direct: the envelope step takes only a device and a project, never a storage capability.
    expect(() =>
      prepareCommand(JSON.stringify(call), { device: "laptop", project: "p" }),
    ).toThrow("UNKNOWN_COMMAND: No such command");
  } finally {
    for (const op of Object.keys(operations)) delete operations[op];
    Object.assign(operations, declared);
  }
  expect(f.snapshot()).toBe(before);
  const restored = await f.send(call, { token });
  expect([restored.status, restored.code, restored.exit]).toEqual([
    404,
    "NOT_FOUND",
    3,
  ]);
  expect(restored.json.error?.message).toBe("Issue forge-1 was not found");
  expect(readCalls(restored.touched)).toEqual([]);
}, 30_000);

test("the server builds the effective context from what the operation declares", () => {
  const host = { device: "laptop", project: "p" };
  const prepared = (op: string, context: unknown) =>
    prepareCommand(JSON.stringify({ ...call, op, context }), host);
  const loose = {
    actor,
    session: { id: "s1", agent: "a", harness: "h" },
    device: { id: "laptop" },
    leaseGeneration: 9,
  };
  expect(prepared("issue.show", loose)).toEqual({
    op: "issue.show",
    input: call.input,
    context: { variant: "project", actor, project: { id: "p" } },
  });
  expect(
    prepared("issue.update", { ...loose, leaseGeneration: 3 }).context,
  ).toEqual({
    variant: "leased",
    leaseMode: "held",
    actor,
    session: { id: "s1", agent: "a", harness: "h", device: "laptop" },
    project: { id: "p" },
    leaseGeneration: 3,
  });
  // An acquisition names no generation: the one the caller sent is not carried.
  expect(prepared("issue.claim", loose).context).toEqual({
    variant: "leased",
    leaseMode: "acquire",
    actor,
    session: { id: "s1", agent: "a", harness: "h", device: "laptop" },
    project: { id: "p" },
  });
}, 30_000);

const WORK_PROBES = [PRAGMA_TABLE, TOKENS, "state_records", "state_leases"];
const bytesOf = (text: string) => new TextEncoder().encode(text).length;
const envelope = (result: unknown, op = "issue.show") =>
  JSON.stringify({
    ok: true,
    op,
    status: "OK",
    result,
    warnings: [],
  });

test("issue.show returns the stored issue through the Worker and the object, with a lease only while live", async () => {
  const f = fixture();
  const token = await f.device();
  f.tables();
  f.put(stored());
  for (const [name, over, live] of [
    ["none", undefined, false],
    ["live", { expiresAt: iso(start + 1) }, true],
    ["exactly at expiry", { expiresAt: iso(start) }, false],
    ["expired", { expiresAt: iso(start - 1) }, false],
    ["released", { releasedAt: iso(start - 5) }, false],
  ] as const) {
    if (over === undefined) f.db.run("DELETE FROM state_leases");
    else f.lease(over);
    const before = f.snapshot();
    for (const via of ["direct", createWorker()] as const) {
      const got = await f.send(call, { token, via });
      expect([name, got.status, got.json.ok, got.json.op]).toEqual([
        name,
        200,
        true,
        "issue.show",
      ]);
      expect([name, got.json.result]).toEqual([
        name,
        shown(live ? { lease: grant(over) } : {}),
      ]);
      expect(got.type).toContain("application/json");
      expect(readCalls(got.touched)).toEqual([]);
      expect(got.probes).toEqual(WORK_PROBES);
      expect(f.snapshot()).toBe(before);
    }
  }
}, 30_000);

test("the response is capped at 1 MiB of UTF-8 bytes, measured on the whole envelope", async () => {
  const cap = 1_048_576;
  const f = fixture();
  const token = await f.device();
  f.tables();
  const prefix = 'é"\n✓\\';
  const rows = (last: string) =>
    Array.from({ length: 16 }, (_, n) => ({
      id: n + 1,
      body: n === 15 ? last : "k".repeat(65_536),
    }));
  const room =
    cap -
    bytesOf(
      envelope(
        listed(
          ...rows(prefix).map(({ id, body }) =>
            shown({ id: `forge-${id}`, body }),
          ),
        ),
        "issue.list",
      ),
    );
  for (const [delta, fits] of [
    [-1, true],
    [0, true],
    [1, false],
  ] as const) {
    f.db.run("DELETE FROM state_records");
    for (const { id, body } of rows(prefix + "k".repeat(room + delta)))
      f.put(stored({ id: `work-${id}`, body }), {}, `issue:work-${id}`);
    const got = await f.send(listCall, { token });
    if (fits) {
      expect([got.status, got.bytes]).toEqual([200, cap + delta]);
      expect(got.text).toBe(JSON.stringify(got.json));
    } else {
      expect([got.status, got.code, got.exit]).toEqual([503, "UNAVAILABLE", 1]);
      expect(got.json.error?.message).toContain("response too large");
      expect(got.bytes).toBeLessThan(1000);
    }
  }
}, 60_000);

const selection = (reason: string) => ({
  mode: "none",
  chosen: [],
  reason,
  holder: { actor, session: { id: "s1" } },
  selectedAt: iso(start - 100),
});

test("show reads a selection reason at its 300 character bound and refuses one over with the fixed 500", async () => {
  for (const [length, status] of [
    [300, 200],
    [301, 500],
  ] as const) {
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(stored({ selection: selection("r".repeat(length)) }));
    const got = await f.send(call, { token });
    expect([length, got.status]).toEqual([length, status]);
    if (status === 500)
      expect(got.json.error?.message).toBe("Stored issue is not valid");
  }
}, 30_000);

test("an issue at every schema bound still fits the 1 MiB show response", async () => {
  const f = fixture();
  const token = await f.device();
  f.tables();
  const ctl = [...Array(31).keys()]
    .map((n) => n + 1)
    .filter((n) => ![8, 9, 10, 12, 13].includes(n));
  const c = (n: number) => "\u0001".repeat(n);
  const unique = (n: number, width: number) =>
    c(width - 2) + String.fromCharCode(ctl[n % 26]!, ctl[Math.floor(n / 26)]!);
  const many = (count: number, make: (n: number) => unknown) =>
    Array.from({ length: count }, (_, n) => make(n));
  const holder = {
    actor: { kind: "agent", id: c(200) },
    session: { id: c(200), device: c(256), agent: c(200), harness: c(200) },
  };
  f.put(
    stored({
      title: c(500),
      body: c(65_536),
      kind: "k".repeat(64),
      receipt: c(200),
      withoutReceipt: c(2000),
      labels: many(64, (n) => unique(n, 100)),
      parent: c(200),
      dependsOn: many(256, (n) => unique(n, 200)),
      mode: "competing",
      slots: 16,
      attempts: many(16, (n) => ({
        id: `attempt-${n + 1}`,
        label: c(64),
        holder,
        baseRevision: 1,
        createdAt: iso(start - 1000),
        live: false,
        superseded: { supersededBy: "selection", reason: c(300) },
      })),
      selection: {
        ...selection(c(300)),
        mode: "combine",
        chosen: many(16, () => ({ attempt: c(64), sha: "a".repeat(40) })),
        holder,
      },
      participants: many(8, () => ({
        subject: c(500),
        holder,
        generation: 1,
        expiresAt: iso(start + 1000),
      })),
    }),
  );
  f.lease({ holder });
  const got = await f.send(call, { token });
  expect([got.status, got.bytes < 1_048_576, got.bytes > 950_000]).toEqual([
    200,
    true,
    true,
  ]);
}, 60_000);

test("show refuses a missing issue, an unknown prefix, bad input and a corrupt record, reading only what it needs", async () => {
  for (const [name, input, over, want, probes] of [
    ["missing number", { id: "forge-2" }, {}, [404, "NOT_FOUND", 3], 2],
    ["unknown prefix", { id: "acme-1" }, {}, [400, "INPUT_INVALID", 6], 2],
    [
      "extra field",
      { id: "forge-1", extra: marker },
      {},
      [400, "INPUT_INVALID", 6],
      1,
    ],
    [
      "wrong-typed revision",
      { id: "forge-1" },
      { revision: "x" },
      [500, "INTERNAL", 1],
      3,
    ],
  ] as const) {
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(stored({ title: marker }), over);
    const before = f.snapshot();
    const got = await f.send({ ...call, input }, { token });
    expect([name, got.status, got.code, got.exit]).toEqual([name, ...want]);
    expect(JSON.stringify(got.json)).not.toContain(marker);
    expect(readCalls(got.touched)).toEqual([]);
    expect(got.probes).toEqual(WORK_PROBES.slice(0, probes + 1));
    expect(f.snapshot()).toBe(before);
  }
}, 30_000);

test("a missing or invalid configured prefix is UNAVAILABLE and no work table is probed or read", async () => {
  for (const prefix of [undefined, "", "Forge", "x".repeat(33), 5]) {
    const f = fixture({ ...vars, FORGE_CLOUD_ID_PREFIX: prefix });
    const token = await f.device();
    f.tables();
    f.put(stored());
    const before = f.snapshot();
    for (const via of ["direct", createWorker()] as const) {
      const got = await f.send(call, { token, via });
      expect([got.status, got.code, got.exit]).toEqual([503, "UNAVAILABLE", 1]);
      expect(got.json.error?.message).toBe("Server configuration is not valid");
      expect(strayCalls(got.touched)).toEqual([]);
      expect(got.probes).toEqual([PRAGMA_TABLE, TOKENS]);
    }
    expect(f.snapshot()).toBe(before);
  }
}, 30_000);

// The same barrier for each read: `body` is the show or the list command.
async function barrier(body: object, probes = WORK_PROBES) {
  const f = fixture();
  f.tables();
  f.put(stored());
  const text = JSON.stringify(body);
  // The rest of the body and the change are released only after the first token lookup has run.
  const held = async (token: string, between: () => void) => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stream = new ReadableStream({
      start: (c) => c.enqueue(new TextEncoder().encode(text.slice(0, 9))),
      async pull(c) {
        await gate;
        c.enqueue(new TextEncoder().encode(text.slice(9)));
        c.close();
      },
    });
    const pending = f.send(stream, { token });
    while (!f.calls.includes(TOKEN_LOOKUP))
      await new Promise((resolve) => setTimeout(resolve, 0));
    between();
    release();
    return pending;
  };
  let after = "";
  const revoked = await f.device();
  for (const got of [
    await f.send(body, { token: revoked }),
    await held(revoked, () => {}),
  ])
    expect([got.status, got.json.ok, got.probes]).toEqual([200, true, probes]);
  const cases: [string, string, () => void, string][] = [
    [
      "revoked",
      revoked,
      () =>
        f.db
          .query("UPDATE domain_cloud_tokens SET revoked_at=? WHERE id=?")
          .run(f.now(), revoked.slice(4, 20)),
      "AUTH_REVOKED",
    ],
    ["expired", await f.device(), () => f.advance(2 * day), "AUTH_EXPIRED"],
  ];
  for (const [name, token, change, code] of cases) {
    const got = await held(token, () => {
      change();
      after = f.snapshot();
    });
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      401,
      code,
      1,
    ]);
    expect(got.probes).toEqual(TOKEN_PROBE);
    expect(got.touched.filter((sql) => sql.includes("state_"))).toEqual([]);
    expect(f.snapshot()).toBe(after);
  }
}

for (const op of ["issue.show", "issue.list", "issue.comments", "issue.links"])
  test(
    `a token revoked or expired after the first check, while the ${op} body is held, ends the command before any work read`,
    () =>
      barrier(
        { ...call, op, input: op === "issue.list" ? {} : call.input },
        // A comments or links read never builds the lease view.
        op === "issue.comments" || op === "issue.links"
          ? [PRAGMA_TABLE, TOKENS, "state_records"]
          : WORK_PROBES,
      ),
    30_000,
  );

type F = ReturnType<typeof fixture>;
const globals = globalThis as Record<string, unknown>;
type Handler = (call: {
  input: unknown;
  config: unknown;
  services: unknown;
}) => unknown;

// The local handler reads only the owner's point, list (with and without an upper bound) and lease
// SELECTs, as exact statements. Any other statement is refused and recorded.
const OWNER_READS = new Set([
  "SELECT body FROM state_records WHERE namespace=? AND key=?",
  "SELECT body FROM state_records WHERE namespace=? AND key>=? AND key<? ORDER BY key",
  "SELECT body FROM state_records WHERE namespace=? AND key>=? ORDER BY key",
  "SELECT body FROM state_leases WHERE namespace=? AND subject=?",
  "SELECT subject,body FROM state_leases WHERE namespace=? AND subject>=? AND subject<? ORDER BY subject",
  "SELECT subject,body FROM state_leases WHERE namespace=? AND subject>=? ORDER BY subject",
]);
const readView = (db: Database, refused: string[]): SqlDatabase => {
  const deny = (what: string) => (): never => {
    refused.push(what);
    throw new Error(`${what} refused`);
  };
  const read = (sql: string, params: readonly SqlValue[] = []) => {
    if (!OWNER_READS.has(sql)) deny(sql)();
    return db.query(sql).all(...(params as never[])) as SqlRow[];
  };
  return {
    exec: deny("exec"),
    run: deny("run"),
    transaction: deny("transaction"),
    all: read,
    get: (sql, params) => read(sql, params)[0],
  };
};

test("the cloud issue.show agrees with the local handler on aliases, case, historical prefixes and leading zeros", async () => {
  const hadFail = "fail" in globals,
    previous = globals.fail;
  globals.fail = (code: string, message: string) => {
    throw new Error(`${code}: ${message}`);
  };
  try {
    const handlers = require(
      resolve(import.meta.dirname, "../../src/blocks/work/entry.cts"),
    ) as Record<string, Handler>;
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(
      stored({
        prefix: "acme",
        kind: "task",
        body: "b",
        parent: "work-2",
        dependsOn: ["work-2"],
      }),
    );
    f.put(stored({ id: "work-2", title: "Issue 2" }), {}, "issue:work-2");
    f.put(stored({ id: "work-007", prefix: "old" }), {}, "issue:work-007");
    const refused: string[] = [];
    const state = createStateClient({
      owner: new StateOwner(readView(f.db, refused), { now: f.now }),
      namespace: "forge/work",
      context: { variant: "project", actor, project: { id: "p" } },
      write: false,
      requestId: "oracle",
    });
    const before = f.snapshot();
    const ids = [
      ...[
        "forge-1",
        "FORGE-1",
        "acme-1",
        "ACME-1",
        "work-1",
        "work-2",
        "Work-2",
      ],
      ...["acme-2", "forge-007", "work-007", "old-007"],
      ...["forge-7", "forge-0001", "forge-3", "zzz-1"],
    ];
    const refusal = (code: string) => ({
      code,
      exit: exitCode({
        ok: false,
        status: "FAIL",
        error: { code, message: "", retry: "never" },
        warnings: [],
      } as never),
    });
    const outcomes = [];
    for (const id of ids) {
      const cloud = await f.send({ ...call, input: { id } }, { token });
      let local;
      try {
        local = {
          result: handlers["issue.show"]!({
            input: { id },
            config: { idPrefix: "forge" },
            services: { state },
          }),
        };
      } catch (error) {
        local = refusal((error as Error).message.split(":")[0]!);
      }
      const here = cloud.json.ok
        ? { result: cloud.json.result }
        : refusal(cloud.code!);
      expect([id, here]).toEqual([id, local]);
      outcomes.push(here);
    }
    // Both sides must not simply fail alike: 11 shown, 3 not found, 1 unknown prefix.
    expect(outcomes.filter((o) => "result" in o)).toHaveLength(11);
    expect(outcomes.map((o) => ("code" in o ? o.code : "")).join()).toBe(
      ",,,,,,,,,,,NOT_FOUND,NOT_FOUND,NOT_FOUND,INPUT_INVALID",
    );
    expect(refused).toEqual([]);
    expect(f.snapshot()).toBe(before);
  } finally {
    if (hadFail) globals.fail = previous;
    else delete globals.fail;
  }
}, 30_000);

function expectedHostedPage(
  op: string,
  handler: Handler,
  input: unknown,
  config: object,
  state: ReturnType<typeof createStateClient>,
) {
  const crypto = {
    sha256: (text: string) => createHash("sha256").update(text).digest("hex"),
  };
  const { next: _next, ...page } = handler({
    input,
    config,
    services: { state, crypto },
  }) as { next?: string };
  return op === "issue.list" && _next
    ? {
        ...page,
        next: expect.stringMatching(
          /^work-[1-9][0-9]*:[a-f0-9]{64}$/,
        ) as unknown,
      }
    : page;
}

test("the cloud issue.list agrees with the local handler on order, limit, truncation and live leases", async () => {
  const hadFail = "fail" in globals,
    previous = globals.fail;
  globals.fail = (code: string, message: string) => {
    throw new Error(`${code}: ${message}`);
  };
  try {
    const handlers = require(
      resolve(import.meta.dirname, "../../src/blocks/work/entry.cts"),
    ) as Record<string, Handler>;
    // The cloud route and the local handler read the same rows, clock and config.
    const config = { idPrefix: "forge", labelOrder: [] };
    const both = async (f: F, token: string, input: unknown) => {
      const refused: string[] = [];
      const state = createStateClient({
        owner: new StateOwner(readView(f.db, refused), { now: f.now }),
        namespace: "forge/work",
        context: { variant: "project", actor, project: { id: "p" } },
        write: false,
        requestId: "oracle",
      });
      const before = f.snapshot();
      const cloud = await f.send(
        { ...call, op: "issue.list", input },
        { token },
      );
      const local = (() => {
        try {
          return expectedHostedPage(
            "issue.list",
            handlers["issue.list"]!,
            input,
            config,
            state,
          );
        } catch (error) {
          return { code: String(error).split(":")[1]!.trim() };
        }
      })();
      const result: unknown = cloud.json.result ?? { code: cloud.code };
      expect(result).toEqual(local);
      expect([refused, f.snapshot()]).toEqual([[], before]);
      return { items: [], truncated: false, ...(result as object) } as {
        items: { id: string }[];
        truncated: boolean;
        code?: string;
      };
    };
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(stored({ prefix: "acme", parent: "work-2", dependsOn: ["work-2"] }));
    f.put(stored({ id: "work-2", status: "closed" }), {}, "issue:work-2");
    f.put(stored({ id: "work-3" }), {}, "issue:work-3");
    f.put(stored({ id: "work-10", title: "Issue 10" }), {}, "issue:work-10");
    f.lease({ expiresAt: iso(start + 1) }, "issue:work-3");
    f.lease({ expiresAt: iso(start - 1) }, "issue:work-2");
    // Key order, as stored: work-10 sorts before work-2.
    const order = ["forge-1", "forge-10", "forge-2", "forge-3"];
    for (const [input, count, truncated] of [
      [{}, 4, false],
      [{ limit: 1 }, 1, true],
      [{ limit: 3 }, 3, true],
      [{ limit: 4 }, 4, false],
      [{ limit: 1000 }, 4, false],
    ] as const) {
      const got = await both(f, token, input);
      expect([got.items.map((i) => i.id), got.truncated]).toEqual([
        order.slice(0, count),
        truncated,
      ]);
    }
    const all = await both(f, token, {});
    expect(all.items.map((i) => "lease" in i)).toEqual([
      false,
      false,
      false,
      true,
    ]);
    // Filters and ready:true: work-1 is blocked by a missing issue, 2 and 9 are closed, 3 is held,
    // 5 depends on itself, 6 and 7 on each other, 8 on a closed issue that depends back on it, and
    // 10 to 12 hold an expired, a just-expired and a released lease.
    const g = fixture();
    const gt = await g.device();
    g.tables();
    const put = (n: number, over: object = {}, lease?: object) => {
      g.put(stored({ id: `work-${n}`, ...over }), {}, `issue:work-${n}`);
      if (lease) g.lease(lease, `issue:work-${n}`);
    };
    put(1, {
      prefix: "acme",
      kind: "task",
      labels: ["a", "b"],
      dependsOn: ["work-99"],
    });
    put(2, { status: "closed", kind: "task" });
    put(
      3,
      {
        parent: "work-2",
        kind: "bug",
        labels: ["b"],
        createdAt: iso(start - 500),
      },
      { expiresAt: iso(start + 1) },
    );
    put(4, {
      parent: "work-2",
      kind: "task",
      labels: ["a", "b"],
      createdAt: iso(start),
      dependsOn: ["work-2"],
    });
    put(5, { dependsOn: ["work-5"] });
    put(6, { dependsOn: ["work-7"] });
    put(7, { dependsOn: ["work-6"] });
    put(8, { dependsOn: ["work-9"] });
    put(9, { status: "closed", dependsOn: ["work-8"] });
    put(10, {}, { expiresAt: iso(start - 1) });
    put(11, {}, { expiresAt: iso(start) });
    put(12, {}, { releasedAt: iso(start - 5), expiresAt: iso(start + day) });
    // The ids returned, `+` when truncated, or the code of the refusal.
    for (const [input, want] of [
      [{ ready: false }, "1,10,11,12,2,3,4,5,6,7,8,9"],
      [{ parent: "forge-2" }, "3,4"],
      [{ parent: "acme-2" }, "3,4"],
      [{ parent: "work-2" }, "3,4"],
      [{ parent: "FORGE-2" }, "3,4"],
      [{ parent: "forge-002" }, ""],
      [{ parent: "none" }, "1,10,11,12,2,5,6,7,8,9"],
      [{ parent: "zzz-2" }, "INPUT_INVALID"],
      [{ parent: "bad" }, "INPUT_INVALID"],
      [{ kind: "bug" }, "3"],
      [{ kind: "task", limit: 2 }, "1,2+"],
      [{ label: ["b"] }, "1,3,4"],
      [{ labels: ["a", "b"] }, "1,4"],
      [{ label: ["a"], labels: ["b"] }, "1,4"],
      [{ label: [], labels: [] }, "1,10,11,12,2,3,4,5,6,7,8,9"],
      [{ status: "closed" }, "2,9"],
      [{ createdSince: iso(start - 1000) }, "1,10,11,12,2,3,4,5,6,7,8,9"],
      [{ createdSince: iso(start - 500) }, "3,4"],
      [{ createdSince: iso(start) }, "4"],
      [{ createdSince: iso(start + 1) }, ""],
      [{ ready: true }, "10,11,12,4,8"],
      [{ ready: true, limit: 1 }, "10+"],
      [{ ready: true, limit: 4 }, "10,11,12,4+"],
      [{ ready: true, limit: 5 }, "10,11,12,4,8"],
      [{ ready: true, kind: "task" }, "4"],
      [{ ready: true, label: ["b"] }, "4"],
      [{ ready: true, parent: "forge-2" }, "4"],
      [{ ready: true, status: "closed" }, ""],
    ] as const) {
      const got = await both(g, gt, input);
      const ids =
        got.items.map((i) => i.id.slice(6)).join() + (got.truncated ? "+" : "");
      expect([JSON.stringify(input), got.code ?? ids]).toEqual([
        JSON.stringify(input),
        want,
      ]);
    }
    const empty = fixture();
    empty.tables();
    expect(await both(empty, await empty.device(), {})).toEqual({
      items: [],
      truncated: false,
    });
  } finally {
    if (hadFail) globals.fail = previous;
    else delete globals.fail;
  }
}, 30_000);

test("a lease stored inside the issue is never shown: only a live state_leases row is", async () => {
  const f = fixture();
  const token = await f.device();
  f.tables();
  const holder = { actor, session: { id: marker } };
  f.put(stored({ lease: grant({ holder, expiresAt: iso(start + day) }) }));
  const live = { expiresAt: iso(start + 1) };
  for (const [row, want] of [
    [undefined, shown()],
    [live, shown({ lease: grant(live) })],
  ] as const) {
    if (row) f.lease(row);
    const before = f.snapshot();
    const got = await f.send(call, { token });
    expect([got.status, got.json.result]).toEqual([200, want]);
    expect(JSON.stringify(got.json)).not.toContain(marker);
    expect(f.snapshot()).toBe(before);
  }
}, 30_000);

const gone = "Issue forge-1 was not found";
const notValid = "Stored issue is not valid";
const unproven =
  "Competing and collaborative issues are not yet supported in cloud";
const replaced = (f: F, value: unknown, over: object = {}) => {
  f.db.run("DELETE FROM state_records");
  f.put(value, over);
};
const bad = { title: marker };

type Outcome = [number, string | undefined, number, number, string?];
const drop = (table: string) => (f: F) => f.db.run(`DROP TABLE ${table}`);
const elsewhere = (f: F, key: string, value: unknown) =>
  f.put(value, {}, key, "forge/other");

test("a missing table, a mode record, a mismatched row or a foreign namespace is refused as mapped, reading only what it needs", async () => {
  // status, code, exit, how many of the token, records and leases tables are probed, message
  const shows: Outcome = [200, undefined, 0, 3];
  const missing: Outcome = [404, "NOT_FOUND", 3, 2, gone];
  const unknown: Outcome = [
    400,
    "INPUT_INVALID",
    6,
    2,
    "Unknown issue id prefix",
  ];
  const mode: Outcome = [400, "INPUT_INVALID", 6, 2, unproven];
  const corrupt: Outcome = [500, "INTERNAL", 1, 2, notValid];
  const rows: [string, (f: F) => void, Outcome, object?][] = [
    ["no leases table", drop("state_leases"), shows],
    ["no records table", drop("state_records"), missing],
    [
      "no records table, alias",
      drop("state_records"),
      unknown,
      { id: "acme-1" },
    ],
    ["slots only", (f) => f.put({ count: 2 }, {}, "slots:work-1"), mode],
    ["participant only", (f) => f.put({}, {}, "participant:work-1:1"), mode],
    [
      "record key mismatch",
      (f) => replaced(f, stored(bad), { key: "issue:work-2" }),
      corrupt,
    ],
    [
      "record namespace mismatch",
      (f) => replaced(f, stored(bad), { namespace: "forge/other" }),
      corrupt,
    ],
    [
      "record id mismatch",
      (f) => replaced(f, stored({ id: "work-2", ...bad })),
      corrupt,
    ],
    [
      "lease subject mismatch",
      (f) => f.lease({ subject: "issue:work-9" }),
      [500, "INTERNAL", 1, 3, notValid],
    ],
    [
      "issue only in another namespace",
      (f) => {
        f.db.run("DELETE FROM state_records");
        elsewhere(f, "issue:work-1", stored(bad));
      },
      missing,
    ],
    [
      "mode record only in another namespace",
      (f) => elsewhere(f, "slots:work-1", { count: 2 }),
      shows,
    ],
  ];
  for (const [name, setup, outcome, input = call.input] of rows) {
    const [status, code, exit, probes, message] = outcome;
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(stored(bad));
    setup(f);
    const before = f.snapshot();
    const got = await f.send({ ...call, input }, { token });
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      status,
      code,
      exit,
    ]);
    expect(readCalls(got.touched)).toEqual([]);
    expect(got.probes).toEqual(WORK_PROBES.slice(0, probes + 1));
    if (message === undefined) expect(got.json.result).toEqual(shown(bad));
    else {
      expect(got.json.error?.message).toBe(message);
      expect(JSON.stringify(got.json)).not.toContain(marker);
    }
    expect(f.snapshot()).toBe(before);
  }
}, 60_000);

test("two projects with distinct names and one id-indexed binding each see only their own, and a token opens only its own", async () => {
  const registry = new Map<string, () => Project>();
  const [a, b] = [
    fixture(vars, "alpha", registry),
    fixture(vars, "beta", registry),
  ];
  const [ta, tb] = [await a.device(), await b.device()];
  for (const [f, title] of [
    [a, "alpha"],
    [b, "beta"],
  ] as const) {
    f.tables();
    f.put(stored({ title }));
  }
  const before = [a.snapshot(), b.snapshot()];
  const [ga, gb] = [
    await a.send(call, { token: ta }),
    await b.send(call, { token: tb }),
  ];
  expect([ga.json.result, gb.json.result, a.reached, b.reached]).toEqual([
    shown({ title: "alpha" }),
    shown({ title: "beta" }),
    ["alpha"],
    ["beta"],
  ]);
  for (const cross of [
    await b.send(call, { token: ta }),
    await a.send(call, { token: tb }),
  ])
    expect([cross.status, cross.code]).toEqual([401, "AUTH_INVALID"]);
  expect([a.snapshot(), b.snapshot()]).toEqual(before);
}, 30_000);

const listCall = { ...call, op: "issue.list", input: {} };
const listed = (...items: object[]) => ({ items, truncated: false });

test("list refuses corrupt or oversized storage with a fixed 500, ignores other namespaces and tolerates missing tables, reading only what it needs", async () => {
  const raw = (f: F, key: string, body: string) =>
    f.db.run(
      "INSERT INTO state_records(namespace,key,revision,body) VALUES (?,?,3,?)",
      ["forge/work", key, body],
    );
  const corrupt: Outcome = [500, "INTERNAL", 1, 2, notValid];
  const shows: Outcome = [200, undefined, 0, 3];
  const rows: [string, (f: F) => void, Outcome, object?][] = [
    ["malformed row", (f) => raw(f, "issue:work-2", "{bad"), corrupt],
    [
      "oversized row",
      (f) => raw(f, "issue:work-2", "x".repeat(2 * 1024 * 1024 + 1)),
      corrupt,
    ],
    [
      "record key mismatch",
      (f) =>
        f.put(
          stored({ id: "work-2" }),
          { key: "issue:work-3" },
          "issue:work-2",
        ),
      corrupt,
    ],
    [
      "record id mismatch",
      (f) => f.put(stored({ id: "work-3" }), {}, "issue:work-2"),
      corrupt,
    ],
    [
      "wrong-typed revision",
      (f) => f.put(stored({ id: "work-2" }), { revision: "x" }, "issue:work-2"),
      corrupt,
    ],
    [
      "lease subject mismatch",
      (f) => f.lease({ subject: "issue:work-9" }),
      [500, "INTERNAL", 1, 3, notValid],
    ],
    [
      "other namespace ignored",
      (f) => elsewhere(f, "issue:work-2", stored({ id: "work-2" })),
      shows,
      listed(shown(bad)),
    ],
    [
      "forged embedded lease",
      (f) =>
        replaced(
          f,
          stored({ ...bad, lease: grant({ expiresAt: iso(start + day) }) }),
        ),
      shows,
      listed(shown(bad)),
    ],
    ["no leases table", drop("state_leases"), shows, listed(shown(bad))],
    [
      "no records table",
      drop("state_records"),
      [200, undefined, 0, 2],
      listed(),
    ],
  ];
  for (const [name, setup, outcome, result] of rows) {
    const [status, code, exit, probes, message] = outcome;
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(stored(bad));
    setup(f);
    const before = f.snapshot();
    const got = await f.send(listCall, { token });
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      status,
      code,
      exit,
    ]);
    expect(readCalls(got.touched)).toEqual([]);
    expect(got.probes).toEqual(WORK_PROBES.slice(0, probes + 1));
    if (message === undefined) expect(got.json.result).toEqual(result);
    else {
      expect(got.json.error?.message).toBe(message);
      expect(JSON.stringify(got.json)).not.toContain(marker);
    }
    expect(f.snapshot()).toBe(before);
  }
}, 60_000);

test("list checks every stored issue, even past limit, before it reads any lease", async () => {
  const rows: [string, (f: F) => void][] = [
    [
      "empty record",
      (f) =>
        f.db.run(
          "INSERT INTO state_records(namespace,key,revision,body) VALUES (?,?,3,?)",
          ["forge/work", "issue:work-2", "{}"],
        ),
    ],
    [
      "record id mismatch",
      (f) => f.put(stored({ id: "work-3" }), {}, "issue:work-2"),
    ],
    [
      "wrong-typed revision",
      (f) => f.put(stored({ id: "work-2" }), { revision: "x" }, "issue:work-2"),
    ],
  ];
  for (const [name, corrupt] of rows) {
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(stored());
    corrupt(f);
    const got = await f.send({ ...listCall, input: { limit: 1 } }, { token });
    expect([name, got.status, got.code, got.json.error?.message]).toEqual([
      name,
      500,
      "INTERNAL",
      notValid,
    ]);
    expect(got.probes).toEqual(WORK_PROBES.slice(0, 3));
  }
}, 30_000);

test("a corrupt row is refused whatever the filter would exclude, and ready:true reads a lease only for a candidate", async () => {
  const inputs = [
    { kind: "bug" },
    { status: "closed" },
    { label: ["x"] },
    { parent: "forge-9" },
    { ready: true },
  ];
  for (const input of inputs) {
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(stored());
    f.db.run(
      "INSERT INTO state_records(namespace,key,revision,body) VALUES (?,?,3,?)",
      ["forge/work", "issue:work-2", "{}"],
    );
    const got = await f.send({ ...listCall, input }, { token });
    const name = JSON.stringify(input);
    expect([
      name,
      got.status,
      got.code,
      got.json.error?.message,
      got.probes,
    ]).toEqual([name, 500, "INTERNAL", notValid, WORK_PROBES.slice(0, 3)]);
  }
  const lease =
    "INSERT INTO state_leases(namespace,subject,generation,body) VALUES (?,?,2,?)";
  for (const [name, setup, input, want] of [
    [
      "malformed lease on a candidate",
      (f: F) => f.db.run(lease, ["forge/work", "issue:work-1", "{bad"]),
      { ready: true },
      "500",
    ],
    [
      "live lease with no holder on a candidate",
      (f: F) => f.lease({ holder: undefined }),
      { ready: true },
      "500",
    ],
    [
      "live lease with no generation on a candidate",
      (f: F) => f.lease({ generation: undefined }),
      { ready: true },
      "500",
    ],
    [
      "lease with an invalid expiry on a candidate",
      (f: F) => f.lease({ expiresAt: "not-a-date" }),
      { ready: true },
      "500",
    ],
    [
      "wrong subject on a candidate",
      (f: F) => f.lease({ subject: "issue:work-9" }),
      { ready: true },
      "500",
    ],
    [
      "malformed lease on a closed issue",
      (f: F) => f.db.run(lease, ["forge/work", "issue:work-2", "{bad"]),
      { ready: true },
      "200 forge-1,forge-3",
    ],
    [
      "malformed lease on a filtered-out issue",
      (f: F) => f.db.run(lease, ["forge/work", "issue:work-1", "{bad"]),
      { ready: true, kind: "bug" },
      "200 forge-3",
    ],
  ] as const) {
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(stored());
    f.put(stored({ id: "work-2", status: "closed" }), {}, "issue:work-2");
    f.put(stored({ id: "work-3", kind: "bug" }), {}, "issue:work-3");
    setup(f);
    const got = await f.send({ ...listCall, input }, { token });
    const items =
      (got.json.result as { items: { id: string }[] } | undefined)?.items ?? [];
    expect([
      name,
      `${got.status} ${items.map((i) => i.id).join()}`.trim(),
    ]).toEqual([name, want]);
    if (got.status === 500) expect(got.json.error?.message).toBe(notValid);
  }
}, 60_000);

test("list refuses bad input before any work table is probed", async () => {
  const f = fixture();
  const token = await f.device();
  f.tables();
  f.put(stored());
  const before = f.snapshot();
  const invalid = [
    { extra: 1 },
    { limit: 0 },
    { limit: 1001 },
    { limit: 1.5 },
    { createdSince: "yesterday" },
    { ready: "yes" },
    { parent: "" },
    [],
  ];
  for (const [inputs, message] of [
    [invalid, "Invalid issue list input"],
  ] as const)
    for (const input of inputs) {
      const got = await f.send({ ...listCall, input }, { token });
      const name = JSON.stringify(input);
      expect([name, got.status, got.code, got.exit]).toEqual([
        name,
        400,
        "INPUT_INVALID",
        6,
      ]);
      expect(got.json.error?.message).toBe(message);
      expect(got.probes).toEqual(TOKEN_PROBE);
    }
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("a bad server prefix is refused before the operation input is checked, with no work table probed", async () => {
  for (const prefix of [undefined, "Forge"]) {
    const f = fixture({ ...vars, FORGE_CLOUD_ID_PREFIX: prefix });
    const token = await f.device();
    f.tables();
    for (const input of [{ limit: 0 }, { kind: "task" }, {}]) {
      const got = await f.send({ ...listCall, input }, { token });
      expect([got.status, got.code, got.exit, got.probes]).toEqual([
        503,
        "UNAVAILABLE",
        1,
        TOKEN_PROBE,
      ]);
    }
  }
}, 30_000);

test("list refuses a wrong project, owner headers and bad credentials before any work read", async () => {
  const f = fixture();
  const token = await f.device();
  f.tables();
  f.put(stored());
  const before = f.snapshot();
  for (const [name, options, status, code] of [
    ["other project", { token, name: "other" }, 403, "AUTH_FORBIDDEN"],
    [
      "owner header",
      { token, headers: { "X-Forge-Owner": "x" } },
      403,
      "AUTH_FORBIDDEN",
    ],
    ["no bearer", {}, 401, "AUTH_REQUIRED"],
    ["admin token", { token: vars.ADMIN_TOKEN }, 403, "AUTH_FORBIDDEN"],
    ["unknown token", { token: fakeToken }, 401, "AUTH_INVALID"],
  ] as [string, Options, number, string][]) {
    const got = await f.send(listCall, options);
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      status,
      code,
      1,
    ]);
    expect(got.touched.filter((sql) => sql.includes("state_"))).toEqual([]);
  }
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("a list response is capped at 1 MiB of UTF-8 bytes, measured on the whole envelope", async () => {
  const cap = 1_048_576;
  const part = 'é"\n✓\\';
  const ids = Array.from({ length: 17 }, (_, i) => i + 1).sort((x, y) =>
    `issue:work-${x}` < `issue:work-${y}` ? -1 : 1,
  );
  const bodyOf = (n: number, pad: number) =>
    n === 17 ? part + "x".repeat(pad) : "x".repeat(64_000);
  const sized = (pad: number) =>
    envelope(
      listed(
        ...ids.map((n) => shown({ id: `forge-${n}`, body: bodyOf(n, pad) })),
      ),
      "issue.list",
    );
  const room = cap - bytesOf(sized(0));
  expect(room).toBeGreaterThan(1);
  expect(room).toBeLessThan(60_000);
  const f = fixture();
  const token = await f.device();
  f.tables();
  for (const [delta, fits] of [
    [-1, true],
    [0, true],
    [1, false],
  ] as const) {
    f.db.run("DELETE FROM state_records");
    for (const n of ids)
      f.put(
        stored({ id: `work-${n}`, body: bodyOf(n, room + delta) }),
        {},
        `issue:work-${n}`,
      );
    const got = await f.send(listCall, { token });
    expect(got.probes).toEqual(WORK_PROBES);
    if (fits) {
      expect([got.status, got.bytes]).toEqual([200, cap + delta]);
      expect(got.json.result).toEqual(
        listed(
          ...ids.map((n) =>
            shown({ id: `forge-${n}`, body: bodyOf(n, room + delta) }),
          ),
        ),
      );
      expect(got.text).toBe(JSON.stringify(got.json));
    } else {
      expect([got.status, got.code, got.exit]).toEqual([503, "UNAVAILABLE", 1]);
      expect(got.json.error?.message).toBe("response too large");
    }
  }
}, 120_000);
test("a project over 10,000 issues lists its first page, the same whatever the filter", async () => {
  const f = fixture();
  const token = await f.device();
  f.tables();
  f.db.run(
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO state_records(namespace,key,revision,body) SELECT 'forge/work','issue:work-'||i,3,json_object('namespace','forge/work','key','issue:work-'||i,'revision',3,'value',json_object('id','work-'||i,'title','t','status','open','labels',json('[]'),'dependsOn',json('[]'),'createdAt',?),'updatedAt',?,'updatedBy',json_object('kind','agent','id','tester')) FROM n",
    [10_001, iso(start - 1000), iso(start - 500)],
  );
  for (const input of [{ limit: 1 }, { limit: 1, ready: true }]) {
    const got = await f.send({ ...listCall, input }, { token });
    expect([got.status, got.json.result]).toEqual([
      200,
      {
        items: [shown({ title: "t", labels: [] })],
        truncated: true,
        next: expect.stringMatching(/^work-1:[a-f0-9]{64}$/) as unknown,
      },
    ]);
  }
  const none = await f.send(
    { ...listCall, input: { limit: 1, kind: "none" } },
    { token },
  );
  expect([none.status, none.json.result]).toEqual([200, listed()]);
}, 120_000);

const READ_ONLY = "This view is read-only";
const missingId = "0000000000000000";
const DEVICE_ONLY = `SELECT device FROM ${TOKENS} WHERE id=?`;
const thrown = (body: () => unknown) => {
  try {
    body();
  } catch (error) {
    return (error as Error).message;
  }
  return "did not throw";
};
async function viewOf(statements: readonly string[]) {
  const f = fixture();
  const id = (await f.device()).slice(4, 20);
  const view = readOnlyStore(f.storage, TOKENS, statements)!;
  f.calls.length = 0;
  return { f, id, view };
}

test("a read-only view runs an allowed statement through get and all", async () => {
  const { f, id, view } = await viewOf([TOKEN_LOOKUP, DEVICE_ONLY]);
  const before = f.snapshot();
  const row = f.db.query(TOKEN_LOOKUP).get(id);
  expect(row).toMatchObject({ id, device: "laptop", revoked_at: null });
  expect(view.get(TOKEN_LOOKUP, [id])).toEqual(row as never);
  expect(view.all(TOKEN_LOOKUP, [id])).toEqual([row] as never);
  expect(view.get(TOKEN_LOOKUP, [missingId])).toBeUndefined();
  expect(view.all(TOKEN_LOOKUP, [missingId])).toEqual([]);
  expect(view.get(DEVICE_ONLY, [id])).toEqual({ device: "laptop" });
  expect(f.calls).toHaveLength(5);
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("bound values stay values, whatever text they hold", async () => {
  const { f, id, view } = await viewOf([TOKEN_LOOKUP]);
  const before = f.snapshot();
  for (const hostile of [
    `${id}' OR '1'='1`,
    `'; DROP TABLE ${TOKENS}; --`,
    `" OR 1=1 --`,
    "%",
  ]) {
    f.calls.length = 0;
    expect(view.get(TOKEN_LOOKUP, [hostile])).toBeUndefined();
    expect(view.all(TOKEN_LOOKUP, [hostile])).toEqual([]);
    expect(f.calls).toEqual([TOKEN_LOOKUP, TOKEN_LOOKUP]);
  }
  expect(f.snapshot()).toBe(before);
}, 30_000);

const refusals: [string, (id: string) => [string, unknown[]]][] = [
  [
    "a DELETE of a seeded row",
    (id) => [`DELETE FROM ${TOKENS} WHERE id=? RETURNING *`, [id]],
  ],
  [
    "a valid INSERT with a fresh id",
    () => [
      `INSERT INTO ${TOKENS} (id, hash, device, expires_at) VALUES (?, ?, ?, ?) RETURNING *`,
      ["ffffffffffffffff", "h", "other", 1],
    ],
  ],
  ["a trailing space", (id) => [`${TOKEN_LOOKUP} `, [id]]],
  ["a doubled space", (id) => [TOKEN_LOOKUP.replace(" ", "  "), [id]]],
  ["a leading newline", (id) => [`\n${TOKEN_LOOKUP}`, [id]]],
  ["lower case", (id) => [TOKEN_LOOKUP.toLowerCase(), [id]]],
  [
    "a lower-case keyword",
    (id) => [TOKEN_LOOKUP.replace("SELECT", "select"), [id]],
  ],
  ["an unlisted read", () => ["SELECT * FROM sqlite_schema", []]],
  ["the table probe", () => [TABLE_PROBE, [TOKENS]]],
];
for (const [name, build] of refusals)
  test(`a read-only view refuses ${name} before storage sees it`, async () => {
    const { f, id, view } = await viewOf([TOKEN_LOOKUP]);
    const [statement, params] = build(id);
    for (const method of ["get", "all"] as const) {
      const before = f.snapshot();
      f.calls.length = 0;
      expect(thrown(() => view[method](statement, params as never))).toBe(
        READ_ONLY,
      );
      expect(f.calls).toEqual([]);
      expect(f.snapshot()).toBe(before);
    }
  }, 30_000);

test("an empty allowlist refuses every statement", async () => {
  const { f, id, view } = await viewOf([]);
  const before = f.snapshot();
  for (const method of ["get", "all"] as const)
    expect(thrown(() => view[method](TOKEN_LOOKUP, [id]))).toBe(READ_ONLY);
  expect(f.calls).toEqual([]);
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("changing the allowlist array after construction grants nothing", async () => {
  const list = [TOKEN_LOOKUP];
  const { f, id, view } = await viewOf(list);
  const drop = `DELETE FROM ${TOKENS} WHERE id=? RETURNING *`;
  const before = f.snapshot();
  list.push(drop);
  for (const method of ["get", "all"] as const)
    expect(thrown(() => view[method](drop, [id]))).toBe(READ_ONLY);
  list.length = 0;
  expect(view.get(TOKEN_LOOKUP, [id])).toMatchObject({ id });
  expect(f.calls).toEqual([TOKEN_LOOKUP]);
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("exec, run and transaction stay refused even with an allowed statement", async () => {
  const { f, id, view } = await viewOf([TOKEN_LOOKUP]);
  const body = mock(() => view.all(TOKEN_LOOKUP, [id]));
  const before = f.snapshot();
  for (const attempt of [
    () => view.exec(TOKEN_LOOKUP),
    () => view.run(TOKEN_LOOKUP, [id]),
    () => view.transaction(body),
  ])
    expect(thrown(attempt)).toBe(READ_ONLY);
  expect(body).not.toHaveBeenCalled();
  expect(f.calls).toEqual([]);
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("a view of a missing table runs only the probe and creates nothing", async () => {
  const f = fixture();
  await f.device();
  const seen: unknown[][] = [];
  const spied: DurableStorage = {
    ...f.storage,
    sql: {
      exec: (statement, ...bindings) => {
        seen.push([statement, ...bindings]);
        return f.storage.sql.exec(statement, ...bindings);
      },
    },
  };
  const schema = () => f.db.query("SELECT * FROM sqlite_schema").all();
  const before = schema();
  expect(readOnlyStore(spied, "domain_cloud_missing", [TOKEN_LOOKUP])).toBe(
    undefined,
  );
  expect(seen).toEqual([[TABLE_PROBE, "domain_cloud_missing"]]);
  expect(schema()).toEqual(before);
}, 30_000);

// issue.ready: the route and the local handler read the same rows, clock and config.
type Listed = { items: { id: string }[]; truncated: boolean };
const idsOf = ({ items, truncated }: Listed) =>
  items.map((i) => i.id.slice(6)).join() + (truncated ? "+" : "");
async function withLocal(
  body: (
    local: (f: F, input: unknown, config: object, op?: string) => unknown,
  ) => Promise<void>,
) {
  const hadFail = "fail" in globals,
    previous = globals.fail;
  globals.fail = (code: string, message: string) => {
    throw new Error(`${code}: ${message}`);
  };
  try {
    const handlers = require(
      resolve(import.meta.dirname, "../../src/blocks/work/entry.cts"),
    ) as Record<string, Handler>;
    await body((f, input, config, op = "issue.ready") => {
      const refused: string[] = [];
      const state = createStateClient({
        owner: new StateOwner(readView(f.db, refused), { now: f.now }),
        namespace: "forge/work",
        context: { variant: "project", actor, project: { id: "p" } },
        write: false,
        requestId: "oracle",
      });
      try {
        return expectedHostedPage(op, handlers[op]!, input, config, state);
      } catch (error) {
        return { code: String(error).split(":")[1]!.trim() };
      } finally {
        expect(refused).toEqual([]);
      }
    });
  } finally {
    if (hadFail) globals.fail = previous;
    else delete globals.fail;
  }
}
// Ready: 4, 8, 10, 11 and 12. Blocked: 1 (missing dependency), 5 (itself), 6 and 7 (each other).
// Closed: 2 and 9. Held by a live lease: 3. Leases on 10, 11 and 12 are expired, expiring now and released.
async function readyRows() {
  const f = fixture();
  const token = await f.device();
  f.tables();
  const put = (n: number, over: object = {}, lease?: object) => {
    f.put(stored({ id: `work-${n}`, ...over }), {}, `issue:work-${n}`);
    if (lease) f.lease(lease, `issue:work-${n}`);
  };
  put(1, { kind: "task", dependsOn: ["work-99"] });
  put(2, { status: "closed", kind: "task" });
  put(
    3,
    {
      parent: "work-2",
      kind: "bug",
      labels: ["b"],
      createdAt: iso(start - 500),
    },
    { expiresAt: iso(start + 1) },
  );
  put(4, {
    parent: "work-2",
    kind: "task",
    labels: ["a", "b"],
    createdAt: iso(start),
    dependsOn: ["work-2"],
  });
  put(5, { dependsOn: ["work-5"] });
  put(6, { dependsOn: ["work-7"] });
  put(7, { dependsOn: ["work-6"] });
  put(8, { kind: "bug", labels: ["b"], dependsOn: ["work-9"] });
  put(9, { status: "closed", dependsOn: ["work-8"] });
  put(10, { labels: ["c"] }, { expiresAt: iso(start - 1) });
  put(11, { labels: [] }, { expiresAt: iso(start) });
  const released = { releasedAt: iso(start - 5), expiresAt: iso(start + day) };
  put(12, { labels: ["a"] }, released);
  return { f, token };
}
const readyCall = { ...call, op: "issue.ready" };

test("the cloud issue.ready agrees with the local handler on defaults, status, filters, leases, limits and the empty labelOrder", async () => {
  await withLocal(async (local) => {
    const { f, token } = await readyRows();
    const config = { idPrefix: "forge", labelOrder: [] };
    // The ids returned, `+` when truncated. Stored order has work-10 before work-2.
    for (const [input, want] of [
      [{}, "10,11,12,4,8"],
      [{ ready: false }, "10,11,12,4,8"],
      [{ ready: true }, "10,11,12,4,8"],
      [{ status: "open" }, "10,11,12,4,8"],
      [{ status: "closed" }, ""],
      [{ status: "closed", ready: false }, ""],
      [{ status: "closed", ready: true }, ""],
      [{ parent: "forge-2" }, "4"],
      [{ parent: "work-2", ready: false }, "4"],
      [{ parent: "none" }, "10,11,12,8"],
      [{ kind: "task" }, "4"],
      [{ kind: "bug", ready: false }, "8"],
      [{ label: ["b"] }, "4,8"],
      [{ labels: ["a", "b"] }, "4"],
      [{ label: ["a"] }, "12,4"],
      [{ label: ["a"], labels: ["c"] }, ""],
      [{ createdSince: iso(start - 1000) }, "10,11,12,4,8"],
      [{ createdSince: iso(start - 500) }, "4"],
      [{ createdSince: iso(start) }, "4"],
      [{ createdSince: iso(start + 1) }, ""],
      [{ kind: "bug", label: ["b"], ready: true }, "8"],
      [{ limit: 1 }, "10+"],
      [{ limit: 4 }, "10,11,12,4+"],
      [{ limit: 5 }, "10,11,12,4,8"],
      [{ limit: 1000, ready: false }, "10,11,12,4,8"],
      [{ limit: 1, label: ["a"] }, "12+"],
      [{ limit: 2, label: ["a"] }, "12,4"],
    ] as const) {
      const name = JSON.stringify(input);
      const before = f.snapshot();
      const got = await f.send({ ...readyCall, input }, { token });
      expect([name, got.status, got.json.op, got.exit]).toEqual([
        name,
        200,
        "issue.ready",
        0,
      ]);
      expect([name, got.json.result]).toEqual([name, local(f, input, config)]);
      expect([name, idsOf(got.json.result as Listed)]).toEqual([name, want]);
      expect(readCalls(got.touched)).toEqual([]);
      expect(f.snapshot()).toBe(before);
    }
  });
}, 60_000);

test("listIssues ranks ready issues by labelOrder, keeps stored order within a rank, limits after sorting and leaves issue.list unsorted", async () => {
  await withLocal(async (local) => {
    const { f } = await readyRows();
    const views: IssueViews = {
      records: readOnlyStore(f.storage, "state_records", RECORD_READS),
      leases: readOnlyStore(f.storage, "state_leases", LEASE_READS),
    };
    for (const [labelOrder, input, want] of [
      [["b", "a"], {}, "4,8,12,10,11"],
      [["b", "a"], { limit: 1 }, "4+"],
      [["b", "a"], { limit: 3 }, "4,8,12+"],
      [["b", "a"], { limit: 5 }, "4,8,12,10,11"],
      [["a"], {}, "12,4,10,11,8"],
      [["c", "b"], { ready: false, limit: 2 }, "10,4+"],
      [["b"], { kind: "bug" }, "8"],
      [["b"], { status: "closed" }, ""],
      [["nope"], {}, "10,11,12,4,8"],
      [[], {}, "10,11,12,4,8"],
    ] as const) {
      const name = JSON.stringify([labelOrder, input]);
      const got = listIssues(views, input, f.now(), "forge", { labelOrder });
      expect([name, idsOf(got)]).toEqual([name, want]);
      const mine = { idPrefix: "forge", labelOrder };
      expect(got).toEqual(local(f, input, mine) as typeof got);
    }
    const config = { idPrefix: "forge", labelOrder: ["a"] };
    const plain = listIssues(views, { ready: true }, f.now(), "forge");
    expect(idsOf(plain)).toBe("10,11,12,4,8");
    expect(plain).toEqual(
      local(f, { ready: true }, config, "issue.list") as typeof plain,
    );
  });
}, 30_000);

test("ready refuses bad input before any work table is probed", async () => {
  const { f, token } = await readyRows();
  const before = f.snapshot();
  for (const input of [
    { extra: 1 },
    { createdSince: "yesterday" },
    { limit: 1.5 },
    { limit: 0 },
    { limit: 1001 },
    { after: "1:cursor" },
  ]) {
    const got = await f.send({ ...readyCall, input }, { token });
    const name = JSON.stringify(input);
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      400,
      "INPUT_INVALID",
      6,
    ]);
    expect(got.json.error?.message).toBe("Invalid issue list input");
    expect(got.probes).toEqual(TOKEN_PROBE);
  }
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("ready refuses a corrupt row or a corrupt candidate lease with the fixed 500, reading a lease only for a candidate", async () => {
  const lease =
    "INSERT INTO state_leases(namespace,subject,generation,body) VALUES (?,?,2,?)";
  const row =
    "INSERT INTO state_records(namespace,key,revision,body) VALUES (?,?,3,?)";
  const holder = { actor, session: { id: marker } };
  // The status, the ids returned, and how many work tables were probed.
  for (const [name, setup, input, want, probes] of [
    [
      "empty row past the limit",
      (f: F) => f.db.run(row, ["forge/work", "issue:work-9", "{}"]),
      { limit: 1 },
      "500 ",
      2,
    ],
    [
      "malformed lease on a candidate",
      (f: F) => f.db.run(lease, ["forge/work", "issue:work-1", `{${marker}`]),
      {},
      "500 ",
      3,
    ],
    [
      "wrong subject on a candidate",
      (f: F) => f.lease({ subject: "issue:work-9", holder }),
      { ready: false },
      "500 ",
      3,
    ],
    [
      "malformed lease on a closed issue",
      (f: F) => f.db.run(lease, ["forge/work", "issue:work-2", `{${marker}`]),
      {},
      "200 forge-1,forge-3",
      3,
    ],
    [
      "malformed lease on a filtered-out issue",
      (f: F) => f.db.run(lease, ["forge/work", "issue:work-1", `{${marker}`]),
      { kind: "bug" },
      "200 forge-3",
      3,
    ],
  ] as const) {
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(stored());
    f.put(stored({ id: "work-2", status: "closed" }), {}, "issue:work-2");
    f.put(stored({ id: "work-3", kind: "bug" }), {}, "issue:work-3");
    setup(f);
    const before = f.snapshot();
    const got = await f.send({ ...readyCall, input }, { token });
    const items = (got.json.result as Listed | undefined)?.items ?? [];
    expect([name, `${got.status} ${items.map((i) => i.id).join()}`]).toEqual([
      name,
      want,
    ]);
    expect(got.probes).toEqual(WORK_PROBES.slice(0, probes + 1));
    if (got.status === 500) {
      expect([got.code, got.exit, got.json.error?.message]).toEqual([
        "INTERNAL",
        1,
        notValid,
      ]);
      expect(JSON.stringify(got.json)).not.toContain(marker);
    }
    expect(f.snapshot()).toBe(before);
  }
}, 60_000);

test("ready refuses stored issues over the schema-sized metadata cap as UNAVAILABLE before it loads any body, whatever the filter", async () => {
  for (const [name, fill] of [
    [
      "over 8 MiB",
      (f: F) => {
        for (let n = 1; n <= 5; n++)
          f.put(
            stored({ id: `work-${n}`, kind: "k".repeat(1_700_000) }),
            {},
            `issue:work-${n}`,
          );
      },
    ],
  ] as const) {
    const f = fixture();
    const token = await f.device();
    f.tables();
    fill(f);
    const before = f.snapshot();
    for (const input of [{}, { limit: 1, kind: "none", ready: true }]) {
      const got = await f.send({ ...readyCall, input }, { token });
      expect([
        name,
        got.status,
        got.code,
        got.exit,
        got.json.error?.message,
      ]).toEqual([
        name,
        503,
        "UNAVAILABLE",
        1,
        "Issue forge-1 is over its read budget",
      ]);
      expect(got.probes).toEqual(WORK_PROBES.slice(0, 3));
      // The bodies are never loaded: the row-with-body query does not run.
      expect(got.touched).not.toContain(ROWS);
    }
    expect(f.snapshot()).toBe(before);
  }
}, 120_000);

// issue.blocked and issue.stale: the route and the local handler read the same rows, clock and config.
// Rows 1 to 12 are readyRows. Added: 13 is closed, depends on the open work-1 and holds an expired
// lease. 14 is open, depends on a closed and an open issue and holds an expired lease. 15 is open,
// depends on a missing issue and holds a live lease.
// Blocked: 1, 14, 15, 5, 6 and 7. Stale (expired and not released): 10, 11 and 14.
async function modeRows() {
  const { f } = await readyRows();
  // The clock moves a day and more, so the caller's token must outlive that.
  const token = await f.device(4 * day, "late");
  const put = (n: number, over: object, lease: object) => {
    f.put(stored({ id: `work-${n}`, ...over }), {}, `issue:work-${n}`);
    f.lease(lease, `issue:work-${n}`);
  };
  put(
    13,
    { status: "closed", kind: "task", dependsOn: ["work-1"] },
    { expiresAt: iso(start - 10) },
  );
  put(
    14,
    {
      parent: "work-2",
      kind: "task",
      labels: ["a", "c"],
      createdAt: iso(start + 10),
      dependsOn: ["work-2", "work-4"],
    },
    { expiresAt: iso(start - 100) },
  );
  put(
    15,
    {
      kind: "bug",
      labels: ["b"],
      createdAt: iso(start - 500),
      dependsOn: ["work-99"],
    },
    { expiresAt: iso(start + day) },
  );
  return { f, token };
}
// Each row is an input and the ids it returns, `+` when truncated. `ready` is ignored in both modes,
// and a labelOrder in the local config never sorts them.
const MODES = {
  "issue.blocked": {
    rows: [
      [{}, "1,14,15,5,6,7"],
      [{ ready: false }, "1,14,15,5,6,7"],
      [{ ready: true }, "1,14,15,5,6,7"],
      [{ status: "open" }, "1,14,15,5,6,7"],
      [{ status: "closed" }, ""],
      [{ status: "closed", ready: true }, ""],
      [{ parent: "forge-2" }, "14"],
      [{ parent: "none" }, "1,15,5,6,7"],
      [{ kind: "task" }, "1,14"],
      [{ kind: "bug", ready: true }, "15"],
      [{ label: ["a"] }, "1,14,5,6,7"],
      [{ labels: ["a", "c"] }, "14"],
      [{ label: ["c"], labels: ["a"] }, "14"],
      [{ labels: ["b"], kind: "task" }, ""],
      [{ createdSince: iso(start - 1000) }, "1,14,15,5,6,7"],
      [{ createdSince: iso(start - 500) }, "14,15"],
      [{ createdSince: iso(start + 10) }, "14"],
      [{ createdSince: iso(start + 11) }, ""],
      [{ limit: 1 }, "1+"],
      [{ limit: 3 }, "1,14,15+"],
      [{ limit: 6 }, "1,14,15,5,6,7"],
      [{ limit: 2, label: ["a"] }, "1,14+"],
      [{ limit: 5, label: ["a"] }, "1,14,5,6,7"],
    ],
    // Advance the clock, then ask: 15's lease expires, which changes nothing for blocked.
    later: [
      [2, {}, "1,14,15,5,6,7"],
      [day, {}, "1,14,15,5,6,7"],
      [0, { limit: 2 }, "1,14+"],
    ],
  },
  "issue.stale": {
    rows: [
      [{}, "10,11,14"],
      [{ ready: false }, "10,11,14"],
      [{ ready: true }, "10,11,14"],
      [{ status: "open" }, "10,11,14"],
      [{ status: "closed" }, ""],
      [{ status: "closed", ready: true }, ""],
      [{ parent: "forge-2" }, "14"],
      [{ parent: "none" }, "10,11"],
      [{ kind: "task" }, "14"],
      [{ kind: "bug" }, ""],
      [{ label: ["c"] }, "10,14"],
      [{ labels: ["a", "c"] }, "14"],
      [{ label: ["a"] }, "14"],
      [{ createdSince: iso(start - 1000) }, "10,11,14"],
      [{ createdSince: iso(start) }, "14"],
      [{ createdSince: iso(start + 11) }, ""],
      [{ limit: 1 }, "10+"],
      [{ limit: 2 }, "10,11+"],
      [{ limit: 3 }, "10,11,14"],
      [{ limit: 1, label: ["c"] }, "10+"],
      [{ limit: 2, label: ["c"] }, "10,14"],
    ],
    // Work-3 expires at start + 1 and work-15 at start + one day; work-12 was released and never turns stale.
    later: [
      [2, {}, "10,11,14,3"],
      [day, {}, "10,11,14,15,3"],
      [0, { limit: 1, label: ["b"] }, "15+"],
      [0, { label: ["b"] }, "15,3"],
    ],
  },
} as const;

for (const [op, { rows, later }] of Object.entries(MODES))
  test(`the cloud ${op} agrees with the local handler on filters, leases, a fixed clock, order and limits, and writes nothing`, async () => {
    await withLocal(async (local) => {
      const { f, token } = await modeRows();
      const config = { idPrefix: "forge", labelOrder: ["c", "b"] };
      const ask = async (input: object, want: string) => {
        const name = JSON.stringify([op, input, f.now() - start]);
        const before = f.snapshot();
        const got = await f.send({ ...call, op, input }, { token });
        expect([name, got.status, got.json.op, got.exit]).toEqual([
          name,
          200,
          op,
          0,
        ]);
        expect([name, got.json.result]).toEqual([
          name,
          local(f, input, config, op),
        ]);
        expect([name, idsOf(got.json.result as Listed)]).toEqual([name, want]);
        expect(readCalls(got.touched)).toEqual([]);
        expect(f.snapshot()).toBe(before);
      };
      for (const [input, want] of rows) await ask(input, want);
      for (const [ms, input, want] of later) {
        f.advance(ms);
        await ask(input, want);
      }
    });
  }, 60_000);

test("blocked and stale refuse bad input before any work table is probed", async () => {
  const { f, token } = await modeRows();
  const before = f.snapshot();
  for (const op of Object.keys(MODES))
    for (const input of [
      { extra: 1 },
      { createdSince: "yesterday" },
      { limit: 1.5 },
      { limit: 0 },
      { limit: 1001 },
    ]) {
      const got = await f.send({ ...call, op, input }, { token });
      const name = JSON.stringify([op, input]);
      expect([name, got.status, got.code, got.exit]).toEqual([
        name,
        400,
        "INPUT_INVALID",
        6,
      ]);
      expect(got.json.error?.message).toBe("Invalid issue list input");
      expect(got.probes).toEqual(TOKEN_PROBE);
    }
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("blocked and stale refuse a corrupt row, and a corrupt lease only where one is read, with the fixed 500", async () => {
  const lease =
    "INSERT INTO state_leases(namespace,subject,generation,body) VALUES (?,?,2,?)";
  const row =
    "INSERT INTO state_records(namespace,key,revision,body) VALUES (?,?,3,?)";
  const holder = { actor, session: { id: marker } };
  const broken = (subject: string) => (f: F) =>
    f.db.run(lease, ["forge/work", subject, `{${marker}`]);
  // Work-1 is open and unblocked, work-2 is closed, work-3 is open and blocked by a missing issue.
  // The op, the status and the ids returned, and how many work tables were probed.
  for (const [op, name, setup, input, want, probes] of [
    [
      "issue.blocked",
      "empty row past the limit",
      (f: F) => f.db.run(row, ["forge/work", "issue:work-9", "{}"]),
      { limit: 1 },
      "500 ",
      2,
    ],
    [
      "issue.stale",
      "empty row past the limit",
      (f: F) => f.db.run(row, ["forge/work", "issue:work-9", "{}"]),
      { limit: 1 },
      "500 ",
      2,
    ],
    [
      "issue.stale",
      "malformed lease on a candidate",
      broken("issue:work-1"),
      {},
      "500 ",
      3,
    ],
    [
      "issue.stale",
      "wrong subject on a candidate",
      (f: F) => f.lease({ subject: "issue:work-9", holder }),
      {},
      "500 ",
      3,
    ],
    [
      "issue.stale",
      "malformed lease on a closed issue",
      broken("issue:work-2"),
      {},
      "200 ",
      3,
    ],
    [
      "issue.stale",
      "malformed lease on a filtered-out issue",
      broken("issue:work-1"),
      { kind: "bug" },
      "200 ",
      3,
    ],
    [
      "issue.blocked",
      "malformed lease on a returned issue",
      broken("issue:work-3"),
      {},
      "500 ",
      3,
    ],
    [
      "issue.blocked",
      "malformed lease on an issue that is not blocked",
      broken("issue:work-1"),
      {},
      "200 forge-3",
      3,
    ],
    [
      "issue.blocked",
      "malformed lease on a closed issue",
      broken("issue:work-2"),
      {},
      "200 forge-3",
      3,
    ],
  ] as const) {
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(stored());
    f.put(stored({ id: "work-2", status: "closed" }), {}, "issue:work-2");
    f.put(
      stored({ id: "work-3", kind: "bug", dependsOn: ["work-99"] }),
      {},
      "issue:work-3",
    );
    setup(f);
    const before = f.snapshot();
    const got = await f.send({ ...call, op, input }, { token });
    const items = (got.json.result as Listed | undefined)?.items ?? [];
    const label = `${op}: ${name}`;
    expect([label, `${got.status} ${items.map((i) => i.id).join()}`]).toEqual([
      label,
      want,
    ]);
    expect(got.probes).toEqual(WORK_PROBES.slice(0, probes + 1));
    if (got.status === 500) {
      expect([got.code, got.exit, got.json.error?.message]).toEqual([
        "INTERNAL",
        1,
        notValid,
      ]);
      expect(JSON.stringify(got.json)).not.toContain(marker);
    }
    expect(f.snapshot()).toBe(before);
  }
}, 60_000);

test("blocked and stale refuse stored issues over the schema-sized metadata cap as UNAVAILABLE before they load any body, whatever the filter", async () => {
  for (const [name, fill] of [
    [
      "over 8 MiB",
      (f: F) => {
        for (let n = 1; n <= 5; n++)
          f.put(
            stored({ id: `work-${n}`, kind: "k".repeat(1_700_000) }),
            {},
            `issue:work-${n}`,
          );
      },
    ],
  ] as const) {
    const f = fixture();
    const token = await f.device();
    f.tables();
    fill(f);
    const before = f.snapshot();
    for (const op of Object.keys(MODES))
      for (const input of [{}, { limit: 1, kind: "none", ready: true }]) {
        const got = await f.send({ ...call, op, input }, { token });
        expect([
          name,
          op,
          got.status,
          got.code,
          got.exit,
          got.json.error?.message,
        ]).toEqual([
          name,
          op,
          503,
          "UNAVAILABLE",
          1,
          "Issue forge-1 is over its read budget",
        ]);
        expect(got.probes).toEqual(WORK_PROBES.slice(0, 3));
        // The bodies are never loaded: the row-with-body query does not run.
        expect(got.touched).not.toContain(ROWS);
      }
    expect(f.snapshot()).toBe(before);
  }
}, 120_000);

// issue.list read budget: a body outside the returned page costs nothing. The compact rows (metadata and
// size, body blanked) and the selected full records share one 8 MiB payload, counted as the work-record
// statements return it (the `meter` in fixture). The local handler is the oracle for every result.
const MIB8 = 8 * 1024 * 1024;
const storedJsonBytes = (f: F) =>
  (
    f.db
      .query("SELECT sum(length(CAST(body AS BLOB))) AS n FROM state_records")
      .get() as { n: number }
  ).n;
// `count` open issues: odd ones tasks, the rest bugs, every fifth blocked by the one before it, every 11th with
// an expired lease and every 13th with a live one. A body is `size` (a SQL expression over i) characters, led by
// `b<i>:` and filled with `fill`.
function bulk(f: F, count: number, size: string, fill: string) {
  f.db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO state_records(namespace,key,revision,body) SELECT 'forge/work','issue:work-'||i,3,json_object('namespace','forge/work','key','issue:work-'||i,'revision',3,'value',json_object('id','work-'||i,'title','t'||i,'status','open','kind',CASE WHEN i%2=1 THEN 'task' ELSE 'bug' END,'labels',json('[]'),'dependsOn',CASE WHEN i%5=0 THEN json_array('work-'||(i-1)) ELSE json('[]') END,'createdAt',?,'body',substr('b'||i||':'||replace(hex(zeroblob(32768)),'0','${fill}'),1,${size})),'updatedAt',?,'updatedBy',json_object('kind','agent','id','tester')) FROM n`,
    [count, iso(start - 1000), iso(start - 500)],
  );
  for (let i = 11; i <= count; i += 11)
    f.lease({ expiresAt: iso(start - 1) }, `issue:work-${i}`);
  for (let i = 13; i <= count; i += 13)
    f.lease({ expiresAt: iso(start + day) }, `issue:work-${i}`);
}
const bigProject = async (count: number, size: string, fill = "x") => {
  const f = fixture();
  const token = await f.device();
  f.tables();
  bulk(f, count, size, fill);
  expect(storedJsonBytes(f)).toBeGreaterThan(MIB8);
  return { f, token };
};
const LIST_OPS = ["issue.list", "issue.ready", "issue.blocked", "issue.stale"];
type Bodied = { items: { id: string; body: string }[]; truncated: boolean };

// One test per mode, from this table, so a failing mode never hides the next: the input rows and the ids each
// returns over the 130-issue project, in key order.
const BIG_ROWS = {
  "issue.list": [
    [{ limit: 1 }, "1+"],
    [{ kind: "bug", limit: 2 }, "10,100+"],
  ],
  "issue.ready": [[{ limit: 1, ready: false }, "1+"]],
  "issue.blocked": [[{ limit: 1 }, "10+"]],
  "issue.stale": [[{ limit: 1 }, "11+"]],
} as const;
for (const [op, rows] of Object.entries(BIG_ROWS))
  test(`${op} returns the requested page of a project whose stored JSON is over 8 MiB, equal to the local handler`, async () => {
    await withLocal(async (local) => {
      const { f, token } = await bigProject(130, "65536");
      const config = { idPrefix: "forge", labelOrder: [] };
      const before = f.snapshot();
      for (const [input, want] of rows) {
        const name = JSON.stringify([op, input]);
        const got = await f.send({ ...call, op, input }, { token });
        expect([name, got.status, got.exit]).toEqual([name, 200, 0]);
        const result = got.json.result as Bodied;
        expect([name, result]).toEqual([
          name,
          local(f, input, config, op) as typeof result,
        ]);
        expect([name, idsOf(result)]).toEqual([name, want]);
        // Each body is whole: 65,536 characters led by its own marker.
        for (const { id, body } of result.items)
          expect([
            name,
            body.length,
            body.startsWith(`b${id.slice(6)}:x`),
          ]).toEqual([name, 65_536, true]);
        expect(readCalls(got.touched)).toEqual([]);
      }
      expect(f.snapshot()).toBe(before);
    });
  }, 120_000);

for (const op of LIST_OPS)
  test(`${op} lists an import-sized tracker of 1,300 issues with mixed long bodies, equal to the local handler`, async () => {
    await withLocal(async (local) => {
      const { f, token } = await bigProject(1300, "1000+(i%10)*1500");
      const config = { idPrefix: "forge", labelOrder: [] };
      const before = f.snapshot();
      for (const limit of [1, 25]) {
        const input = { limit };
        const name = JSON.stringify([op, input]);
        const got = await f.send({ ...call, op, input }, { token });
        expect([name, got.status, got.exit]).toEqual([name, 200, 0]);
        const result = got.json.result as Listed;
        expect([name, result]).toEqual([
          name,
          local(f, input, config, op) as typeof result,
        ]);
        expect([name, result.items.length, result.truncated]).toEqual([
          name,
          limit,
          true,
        ]);
      }
      expect(f.snapshot()).toBe(before);
    });
  }, 180_000);

// The SQL meter table: the same page of a project over 8 MiB with one-byte and two-byte characters.
for (const [name, count, fill] of [
  ["ASCII bodies", 130, "x"],
  ["multibyte bodies, 65 issues of 65,536 characters", 65, "é"],
] as const)
  test(`only the selected page loads full records, ${name}: the SQL results are compact rows plus one record, within 8 MiB`, async () => {
    await withLocal(async (local) => {
      const { f, token } = await bigProject(count, "65536", fill);
      const input = { kind: "bug", limit: 1 };
      f.meter.on = true;
      const got = await f.send({ ...listCall, input }, { token });
      f.meter.on = false;
      expect([got.status, got.exit]).toEqual([200, 0]);
      expect(got.json.result).toEqual(
        local(f, input, { idPrefix: "forge", labelOrder: [] }, "issue.list"),
      );
      // Matches outside the page are counted (truncated), but only one body ever left SQL.
      expect(idsOf(got.json.result as Listed)).toBe("10+");
      expect(
        f.meter.cells.join("").match(new RegExp(`b\\d+:${fill}`, "g")),
      ).toEqual([`b10:${fill}`]);
      expect(f.meter.bytes).toBeLessThan(262_144);
      expect(got.touched).not.toContain(ROWS);
    });
  }, 120_000);

test("the list page budget is 8 MiB of stored issues: exactly 8 MiB is read, one byte more is refused before any page body loads", async () => {
  const run = async (pad: number) => {
    const f = fixture();
    const token = await f.device();
    f.tables();
    for (let n = 1; n <= 128; n++)
      f.put(
        stored({ id: `work-${n}`, body: "x".repeat(n === 128 ? pad : 65_536) }),
        {},
        `issue:work-${n}`,
      );
    return { f, token, size: storedJsonBytes(f) };
  };
  const pad = MIB8 - (await run(0)).size;
  expect(pad).toBeGreaterThan(0);
  expect(pad).toBeLessThanOrEqual(65_536);
  for (const [name, add, message] of [
    ["exactly 8 MiB", 0, "response too large"],
    ["one byte over", 1, "Issue list is over its read budget"],
  ] as const) {
    const { f, token, size } = await run(pad + add);
    expect([name, size]).toEqual([name, MIB8 + add]);
    f.meter.on = true;
    const got = await f.send(listCall, { token });
    expect([name, got.status, got.code, got.json.error?.message]).toEqual([
      name,
      503,
      "UNAVAILABLE",
      message,
    ]);
    expect([name, f.meter.cells.some((cell) => cell.length > 60_000)]).toEqual([
      name,
      add === 0,
    ]);
  }
}, 180_000);
// A raw stored issue; `over` is raw JSON appended to the value's fields.
// A literal NUL byte, built at run time so the source file holds none.
const NUL = String.fromCharCode(0);
const rawIssue = (id: string, over = "") =>
  `{"namespace":"forge/work","key":"issue:${id}","revision":3,"value":{"id":"${id}","title":"t","status":"open","labels":[],"dependsOn":[],"createdAt":"${iso(start - 1000)}"${over}},"updatedAt":"${iso(start - 500)}","updatedBy":{"kind":"agent","id":"tester"}}`;
const insertRaw = (f: F, key: string, body: string) =>
  f.db.run(
    "INSERT INTO state_records(namespace,key,revision,body) VALUES ('forge/work',?,3,?)",
    [key, body],
  );

test("list refuses a returned stored issue with a bad body, unknown field, nesting or node count with the fixed 500", async () => {
  // `closeReason` is dropped before the item schema runs, so only the parse bounds can refuse these two rows.
  const nested = `${"[".repeat(8)}"leak-me"${"]".repeat(8)}`;
  const nodes = `[${'"l",'.repeat(4_100)}"l"]`;
  for (const [name, text] of [
    ["unknown field", rawIssue("work-2", ',"extra":"leak-me"')],
    ["body is a number", rawIssue("work-2", ',"body":5')],
    ["body is null", rawIssue("work-2", ',"body":null')],
    ["body is an array", rawIssue("work-2", ',"body":["leak-me"]')],
    ["body is an object", rawIssue("work-2", ',"body":{"a":"leak-me"}')],
    [
      "body of 65,537 characters",
      rawIssue("work-2", `,"body":"${"x".repeat(65_537)}"`),
    ],
    [
      "body of 65,537 astral characters",
      rawIssue("work-2", `,"body":"${"𝒳".repeat(65_537)}"`),
    ],
    ["nesting over 8", rawIssue("work-2", `,"closeReason":${nested}`)],
    ["over 4,096 nodes", rawIssue("work-2", `,"closeReason":${nodes}`)],
    // SQLite json_valid accepts this and json_set drops the suffix, but only a text body takes the json_set path.
    [
      "text body, a literal NUL byte, then trailing text",
      `${rawIssue("work-2", ',"body":"b"')}${NUL}leak-me`,
    ],
    [
      "no body, a literal NUL byte, then trailing text",
      `${rawIssue("work-2")}${NUL}leak-me`,
    ],
  ] as const)
    for (const input of [{}, { ready: true }]) {
      const f = fixture();
      const token = await f.device();
      f.tables();
      f.put(stored());
      insertRaw(f, "issue:work-2", text);
      // The tampered row reads back whole, NUL byte included.
      expect(
        (
          f.db
            .query(
              "SELECT length(CAST(body AS BLOB)) AS n FROM state_records WHERE key='issue:work-2'",
            )
            .get() as { n: number }
        ).n,
      ).toBe(bytesOf(text));
      const got = await f.send({ ...listCall, input }, { token });
      const label = JSON.stringify([name, input]);
      expect([label, got.status, got.code, got.json.error?.message]).toEqual([
        label,
        500,
        "INTERNAL",
        notValid,
      ]);
      expect(got.probes.slice(0, 2)).toEqual(WORK_PROBES.slice(0, 2));
      expect(JSON.stringify(got.json)).not.toContain("leak-me");
    }
}, 120_000);

test("list reads a stored body as the existing parser does: ceiling, escapes, astral characters and duplicate fields", async () => {
  const oracle = (text: string) => {
    try {
      return shownItem(
        parseBody(text, MAX_RECORD_BYTES),
        "work-1",
        undefined,
        start,
        "forge",
      );
    } catch {
      return undefined;
    }
  };
  const long = "x".repeat(65_537);
  for (const [name, over] of [
    ["absent body", ""],
    ["empty body", ',"body":""'],
    ["quotes and escapes", ',"body":"a\\"b\\\\c\\n\\t\\u00e9\\ud835\\udcb3"'],
    ["lone surrogate escape", ',"body":"\\ud835"'],
    ["astral at the ceiling", `,"body":"${"𝒳".repeat(65_536)}"`],
    ["astral over the ceiling", `,"body":"${"𝒳".repeat(65_537)}"`],
    [
      "escaped astral at the ceiling",
      `,"body":"${"\\ud835\\udcb3".repeat(65_536)}"`,
    ],
    ["escaped NUL at the ceiling", `,"body":"${"\\u0000".repeat(65_536)}"`],
    ["escaped NUL over the ceiling", `,"body":"${"\\u0000".repeat(65_537)}"`],
    ["duplicate body, long first", `,"body":"${long}","body":"ok"`],
    ["duplicate body, long last", `,"body":"ok","body":"${long}"`],
    ["duplicate title", ',"title":"again"'],
  ] as const) {
    const text = rawIssue("work-1", over);
    const f = fixture();
    const token = await f.device();
    f.tables();
    insertRaw(f, "issue:work-1", text);
    const got = await f.send(listCall, { token });
    const item = oracle(text);
    const want =
      item === undefined
        ? [500, notValid]
        : [200, { items: [item], truncated: false }];
    expect([
      name,
      got.status,
      got.json.result ?? got.json.error?.message,
    ]).toEqual([name, ...want]);
  }
}, 120_000);

test("a record or a candidate lease at its byte cap is read, and one byte over is the fixed 500", async () => {
  const padded = (text: string, bytes: number) =>
    text + " ".repeat(bytes - bytesOf(text));
  const lease = (f: F, body: string) =>
    f.db.run(
      "INSERT INTO state_leases(namespace,subject,generation,body) VALUES ('forge/work','issue:work-1',2,?)",
      [body],
    );
  const expired = JSON.stringify(grant({ expiresAt: iso(start - 1) }));
  const record = (bytes: number) => (f: F) =>
    insertRaw(f, "issue:work-2", padded(rawIssue("work-2"), bytes));
  const [mib2, kib16] = [2 * 1024 * 1024, 16 * 1024];
  for (const [name, setup, input, want] of [
    ["record at 2 MiB", record(mib2), { limit: 1 }, "200 forge-1"],
    ["record one byte over", record(mib2 + 1), { limit: 1 }, "500 "],
    [
      "lease at 16 KiB",
      (f: F) => lease(f, padded(expired, kib16)),
      { ready: true },
      "200 forge-1",
    ],
    [
      "lease one byte over",
      (f: F) => lease(f, padded(expired, kib16 + 1)),
      { ready: true },
      "500 ",
    ],
  ] as const) {
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(stored());
    setup(f);
    const got = await f.send({ ...listCall, input }, { token });
    const items = (got.json.result as Listed | undefined)?.items ?? [];
    expect([name, `${got.status} ${items.map((i) => i.id).join()}`]).toEqual([
      name,
      want,
    ]);
    if (got.status === 500) expect(got.json.error?.message).toBe(notValid);
  }
}, 60_000);

test("list reads only the issue key interval: a floor record, comments, links and other namespaces never reach the scan, count or output", async () => {
  await withLocal(async (local) => {
    const { f, token } = await readyRows();
    const comment = {
      id: "work-1",
      body: "x".repeat(1_900_000) + "comment-marker",
    };
    f.put({ note: "floor-marker" }, {}, "allocation:issue:work-");
    f.put(comment, {}, "comment:work-1:1");
    f.put({ id: "work-1", note: "link-marker" }, {}, "link:work-1:1");
    for (const key of ["issue", "issue;", "issue;0"])
      f.put({ note: "edge-marker" }, {}, key);
    for (let n = 101; n <= 109; n++) {
      const id = `work-${n}`;
      elsewhere(f, `issue:${id}`, stored({ id, kind: "k".repeat(1_500_000) }));
    }
    const config = { idPrefix: "forge", labelOrder: [] };
    const before = f.snapshot();
    f.meter.on = true;
    for (const [input, want] of [
      [{}, "1,10,11,12,2,3,4,5,6,7,8,9"],
      [{ limit: 2 }, "1,10+"],
      [{ ready: true }, "10,11,12,4,8"],
    ] as const) {
      const name = JSON.stringify(input);
      const got = await f.send({ ...listCall, input }, { token });
      expect([name, got.status, got.exit]).toEqual([name, 200, 0]);
      expect([name, got.json.result]).toEqual([
        name,
        local(f, input, config, "issue.list"),
      ]);
      expect([name, idsOf(got.json.result as Listed)]).toEqual([name, want]);
    }
    expect(f.meter.cells.join("")).not.toMatch(
      /floor-marker|comment-marker|link-marker|edge-marker/,
    );
    expect(f.snapshot()).toBe(before);
  });
}, 120_000);

// issue.create: the route and the real local handler start from the same rows, clock and config.
const sqlOf = (db: Database): SqlDatabase => ({
  exec: (sql) => {
    db.run(sql);
  },
  run: (sql, params = []) => db.query(sql).run(...(params as never[])),
  all: (sql, params = []) =>
    db.query(sql).all(...(params as never[])) as SqlRow[],
  get: (sql, params = []) =>
    (db.query(sql).get(...(params as never[])) ?? undefined) as
      SqlRow | undefined,
  transaction: (body) => db.transaction(body)(),
});
const commandRows = (db: Database) =>
  db
    .query(
      "SELECT 1 FROM sqlite_schema WHERE name='domain_cloud_command_receipts'",
    )
    .get()
    ? (
        db
          .query(
            "SELECT * FROM domain_cloud_command_receipts ORDER BY request_id",
          )
          .all() as SqlRow[]
      ).map((r) => ({
        key: "request:" + String(r.request_id),
        body: JSON.stringify({
          value: {
            fingerprint: r.fingerprint,
            outcome: r.outcome,
            result: JSON.parse(String(r.result)) as unknown,
          },
        }),
      }))
    : [];
const rowsOf = (db: Database, namespace: string) =>
  [
    ...(db
      .query(
        "SELECT key, body FROM state_records WHERE namespace=? ORDER BY key",
      )
      .all(namespace) as { key: string; body: string }[]),
    ...(namespace === "forge/cloud" ? commandRows(db) : []),
  ].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
const eventsOf = (db: Database, namespace: string) =>
  (
    db
      .query(
        "SELECT body FROM state_events WHERE namespace=? ORDER BY sequence",
      )
      .all(namespace) as { body: string }[]
  ).map((row) => row.body);
const receiptOf = (f: F, id: string) => {
  const row = rowsOf(f.db, "forge/cloud").find(
    (r) => r.key === f.receiptKey(id),
  );
  return row === undefined
    ? undefined
    : (JSON.parse(row.body) as { value: Record<string, unknown> }).value;
};
// Everything a write may change: the work and receipt records and their events, and the leases, never the tokens.
const writes = (f: F) =>
  JSON.stringify([
    ...["forge/work", "forge/cloud"].map((ns) => [
      rowsOf(f.db, ns),
      eventsOf(f.db, ns),
    ]),
    f.db.query("SELECT * FROM state_leases ORDER BY subject").all(),
    commandRows(f.db),
  ]);
function expectRefusalOnly(f: F, before: string, error: unknown) {
  type Snapshot = { sql: [string, unknown[]][]; kv: unknown };
  const prior = JSON.parse(before) as Snapshot;
  const current = JSON.parse(f.snapshot()) as Snapshot;
  const oldRows = prior.sql.find(
    ([name]) => name === "domain_cloud_command_receipts",
  )![1] as { request_id: string; outcome: string; result: string }[];
  const newRows = current.sql.find(
    ([name]) => name === "domain_cloud_command_receipts",
  )![1] as { request_id: string; outcome: string; result: string }[];
  const added = newRows.filter(
    (row) => !oldRows.some((old) => old.request_id === row.request_id),
  );
  expect(added).toHaveLength(1);
  expect(added[0]!.outcome).toBe("refused");
  expect(JSON.parse(added[0]!.result)).toEqual(error);
  expect(newRows.filter((row) => row !== added[0])).toEqual(oldRows);
  for (const sql of DUMP_USAGE_SQL) {
    const table = sql.split(" FROM ")[1]!;
    expect(
      f.db
        .query("SELECT rows AS n,bytes FROM state_usage WHERE table_name=?")
        .get(table),
    ).toEqual(f.db.query(sql).get());
  }
  const normalize = (snapshot: Snapshot) => ({
    ...snapshot,
    sql: snapshot.sql
      .filter(
        ([name]) =>
          name !== "domain_cloud_command_receipts" &&
          name !== "domain_cloud_export",
      )
      .map(([name, rows]) => [
        name,
        name === "state_usage"
          ? (rows as { table_name: string }[]).filter(
              (row) => row.table_name !== "domain_cloud_command_receipts",
            )
          : rows,
      ]),
  });
  expect(normalize(current)).toEqual(normalize(prior));
}
const issuesIn = (f: F) =>
  rowsOf(f.db, "forge/work").filter((r) => r.key.startsWith("issue:")).length;
const floorAt = (number: number) => ({ prefix: "issue:work-", number });
const floorOf = (f: F) => {
  const row = rowsOf(f.db, "forge/work").find(
    (r) => r.key === "allocation:issue:work-",
  );
  return row === undefined
    ? undefined
    : (JSON.parse(row.body) as { value: unknown }).value;
};
const floorEvents = (f: F) =>
  eventsOf(f.db, "forge/work").filter((e) =>
    e.includes('"key":"allocation:issue:work-"'),
  );
const owned = (f: F) => new StateOwner(sqlOf(f.db), { now: f.now });

for (const refused of [false, true])
  for (const code of ["AUTH_EXPIRED", "AUTH_REVOKED"])
    test(`commandWrite authenticates a cached ${refused ? "refusal" : "success"} under ${code}`, async () => {
      const f = fixture();
      await f.device();
      const db = sqlOf(f.db),
        owner = owned(f);
      let denied = false;
      const failure = new ForgeFailure({ code, message: code, retry: "never" });
      const invalid = new ForgeFailure({
        code: "INPUT_INVALID",
        message: "invalid",
        retry: "never",
      });
      const check = mock(() => {
        if (refused) throw invalid;
        return 1;
      });
      const write = mock((number: number) => ({ number }));
      const replayed = mock(() => {});
      const run = () =>
        commandWrite(
          db,
          owner,
          {
            identity: prepareReceipt(
              "command",
              receiptPrincipal,
              "direct-auth",
              {},
            ),
            recheck: () => {
              if (denied) throw failure;
            },
            expiresAt: start + day,
          },
          check,
          write,
          replayed,
        );
      if (refused) expect(run).toThrow(invalid);
      else expect(run()).toEqual({ number: 1 });
      const before = f.snapshot();
      denied = true;
      check.mockClear();
      write.mockClear();
      const lookup = spyOn(db, "get");
      try {
        expect(run).toThrow(failure);
        expect(lookup).not.toHaveBeenCalled();
        expect(check).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        expect(replayed).not.toHaveBeenCalled();
        expect(f.snapshot()).toBe(before);
      } finally {
        lookup.mockRestore();
      }
    }, 30_000);

for (const boundary of ["token", "transport"] as const)
  test(`commandWrite isolates receipts by ${boundary}`, async () => {
    const f = fixture();
    await f.device();
    const db = sqlOf(f.db),
      owner = owned(f);
    const other =
      boundary === "token"
        ? (["token", "another", "laptop"] as const)
        : receiptPrincipal;
    const identities = [
      prepareReceipt("command", receiptPrincipal, "shared-id", {}),
      prepareReceipt(
        boundary === "transport" ? "lease" : "command",
        other,
        "shared-id",
        {},
      ),
    ];
    expect(identities[0]!.requestId).not.toBe(identities[1]!.requestId);
    let number = 0;
    const check = mock(() => 1),
      write = mock(() => ({ number: ++number }));
    const run = (index: number) =>
      commandWrite(
        db,
        owner,
        {
          identity: identities[index]!,
          recheck: () => {},
          expiresAt: start + day,
        },
        check,
        write,
      );
    for (const index of [0, 1])
      expect(run(index)).toEqual({ number: index + 1 });
    const before = f.snapshot();
    check.mockClear();
    write.mockClear();
    for (const index of [0, 1])
      expect(run(index)).toEqual({ number: index + 1 });
    expect(check).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(commandRows(f.db)).toHaveLength(2);
    expect(f.snapshot()).toBe(before);
  }, 30_000);

test("fresh receipt modules reproduce fixed main-branch identity bytes", async () => {
  const expected = {
    requestId:
      "c2:ba6c8d40eb8a38a7456ba5b6e9cb0bbcb823330084c97552eda09c4ab67ffc77",
    fingerprint:
      '{"input":"sha256:f89b1aa36ba3e0de474c783ef3485fe62e233357fc9c806a794399f1464e6675","scope":{"principal":"sha256:2bb55aa0a9bb36abe4e259ea3f1ef4903ca9942c1fcfb441fb853f95fd7b255c","version":2}}',
  };
  for (const instance of ["left", "right"]) {
    const source = (await import(
      new URL(
        `../../cloud/src/command-write.ts?identity=${instance}`,
        import.meta.url,
      ).href
    )) as typeof import("../../cloud/src/command-write.ts");
    const principal = ["token", "fixture", "laptop"] as const;
    const binding = {
      op: "issue.create",
      input: { title: "New" },
      device: "laptop",
      context: {
        variant: "project",
        actor: { kind: "agent", id: "tester" },
        project: { id: "p" },
      },
    };
    // The pre-extraction issue route key and issue-write fingerprint expressions.
    expect({
      requestId: scopeRequestId("command", principal, "stable"),
      fingerprint: canonicalJson({
        scope: receiptScope(principal),
        input: digestValue(binding),
      }),
    }).toEqual(expected);
    const identity = source.prepareReceipt(
      "command",
      principal,
      "stable",
      binding,
    );
    expect({
      requestId: identity.requestId,
      fingerprint: identity.fingerprint,
    }).toEqual(expected);
  }
}, 30_000);

test("issue command receipt key and fingerprint keep their pre-extraction bytes", async () => {
  const f = fixture(),
    token = await f.device();
  const body = make("issue-bytes");
  const binding = {
    ...prepareCommand(JSON.stringify(body), { device: "laptop", project: "p" }),
    device: "laptop",
  };
  const principal = ["token", token.slice(4, 20), "laptop"] as const;
  const identity = prepareReceipt(
    "command",
    principal,
    body.requestId,
    binding,
  );
  const expected = {
    request_id: scopeRequestId("command", principal, body.requestId),
    fingerprint: canonicalJson({
      scope: receiptScope(principal),
      input: digestValue(binding),
    }),
  };
  expect({
    requestId: identity.requestId,
    fingerprint: identity.fingerprint,
  }).toEqual({
    requestId: expected.request_id,
    fingerprint: expected.fingerprint,
  });
  const got = await f.send(body, { token });
  expect([got.status, got.exit]).toEqual([200, 0]);
  expect(
    f.db.query("SELECT * FROM domain_cloud_command_receipts").all(),
  ).toEqual([
    {
      ...expected,
      outcome: "ok",
      result: canonicalJson(got.json.result),
      created_at: start,
      expires_at: start + day,
      imported: 0,
    },
  ]);
}, 30_000);

const floorMissing =
  "This project has issue history but no saved issue number, so creating issues is not available for it yet";
const make = (id: string, input: object = { title: "New" }, more = {}) => ({
  requestId: id,
  op: "issue.create",
  input,
  context: { actor },
  ...more,
});
test("stock Worker protects and serves v2 command and state routes", async () => {
  const f = await stateFixture();
  const ingress = stockIngress("raw");
  try {
    const token = await f.device(day, "stock-test", "s1");
    const refused = await f.send(make("stock-create"), { ingress });
    const command = await f.send(make("stock-create"), { ingress, token });
    expect([refused.status, refused.code, command.status]).toEqual([
      401,
      "AUTH_REQUIRED",
      200,
    ]);
    expect([command.status, command.exit]).toEqual([200, 0]);
    const input = await f.plan(stateEntries("stock-note"));
    const commit = await f.send(input, {
      ingress,
      token: f.token,
      path: "state/commit",
    });
    expect([commit.status, commit.exit]).toEqual([200, 0]);
    const read = await f.send(
      {
        ...stateRead,
        namespace: input.namespace,
        policyRevision: "discover",
        query: { kind: "get", key: "stock-note" },
      },
      { ingress, token: f.token, path: "state/read" },
    );
    expect([read.status, read.exit]).toEqual([200, 0]);
    ingress.expect([
      "POST /p/p/command",
      "POST /p/p/state/commit",
      "POST /p/p/state/read",
    ]);
  } finally {
    f.db.close();
  }
}, 30_000);

const revoke = (f: { db: Database; now: () => number }, token: string) =>
  f.db
    .query("UPDATE domain_cloud_tokens SET revoked_at=? WHERE id=?")
    .run(f.now(), token.slice(4, 20));
// Issues 1, 4 and 12 (gaps, the historical prefixes acme and old, 4 held by a live lease), a floor at 12, and a
// comment record numbered 30 that is not an issue and must not move the next number.
async function createRows() {
  const f = fixture();
  const token = await f.device();
  f.tables();
  f.put(stored({ prefix: "acme" }));
  f.put(stored({ id: "work-4", prefix: "old" }), {}, "issue:work-4");
  f.put(stored({ id: "work-12" }), {}, "issue:work-12");
  f.put({ id: "work-1", body: "c" }, {}, "comment:work-1:30");
  f.lease({ expiresAt: iso(start + 1) }, "issue:work-4");
  f.put({ prefix: "issue:work-", number: 12 }, {}, "allocation:issue:work-");
  return { f, token };
}

test("the cloud issue.create agrees with the local handler on whole results, rows and events for every kind", async () => {
  await withLocal(async () => {
    const handlers = require(
      resolve(import.meta.dirname, "../../src/blocks/work/entry.cts"),
    ) as Record<string, Handler>;
    const { f, token } = await createRows();
    const twin = Database.deserialize(f.db.serialize());
    const seeded = () =>
      JSON.stringify([
        f.db
          .query(
            "SELECT * FROM state_records WHERE key IN ('issue:work-1','issue:work-4','issue:work-12','comment:work-1:30') ORDER BY key",
          )
          .all(),
        f.db.query("SELECT * FROM state_leases").all(),
      ]);
    const before = seeded();
    const inputs = [
      { title: "T", kind: "task" },
      { title: "B", kind: "bug" },
      { title: "F", kind: "feature" },
      { title: "E", kind: "epic" },
      { title: "Full", body: 'é\n"x"', labels: ["x", "y"], kind: "task" },
      { title: "Files", expectedFiles: ["./src//planned-*.ts"] },
      { title: "Bare" },
    ];
    for (const [i, input] of inputs.entries()) {
      const id = `c-${i}`,
        number = 13 + i;
      const got = await f.send(make(id, input), {
        token,
        via: i % 2 ? "direct" : createWorker(),
      });
      const want = handlers["issue.create"]!({
        input,
        config: { idPrefix: "forge" },
        services: {
          state: createStateClient({
            owner: new StateOwner(sqlOf(twin), { now: f.now }),
            namespace: "forge/work",
            context: { variant: "project", actor, project: { id: "p" } },
            write: true,
            requestId: id,
          }),
        },
      });
      expect([id, got.status, got.exit]).toEqual([id, 200, 0]);
      expect(got.json).toEqual({
        ok: true,
        op: "issue.create",
        status: "OK",
        result: want,
        warnings: [],
      } as never);
      expect(want).toMatchObject({
        id: `forge-${number}`,
        status: "open",
        revision: 1,
        labels: (input as { labels?: string[] }).labels ?? [],
        dependsOn: [],
      });
      const key = `issue:work-${number}`;
      expect(rowsOf(f.db, "forge/work").find((r) => r.key === key)).toEqual(
        rowsOf(twin, "forge/work").find((r) => r.key === key),
      );
    }
    expect(eventsOf(f.db, "forge/work")).toEqual(eventsOf(twin, "forge/work"));
    // Each create writes its issue event and its floor event.
    expect(eventsOf(f.db, "forge/work")).toHaveLength(inputs.length * 2);
    expect(floorOf(f)).toEqual(floorAt(12 + inputs.length));
    expect(floorOf(f)).toEqual(floorOf({ db: twin } as F));
    expect(seeded()).toBe(before);
    // Eligible while unleased; the leased issue 4 is not.
    const ready = await f.send({ ...readyCall, input: {} }, { token });
    const ids = idsOf(ready.json.result as Listed).split(",");
    expect([ids.includes("13"), ids.includes("4")]).toEqual([true, false]);
  });
}, 60_000);

test("a retry returns the original result with no second issue or issue event, and a reused id with other input conflicts", async () => {
  const { f, token } = await createRows();
  const other = await f.device();
  const input = { title: "Once", kind: "bug" };
  const first = await f.send(make("r-1", input), { token });
  expect([first.status, first.exit, first.json.result]).toMatchObject([
    200,
    0,
    { id: "forge-13" },
  ]);
  // One issue and its two events (the issue and its floor); the receipt adds its own record and event.
  expect([issuesIn(f), eventsOf(f.db, "forge/work").length]).toEqual([4, 2]);
  expect(rowsOf(f.db, "forge/cloud").map((r) => r.key)).toEqual([
    f.receiptKey("r-1"),
  ]);
  expect(commandRows(f.db)).toHaveLength(1);
  expect(eventsOf(f.db, "forge/cloud")).toHaveLength(0);
  const receipt = receiptOf(f, "r-1")!;
  expect(Object.keys(receipt).sort()).toEqual([
    "fingerprint",
    "outcome",
    "result",
  ]);
  expect([receipt.outcome, receipt.result]).toEqual(["ok", first.json.result]);
  const done = f.snapshot();
  for (const [via, bearer, body] of [
    ["direct", token, input],
    [createWorker(), token, { kind: "bug", title: "Once" }],
  ] as const) {
    const again = await f.send(make("r-1", body), { token: bearer, via });
    expect([again.status, again.text]).toEqual([200, first.text]);
    expect(f.snapshot()).toBe(done);
  }
  for (const [name, bearer, body] of [
    ["title", token, { title: "Twice", kind: "bug" }],
    ["kind", token, { title: "Once", kind: "task" }],
    ["labels", token, { ...input, labels: ["x"] }],
  ] as const) {
    const got = await f.send(make("r-1", body), { token: bearer });
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      409,
      "INPUT_CONFLICT",
      4,
    ]);
    expect([name, f.snapshot()]).toEqual([name, done]);
  }
  // A replay is authenticated first: a revoked token never reads the receipt.
  revoke(f, other);
  const revoked = f.snapshot();
  const denied = await f.send(make("r-1", input), { token: other });
  expect([denied.status, denied.code]).toEqual([401, "AUTH_REVOKED"]);
  expect(denied.text).not.toContain("forge-13");
  const dry = await f.send(make("r-2", input, { dryRun: true }), { token });
  expect([dry.status, dry.code, dry.exit]).toEqual([503, "UNAVAILABLE", 1]);
  expect(f.snapshot()).toBe(revoked);
}, 60_000);

test("a fresh cloud project allocates forge-1 at revision 1 and keeps a floor, also after raw lease history", async () => {
  for (const leased of [false, true]) {
    const f = fixture();
    const token = await f.device();
    if (leased)
      owned(f).acquire(
        "forge/work",
        "issue:work-7",
        { actor, session: { id: "s1" } },
        60_000,
        "seed",
      );
    for (const [i, id] of ["forge-1", "forge-2"].entries()) {
      const got = await f.send(make(`f-${i}`), { token });
      expect([got.status, got.json.result]).toMatchObject([
        200,
        { id, revision: 1 },
      ]);
      expect(floorOf(f)).toEqual(floorAt(i + 1));
    }
    expect(floorEvents(f)).toHaveLength(2);
  }
}, 60_000);

for (const [name, seed] of [
  ["a live issue", (f: F) => f.put(stored())],
  [
    "only deleted history",
    (f: F) => {
      const owner = owned(f);
      owner.put("forge/work", "issue:work-3", stored(), actor, {
        expectRevision: 0,
      });
      owner.delete("forge/work", "issue:work-3", actor, { expectRevision: 1 });
    },
  ],
] as const)
  test(`a cloud project with ${name} and no floor durably refuses create as UNAVAILABLE without business effects`, async () => {
    const f = fixture();
    const token = await f.device();
    f.tables();
    seed(f);
    const before = f.snapshot();
    const got = await f.send(make("o-1"), { token });
    expect([got.status, got.code, got.exit, got.json.error?.message]).toEqual([
      503,
      "UNAVAILABLE",
      1,
      floorMissing,
    ]);
    expectRefusalOnly(f, before, got.json.error);
    expect(receiptOf(f, "o-1")).toMatchObject({
      outcome: "refused",
      result: got.json.error,
    });
    // Issuing another device never writes a floor over old history.
    await f.device(day, "tablet");
    expect(floorOf(f)).toBeUndefined();
  }, 30_000);

// The handler the way it was before the floor: the next number is one above the highest live key.
const LEGACY_NEXT = `
function legacyNext(owner: any, ns: string, prefix: string, build: any, actor: any) {
  const n = owner.maxNumber(ns, prefix) + 1;
  return owner.put(ns, prefix + n, build(prefix + n, n).value, actor, { expectRevision: 0 });
}
`;
/** The real cloud create handler with its numbered write swapped for the pre-floor allocation. */
async function createIgnoringFloor(): Promise<typeof createIssue> {
  const file = resolve(import.meta.dirname, "../../cloud/src/issue-create.ts");
  const text = readFileSync(file, "utf8");
  expect(text).toContain("owner.putNext(");
  const mutant = text
    .replace(
      /from "(\.[^"]+)"/g,
      (_match, path: string) =>
        `from ${JSON.stringify(resolve(dirname(file), path).replaceAll("\\", "/"))}`,
    )
    .replace("owner.putNext(", "legacyNext(owner, ");
  const dir = mkdtempSync(join(tmpdir(), "forge-floor-"));
  try {
    const copy = join(dir, "issue-create.ts");
    writeFileSync(copy, mutant + LEGACY_NEXT);
    return (
      (await import(pathToFileURL(copy).href)) as {
        createIssue: typeof createIssue;
      }
    ).createIssue;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
/** Two accepted creates and a delete of the highest, then one more create through the given handler. */
function createAfterDelete(create: typeof createIssue) {
  const f = fixture();
  f.tables();
  const db = sqlOf(f.db);
  db.exec(
    "CREATE TABLE domain_cloud_requests(request_id TEXT PRIMARY KEY, fingerprint TEXT, outcome TEXT, result TEXT)",
  );
  for (const sql of [
    ...DUMP_MIGRATION.statements,
    ...IMPORT_MIGRATION.statements,
  ])
    db.exec(sql);
  const owner = new StateOwner(db, { now: f.now });
  for (let n = 0; n < 2; n++)
    owner.putNext(
      "forge/work",
      "issue:work-",
      (key) => ({ value: stored({ id: key.slice("issue:".length) }) }),
      actor,
    );
  owner.delete("forge/work", "issue:work-2", actor, { expectRevision: 1 });
  const got = create(db, owner, {
    requestId: "c-1",
    input: { title: "New" },
    context: { variant: "project", actor, project: { id: "p" } },
    device: "laptop",
    prefix: "forge",
    principal: receiptPrincipal,
    recheck: () => {},
    expiresAt: start + day,
  });
  if (got.id !== "forge-3")
    throw new Error(`a cloud create must read the floor, got ${got.id}`);
}
test("the cloud create handler counts the floor: without it a deleted number is reused", async () => {
  const mutant = await createIgnoringFloor();
  createAfterDelete(createIssue);
  expect(() => createAfterDelete(mutant)).toThrow(
    "a cloud create must read the floor, got forge-2",
  );
}, 30_000);

test("an accepted create replays its original result even after the floor is gone", async () => {
  const f = fixture();
  const token = await f.device();
  const first = await f.send(make("p-1"), { token });
  f.db.run("DELETE FROM state_records WHERE key='allocation:issue:work-'");
  const done = f.snapshot();
  const again = await f.send(make("p-1"), { token });
  expect([again.status, again.text]).toEqual([200, first.text]);
  expect(f.snapshot()).toBe(done);
}, 30_000);

test("create with a floor reads the floor and one candidate, never the issue history, however long it is", async () => {
  const f = fixture();
  const token = await f.device();
  const owner = owned(f);
  for (let n = 1; n <= 120; n++) {
    owner.putNext(
      "forge/work",
      "issue:work-",
      (key) => ({ value: stored({ id: key.slice(6) }) }),
      actor,
    );
    owner.delete("forge/work", `issue:work-${n}`, actor, { expectRevision: 1 });
  }
  const seen = spyOn(f.storage.sql, "exec");
  const got = await f.send(make("h-1"), { token });
  expect([got.status, got.json.result]).toMatchObject([
    200,
    { id: "forge-121", revision: 1 },
  ]);
  const history = seen.mock.calls.filter(
    ([sql, ...bindings]) =>
      /FROM state_events/.test(sql) && bindings[0] === "forge/work",
  );
  seen.mockRestore();
  expect(history).toEqual([]);
}, 60_000);

test("a receipt failure rolls back the issue and its floor, and the retry gets the same number", async () => {
  const f = fixture();
  const token = await f.device();
  const before = f.snapshot();
  const original = f.storage.sql.exec.bind(f.storage.sql);
  const fault = spyOn(f.storage.sql, "exec").mockImplementation(
    (sql, ...bindings) => {
      if (/^INSERT INTO domain_cloud_command_receipts/.test(sql))
        throw new Error("injected receipt failure");
      return original(sql, ...bindings);
    },
  );
  const failed = await f.send(make("r-1"), { token });
  fault.mockRestore();
  expect(failed.status).toBe(500);
  expect(f.snapshot()).toBe(before);
  const retry = await f.send(make("r-1"), { token });
  expect([retry.status, retry.json.result]).toMatchObject([
    200,
    { id: "forge-1", revision: 1 },
  ]);
  expect(floorOf(f)).toEqual(floorAt(1));
}, 30_000);

test("graph fields are refused as unsupported, recorded once for a fresh request id and never dropped", async () => {
  const { f, token } = await createRows();
  const work = () =>
    JSON.stringify([rowsOf(f.db, "forge/work"), eventsOf(f.db, "forge/work")]);
  const before = work();
  const cases = [
    { parent: "forge-1" },
    { dependsOn: ["forge-1"] },
    { dependsOn: [] },
    { parent: "forge-1", dependsOn: ["forge-4"] },
  ];
  const texts: string[] = [];
  for (const [i, extra] of cases.entries()) {
    const got = await f.send(make(`g-${i}`, { title: "New", ...extra }), {
      token,
    });
    expect([got.status, got.code, got.exit]).toEqual([400, "INPUT_INVALID", 6]);
    expect(got.json.error?.message).toContain("not supported in cloud yet");
    expect(work()).toBe(before);
    expect(receiptOf(f, `g-${i}`)).toMatchObject({
      outcome: "refused",
      result: got.json.error,
    });
    expect(commandRows(f.db)).toHaveLength(i + 1);
    expect(eventsOf(f.db, "forge/cloud")).toHaveLength(0);
    texts.push(got.text);
  }
  const done = f.snapshot();
  const again = await f.send(make("g-0", { title: "New", parent: "forge-1" }), {
    token,
  });
  expect([again.status, again.text]).toEqual([400, texts[0]!]);
  const changed = await f.send(make("g-0"), { token });
  expect([changed.status, changed.code, changed.exit]).toEqual([
    409,
    "INPUT_CONFLICT",
    4,
  ]);
  // No receipt without a valid fresh request id, and none for a dry run.
  for (const [more, status] of [
    [{ requestId: "bad id!" }, 400],
    [{ dryRun: true }, 503],
  ] as const) {
    const got = await f.send(
      make("g-9", { title: "New", parent: "forge-1" }, more),
      { token },
    );
    expect(got.status).toBe(status);
  }
  expect(f.snapshot()).toBe(done);
}, 60_000);

test("bad input is refused as INPUT_INVALID with no work record, and the schema limits hold at the boundary", async () => {
  const { f, token } = await createRows();
  const work = () =>
    JSON.stringify([rowsOf(f.db, "forge/work"), eventsOf(f.db, "forge/work")]);
  const before = work();
  const cases: [string, object][] = [
    ["unknown key", { title: "T", extra: marker }],
    ["caller id", { title: "T", id: "forge-99" }],
    ["empty title", { title: "" }],
    ["no title", {}],
    ["unknown kind", { title: "T", kind: "chore" }],
    ["kind not text", { title: "T", kind: 5 }],
    ["long title", { title: "t".repeat(501) }],
    ["long body", { title: "T", body: "b".repeat(65_537) }],
    ["repeated label", { title: "T", labels: ["a", "a"] }],
  ];
  for (const [i, [name, input]] of cases.entries()) {
    const got = await f.send(make(`b-${i}`, input), { token });
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      400,
      "INPUT_INVALID",
      6,
    ]);
    expect(JSON.stringify(got.json)).not.toContain(marker);
    expect([name, work()]).toEqual([name, before]);
  }
  expect(commandRows(f.db)).toHaveLength(cases.length);
  expect(eventsOf(f.db, "forge/cloud")).toHaveLength(0);
  const labels = Array.from({ length: 64 }, (_, i) => `l${i}`);
  const fits = await f.send(
    make("b-ok", { title: "t".repeat(500), body: "é".repeat(65_536), labels }),
    { token },
  );
  expect([fits.status, fits.exit]).toEqual([200, 0]);
}, 60_000);

test("a create with no, wrong, revoked or expired credentials writes no work and no receipt, also during the body read", async () => {
  const { f, token } = await createRows();
  const dead = await f.device();
  revoke(f, dead);
  const before = writes(f);
  const cases: [string, Options, [number, string, number]][] = [
    ["no bearer", {}, [401, "AUTH_REQUIRED", 1]],
    ["admin token", { token: vars.ADMIN_TOKEN }, [403, "AUTH_FORBIDDEN", 1]],
    ["oauth token", { token: oauthToken }, [403, "AUTH_FORBIDDEN", 1]],
    ["unknown token", { token: fakeToken }, [401, "AUTH_INVALID", 1]],
    ["revoked token", { token: dead }, [401, "AUTH_REVOKED", 1]],
    [
      "owner header",
      { token, headers: { "X-Forge-Owner": "phone" } },
      [403, "AUTH_FORBIDDEN", 1],
    ],
  ];
  for (const [name, options, want] of cases)
    for (const via of ["direct", createWorker()] as const) {
      refusal(name, await f.send(make("a-1"), { ...options, via }), want);
      expect(writes(f)).toBe(before);
    }
  const text = JSON.stringify(make("a-2"));
  const slow = (between: () => void) =>
    new ReadableStream({
      start: (c) => c.enqueue(new TextEncoder().encode(text.slice(0, 9))),
      pull(c) {
        between();
        c.enqueue(new TextEncoder().encode(text.slice(9)));
        c.close();
      },
    });
  const late = await f.device();
  const during = await f.send(
    slow(() => revoke(f, late)),
    { token: late },
  );
  refusal("revoked during the read", during, [401, "AUTH_REVOKED", 1]);
  const fresh = await f.device();
  const expired = await f.send(
    slow(() => f.advance(2 * day)),
    { token: fresh },
  );
  refusal("expired during the read", expired, [401, "AUTH_EXPIRED", 1]);
  expect(writes(f)).toBe(before);
}, 60_000);

// issue.comment: the route and the real local handler start from the same rows, clock and config.
const note = (
  id: string,
  input: object = { id: "forge-12", body: "hello" },
  more = {},
) => make(id, input, { op: "issue.comment", ...more });
const commentsOn = (f: F, id: string) =>
  rowsOf(f.db, "forge/work").filter((r) => r.key.startsWith(`comment:${id}:`));
// createRows, plus three comments on issue 12 and a stray one on an issue 10: a number is that issue's count plus one.
async function commentRows() {
  const rows = await createRows();
  for (const key of [
    "comment:work-12:1",
    "comment:work-12:2",
    "comment:work-12:3",
    "comment:work-10:1",
  ])
    rows.f.put({ id: key.split(":")[1], body: "c" }, {}, key);
  return rows;
}

test("the cloud issue.comment agrees with the local handler on whole results, rows and events, numbering and id aliases", async () => {
  await withLocal(async () => {
    const handlers = require(
      resolve(import.meta.dirname, "../../src/blocks/work/entry.cts"),
    ) as Record<string, Handler>;
    const { f, token } = await commentRows();
    const twin = Database.deserialize(f.db.serialize());
    const kept = rowsOf(f.db, "forge/work").map((r) => r.key);
    // Every row and lease that existed before: a comment never touches an issue, a comment or a lease.
    const seeded = () =>
      JSON.stringify([
        rowsOf(f.db, "forge/work").filter((r) => kept.includes(r.key)),
        f.db.query("SELECT * FROM state_leases").all(),
      ]);
    const eligible = async () =>
      idsOf(
        (await f.send({ ...readyCall, input: {} }, { token })).json
          .result as Listed,
      );
    const before = [seeded(), await eligible()];
    const cases = [
      ["m-0", "forge-12", "plain", "comment:work-12:4"],
      ["m-1", "forge-12", 'é\n"x"', "comment:work-12:5"],
      [
        "m-2",
        "forge-1",
        "numbered above its highest comment",
        "comment:work-1:31",
      ],
      ["m-3", "acme-1", "historical prefix", "comment:work-1:32"],
      ["m-4", "OLD-4", "leased, no lease needed", "comment:work-4:1"],
      ["m-5", "work-12", "the default prefix", "comment:work-12:6"],
      ["m-6", "FORGE-1", "é".repeat(65_536), "comment:work-1:33"],
    ] as const;
    for (const [i, [requestId, id, body, commentId]] of cases.entries()) {
      const input = { id, body };
      const got = await f.send(note(requestId, input), {
        token,
        via: i % 2 ? "direct" : createWorker(),
      });
      const want = handlers["issue.comment"]!({
        input,
        config: { idPrefix: "forge" },
        services: {
          state: createStateClient({
            owner: new StateOwner(sqlOf(twin), { now: f.now }),
            namespace: "forge/work",
            context: { variant: "project", actor, project: { id: "p" } },
            write: true,
            requestId,
          }),
        },
      });
      expect([requestId, got.status, got.exit]).toEqual([requestId, 200, 0]);
      expect(got.json).toEqual({
        ok: true,
        op: "issue.comment",
        status: "OK",
        result: want,
        warnings: [],
      } as never);
      expect(want).toEqual({
        id: id.replace(/^.*-/, "forge-"),
        commentId,
        ...(id === "OLD-4" ? { generation: 2 } : {}),
      });
    }
    expect(rowsOf(f.db, "forge/work")).toEqual(rowsOf(twin, "forge/work"));
    expect(eventsOf(f.db, "forge/work")).toEqual(eventsOf(twin, "forge/work"));
    // Each comment is two work events (forge-1306): the comment and the move of its issue's comment floor. The
    // first comment of an issue creates that floor from its live comments; each later one moves it by one.
    expect(eventsOf(f.db, "forge/work")).toHaveLength(cases.length * 2);
    // Issue 1 holds a stray live comment 30 (see createRows), so its three comments are 31, 32 and 33.
    for (const [n, floor, comments] of [
      [1, 33, 3],
      [12, 6, 3],
      [4, 1, 1],
    ] as const) {
      expect(seqFloor(f, "comment", n)).toEqual(seqAt("comment", n, floor));
      expect(seqEvents(f, "comment", n)).toHaveLength(comments);
    }
    expect(rowsOf(f.db, "forge/cloud")).toHaveLength(cases.length);
    expect([seeded(), await eligible()]).toEqual(before);
  });
}, 60_000);

test("a cloud comment replay retains its generation while a new comment at expiry omits it", async () => {
  const { f, token } = await commentRows();
  const input = { id: "forge-4", body: "progress" };
  const call = async (requestId: string) =>
    (await f.send(note(requestId, input), { token })).json.result;
  const original = {
    id: input.id,
    commentId: "comment:work-4:1",
    generation: 2,
  };
  expect(await call("r-1")).toEqual(original);
  f.advance(1);
  expect(await call("r-1")).toEqual(original);
  expect(await call("r-2")).toEqual({
    id: input.id,
    commentId: "comment:work-4:2",
  });
}, 10000);

test("a comment retry returns the original comment with no second comment or comment event, and a reused id with other input conflicts", async () => {
  const { f, token } = await commentRows();
  const input = { id: "forge-12", body: "Once" };
  const first = await f.send(note("r-1", input), { token });
  expect([first.status, first.exit, first.json.result]).toEqual([
    200,
    0,
    { id: "forge-12", commentId: "comment:work-12:4" },
  ]);
  // One comment and its two events (the comment and its floor, forge-1306); the receipt adds its own record and its own event.
  expect([
    commentsOn(f, "work-12").length,
    eventsOf(f.db, "forge/work").length,
  ]).toEqual([4, 2]);
  expect(seqFloor(f, "comment", 12)).toEqual(seqAt("comment", 12, 4));
  expect(seqEvents(f, "comment", 12)).toHaveLength(1);
  expect(rowsOf(f.db, "forge/cloud").map((r) => r.key)).toEqual([
    f.receiptKey("r-1"),
  ]);
  expect(commandRows(f.db)).toHaveLength(1);
  expect(eventsOf(f.db, "forge/cloud")).toHaveLength(0);
  const receipt = receiptOf(f, "r-1")!;
  expect(Object.keys(receipt).sort()).toEqual([
    "fingerprint",
    "outcome",
    "result",
  ]);
  expect([receipt.outcome, receipt.result]).toEqual(["ok", first.json.result]);
  const done = f.snapshot();
  for (const [via, bearer, body] of [
    ["direct", token, input],
    [createWorker(), token, { body: "Once", id: "forge-12" }],
  ] as const) {
    const again = await f.send(note("r-1", body), { token: bearer, via });
    expect([again.status, again.text]).toEqual([200, first.text]);
    expect(f.snapshot()).toBe(done);
  }
  for (const [name, bearer, body] of [
    ["body", token, { id: "forge-12", body: "Twice" }],
    ["issue", token, { id: "forge-1", body: "Once" }],
  ] as const) {
    const got = await f.send(note("r-1", body), { token: bearer });
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      409,
      "INPUT_CONFLICT",
      4,
    ]);
    expect([name, f.snapshot()]).toEqual([name, done]);
  }
  const dry = await f.send(note("r-2", input, { dryRun: true }), { token });
  expect([dry.status, dry.code, dry.exit]).toEqual([503, "UNAVAILABLE", 1]);
  expect(f.snapshot()).toBe(done);
}, 60_000);

test("a missing issue is NOT_FOUND and bad input is INPUT_INVALID: no comment, one refusal receipt per fresh request id, replayed unchanged", async () => {
  const { f, token } = await commentRows();
  const work = () =>
    JSON.stringify([rowsOf(f.db, "forge/work"), eventsOf(f.db, "forge/work")]);
  const before = work();
  const gone = [404, "NOT_FOUND", 3] as const;
  const bad = [400, "INPUT_INVALID", 6] as const;
  const cases: [string, object, readonly [number, string, number]][] = [
    ["absent issue", { id: "forge-99", body: "x" }, gone],
    ["absent historical", { id: "old-99", body: "x" }, gone],
    ["unknown prefix", { id: "zzz-1", body: "x" }, bad],
    ["malformed id", { id: "nope", body: "x" }, bad],
    ["id with a suffix", { id: "forge-1x", body: "x" }, bad],
    ["unknown key", { id: "forge-12", body: "x", extra: marker }, bad],
    ["caller key", { id: "forge-12", body: "x", key: "comment:work-1:9" }, bad],
    ["empty body", { id: "forge-12", body: "" }, bad],
    ["no body", { id: "forge-12" }, bad],
    ["body not text", { id: "forge-12", body: 5 }, bad],
    ["no id", { body: "x" }, bad],
    ["id not text", { id: 12, body: "x" }, bad],
    ["long body", { id: "forge-12", body: "b".repeat(65_537) }, bad],
  ];
  const texts: string[] = [];
  for (const [i, [name, input, want]] of cases.entries()) {
    const got = await f.send(note(`b-${i}`, input), { token });
    expect([name, got.status, got.code, got.exit]).toEqual([name, ...want]);
    expect(JSON.stringify(got.json)).not.toContain(marker);
    expect([name, work()]).toEqual([name, before]);
    expect(receiptOf(f, `b-${i}`)).toMatchObject({
      outcome: "refused",
      result: got.json.error,
    });
    expect(commandRows(f.db)).toHaveLength(i + 1);
    expect(eventsOf(f.db, "forge/cloud")).toHaveLength(0);
    texts.push(got.text);
  }
  const done = f.snapshot();
  const again = await f.send(note("b-0", cases[0]![1]), { token });
  expect([again.status, again.text]).toEqual([404, texts[0]!]);
  const changed = await f.send(note("b-0"), { token });
  expect([changed.status, changed.code, changed.exit]).toEqual([
    409,
    "INPUT_CONFLICT",
    4,
  ]);
  // No receipt without a valid fresh request id, and none for a dry run.
  for (const [more, status] of [
    [{ requestId: "bad id!" }, 400],
    [{ dryRun: true }, 503],
  ] as const)
    expect(
      (await f.send(note("b-9", cases[0]![1], more), { token })).status,
    ).toBe(status);
  expect(f.snapshot()).toBe(done);
  // The longest body the schema allows is stored whole.
  const fits = await f.send(
    note("b-ok", { id: "forge-12", body: "é".repeat(65_536) }),
    { token },
  );
  expect([fits.status, fits.exit]).toEqual([200, 0]);
}, 60_000);

// issue.comments: the route and the real local handler read the same rows, clock and config.
const readNotes = (input: object, more = {}) => ({
  ...call,
  op: "issue.comments",
  input,
  ...more,
});
const noteRecord = (
  n: number,
  value: object = { id: "work-12", body: `c${n}` },
  id = "work-12",
) => ({
  namespace: "forge/work",
  key: `comment:${id}:${n}`,
  revision: 3,
  value,
  updatedAt: iso(start - 500),
  updatedBy: actor,
});
const suffixes = (result: unknown) =>
  (result as { records: { key: string }[] }).records.map((r) =>
    Number(r.key.split(":")[2]),
  );
// Issues 1 (acme), 3 (held by another session, no comments), 12 and 007 (old), and comments numbered 1, 2 and 10
// on issue 12 whose clocks and writers sort the other way round, one with a structured value. Issue 9 has comments but no issue.
async function noteRows() {
  const f = fixture();
  const token = await f.device();
  f.tables();
  f.put(stored({ prefix: "acme" }));
  f.put(stored({ id: "work-3" }), {}, "issue:work-3");
  f.put(stored({ id: "work-12" }), {}, "issue:work-12");
  f.put(stored({ id: "work-007", prefix: "old" }), {}, "issue:work-007");
  for (const [n, age] of [
    [10, 5000],
    [2, 3000],
    [1, 1000],
  ] as const)
    f.put(
      n === 2
        ? { id: "work-12", body: "é\n", tags: ["x", { y: [1] }] }
        : { id: "work-12", body: `c${n}` },
      {
        updatedAt: iso(start - age),
        updatedBy: { kind: "agent", id: `device-${n}` },
      },
      `comment:work-12:${n}`,
    );
  for (const key of [
    "comment:work-1:1",
    "comment:work-1:2",
    "comment:work-007:1",
    "comment:work-9:1",
  ])
    f.put({ id: key.split(":")[1], body: "other" }, {}, key);
  f.lease({ expiresAt: iso(start + 1000) }, "issue:work-3");
  return { f, token };
}

test("the cloud issue.comments agrees with the local handler on whole records, numeric order, aliases and missing issues, and reads write nothing", async () => {
  await withLocal(async (local) => {
    const { f, token } = await noteRows();
    const before = f.snapshot();
    const ids = [
      ...["forge-12", "FORGE-12", "work-12", "forge-1", "acme-1", "ACME-1"],
      ...["old-007", "forge-007", "forge-3"],
      ...["forge-9", "FORGE-9", "forge-7", "forge-0012", "zzz-1"],
    ];
    const outcomes: Record<string, unknown>[] = [];
    for (const [i, id] of ids.entries()) {
      const got = await f.send(readNotes({ id }), {
        token,
        via: i % 2 ? "direct" : createWorker(),
      });
      const want = local(f, { id }, { idPrefix: "forge" }, "issue.comments");
      const here = got.json.ok ? got.json.result : { code: got.code };
      expect([id, here]).toEqual([id, want]);
      if (got.json.ok)
        expect(got.json).toEqual({
          ok: true,
          op: "issue.comments",
          status: "OK",
          result: want,
          warnings: [],
        } as never);
      else if (got.code === "NOT_FOUND") {
        expect(got.json.error?.message).toBe(`Issue ${id} was not found`);
        // A missing issue is found before any comment is scanned.
        expect(got.touched).not.toContain(ROWS);
      }
      outcomes.push(here as Record<string, unknown>);
    }
    expect(outcomes.filter((o) => "records" in o)).toHaveLength(9);
    expect(outcomes.map((o) => ("code" in o ? o.code : "")).join()).toBe(
      ",,,,,,,,,NOT_FOUND,NOT_FOUND,NOT_FOUND,NOT_FOUND,INPUT_INVALID",
    );
    // Append numbers, never lexical order (1, 10, 2) or the clocks (10, 2, 1); other issues' comments stay out.
    expect(suffixes(outcomes[0])).toEqual([1, 2, 10]);
    expect(suffixes(outcomes[8])).toEqual([]);
    expect(outcomes[0]).toEqual({
      records: [
        {
          ...noteRecord(1),
          updatedAt: iso(start - 1000),
          updatedBy: { kind: "agent", id: "device-1" },
        },
        expect.objectContaining({
          value: { id: "work-12", body: "é\n", tags: ["x", { y: [1] }] },
        }),
        expect.objectContaining({ key: "comment:work-12:10" }),
      ],
    });
    expect(f.snapshot()).toBe(before);
  });
}, 60_000);

test("after A1 and B1 each append a comment, A1, A2 and B1 all read both in append order, as the local handler does", async () => {
  await withLocal(async (local) => {
    const f = fixture();
    f.tables();
    f.put(stored({ id: "work-12" }), {}, "issue:work-12");
    const a1 = await f.device(day, "laptop", "s1");
    const a2 = await f.device(day, "laptop", "s2");
    const b1 = await f.device(day, "tablet", "s1");
    for (const [id, token] of [
      ["w-1", a1],
      ["w-2", b1],
    ] as const)
      expect(
        (
          await f.send(note(id, { id: "forge-12", body: `from ${id}` }), {
            token,
          })
        ).status,
      ).toBe(200);
    const after = writes(f);
    const want = local(
      f,
      { id: "forge-12" },
      { idPrefix: "forge" },
      "issue.comments",
    );
    for (const token of [a1, a2, b1]) {
      const got = await f.send(readNotes({ id: "forge-12" }), { token });
      expect([got.status, got.json.result]).toEqual([200, want]);
      expect(got.text).not.toContain(token);
    }
    expect(
      (want as { records: { value: { body: string } }[] }).records.map(
        (r) => r.value.body,
      ),
    ).toEqual(["from w-1", "from w-2"]);
    expect(suffixes(want)).toEqual([1, 2]);
    // Every row, lease, receipt and event the writes left is unchanged by three reads.
    expect(writes(f)).toBe(after);
  });
}, 60_000);

test("comments need no lease, claim or show: another session's lease and a competing issue change nothing, and the lease table is never read", async () => {
  const { f, token } = await noteRows();
  f.put({ slots: [] }, {}, "slots:work-3");
  const s1 = await f.device(day, "laptop", "s1");
  const before = f.snapshot();
  for (const as of [token, s1])
    for (const [id, want] of [
      ["forge-3", []],
      ["forge-12", [1, 2, 10]],
    ] as [string, number[]][]) {
      const got = await f.send(readNotes({ id }), { token: as });
      expect([id, got.status, got.exit]).toEqual([id, 200, 0]);
      expect(suffixes(got.json.result)).toEqual(want);
      if (want.length === 0) expect(got.json.result).toEqual({ records: [] });
      expect(got.probes).toEqual([PRAGMA_TABLE, TOKENS, "state_records"]);
      expect(got.touched.filter((sql) => sql.includes("state_leases"))).toEqual(
        [],
      );
      expect(readCalls(got.touched)).toEqual([]);
    }
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("bad comments input is INPUT_INVALID with no scan, whatever the extra key names, and nothing is written", async () => {
  const { f, token } = await noteRows();
  const before = f.snapshot();
  const cases: [string, unknown, string][] = [
    ["no id", {}, commentNeedsId],
    ["an extra field", { id: "forge-12", extra: 1 }, commentNeedsId],
    ["limit zero", { id: "forge-12", limit: 0 }, commentNeedsId],
    ["cursor", { id: "forge-12", cursor: "c" }, "Invalid comments cursor"],
    ["offset", { id: "forge-12", offset: 1 }, commentNeedsId],
    ["an id that is not text", { id: 12 }, commentNeedsId],
    ["an empty id", { id: "" }, commentNeedsId],
    ["an id over 200 characters", { id: "f".repeat(201) }, commentNeedsId],
    ["an input that is not an object", [marker], commentNeedsId],
    ["an invalid id", { id: "forge-x" }, "Invalid issue id"],
    ["an unknown prefix", { id: "zzz-1" }, "Unknown issue id prefix"],
  ];
  for (const [name, input, message] of cases) {
    const got = await f.send(readNotes(input as object), { token });
    expect([
      name,
      got.status,
      got.code,
      got.exit,
      got.json.error?.message,
    ]).toEqual([name, 400, "INPUT_INVALID", 6, message]);
    expect(got.touched).not.toContain(ROWS);
    expect(got.text).not.toContain(marker);
  }
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("a comments read is refused for a session-bound token naming another session, and for another project, an owner header, an admin or an OAuth token, before any work read", async () => {
  const { f, token } = await begin();
  const s1 = await f.device(day, "laptop", "s1");
  const other = readNotes(
    { id: "forge-12" },
    { context: { actor, session: { id: marker } } },
  );
  const bad = await f.send(other, { token: s1 });
  refusal("session", bad, [403, "AUTH_DEVICE_MISMATCH", 1]);
  expect(bad.text).not.toContain(marker);
  expect(bad.text).not.toContain(s1);
  const kept = f.snapshot();
  for (const [name, options, direct] of [
    ["other project", { token, name: "other" }, true],
    ["owner header", { token, headers: { "X-Forge-Owner": "phone" } }, true],
    ["admin token", { token: vars.ADMIN_TOKEN }, true],
    ["OAuth token", { token: oauthToken }, false],
  ] as const)
    for (const via of direct
      ? (["direct", createWorker()] as const)
      : [createWorker()]) {
      const got = await f.send(readNotes({ id: "forge-12" }), {
        ...options,
        via,
      });
      expect([name, got.status, got.code, got.exit]).toEqual([
        name,
        403,
        "AUTH_FORBIDDEN",
        1,
      ]);
      expect(strayCalls(got.touched)).toEqual([]);
    }
  expect(f.snapshot()).toBe(kept);
}, 30_000);

test("a comments response is capped at 1 MiB of UTF-8 bytes, measured on the whole envelope", async () => {
  const cap = 1_048_576;
  const f = fixture();
  const token = await f.device();
  f.tables();
  f.put(stored({ id: "work-12" }), {}, "issue:work-12");
  const body = 'é"\n✓\\';
  const record = (pad: string) =>
    noteRecord(1, { id: "work-12", body: body + pad });
  const room =
    cap - bytesOf(envelope({ records: [record("")] }, "issue.comments"));
  for (const [delta, fits] of [
    [-1, true],
    [0, true],
    [1, false],
  ] as const) {
    const pad = "k".repeat(room + delta);
    f.db.run("DELETE FROM state_records WHERE key LIKE 'comment:%'");
    f.put({ id: "work-12", body: body + pad }, {}, "comment:work-12:1");
    const got = await f.send(readNotes({ id: "forge-12" }), { token });
    if (fits) {
      expect([got.status, got.bytes]).toEqual([200, cap + delta]);
      expect(got.json.result).toEqual({ records: [record(pad)] });
      expect(got.text).toBe(JSON.stringify(got.json));
    } else {
      expect([got.status, got.code, got.exit]).toEqual([503, "UNAVAILABLE", 1]);
      expect(got.json.error?.message).toBe("response too large");
      expect(got.text).not.toContain("records");
    }
  }
}, 60_000);

test("an issue over 10,000 comments is refused as UNAVAILABLE before any comment body is loaded, and one comment that fills the response cap is refused by it", async () => {
  const cap = 1_048_576;
  const budget = "Issue comments are over their read budget";
  const start12 = async () => {
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(stored({ id: "work-12" }), {}, "issue:work-12");
    f.put(stored(), {}, "issue:work-1");
    return { f, token };
  };
  const rows = async (count: number) => {
    const { f, token } = await start12();
    f.db.run(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO state_records(namespace,key,revision,body) SELECT 'forge/work','comment:work-12:'||i,3,json_object('namespace','forge/work','key','comment:work-12:'||i,'revision',3,'value',json_object('id','work-12','body',''),'updatedAt',?,'updatedBy',json_object('kind','agent','id','tester')) FROM n",
      [count, iso(start - 500)],
    );
    for (const n of [1, 2, 3, 4, 5])
      f.put({ id: "work-1", body: "" }, {}, `comment:work-1:${n}`);
    return f.send(readNotes({ id: "forge-12" }), { token });
  };
  const bytes = async (delta: number) => {
    const { f, token } = await start12();
    f.put({ id: "work-12", body: "" }, {}, "comment:work-12:1");
    // Another issue's comments, over the cap on their own, are not counted.
    for (const n of [1, 2])
      f.put(
        { id: "work-1", body: "k".repeat(1_900_000) },
        {},
        `comment:work-1:${n}`,
      );
    const { n } = f.db
      .query(
        "SELECT sum(length(CAST(body AS BLOB))) AS n FROM state_records WHERE key LIKE 'comment:work-12:%'",
      )
      .get() as { n: number };
    f.db.run(
      "UPDATE state_records SET body=replace(body,'\"body\":\"\"',?) WHERE key='comment:work-12:1'",
      ['"body":"' + "k".repeat(cap + delta - n) + '"'],
    );
    return f.send(readNotes({ id: "forge-12" }), { token });
  };
  for (const [name, got] of [
    ["10,001 rows", await rows(10_001)],
    ["1 MiB", await bytes(0)],
    ["1 MiB and one byte", await bytes(1)],
  ] as const) {
    expect([
      name,
      got.status,
      got.code,
      got.exit,
      got.json.error?.message,
    ]).toEqual([
      name,
      503,
      "UNAVAILABLE",
      1,
      name === "10,001 rows" ? budget : "response too large",
    ]);
    expect(
      got.touched.filter((sql) => sql.includes("CASE WHEN")).length,
      name,
    ).toBe(name === "10,001 rows" ? 1 : 2);
  }
}, 120_000);

test("a corrupt, mismatched or oversized stored comment is a fixed INTERNAL for the whole read, never a partial result", async () => {
  const good = { id: "work-12", body: "good-body" };
  const insert = (body: string) => (f: F) =>
    f.db.run(
      "INSERT INTO state_records(namespace,key,revision,body) VALUES ('forge/work','comment:work-12:3',3,?)",
      [body],
    );
  const cases: [string, (f: F) => void][] = [
    ["not JSON", insert("{")],
    ["not an object", insert("[]")],
    ["no wrapper", insert(JSON.stringify(good))],
    [
      "a record that fails StateRecord",
      (f) => f.put(good, { revision: "x" }, "comment:work-12:3"),
    ],
    [
      "another key",
      (f) => f.put(good, { key: "comment:work-12:9" }, "comment:work-12:3"),
    ],
    [
      "another namespace",
      (f) => f.put(good, { namespace: "forge/cloud" }, "comment:work-12:3"),
    ],
    [
      "over the 2 MiB record bound",
      (f) =>
        f.put(
          { id: "work-12", body: "k".repeat(2 * 1024 * 1024) },
          {},
          "comment:work-12:3",
        ),
    ],
  ];
  for (const [name, corrupt] of cases) {
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(stored({ id: "work-12" }), {}, "issue:work-12");
    for (const n of [1, 2]) f.put(good, {}, `comment:work-12:${n}`);
    corrupt(f);
    const before = f.snapshot();
    const got = await f.send(readNotes({ id: "forge-12" }), { token });
    expect([
      name,
      got.status,
      got.code,
      got.exit,
      got.json.error?.message,
    ]).toEqual([name, 500, "INTERNAL", 1, notValid]);
    expect(got.text).not.toContain("good-body");
    expect(f.snapshot()).toBe(before);
  }
}, 60_000);

// issue.links: the route and the real local handler read the same rows, clock and config.
const readLinks = (input: object, more = {}) => ({
  ...call,
  op: "issue.links",
  input,
  ...more,
});
const linkValue = (id: string, n: number) => ({
  id,
  relation: n % 2 ? "delivers" : "references",
  url: `https://e.example/${id}/${n}`,
});
const linkNumbers = (result: unknown) =>
  (result as { records: { key: string }[] }).records.map((r) =>
    Number(r.key.split(":")[2]),
  );
const budgetOfLinks = "Issue links are over their read budget";
// Issues 1 (acme, one link), 3 (no links), 12 (links 1 to 11, stored out of order, with clocks and writers that sort the
// other way round) and 007 (old, one link). Rows that look like issue 12's links and are not: its comment, another
// issue's link, issue 120's link, and link 99 under issue 12 in another namespace. Issue 9 has a link but no issue.
async function linkSeed() {
  const f = fixture();
  const token = await f.device();
  f.tables();
  f.put(stored({ prefix: "acme" }));
  for (const id of ["work-3", "work-12"])
    f.put(stored({ id }), {}, `issue:${id}`);
  f.put(stored({ id: "work-007", prefix: "old" }), {}, "issue:work-007");
  for (const n of [10, 2, 11, 1, 9, 3, 8, 4, 7, 5, 6])
    f.put(
      linkValue("work-12", n),
      {
        updatedAt: iso(start - n * 1000),
        updatedBy: { kind: "agent", id: `device-${n}` },
      },
      `link:work-12:${n}`,
    );
  for (const [id, n] of [
    ["work-1", 1],
    ["work-007", 1],
    ["work-9", 1],
    ["work-120", 1],
  ] as const)
    f.put(linkValue(id, n), {}, `link:${id}:${n}`);
  f.put({ id: "work-12", body: "note" }, {}, "comment:work-12:1");
  f.put(linkValue("work-12", 99), {}, "link:work-12:99", "forge/cloud");
  return { f, token };
}

test("the cloud issue.links agrees with the local handler on whole records, numeric order, aliases and missing issues, and reads write nothing", async () => {
  await withLocal(async (local) => {
    const { f, token } = await linkSeed();
    const before = f.snapshot();
    const ids = [
      ...["forge-12", "FORGE-12", "work-12", "forge-1", "acme-1", "ACME-1"],
      ...["old-007", "forge-007", "forge-3"],
      ...["forge-9", "FORGE-9", "forge-7", "forge-0012", "zzz-1"],
    ];
    const outcomes: Record<string, unknown>[] = [];
    for (const [i, id] of ids.entries()) {
      const got = await f.send(readLinks({ id }), {
        token,
        via: i % 2 ? "direct" : createWorker(),
      });
      const want = local(f, { id }, { idPrefix: "forge" }, "issue.links");
      const here = got.json.ok ? got.json.result : { code: got.code };
      expect([id, here]).toEqual([id, want]);
      if (got.json.ok)
        expect(got.json).toEqual({
          ok: true,
          op: "issue.links",
          status: "OK",
          result: want,
          warnings: [],
        } as never);
      else if (got.code === "NOT_FOUND") {
        expect([got.status, got.exit]).toEqual([404, 3]);
        expect(got.json.error?.message).toBe(`Issue ${id} was not found`);
        // A missing issue is found before any link is scanned.
        expect(got.touched).not.toContain(ROWS);
      }
      outcomes.push(here as Record<string, unknown>);
    }
    expect(outcomes.filter((o) => "records" in o)).toHaveLength(9);
    expect(outcomes.map((o) => ("code" in o ? o.code : "")).join()).toBe(
      ",,,,,,,,,NOT_FOUND,NOT_FOUND,NOT_FOUND,NOT_FOUND,INPUT_INVALID",
    );
    // Link numbers, never lexical order (1, 10, 11, 2) or the clocks (11 first); other rows stay out.
    expect(linkNumbers(outcomes[0])).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
    expect(linkNumbers(outcomes[3])).toEqual([1]);
    expect(linkNumbers(outcomes[8])).toEqual([]);
    expect(outcomes[8]).toEqual({ records: [] });
    expect((outcomes[0] as { records: unknown[] }).records[0]).toEqual({
      namespace: "forge/work",
      key: "link:work-12:1",
      revision: 3,
      value: linkValue("work-12", 1),
      updatedAt: iso(start - 1000),
      updatedBy: { kind: "agent", id: "device-1" },
    });
    expect(f.snapshot()).toBe(before);
  });
}, 60_000);

test("issue.links passes the envelope and context checks and is answered by the route, not refused", async () => {
  const { f, token, before } = await begin();
  const named = {
    actor,
    session: { id: "s1" },
    device: { id: "laptop" },
    project: { id: "p" },
  };
  for (const context of [{ actor }, named]) {
    const got = await f.send(
      { ...call, op: "issue.links", context },
      { token },
    );
    expect([got.status, got.code, got.exit]).toEqual([404, "NOT_FOUND", 3]);
    expect(got.json.error?.message).toBe("Issue forge-1 was not found");
    expect(got.probes).toEqual([PRAGMA_TABLE, TOKENS, "state_records"]);
  }
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("bad links input is INPUT_INVALID with no scan, whatever the extra key names, and nothing is written", async () => {
  const { f, token } = await linkSeed();
  const before = f.snapshot();
  const cases: [string, unknown, string][] = [
    ["no id", {}, needsId],
    ["an extra field", { id: "forge-12", extra: 1 }, needsId],
    ["limit", { id: "forge-12", limit: 1 }, needsId],
    ["cursor", { id: "forge-12", cursor: "c" }, needsId],
    ["an id that is not text", { id: 12 }, needsId],
    ["an empty id", { id: "" }, needsId],
    ["an input that is not an object", [marker], needsId],
    ["an invalid id", { id: "forge-x" }, "Invalid issue id"],
    ["an unknown prefix", { id: "zzz-1" }, "Unknown issue id prefix"],
  ];
  for (const [name, input, message] of cases) {
    const got = await f.send(readLinks(input as object), { token });
    expect([
      name,
      got.status,
      got.code,
      got.exit,
      got.json.error?.message,
    ]).toEqual([name, 400, "INPUT_INVALID", 6, message]);
    expect(got.touched).not.toContain(ROWS);
    expect(got.text).not.toContain(marker);
  }
  expect(f.snapshot()).toBe(before);
}, 30_000);

test("an issue over 10,000 links or 1 MiB of them is refused as UNAVAILABLE before any body is loaded, and other issues' links are not counted", async () => {
  const start12 = async () => {
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(stored({ id: "work-12" }), {}, "issue:work-12");
    f.put(stored(), {}, "issue:work-1");
    f.put(
      { ...linkValue("work-1", 1), url: `https://h/${"k".repeat(2_000_000)}` },
      {},
      "link:work-1:1",
    );
    return { f, token };
  };
  const count = async () => {
    const { f, token } = await start12();
    f.db.run(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO state_records(namespace,key,revision,body) SELECT 'forge/work','link:work-12:'||i,3,json_object('namespace','forge/work','key','link:work-12:'||i,'revision',3,'value',json_object('id','work-12','relation','x','url','https://h'),'updatedAt',?,'updatedBy',json_object('kind','agent','id','tester')) FROM n",
      [10_001, iso(start - 500)],
    );
    expect(
      f.db
        .query(
          "SELECT count(*) AS n FROM state_records WHERE key LIKE 'link:work-12:%'",
        )
        .get(),
    ).toEqual({ n: 10_001 });
    return f.send(readLinks({ id: "forge-12" }), { token });
  };
  const bytes = async () => {
    const { f, token } = await start12();
    for (const n of [1, 2])
      f.put(
        { ...linkValue("work-12", n), url: `https://h/${"k".repeat(600_000)}` },
        {},
        `link:work-12:${n}`,
      );
    return f.send(readLinks({ id: "forge-12" }), { token });
  };
  for (const [name, got] of [
    ["10,001 rows", await count()],
    ["two rows over 1 MiB together", await bytes()],
  ] as const) {
    expect([
      name,
      got.status,
      got.code,
      got.exit,
      got.json.error?.message,
      got.touched.includes(ROWS),
    ]).toEqual([name, 503, "UNAVAILABLE", 1, budgetOfLinks, false]);
  }
}, 120_000);

test("a corrupt, mismatched or oversized stored link is a fixed INTERNAL for the whole read, never a partial result", async () => {
  const good = linkValue("work-12", 3);
  const at = "link:work-12:3";
  const pristine = JSON.stringify({
    namespace: "forge/work",
    key: at,
    revision: 3,
    value: good,
    updatedAt: iso(start - 500),
    updatedBy: actor,
  });
  const insert = (body: string) => (f: F) =>
    f.db.run(
      "INSERT INTO state_records(namespace,key,revision,body) VALUES ('forge/work',?,3,?)",
      [at, body],
    );
  const cases: [string, (f: F) => void][] = [
    ["not JSON", insert("{")],
    ["not an object", insert("[]")],
    ["no wrapper", insert(JSON.stringify(good))],
    [
      "a record that fails StateRecord",
      (f) => f.put(good, { revision: "x" }, at),
    ],
    ["another key", (f) => f.put(good, { key: "link:work-12:9" }, at)],
    ["another namespace", (f) => f.put(good, { namespace: "forge/cloud" }, at)],
    [
      "over the 2 MiB record bound",
      (f) =>
        f.put(
          { ...good, url: `https://h/${"k".repeat(2 * 1024 * 1024)}` },
          {},
          at,
        ),
    ],
  ];
  for (const [name, corrupt] of cases) {
    const f = fixture();
    const token = await f.device();
    f.tables();
    f.put(stored({ id: "work-12" }), {}, "issue:work-12");
    for (const n of [1, 2])
      f.put(linkValue("work-12", n), {}, `link:work-12:${n}`);
    corrupt(f);
    // Read back the tampered row: three rows are scanned, and the one at the third key is not the good record.
    const row = f.db
      .query(
        "SELECT body FROM state_records WHERE namespace='forge/work' AND key=?",
      )
      .get(at) as { body: string } | null;
    expect([name, row === null]).toEqual([name, false]);
    expect([name, row?.body === pristine]).toEqual([name, false]);
    const scanned = f.db
      .query(
        "SELECT count(*) AS n FROM state_records WHERE namespace='forge/work' AND key LIKE 'link:work-12:%'",
      )
      .get();
    expect([name, scanned]).toEqual([name, { n: 3 }]);
    const before = f.snapshot();
    const got = await f.send(readLinks({ id: "forge-12" }), { token });
    expect([
      name,
      got.status,
      got.code,
      got.exit,
      got.json.error?.message,
    ]).toEqual([name, 500, "INTERNAL", 1, notValid]);
    expect(got.text).not.toContain("e.example");
    expect(f.snapshot()).toBe(before);
  }
}, 60_000);

// issue.update: the route and the real local handler start from the same rows, clock, config and held lease.
const holder = { actor, session: { id: "s1", device: "laptop" } };
const leased = { actor, session: { id: "s1" }, leaseGeneration: 2 };
const patch = (over: object = {}) => ({
  id: "forge-12",
  expectRevision: 3,
  title: "Edited",
  ...over,
});
const revise = (id: string, input: object = patch(), more = {}) =>
  make(id, input, { op: "issue.update", context: leased, ...more });
const issueRow = (f: F, key = "issue:work-12") =>
  rowsOf(f.db, "forge/work").find((r) => r.key === key);
const leasesOf = (f: F) =>
  JSON.stringify(f.db.query("SELECT * FROM state_leases").all());
const work = (f: F) =>
  JSON.stringify([rowsOf(f.db, "forge/work"), eventsOf(f.db, "forge/work")]);
const unsupported = "not supported in cloud yet";
// createRows, plus issue 20 (a kind, a parent and a dependency); issues 1, 12 and 20 are held by laptop session s1 at generation 2.
async function updateRows() {
  const rows = await createRows();
  rows.f.put(
    stored({
      id: "work-20",
      kind: "bug",
      parent: "work-1",
      dependsOn: ["work-12"],
    }),
    {},
    "issue:work-20",
  );
  for (const n of [1, 12, 20]) rows.f.lease({ holder }, `issue:work-${n}`);
  return rows;
}
// The real local issue.update against `twin`, as session s1 on `device` holding `generation`.
function localUpdate(
  twin: Database,
  f: F,
  requestId: string,
  input: object,
  who: { generation?: number; device?: string } = {},
): { result?: unknown; error?: unknown } {
  const handlers = require(
    resolve(import.meta.dirname, "../../src/blocks/work/entry.cts"),
  ) as Record<string, Handler>;
  try {
    return {
      result: handlers["issue.update"]!({
        input,
        config: { idPrefix: "forge" },
        services: {
          state: createStateClient({
            owner: new StateOwner(sqlOf(twin), { now: f.now }),
            namespace: "forge/work",
            context: {
              variant: "leased",
              leaseMode: "held",
              actor,
              session: { id: "s1", device: who.device ?? "laptop" },
              project: { id: "p" },
              leaseGeneration: who.generation ?? 2,
            },
            write: true,
            requestId,
          }),
        },
      }),
    };
  } catch (error) {
    return { error: (error as { error?: unknown }).error ?? String(error) };
  }
}

test("the cloud issue.update agrees with the local handler on whole results, rows and events, aliases and kept graph", async () => {
  await withLocal(async () => {
    const { f, token } = await updateRows();
    const twin = Database.deserialize(f.db.serialize());
    const touched = ["issue:work-1", "issue:work-12", "issue:work-20"];
    const others = () =>
      JSON.stringify(
        rowsOf(f.db, "forge/work").filter((r) => !touched.includes(r.key)),
      );
    const eligible = async () =>
      idsOf(
        (await f.send({ ...readyCall, input: {} }, { token })).json
          .result as Listed,
      );
    const before = [others(), leasesOf(f), await eligible()];
    const cases: [string, object][] = [
      ["u-0", patch()],
      ["u-1", patch({ expectRevision: 4, body: 'é\n"x"', labels: ["x", "y"] })],
      ["u-2", patch({ id: "acme-1", title: "Historical" })],
      ["u-3", patch({ id: "FORGE-1", labels: [], expectRevision: 4 })],
      [
        "u-4",
        patch({ id: "work-12", title: "t".repeat(500), expectRevision: 5 }),
      ],
      ["u-5", patch({ id: "forge-20", title: "Graph kept" })],
      [
        "u-6",
        patch({
          expectRevision: 6,
          expectedFiles: ["src/./planned-*.ts"],
          actualFiles: ["src//delivered.ts"],
          filesAt: "0123456789abcdef0123456789abcdef01234567",
        }),
      ],
      ["u-7", { id: "forge-12", expectRevision: 7 }],
    ];
    for (const [i, [requestId, input]] of cases.entries()) {
      const got = await f.send(revise(requestId, input), {
        token,
        via: i % 2 ? "direct" : createWorker(),
      });
      const want = localUpdate(twin, f, requestId, input);
      expect([requestId, got.status, got.exit]).toEqual([requestId, 200, 0]);
      expect(got.json).toEqual({
        ok: true,
        op: "issue.update",
        status: "OK",
        result: want.result,
        warnings: [],
      } as never);
    }
    expect(eventsOf(f.db, "forge/work")).toEqual(eventsOf(twin, "forge/work"));
    expect(rowsOf(f.db, "forge/work")).toEqual(rowsOf(twin, "forge/work"));
    expect(eventsOf(f.db, "forge/work")).toHaveLength(cases.length);
    expect(rowsOf(f.db, "forge/cloud")).toHaveLength(cases.length);
    // Issue 20 keeps its kind, parent and dependency; the live lease stays and is shown.
    const graph = JSON.parse(issueRow(f, "issue:work-20")!.body) as {
      value: object;
    };
    expect(graph.value).toMatchObject({
      title: "Graph kept",
      kind: "bug",
      parent: "work-1",
      dependsOn: ["work-12"],
    });
    expect([others(), leasesOf(f), await eligible()]).toEqual(before);
  });
}, 60_000);

test("a stale expectRevision is REVISION_CONFLICT with the local code and message, and the issue is untouched", async () => {
  await withLocal(async () => {
    const { f, token } = await updateRows();
    const twin = Database.deserialize(f.db.serialize());
    const before = writes(f);
    for (const [name, expectRevision] of [
      ["lower", 2],
      ["higher", 4],
      ["much higher", 99],
    ] as const) {
      const input = patch({ expectRevision });
      const got = await f.send(revise(`s-${expectRevision}`, input), { token });
      const want = localUpdate(twin, f, `s-${expectRevision}`, input);
      expect([name, got.status, got.code, got.exit]).toEqual([
        name,
        409,
        "REVISION_CONFLICT",
        4,
      ]);
      expect([name, got.json.error]).toEqual([name, want.error as never]);
      expect([name, writes(f)]).toEqual([name, before]);
      // Like every refusal thrown inside the write, it is not recorded: a retry runs again and refuses the same.
      const again = await f.send(revise(`s-${expectRevision}`, input), {
        token,
      });
      expect([name, again.text]).toEqual([name, got.text]);
      expect([name, writes(f)]).toEqual([name, before]);
    }
  });
}, 60_000);

test("a missing, zero or invalid expectRevision, a missing issue and bad input write nothing, record one refusal per fresh request id and replay unchanged", async () => {
  const { f, token } = await updateRows();
  const before = work(f);
  const bad = [400, "INPUT_INVALID", 6] as const;
  const gone = [404, "NOT_FOUND", 3] as const;
  const cases: [string, object, readonly [number, string, number]][] = [
    ["no revision", { id: "forge-12", title: "x" }, bad],
    ["zero revision", patch({ expectRevision: 0 }), bad],
    ["negative revision", patch({ expectRevision: -1 }), bad],
    ["fractional revision", patch({ expectRevision: 1.5 }), bad],
    ["revision as text", patch({ expectRevision: "3" }), bad],
    ["unknown key", patch({ extra: marker }), bad],
    ["caller key", patch({ key: "issue:work-1" }), bad],
    ["empty title", patch({ title: "" }), bad],
    ["long title", patch({ title: "t".repeat(501) }), bad],
    ["long body", patch({ body: "b".repeat(65_537) }), bad],
    ["repeated label", patch({ labels: ["a", "a"] }), bad],
    ["malformed id", patch({ id: "nope" }), bad],
    ["unknown prefix", patch({ id: "zzz-1" }), bad],
    ["no id", { expectRevision: 3, title: "x" }, bad],
    ["absent issue", patch({ id: "forge-99" }), gone],
    ["absent historical", patch({ id: "old-99" }), gone],
  ];
  const texts: string[] = [];
  for (const [i, [name, input, want]] of cases.entries()) {
    const got = await f.send(revise(`b-${i}`, input), { token });
    expect([name, got.status, got.code, got.exit]).toEqual([name, ...want]);
    expect(JSON.stringify(got.json)).not.toContain(marker);
    expect([name, work(f)]).toEqual([name, before]);
    expect(receiptOf(f, `b-${i}`)).toMatchObject({
      outcome: "refused",
      result: got.json.error,
    });
    expect(commandRows(f.db)).toHaveLength(i + 1);
    expect(eventsOf(f.db, "forge/cloud")).toHaveLength(0);
    texts.push(got.text);
  }
  const done = f.snapshot();
  const again = await f.send(revise("b-0", cases[0]![1]), { token });
  expect([again.status, again.text]).toEqual([400, texts[0]!]);
  const changed = await f.send(revise("b-0"), { token });
  expect([changed.status, changed.code, changed.exit]).toEqual([
    409,
    "INPUT_CONFLICT",
    4,
  ]);
  // No receipt without a valid fresh request id, and none for a dry run.
  for (const [more, status] of [
    [{ requestId: "bad id!" }, 400],
    [{ dryRun: true }, 503],
  ] as const)
    expect(
      (await f.send(revise("b-9", cases[0]![1], more), { token })).status,
    ).toBe(status);
  expect(f.snapshot()).toBe(done);
  // The longest title and body the schema allows are stored whole.
  const fits = await f.send(
    revise("b-ok", patch({ title: "t".repeat(500), body: "é".repeat(65_536) })),
    { token },
  );
  expect([fits.status, fits.exit]).toEqual([200, 0]);
}, 60_000);

test("kind, parent and dependsOn are refused as unsupported, recorded once for a fresh request id and never dropped", async () => {
  const { f, token } = await updateRows();
  const before = work(f);
  const cases = [
    { kind: "bug" },
    { parent: "forge-1" },
    { parent: null },
    { dependsOn: ["forge-1"] },
    { dependsOn: [] },
    { kind: "task", parent: "forge-1", dependsOn: ["forge-4"] },
  ];
  const texts: string[] = [];
  for (const [i, extra] of cases.entries()) {
    const got = await f.send(revise(`g-${i}`, patch(extra)), { token });
    expect([got.status, got.code, got.exit]).toEqual([400, "INPUT_INVALID", 6]);
    expect(got.json.error?.message).toContain(unsupported);
    expect(work(f)).toBe(before);
    expect(receiptOf(f, `g-${i}`)).toMatchObject({
      outcome: "refused",
      result: got.json.error,
    });
    expect(commandRows(f.db)).toHaveLength(i + 1);
    expect(eventsOf(f.db, "forge/cloud")).toHaveLength(0);
    texts.push(got.text);
  }
  const done = f.snapshot();
  const again = await f.send(revise("g-0", patch({ kind: "bug" })), { token });
  expect([again.status, again.text]).toEqual([400, texts[0]!]);
  for (const more of [{ requestId: "bad id!" }, { dryRun: true }])
    await f.send(revise("g-9", patch({ kind: "bug" }), more), { token });
  expect(f.snapshot()).toBe(done);
}, 60_000);

test("a caller that does not hold the live lease generation is refused with the local lease code, and nothing is written", async () => {
  await withLocal(async () => {
    const at = (over: object) => (f: F) =>
      f.lease({ holder, ...over }, "issue:work-12");
    const sessionOf = (device: string, id = "s1") => ({
      holder: { actor, session: { id, device } },
    });
    const none = () => {};
    const cases: [string, (f: F) => void, object, string][] = [
      [
        "no lease",
        (f) =>
          f.db.run("DELETE FROM state_leases WHERE subject='issue:work-12'"),
        {},
        "laptop",
      ],
      ["another device", at(sessionOf("tablet")), {}, "laptop"],
      ["another session", at(sessionOf("laptop", "s2")), {}, "laptop"],
      ["older generation", none, { leaseGeneration: 1 }, "laptop"],
      ["newer generation", none, { leaseGeneration: 3 }, "laptop"],
      ["expired", at({ expiresAt: iso(start - 1) }), {}, "laptop"],
      ["exactly at expiry", at({ expiresAt: iso(start) }), {}, "laptop"],
      ["released", at({ releasedAt: iso(start - 10) }), {}, "laptop"],
      ["another device's token", none, {}, "tablet"],
    ];
    for (const [name, setup, over, who] of cases) {
      const { f, token: laptop } = await updateRows();
      const token = who === "laptop" ? laptop : await f.device(day, who);
      setup(f);
      const twin = Database.deserialize(f.db.serialize());
      const before = writes(f);
      const context = { ...leased, ...over };
      const got = await f.send(revise("f-1", patch(), { context }), { token });
      const want = localUpdate(twin, f, "f-1", patch(), {
        generation: context.leaseGeneration,
        device: who,
      });
      expect([name, got.status, got.exit]).toEqual([name, 409, 4]);
      expect(want.error).toBeDefined();
      expect([name, got.json.error]).toEqual([name, want.error as never]);
      expect([name, writes(f)]).toEqual([name, before]);
      const again = await f.send(revise("f-1", patch(), { context }), {
        token,
      });
      expect([name, again.text]).toEqual([name, got.text]);
      expect([name, writes(f)]).toEqual([name, before]);
    }
    // No refusal receipt blocks a retry once the caller holds the lease again.
    {
      const { f, token } = await updateRows();
      f.db.run("DELETE FROM state_leases WHERE subject='issue:work-12'");
      expect((await f.send(revise("f-3"), { token })).code).toBe(
        "LEASE_NOT_HELD",
      );
      f.lease({ holder }, "issue:work-12");
      const retry = await f.send(revise("f-3"), { token });
      expect([retry.status, retry.json.result]).toMatchObject([
        200,
        { title: "Edited" },
      ]);
    }
    // The device is the token's: a body that names another one is refused outright.
    const { f, token } = await updateRows();
    const before = writes(f);
    const named = await f.send(
      revise("f-2", patch(), {
        context: { ...leased, session: { id: "s1", device: "tablet" } },
      }),
      { token },
    );
    expect([named.status, named.code]).toEqual([403, "AUTH_DEVICE_MISMATCH"]);
    expect(writes(f)).toBe(before);
  });
}, 120_000);

test("the shared write path takes a project context for create and comment and a leased one for update and claim, and refuses the other as INTERNAL", async () => {
  const { f } = await updateRows();
  const db = sqlOf(f.db);
  const owner = new StateOwner(db, { now: f.now });
  const project = { variant: "project", actor, project: { id: "p" } } as const;
  const lease = {
    variant: "leased",
    leaseMode: "held",
    actor,
    session: { id: "s1", device: "laptop" },
    project: { id: "p" },
    leaseGeneration: 2,
  } as const;
  const before = f.snapshot();
  for (const [op, run, context, want] of [
    ["issue.create", createIssue, lease, "project"],
    ["issue.comment", commentIssue, lease, "project"],
    ["issue.update", updateIssue, project, "leased"],
    ["issue.dep", depIssue, project, "leased"],
    ["issue.link", linkIssue, project, "leased"],
    ["issue.close", closeIssue, project, "leased"],
    ["issue.claim", claimIssue, project, "leased"],
    ["issue.renew", renewIssue, project, "leased"],
    ["issue.release", releaseIssue, project, "leased"],
  ] as const) {
    expect(() =>
      run(db, owner, {
        requestId: "x-1",
        input: {},
        context,
        device: "laptop",
        prefix: "forge",
        principal: receiptPrincipal,
        recheck: () => {},
        expiresAt: start + day,
      }),
    ).toThrow(`${op} needs a ${want} context`);
  }
  // A claim takes an acquire context: a held one is refused after the input is read, and writes nothing.
  expect(() =>
    claimIssue(db, owner, {
      requestId: "x-2",
      input: { id: "forge-12" },
      context: lease,
      device: "laptop",
      prefix: "forge",
      principal: receiptPrincipal,
      recheck: () => {},
      expiresAt: start + day,
    }),
  ).toThrow("issue.claim needs an acquire lease context");
  // Renew and release take a held context: an acquire one is refused after the input is read, and writes nothing.
  for (const [op, run] of [
    ["issue.renew", renewIssue],
    ["issue.release", releaseIssue],
  ] as const)
    expect(() =>
      run(db, owner, {
        requestId: "x-3",
        input: { id: "forge-12" },
        context: { ...lease, leaseMode: "acquire" } as never,
        device: "laptop",
        prefix: "forge",
        principal: receiptPrincipal,
        recheck: () => {},
        expiresAt: start + day,
      }),
    ).toThrow(`${op} needs a held lease context`);
  expect(f.snapshot()).toBe(before);
}, 30_000);

// issue.claim: the route and the real local handler start from the same rows, clock, config and holder.
const claim = (id: string, input: object = { id: "forge-12" }, more = {}) =>
  make(id, input, {
    op: "issue.claim",
    context: { actor, session: { id: "s1" } },
    ...more,
  });
const asSession = (id: string) => ({ context: { actor, session: { id } } });
const leasesIn = (db: Database) =>
  JSON.stringify(db.query("SELECT * FROM state_leases ORDER BY subject").all());
const requestsIn = (db: Database) =>
  JSON.stringify(
    db
      .query("SELECT * FROM state_requests ORDER BY namespace, request_id")
      .all(),
  );
// createRows, with issue 4 held by laptop session s1 until start + 1, plus issue 20 (blocked by 21, open with an
// expired lease nobody released, by the absent 99, and by 22, closed and so no blocker), 23 closed, 24, 25 and 26
// with a live, an expired and a malformed cleanup reservation, 27 with an expired lease, 28 (blocked and held by
// laptop session s2), a live reservation on the absent issue 98, and 29 and 30 as a competing and a collaborative issue.
async function claimRows() {
  const rows = await createRows();
  const { f } = rows;
  const issue = (n: number, over: object = {}) =>
    f.put(stored({ id: `work-${n}`, ...over }), {}, `issue:work-${n}`);
  f.lease({ holder, expiresAt: iso(start + 1) }, "issue:work-4");
  issue(20, { dependsOn: ["work-21", "work-99", "work-22"] });
  issue(28, { dependsOn: ["work-99"] });
  for (const n of [21, 24, 25, 26, 27]) issue(n);
  for (const n of [22, 23]) issue(n, { status: "closed" });
  f.lease({ holder, expiresAt: iso(start - 1) }, "issue:work-21");
  f.lease({ expiresAt: iso(start - 1) }, "issue:work-27");
  const other = { actor, session: { id: "s2", device: "laptop" } };
  f.lease({ holder: other, expiresAt: iso(start + 1) }, "issue:work-28");
  for (const n of [29, 30]) issue(n);
  f.put({ count: 1 }, {}, "slots:work-29");
  f.put({ holder }, {}, "participant:work-30:1");
  for (const [n, expiresAt] of [
    [24, iso(start + 5000)],
    [25, iso(start - 1)],
    [26, "junk"],
    [98, iso(start + 5000)],
  ] as const)
    f.put({ expiresAt }, {}, `cleanup:work-${n}`);
  return rows;
}
// The real local issue.claim against `twin`, as session s1 on the laptop unless given, with the runtime's own refusals.
function localClaim(
  twin: Database,
  f: F,
  requestId: string,
  input: object,
  who: { session?: string; device?: string } = {},
): { result?: unknown; error?: unknown } {
  const had = "fail" in globals,
    previous = globals.fail;
  globals.fail = refuse;
  try {
    const handlers = require(
      resolve(import.meta.dirname, "../../src/blocks/work/entry.cts"),
    ) as Record<string, Handler>;
    return {
      result: handlers["issue.claim"]!({
        input,
        config: { idPrefix: "forge" },
        services: {
          state: createStateClient({
            owner: new StateOwner(sqlOf(twin), { now: f.now }),
            namespace: "forge/work",
            context: {
              variant: "leased",
              leaseMode: "acquire",
              actor,
              session: {
                id: who.session ?? "s1",
                device: who.device ?? "laptop",
              },
              project: { id: "p" },
            },
            write: true,
            // Match the cloud's actual acquisition ID; parity still compares every event and row.
            requestId: f.receiptKey(requestId).slice("request:".length),
          }),
        },
      }),
    };
  } catch (error) {
    return { error: (error as { error?: unknown }).error ?? String(error) };
  } finally {
    if (had) globals.fail = previous;
    else delete globals.fail;
  }
}
// The cloud refusal is the local one without its repair text, which names options the cloud does not take.
const withoutRepair = (error: unknown) => {
  const { repair: _repair, ...rest } = error as Record<string, unknown>;
  return rest;
};
const readyIds = async (f: F, token: string) =>
  idsOf(
    (await f.send({ ...readyCall, input: {} }, { token })).json
      .result as Listed,
  ).split(",");
// Releases issue `n` at `generation` through the raw lease route, as session s1 on the token's device.
const release = (f: F, token: string, n: number, generation: number) =>
  f.send(
    {
      subject: `issue:work-${n}`,
      holder: { actor, session: { id: "s1" } },
      generation,
      requestId: `rel-${n}-${generation}`,
    },
    { token, path: "release" },
  );

// issue.renew and issue.release: the same rows, clock, config and held lease, for the route and the local handlers.
const renewal = (id: string, input: object = { id: "forge-12" }, more = {}) =>
  make(id, input, { op: "issue.renew", context: leased, ...more });
const giveUp = (id: string, input: object = { id: "forge-12" }, more = {}) =>
  make(id, input, { op: "issue.release", context: leased, ...more });
// The real local handler for `op` against `twin`, as session s1 on the laptop holding generation 2 unless given.
const heldServices = (
  twin: Database,
  f: F,
  requestId: string,
  who: { generation?: number; session?: string },
) => ({
  state: createStateClient({
    owner: new StateOwner(sqlOf(twin), { now: f.now }),
    namespace: "forge/work",
    context: {
      variant: "leased",
      leaseMode: "held",
      actor,
      session: { id: who.session ?? "s1", device: "laptop" },
      project: { id: "p" },
      leaseGeneration: who.generation ?? 2,
    },
    write: true,
    requestId,
  }),
});
function localLease(
  op:
    | "issue.renew"
    | "issue.release"
    | "issue.dep"
    | "issue.link"
    | "issue.update"
    | "issue.comment"
    | "issue.show",
  twin: Database,
  f: F,
  requestId: string,
  input: object,
  who: { generation?: number; session?: string } = {},
): { result?: unknown; error?: unknown } {
  const had = "fail" in globals,
    previous = globals.fail;
  globals.fail = refuse;
  try {
    const handlers = require(
      resolve(import.meta.dirname, "../../src/blocks/work/entry.cts"),
    ) as Record<string, Handler>;
    return {
      result: handlers[op]!({
        input,
        config: { idPrefix: "forge" },
        services: heldServices(twin, f, requestId, who),
      }),
    };
  } catch (error) {
    return { error: (error as { error?: unknown }).error ?? String(error) };
  } finally {
    if (had) globals.fail = previous;
    else delete globals.fail;
  }
}
// The real local issue.close, which is async, as localLease runs the others.
async function localClose(
  twin: Database,
  f: F,
  requestId: string,
  input: object,
  who: { generation?: number; session?: string } = {},
): Promise<{ result?: unknown; error?: unknown }> {
  const had = "fail" in globals,
    previous = globals.fail;
  globals.fail = refuse;
  try {
    const handlers = require(
      resolve(import.meta.dirname, "../../src/blocks/work/entry.cts"),
    ) as Record<string, Handler>;
    return {
      result: await handlers["issue.close"]!({
        input,
        config: { idPrefix: "forge" },
        services: heldServices(twin, f, requestId, who),
      }),
    };
  } catch (error) {
    return { error: (error as { error?: unknown }).error ?? String(error) };
  } finally {
    if (had) globals.fail = previous;
    else delete globals.fail;
  }
}

// issue.dep: the route and the real local handler start from the same rows, clock, config and held lease.
const depIn = (over: object = {}) => ({
  id: "forge-12",
  target: "forge-1",
  action: "add",
  expectRevision: 3,
  ...over,
});
const depCall = (id: string, input: object = depIn(), more = {}) =>
  make(id, input, { op: "issue.dep", context: leased, ...more });
const pile = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `work-${from + i}`);
// fenceRows, plus held open issues 40 (41 depends on it), 45 (43 depends on 44, 44 on 45), 46 (on 12), 47 (on the
// absent 99), 51 (on 99 and 1) and 52; 100 to 355 open; and held 48 and 49 on 100 to 355 (256) and 100 to 354 (255).
async function depRows() {
  const rows = await fenceRows();
  const { f } = rows;
  const put = (n: number, over: object = {}, held = false) => {
    f.put(stored({ id: `work-${n}`, ...over }), {}, `issue:work-${n}`);
    if (held) f.lease({ holder }, `issue:work-${n}`);
  };
  put(40, {}, true);
  put(41, { dependsOn: ["work-40"] });
  put(43, { dependsOn: ["work-44"] });
  put(44, { dependsOn: ["work-45"] });
  put(45, {}, true);
  put(46, { dependsOn: ["work-12"] }, true);
  put(47, { dependsOn: ["work-99"] }, true);
  put(51, { dependsOn: ["work-99", "work-1"] }, true);
  put(52, {}, true);
  for (let n = 100; n < 356; n++) put(n);
  put(48, { dependsOn: pile(100, 355) }, true);
  put(49, { dependsOn: pile(100, 354) }, true);
  return rows;
}

test("the cloud issue.dep agrees with the local handler on whole results, rows, leases and events, for adds, removes, repeats, aliases, a dangling removal and the 256th dependency", async () => {
  const { f, token } = await depRows();
  const twin = Database.deserialize(f.db.serialize());
  const cases: [string, object][] = [
    ["d-0", depIn()],
    ["d-1", depIn({ id: "forge-20", target: "forge-12" })],
    ["d-2", depIn({ id: "forge-1", target: "forge-4", action: "remove" })],
    ["d-3", depIn({ id: "forge-46", target: "forge-12", action: "remove" })],
    ["d-4", depIn({ id: "acme-40", target: "old-4" })],
    ["d-5", depIn({ id: "FORGE-45", target: "WORK-12" })],
    ["d-6", depIn({ id: "work-52", target: "Acme-1" })],
    ["d-7", depIn({ id: "forge-47", target: "forge-99", action: "remove" })],
    ["d-8", depIn({ id: "forge-49", target: "forge-12" })],
  ];
  const touched = [12, 20, 1, 46, 40, 45, 52, 47, 49].map(
    (n) => `issue:work-${n}`,
  );
  const others = () =>
    JSON.stringify(
      rowsOf(f.db, "forge/work").filter((r) => !touched.includes(r.key)),
    );
  const before = [others(), leasesIn(f.db)];
  for (const [i, [requestId, input]] of cases.entries()) {
    const got = await f.send(depCall(requestId, input), {
      token,
      via: i % 2 ? "direct" : createWorker(),
    });
    const want = localLease("issue.dep", twin, f, requestId, input);
    expect([requestId, got.status, got.exit]).toEqual([requestId, 200, 0]);
    expect(got.json).toEqual({
      ok: true,
      op: "issue.dep",
      status: "OK",
      result: want.result,
      warnings: [],
    } as never);
  }
  expect(eventsOf(f.db, "forge/work")).toEqual(eventsOf(twin, "forge/work"));
  expect(eventsOf(f.db, "forge/work")).toHaveLength(cases.length);
  expect(rowsOf(f.db, "forge/work")).toEqual(rowsOf(twin, "forge/work"));
  expect(rowsOf(f.db, "forge/cloud")).toHaveLength(cases.length);
  expect([others(), leasesIn(f.db)]).toEqual(before);
  const row = (n: number) =>
    (
      JSON.parse(issueRow(f, `issue:work-${n}`)!.body) as {
        value: { dependsOn: string[] };
      }
    ).value.dependsOn;
  expect([row(12), row(46), row(47)]).toEqual([["work-1"], [], []]);
  expect(row(49)).toHaveLength(256);
}, 60_000);

test("an added dependency blocks its issue until it is removed, and a removed one makes it eligible again", async () => {
  const { f, token } = await depRows();
  const free = () =>
    f.db.run("DELETE FROM state_leases WHERE subject='issue:work-12'");
  const hold = () => f.lease({ holder }, "issue:work-12");
  const ready = () => readyIds(f, token);
  free();
  expect(await ready()).toContain("12");
  hold();
  expect((await f.send(depCall("e-1"), { token })).status).toBe(200);
  free();
  expect(await ready()).not.toContain("12");
  hold();
  const removed = await f.send(
    depCall("e-2", depIn({ action: "remove", expectRevision: 4 })),
    { token },
  );
  expect(removed.status).toBe(200);
  free();
  expect(await ready()).toContain("12");
}, 60_000);

test("issue.dep refuses a missing target, a cycle, a self dependency, the 257th dependency, a stale revision and every lease the caller does not hold with the local code and message, writes nothing and records nothing, so a retry runs again", async () => {
  const { f, token } = await depRows();
  const twin = Database.deserialize(f.db.serialize());
  const before = writes(f);
  const gone = [404, "NOT_FOUND", 3] as const;
  const clash = [409, "INPUT_CONFLICT", 4] as const;
  const held = [409, "LEASE_NOT_HELD", 4] as const;
  const stale = [409, "LEASE_STALE", 4] as const;
  type Who = { generation?: number; session?: string };
  const refusals: [string, object, Who, readonly [number, string, number]][] = [
    ["missing target", depIn({ target: "forge-99" }), {}, gone],
    ["missing target, as written", depIn({ target: "FORGE-99" }), {}, gone],
    [
      "removal while another dependency is missing",
      depIn({ id: "forge-51", target: "forge-1", action: "remove" }),
      {},
      gone,
    ],
    ["direct cycle", depIn({ id: "forge-40", target: "forge-41" }), {}, clash],
    ["longer cycle", depIn({ id: "forge-45", target: "forge-43" }), {}, clash],
    ["self dependency", depIn({ target: "forge-12" }), {}, clash],
    [
      "the 257th dependency",
      depIn({ id: "forge-48" }),
      {},
      [400, "INPUT_INVALID", 6],
    ],
    [
      "stale revision",
      depIn({ expectRevision: 4 }),
      {},
      [409, "REVISION_CONFLICT", 4],
    ],
    ["no lease", depIn({ id: "forge-31" }), {}, held],
    ["another device", depIn({ id: "forge-32" }), {}, held],
    ["another session", depIn({ id: "forge-33" }), {}, held],
    ["the caller names another session", depIn(), { session: "s2" }, held],
    ["an older generation", depIn(), { generation: 1 }, stale],
    ["a newer generation", depIn(), { generation: 3 }, stale],
    ["expired", depIn({ id: "forge-34" }), {}, [409, "LEASE_EXPIRED", 4]],
    ["released", depIn({ id: "forge-35" }), {}, held],
  ];
  for (const [i, [name, input, who, want]] of refusals.entries()) {
    const context = {
      actor,
      session: { id: who.session ?? "s1" },
      leaseGeneration: who.generation ?? 2,
    };
    const run = () => f.send(depCall(`f-${i}`, input, { context }), { token });
    const got = await run();
    const local = localLease("issue.dep", twin, f, `f-${i}`, input, who);
    expect([name, got.status, got.code, got.exit]).toEqual([name, ...want]);
    expect(local.error).toBeDefined();
    expect([name, got.json.error]).toEqual([
      name,
      withoutRepair(local.error),
    ] as never);
    expect([name, writes(f)]).toEqual([name, before]);
    const again = await run();
    expect([name, again.text]).toEqual([name, got.text]);
    expect([name, writes(f)]).toEqual([name, before]);
  }
  // No refusal receipt blocks a retry: the same request id works once the caller holds the lease.
  f.lease({ holder }, "issue:work-31");
  const retry = await f.send(
    depCall("f-0", depIn({ id: "forge-31" }), { context: leased }),
    { token },
  );
  expect(retry.status).toBe(200);
}, 120_000);

test("an absent issue is NOT_FOUND with the id as written, even when the target is malformed, and is recorded once per request id", async () => {
  const { f, token } = await depRows();
  const twin = Database.deserialize(f.db.serialize());
  const before = work(f);
  const cases: [string, object][] = [
    ["absent", depIn({ id: "forge-98" })],
    ["absent, as written", depIn({ id: "FORGE-98" })],
    ["absent, historical prefix", depIn({ id: "old-98" })],
    ["absent, malformed target", depIn({ id: "forge-98", target: "nope" })],
    [
      "absent, unknown target prefix",
      depIn({ id: "forge-98", target: "zzz-1" }),
    ],
  ];
  for (const [i, [name, input]] of cases.entries()) {
    const run = () => f.send(depCall(`a-${i}`, input), { token });
    const got = await run();
    const local = localLease("issue.dep", twin, f, `a-${i}`, input);
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      404,
      "NOT_FOUND",
      3,
    ]);
    expect([name, got.json.error]).toEqual([
      name,
      withoutRepair(local.error),
    ] as never);
    expect([name, work(f)]).toEqual([name, before]);
    expect(receiptOf(f, `a-${i}`)).toMatchObject({
      outcome: "refused",
      result: got.json.error,
    });
    expect([name, (await run()).text]).toEqual([name, got.text]);
  }
}, 60_000);

test("a dependency walk over 10,000 issues is answered, 10,001 is refused as UNAVAILABLE, and a long chain never overflows the stack", async () => {
  for (const [length, want] of [
    [10_000, 200],
    [10_001, 503],
  ] as const) {
    const { f, token } = await updateRows();
    // Issues 1000 to 999 + length, each depending on the next; the held issue 52 joins the head.
    f.db.run(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO state_records(namespace,key,revision,body) SELECT 'forge/work','issue:work-'||(999+i),3,json_object('namespace','forge/work','key','issue:work-'||(999+i),'revision',3,'value',json_object('id','work-'||(999+i),'title','t','status','open','labels',json('[]'),'dependsOn',json(CASE WHEN i<? THEN json_array('work-'||(1000+i)) ELSE '[]' END),'createdAt',?),'updatedAt',?,'updatedBy',json_object('kind','agent','id','tester')) FROM n",
      [length, length, iso(start - 1000), iso(start - 500)],
    );
    f.put(stored({ id: "work-52" }), {}, "issue:work-52");
    f.lease({ holder }, "issue:work-52");
    const before = f.snapshot();
    const got = await f.send(
      depCall("w-1", depIn({ id: "forge-52", target: "forge-1000" })),
      { token },
    );
    expect([length, got.status]).toEqual([length, want]);
    if (want === 200)
      expect(got.json.result).toMatchObject({ dependsOn: ["forge-1000"] });
    else {
      expect(got.code).toBe("UNAVAILABLE");
      expectRefusalOnly(f, before, got.json.error);
    }
  }
}, 120_000);

test("bad issue.dep input is refused as INPUT_INVALID with one refusal receipt per fresh request id, replayed unchanged, and nothing is written", async () => {
  const { f, token } = await updateRows();
  const before = work(f);
  const cases: [string, object][] = [
    ["no id", { target: "forge-1", action: "add", expectRevision: 3 }],
    ["no target", { id: "forge-12", action: "add", expectRevision: 3 }],
    ["no action", { id: "forge-12", target: "forge-1", expectRevision: 3 }],
    ["no revision", { id: "forge-12", target: "forge-1", action: "add" }],
    ["unknown action", depIn({ action: "toggle" })],
    ["unknown key", depIn({ extra: marker })],
    ["caller key", depIn({ key: "issue:work-12" })],
    ["dependsOn", depIn({ dependsOn: ["forge-1"] })],
    ["zero revision", depIn({ expectRevision: 0 })],
    ["fractional revision", depIn({ expectRevision: 1.5 })],
    ["revision as text", depIn({ expectRevision: "3" })],
    ["empty target", depIn({ target: "" })],
    ["target not text", depIn({ target: 1 })],
    ["malformed id", depIn({ id: "nope" })],
    ["unknown id prefix", depIn({ id: "zzz-1" })],
    ["malformed target", depIn({ target: "nope" })],
    ["unknown target prefix", depIn({ target: "zzz-1" })],
  ];
  const texts: string[] = [];
  for (const [i, [name, input]] of cases.entries()) {
    const got = await f.send(depCall(`b-${i}`, input), { token });
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      400,
      "INPUT_INVALID",
      6,
    ]);
    expect(JSON.stringify(got.json)).not.toContain(marker);
    expect([name, work(f)]).toEqual([name, before]);
    expect(receiptOf(f, `b-${i}`)).toMatchObject({
      outcome: "refused",
      result: got.json.error,
    });
    expect(commandRows(f.db)).toHaveLength(i + 1);
    expect(eventsOf(f.db, "forge/cloud")).toHaveLength(0);
    texts.push(got.text);
  }
  const done = f.snapshot();
  const again = await f.send(depCall("b-0", cases[0]![1]), { token });
  expect([again.status, again.text]).toEqual([400, texts[0]!]);
  const changed = await f.send(depCall("b-0"), { token });
  expect([changed.status, changed.code, changed.exit]).toEqual([
    409,
    "INPUT_CONFLICT",
    4,
  ]);
  const unnamed = depCall("b-99", cases[0]![1], { requestId: "bad id!" });
  expect((await f.send(unnamed, { token })).status).toBe(400);
  expect(f.snapshot()).toBe(done);
}, 60_000);

// issue.close without a receipt: the route and the real local handler start from the same rows, clock, config and held lease.
const closeIn = (over: object = {}) => ({
  id: "forge-12",
  withoutReceipt: "done",
  ...over,
});
const closeCall = (id: string, input: object = closeIn(), more = {}) =>
  make(id, input, { op: "issue.close", context: leased, ...more });
const noReceipt = "issue.close with a receipt is not supported in cloud yet";
const valueOf = (f: F, n: number) =>
  (
    JSON.parse(issueRow(f, `issue:work-${n}`)!.body) as {
      value: Record<string, unknown>;
    }
  ).value;
// fenceRows, plus held issues 60 (closed, an old receipt and reason), 61 (an old exemption), 62 (slots and a selection),
// 63 (slots, no selection) and 65 (an old receipt), and 64 (slots, no selection) that nobody holds.
async function closeRows() {
  const rows = await fenceRows();
  const { f } = rows;
  const put = (n: number, over: object = {}, held = true) => {
    f.put(stored({ id: `work-${n}`, ...over }), {}, `issue:work-${n}`);
    if (held) f.lease({ holder }, `issue:work-${n}`);
  };
  put(60, { status: "closed", receipt: "forge-9", closeReason: "old" });
  put(61, { withoutReceipt: "old exemption" });
  put(62);
  put(63);
  put(64, {}, false);
  put(65, { receipt: "forge-9" });
  for (const n of [62, 63, 64])
    f.put({ count: 2, next: 0 }, {}, `slots:work-${n}`);
  f.put({ attempt: "attempt-1", reason: "r" }, {}, "selection:work-62");
  return rows;
}

test("the cloud issue.close agrees with the local handler on whole results, rows, leases and events, for a reason, a replaced receipt or exemption, a closed issue, a selected competing issue and every id form", async () => {
  const { f, token } = await closeRows();
  const twin = Database.deserialize(f.db.serialize());
  const cases: [string, object][] = [
    ["x-0", closeIn()],
    ["x-1", closeIn({ id: "acme-1", reason: 'é\n"x"' })],
    [
      "x-2",
      closeIn({
        id: "FORGE-20",
        withoutReceipt: "w".repeat(2000),
        reason: "r".repeat(2000),
      }),
    ],
    ["x-3", closeIn({ id: "work-60" })],
    ["x-4", closeIn({ id: "forge-61", reason: "again" })],
    ["x-5", closeIn({ id: "forge-65" })],
    ["x-6", closeIn({ id: "forge-62" })],
  ];
  const touched = [12, 1, 20, 60, 61, 65, 62].map((n) => `issue:work-${n}`);
  const others = () =>
    JSON.stringify(
      rowsOf(f.db, "forge/work").filter((r) => !touched.includes(r.key)),
    );
  const before = [others(), leasesIn(f.db)];
  for (const [i, [requestId, input]] of cases.entries()) {
    const got = await f.send(closeCall(requestId, input), {
      token,
      via: i % 2 ? "direct" : createWorker(),
    });
    const want = await localClose(twin, f, requestId, input);
    expect([requestId, got.status, got.exit]).toEqual([requestId, 200, 0]);
    expect(got.json).toEqual({
      ok: true,
      op: "issue.close",
      status: "OK",
      result: want.result,
      warnings: [],
    } as never);
  }
  expect(eventsOf(f.db, "forge/work")).toEqual(eventsOf(twin, "forge/work"));
  expect(eventsOf(f.db, "forge/work")).toHaveLength(cases.length);
  expect(rowsOf(f.db, "forge/work")).toEqual(rowsOf(twin, "forge/work"));
  expect(rowsOf(f.db, "forge/cloud")).toHaveLength(cases.length);
  // Every lease stays held, and no other issue moves.
  expect([others(), leasesIn(f.db)]).toEqual(before);
  expect(leasesIn(f.db)).toBe(leasesIn(twin));
  // The reason is stored and never shown; a new exemption replaces the old receipt and exemption.
  expect(valueOf(f, 12)).toMatchObject({
    status: "closed",
    withoutReceipt: "done",
  });
  expect(valueOf(f, 12)).not.toHaveProperty("closeReason");
  expect(valueOf(f, 1)).toMatchObject({ closeReason: 'é\n"x"' });
  for (const n of [60, 65]) expect(valueOf(f, n)).not.toHaveProperty("receipt");
  expect(valueOf(f, 61)).toMatchObject({ withoutReceipt: "done" });
}, 60_000);

test("a closed issue is no longer eligible, and the caller still holds its lease and can close it again", async () => {
  const { f, token } = await closeRows();
  const free = () =>
    f.db.run("DELETE FROM state_leases WHERE subject='issue:work-12'");
  const hold = () => f.lease({ holder }, "issue:work-12");
  free();
  expect(await readyIds(f, token)).toContain("12");
  hold();
  const held = leasesIn(f.db);
  const first = await f.send(closeCall("e-1"), { token });
  expect([first.status, first.json.result]).toMatchObject([
    200,
    { status: "closed", lease: { generation: 2 } },
  ]);
  expect(leasesIn(f.db)).toBe(held);
  const again = await f.send(closeCall("e-2", closeIn({ reason: "twice" })), {
    token,
  });
  expect([again.status, again.json.result]).toMatchObject([
    200,
    { status: "closed", revision: 5 },
  ]);
  expect(leasesIn(f.db)).toBe(held);
  free();
  expect(await readyIds(f, token)).not.toContain("12");
}, 60_000);

test("issue.close refuses no reason, a competing issue and every lease the caller does not hold with the local code, message and repair, writes nothing and records nothing, so a retry runs again", async () => {
  const { f, token } = await closeRows();
  const twin = Database.deserialize(f.db.serialize());
  const before = writes(f);
  const clash = [409, "INPUT_CONFLICT", 4] as const;
  const held = [409, "LEASE_NOT_HELD", 4] as const;
  const stale = [409, "LEASE_STALE", 4] as const;
  const needed = [400, "RECEIPT_REQUIRED", 1] as const;
  type Who = { generation?: number; session?: string };
  const refusals: [string, object, Who, readonly [number, string, number]][] = [
    ["no reason", { id: "forge-12" }, {}, needed],
    ["no reason, no lease", { id: "forge-31" }, {}, needed],
    ["no reason, competing", { id: "forge-63" }, {}, clash],
    ["no reason, competing, no lease", { id: "forge-64" }, {}, held],
    ["competing", closeIn({ id: "forge-63" }), {}, clash],
    ["competing, no lease", closeIn({ id: "forge-64" }), {}, held],
    ["no lease", closeIn({ id: "forge-31" }), {}, held],
    ["another device", closeIn({ id: "forge-32" }), {}, held],
    ["another session", closeIn({ id: "forge-33" }), {}, held],
    ["the caller names another session", closeIn(), { session: "s2" }, held],
    ["an older generation", closeIn(), { generation: 1 }, stale],
    ["a newer generation", closeIn(), { generation: 3 }, stale],
    ["expired", closeIn({ id: "forge-34" }), {}, [409, "LEASE_EXPIRED", 4]],
    ["released", closeIn({ id: "forge-35" }), {}, held],
  ];
  for (const [i, [name, input, who, want]] of refusals.entries()) {
    const context = {
      actor,
      session: { id: who.session ?? "s1" },
      leaseGeneration: who.generation ?? 2,
    };
    const run = () =>
      f.send(closeCall(`f-${i}`, input, { context }), { token });
    const got = await run();
    const local = await localClose(twin, f, `f-${i}`, input, who);
    expect([name, got.status, got.code, got.exit]).toEqual([name, ...want]);
    expect(local.error).toBeDefined();
    // The competing refusal carries its repair; the lease engine's refusals have none to match.
    expect([name, got.json.error]).toEqual([
      name,
      want === clash ? local.error : withoutRepair(local.error),
    ] as never);
    expect([name, writes(f)]).toEqual([name, before]);
    const again = await run();
    expect([name, again.text]).toEqual([name, got.text]);
    expect([name, writes(f)]).toEqual([name, before]);
  }
  // No refusal receipt blocks a retry: the same request id works once the caller holds the lease.
  f.lease({ holder }, "issue:work-31");
  const retry = await f.send(
    closeCall("f-6", closeIn({ id: "forge-31" }), { context: leased }),
    { token },
  );
  expect(retry.status).toBe(200);
}, 120_000);

test("an absent issue is NOT_FOUND with the id as written, and is recorded once per request id", async () => {
  const { f, token } = await closeRows();
  const twin = Database.deserialize(f.db.serialize());
  const before = work(f);
  const cases: [string, object][] = [
    ["absent", closeIn({ id: "forge-98" })],
    ["absent, as written", closeIn({ id: "FORGE-98" })],
    ["absent, historical prefix", closeIn({ id: "old-98" })],
    ["absent, no reason", { id: "forge-98" }],
  ];
  for (const [i, [name, input]] of cases.entries()) {
    const run = () => f.send(closeCall(`a-${i}`, input), { token });
    const got = await run();
    const local = await localClose(twin, f, `a-${i}`, input);
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      404,
      "NOT_FOUND",
      3,
    ]);
    expect([name, got.json.error]).toEqual([
      name,
      withoutRepair(local.error),
    ] as never);
    expect([name, work(f)]).toEqual([name, before]);
    expect(receiptOf(f, `a-${i}`)).toMatchObject({
      outcome: "refused",
      result: got.json.error,
    });
    expect([name, (await run()).text]).toEqual([name, got.text]);
  }
}, 60_000);

test("bad issue.close input and a receipt are refused as INPUT_INVALID with one refusal receipt per fresh request id, replayed unchanged, and nothing is written", async () => {
  const { f, token } = await closeRows();
  const before = work(f);
  const id = "forge-12";
  const cases: [string, object, boolean][] = [
    ["no id", { withoutReceipt: "x" }, false],
    ["blank exemption", closeIn({ withoutReceipt: "  \n" }), false],
    ["empty exemption", closeIn({ withoutReceipt: "" }), false],
    ["exemption not text", closeIn({ withoutReceipt: 1 }), false],
    [
      "over-long exemption",
      closeIn({ withoutReceipt: "x".repeat(2001) }),
      false,
    ],
    ["over-long reason", closeIn({ reason: "x".repeat(2001) }), false],
    ["reason not text", closeIn({ reason: 1 }), false],
    ["unknown key", closeIn({ extra: marker }), false],
    ["caller key", closeIn({ key: "issue:work-12" }), false],
    ["revision", closeIn({ expectRevision: 3 }), false],
    ["malformed id", closeIn({ id: "nope" }), false],
    ["unknown id prefix", closeIn({ id: "zzz-1" }), false],
    ["id not text", closeIn({ id: 12 }), false],
    ["a receipt", { id, receipt: "forge-5" }, true],
    ["a receipt and an exemption", closeIn({ receipt: "forge-5" }), true],
    [
      "a receipt on an absent issue",
      { id: "forge-98", receipt: "forge-5" },
      true,
    ],
    ["a malformed receipt", { id, receipt: "nope" }, true],
    ["a null receipt", { id, receipt: null }, true],
  ];
  const texts: string[] = [];
  for (const [i, [name, input, byName]] of cases.entries()) {
    const got = await f.send(closeCall(`b-${i}`, input), { token });
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      400,
      "INPUT_INVALID",
      6,
    ]);
    // A receipt is refused by name; no refusal repeats what the caller sent.
    expect([name, got.json.error?.message === noReceipt]).toEqual([
      name,
      byName,
    ]);
    expect(JSON.stringify(got.json)).not.toContain(marker);
    expect([name, work(f)]).toEqual([name, before]);
    expect(receiptOf(f, `b-${i}`)).toMatchObject({
      outcome: "refused",
      result: got.json.error,
    });
    expect(commandRows(f.db)).toHaveLength(i + 1);
    expect(eventsOf(f.db, "forge/cloud")).toHaveLength(0);
    texts.push(got.text);
  }
  const done = f.snapshot();
  const again = await f.send(closeCall("b-0", cases[0]![1]), { token });
  expect([again.status, again.text]).toEqual([400, texts[0]!]);
  const changed = await f.send(closeCall("b-0"), { token });
  expect([changed.status, changed.code, changed.exit]).toEqual([
    409,
    "INPUT_CONFLICT",
    4,
  ]);
  const unnamed = closeCall("b-99", cases[0]![1], { requestId: "bad id!" });
  expect((await f.send(unnamed, { token })).status).toBe(400);
  expect(f.snapshot()).toBe(done);
}, 60_000);

// issue.link: the route and the real local handler start from the same rows, clock, config and held lease.
const linkIn = (over: object = {}) => ({
  id: "forge-12",
  relation: "delivers",
  url: "https://github.com/o/r/pull/1",
  ...over,
});
const linkCall = (id: string, input: object = linkIn(), more = {}) =>
  make(id, input, { op: "issue.link", context: leased, ...more });
const linkKey = (n: number, i: number) => `link:work-${n}:${i}`;
const linkShape =
  "input must be { id, relation, url } with a valid issue id, relation and URL";
const linkUrl = "Links require an http or https URL";
const readback =
  "Accepted write did not match its readback; reconcile before retrying";
const linksOf = (f: F, n: number) =>
  rowsOf(f.db, "forge/work").filter((r) => r.key.startsWith(`link:work-${n}:`));
// fenceRows, plus held issues 70 (closed), 71 (slots, no selection), 72 (a participant), 73 (links 1 and 3) and 74
// (links 1 to 9), 75 (link 1, a lease on that link alone), and a lease on issue 4 so its old prefix can be named.
async function linkRows() {
  const rows = await fenceRows();
  const { f } = rows;
  const put = (n: number, over: object = {}, held = true) => {
    f.put(stored({ id: `work-${n}`, ...over }), {}, `issue:work-${n}`);
    if (held) f.lease({ holder }, `issue:work-${n}`);
  };
  const seed = (n: number, ...at: number[]) => {
    for (const i of at)
      f.put(
        {
          id: `work-${n}`,
          relation: "references",
          url: `https://e.example/${i}`,
        },
        {},
        linkKey(n, i),
      );
  };
  put(70, { status: "closed" });
  put(71);
  put(72);
  f.put({ count: 2, next: 0 }, {}, "slots:work-71");
  f.put({ holder }, {}, "participant:work-72:1");
  put(73);
  seed(73, 1, 3);
  put(74);
  seed(74, 1, 2, 3, 4, 5, 6, 7, 8, 9);
  put(75, {}, false);
  seed(75, 1);
  f.lease({ holder }, linkKey(75, 1));
  f.lease({ holder }, "issue:work-4");
  return rows;
}
// The local pattern /^https?:\/\/[^\s/]+(?:\/[^\s]*)?$/ decides, with no trimming, parsing or host policy.
const URLS: [string, string, boolean][] = [
  ["a bare host", "https://h", true],
  ["a root path", "http://h/", true],
  ["credentials, port, query and fragment", "https://u:p@h:8080/p?q=1#f", true],
  ["a query on the host", "https://h?q=1", true],
  ["an upper case scheme", "HTTPS://h/a", false],
  ["ftp", "ftp://h/a", false],
  ["a relative URL", "/a/b", false],
  ["an empty authority", "https:///a", false],
  ["no host", "https://", false],
  ["whitespace within", "https://h/a b", false],
  ["a leading space", " https://h", false],
  ["a terminal line break", "https://h/a\n", false],
];

test("the cloud issue.link agrees with the local handler on whole records, rows, leases and events, for duplicates, aliases, any issue state, suffixes past 9 and every URL the local pattern accepts or refuses", async () => {
  const { f, token } = await linkRows();
  const twin = Database.deserialize(f.db.serialize());
  const issues = () =>
    JSON.stringify(
      rowsOf(f.db, "forge/work").filter((r) => r.key.startsWith("issue:")),
    );
  const before = [issues(), leasesIn(f.db)];
  const long = `a${"b".repeat(49)}`;
  const cases: [string, object, boolean][] = [
    ["delivers", linkIn(), true],
    [
      "references over http",
      linkIn({ relation: "references", url: "http://h.example/a" }),
      true,
    ],
    ["a relation of 50 characters", linkIn({ relation: long }), true],
    ["the same value again", linkIn(), true],
    ["a historical prefix", linkIn({ id: "acme-1" }), true],
    ["the old prefix", linkIn({ id: "old-4" }), true],
    ["the work prefix", linkIn({ id: "work-20" }), true],
    ["upper case", linkIn({ id: "FORGE-20" }), true],
    ["a closed issue", linkIn({ id: "forge-70" }), true],
    ["slots and no selection", linkIn({ id: "forge-71" }), true],
    ["a participant", linkIn({ id: "forge-72" }), true],
    ["past suffix 9", linkIn({ id: "forge-74" }), true],
    [
      "a URL of 2000 characters",
      linkIn({ url: `https://h/${"a".repeat(1990)}` }),
      true,
    ],
    ...URLS.map(([name, url, ok]): [string, object, boolean] => [
      name,
      linkIn({ url }),
      ok,
    ]),
  ];
  const keys: string[] = [];
  for (const [i, [name, input, ok]] of cases.entries()) {
    const requestId = `k-${i}`;
    const got = await f.send(linkCall(requestId, input), {
      token,
      via: i % 2 ? "direct" : createWorker(),
    });
    const want = localLease("issue.link", twin, f, requestId, input);
    if (ok) {
      expect([name, got.status, got.exit]).toEqual([name, 200, 0]);
      expect([name, got.json]).toEqual([
        name,
        {
          ok: true,
          op: "issue.link",
          status: "OK",
          result: want.result,
          warnings: [],
        },
      ] as never);
      keys.push((want.result as { key: string }).key);
    } else {
      expect([name, got.status, got.code, got.exit]).toEqual([
        name,
        400,
        "INPUT_INVALID",
        6,
      ]);
      expect([name, got.json.error]).toEqual([
        name,
        withoutRepair(want.error),
      ] as never);
      expect([name, got.json.error?.message]).toEqual([name, linkUrl]);
    }
  }
  // Each accepted request appended at the count plus one under the stored id, the duplicate included.
  expect(keys).toEqual([
    ...[1, 2, 3, 4].map((i) => linkKey(12, i)),
    linkKey(1, 1),
    linkKey(4, 1),
    linkKey(20, 1),
    linkKey(20, 2),
    linkKey(70, 1),
    linkKey(71, 1),
    linkKey(72, 1),
    linkKey(74, 10),
    linkKey(12, 5),
    ...URLS.filter(([, , ok]) => ok).map((_, i) => linkKey(12, 6 + i)),
  ]);
  expect(JSON.parse(linksOf(f, 12)[0]!.body)).toEqual({
    namespace: "forge/work",
    key: linkKey(12, 1),
    revision: 1,
    value: { id: "work-12", relation: "delivers", url: linkIn().url },
    updatedAt: iso(start),
    updatedBy: actor,
  });
  expect(eventsOf(f.db, "forge/work")).toEqual(eventsOf(twin, "forge/work"));
  // Each link is two work events (forge-1306): the link and the move of its issue's floor. Every issue touched
  // has a floor at its highest accepted suffix, created by its first link and moved once by each later one.
  expect(eventsOf(f.db, "forge/work")).toHaveLength(keys.length * 2);
  const bySuffix = new Map<number, number[]>();
  for (const key of keys) {
    const [, id, suffix] = key.split(":");
    const n = Number(id!.slice(5));
    bySuffix.set(n, [...(bySuffix.get(n) ?? []), Number(suffix)]);
  }
  expect([...bySuffix.keys()].sort((a, b) => a - b)).toEqual([
    1, 4, 12, 20, 70, 71, 72, 74,
  ]);
  for (const [n, suffixes] of bySuffix) {
    expect(seqFloor(f, "link", n)).toEqual(
      seqAt("link", n, Math.max(...suffixes)),
    );
    expect(seqEvents(f, "link", n)).toHaveLength(suffixes.length);
  }
  expect(rowsOf(f.db, "forge/work")).toEqual(rowsOf(twin, "forge/work"));
  expect(leasesIn(f.db)).toBe(leasesIn(twin));
  expect(rowsOf(f.db, "forge/cloud")).toHaveLength(cases.length);
  // A link changes no issue row, revision or lease, so nothing becomes eligible or blocked.
  expect([issues(), leasesIn(f.db)]).toEqual(before);
}, 120_000);

test("issue.link refuses an absent issue, a bad URL, a bad id and bad input in the local order, records one refusal per fresh request id, replays it unchanged and writes nothing", async () => {
  const { f, token } = await linkRows();
  const twin = Database.deserialize(f.db.serialize());
  const before = work(f);
  const gone = [404, "NOT_FOUND", 3] as const;
  const bad = [400, "INPUT_INVALID", 6] as const;
  const padded = (n: number) => `forge-${"0".repeat(n - 8)}12`;
  const base = { relation: "delivers", url: "https://h" };
  // [name, input, [status, code, exit], "local" for the local refusal, else the cloud's fixed message]
  const cases: [string, object, readonly [number, string, number], string][] = [
    ["absent", linkIn({ id: "forge-99" }), gone, "local"],
    ["absent, as written", linkIn({ id: "FORGE-99" }), gone, "local"],
    ["absent, 200 characters", linkIn({ id: padded(200) }), gone, "local"],
    [
      "absent and a bad URL",
      linkIn({ id: "FORGE-99", url: "ftp://h" }),
      gone,
      "local",
    ],
    [
      "a bad URL and no lease",
      linkIn({ id: "forge-31", url: "ftp://h" }),
      bad,
      "local",
    ],
    ["a malformed id", linkIn({ id: "nope" }), bad, "Invalid issue id"],
    [
      "a foreign prefix",
      linkIn({ id: "zzz-1" }),
      bad,
      "Unknown issue id prefix",
    ],
    ["no id", base, bad, linkShape],
    ["no relation", { id: "forge-12", url: "https://h" }, bad, linkShape],
    ["no url", { id: "forge-12", relation: "delivers" }, bad, linkShape],
    ["id not text", linkIn({ id: 12 }), bad, linkShape],
    ["relation not text", linkIn({ relation: 1 }), bad, linkShape],
    ["url not text", linkIn({ url: null }), bad, linkShape],
    ["id of 201 characters", linkIn({ id: padded(201) }), bad, linkShape],
    ["an empty relation", linkIn({ relation: "" }), bad, linkShape],
    [
      "an upper case relation",
      linkIn({ relation: "Delivers" }),
      bad,
      linkShape,
    ],
    [
      "a relation that starts with a digit",
      linkIn({ relation: "1a" }),
      bad,
      linkShape,
    ],
    [
      "a relation with an underscore",
      linkIn({ relation: "a_b" }),
      bad,
      linkShape,
    ],
    [
      "a relation of 51 characters",
      linkIn({ relation: `a${"b".repeat(50)}` }),
      bad,
      linkShape,
    ],
    ["an empty url", linkIn({ url: "" }), bad, linkShape],
    [
      "a url of 2001 characters",
      linkIn({ url: `https://h/${"a".repeat(1991)}` }),
      bad,
      linkShape,
    ],
    ["an unknown key", linkIn({ extra: marker }), bad, linkShape],
    ["a subject", linkIn({ subject: "issue:work-12" }), bad, linkShape],
    ["a namespace", linkIn({ namespace: "forge/work" }), bad, linkShape],
    ["a key", linkIn({ key: linkKey(12, 1) }), bad, linkShape],
    ["a revision", linkIn({ expectRevision: 0 }), bad, linkShape],
  ];
  for (const [i, [name, input, want, check]] of cases.entries()) {
    const run = () => f.send(linkCall(`b-${i}`, input), { token });
    const got = await run();
    expect([name, got.status, got.code, got.exit]).toEqual([name, ...want]);
    if (check === "local") {
      const local = localLease("issue.link", twin, f, `b-${i}`, input);
      expect(local.error).toBeDefined();
      expect([name, got.json.error]).toEqual([
        name,
        withoutRepair(local.error),
      ] as never);
    } else expect([name, got.json.error?.message]).toEqual([name, check]);
    expect(JSON.stringify(got.json)).not.toContain(marker);
    expect([name, work(f)]).toEqual([name, before]);
    expect(receiptOf(f, `b-${i}`)).toMatchObject({
      outcome: "refused",
      result: got.json.error,
    });
    expect([name, (await run()).text]).toEqual([name, got.text]);
  }
  expect(rowsOf(f.db, "forge/cloud")).toHaveLength(cases.length);
  // The cloud's id messages are fixed text; the local handler gives the same code.
  for (const id of ["nope", "zzz-1"])
    expect(
      localLease("issue.link", twin, f, "l-0", linkIn({ id })).error,
    ).toMatchObject({ code: "INPUT_INVALID" });
}, 120_000);

test("issue.link refuses every lease the caller does not hold and a lease on a link key alone, with the local code and message, writes nothing and records nothing, so a retry runs again, and sparse links take the next suffix", async () => {
  const { f, token } = await linkRows();
  const twin = Database.deserialize(f.db.serialize());
  const before = writes(f);
  const held = [409, "LEASE_NOT_HELD", 4] as const;
  const stale = [409, "LEASE_STALE", 4] as const;
  type Who = { generation?: number; session?: string };
  const refusals: [string, object, Who, readonly [number, string, number]][] = [
    ["no lease", linkIn({ id: "forge-31" }), {}, held],
    ["another device", linkIn({ id: "forge-32" }), {}, held],
    ["another session", linkIn({ id: "forge-33" }), {}, held],
    ["the caller names another session", linkIn(), { session: "s2" }, held],
    ["an older generation", linkIn(), { generation: 1 }, stale],
    ["a newer generation", linkIn(), { generation: 3 }, stale],
    ["expired", linkIn({ id: "forge-34" }), {}, [409, "LEASE_EXPIRED", 4]],
    ["released", linkIn({ id: "forge-35" }), {}, held],
    ["a lease on the link key alone", linkIn({ id: "forge-75" }), {}, held],
  ];
  for (const [i, [name, input, who, want]] of refusals.entries()) {
    const context = {
      actor,
      session: { id: who.session ?? "s1" },
      leaseGeneration: who.generation ?? 2,
    };
    const run = () => f.send(linkCall(`f-${i}`, input, { context }), { token });
    const got = await run();
    const local = localLease("issue.link", twin, f, `f-${i}`, input, who);
    expect([name, got.status, got.code, got.exit]).toEqual([name, ...want]);
    expect(local.error).toBeDefined();
    expect([name, got.json.error]).toEqual([
      name,
      withoutRepair(local.error),
    ] as never);
    expect([name, writes(f)]).toEqual([name, before]);
    const again = await run();
    expect([name, again.text]).toEqual([name, got.text]);
    expect([name, writes(f)]).toEqual([name, before]);
  }
  // The existing links stay, and no refusal receipt blocks a retry once the caller holds the lease.
  expect(linksOf(f, 73).map((r) => r.key)).toEqual([
    linkKey(73, 1),
    linkKey(73, 3),
  ]);
  f.lease({ holder }, "issue:work-31");
  const retry = await f.send(
    linkCall("f-0", linkIn({ id: "forge-31" }), { context: leased }),
    { token },
  );
  expect([retry.status, linksOf(f, 31).length]).toEqual([200, 1]);
  // Sparse live links 1 and 3 no longer collide on a count (forge-1306): the next link is suffix 4, at revision 1.
  const sparse = await f.send(
    linkCall("f-sparse", linkIn({ id: "forge-73" }), { context: leased }),
    { token },
  );
  expect([sparse.status, sparse.exit, sparse.json.result]).toMatchObject([
    200,
    0,
    { key: linkKey(73, 4), revision: 1 },
  ]);
  expect(linksOf(f, 73).map((r) => r.key)).toEqual([
    linkKey(73, 1),
    linkKey(73, 3),
    linkKey(73, 4),
  ]);
}, 120_000);

test("a lease lost after the input was read refuses the link with the local lease code and leaves no link, event or receipt", async () => {
  const other = { actor, session: { id: "s2", device: "laptop" } };
  const taken = (over: object) =>
    grant({ subject: "issue:work-12", generation: 3, holder: other, ...over });
  const cases: [string, (f: F) => void, (twin: Database) => void][] = [
    ["expired", (f) => f.advance(1001), () => {}],
    [
      "taken over",
      (f) => f.lease({ holder: other, generation: 3 }, "issue:work-12"),
      (twin) => {
        twin.run(
          "UPDATE state_leases SET generation=3, body=? WHERE subject='issue:work-12'",
          [JSON.stringify(taken({}))],
        );
      },
    ],
  ];
  for (const [name, lose, loseTwin] of cases) {
    const { f, token } = await linkRows();
    const twin = Database.deserialize(f.db.serialize());
    const before = writes(f);
    const real = f.storage.sql.exec.bind(f.storage.sql);
    let tripped = false;
    // The receipt-limit count is the first statement of the write transaction, before putNext samples its own clock
    // (forge-1306): the authority changes there, so the fence finds it lost and the transaction rolls the change back.
    // The input check's issue read is outside that transaction, so a loss there would not roll back; a trip on
    // putNext's own lease read would come after the clock sample and lose nothing.
    f.storage.sql.exec = (sql, ...bindings) => {
      if (
        !tripped &&
        /COUNT\(\*\)/.test(sql) &&
        sql.includes("domain_cloud_command_receipts")
      ) {
        tripped = true;
        lose(f);
      }
      return real(sql, ...bindings);
    };
    const got = await f.send(linkCall("z-1"), { token });
    loseTwin(twin);
    const local = localLease("issue.link", twin, f, "z-1", linkIn());
    expect([name, tripped, got.status, got.exit]).toEqual([name, true, 409, 4]);
    expect(local.error).toBeDefined();
    expect([name, got.json.error]).toEqual([
      name,
      withoutRepair(local.error),
    ] as never);
    expect([name, writes(f)]).toEqual([name, before]);
  }
}, 60_000);

test("a readback that is missing or different refuses the link with the local INTERNAL message, rolls the link, event and receipt back, and a retry appends once", async () => {
  for (const [name, change] of [
    [
      "different",
      "UPDATE state_records SET body=replace(body,'\"delivers\"','\"references\"') WHERE namespace=NEW.namespace AND key=NEW.key",
    ],
    [
      "missing",
      "DELETE FROM state_records WHERE namespace=NEW.namespace AND key=NEW.key",
    ],
  ] as const) {
    const { f, token } = await linkRows();
    const twin = Database.deserialize(f.db.serialize());
    const before = writes(f);
    const trigger = `CREATE TRIGGER skew AFTER INSERT ON state_records WHEN NEW.key='link:work-12:1' BEGIN ${change}; END`;
    f.db.run(trigger);
    twin.run(trigger);
    const got = await f.send(linkCall("rb-1"), { token });
    const local = localLease("issue.link", twin, f, "rb-1", linkIn());
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      500,
      "INTERNAL",
      1,
    ]);
    expect([name, got.json.error?.message]).toEqual([name, readback]);
    expect([name, got.json.error]).toEqual([
      name,
      withoutRepair(local.error),
    ] as never);
    expect([name, writes(f)]).toEqual([name, before]);
    f.db.run("DROP TRIGGER skew");
    const retry = await f.send(linkCall("rb-1"), { token });
    expect([name, retry.status]).toEqual([name, 200]);
    expect(linksOf(f, 12).map((r) => r.key)).toEqual([linkKey(12, 1)]);
    // The link's event and its floor's first event; the rolled-back attempt left no floor behind.
    expect(eventsOf(f.db, "forge/work")).toHaveLength(2);
    expect(seqFloor(f, "link", 12)).toEqual(seqAt("link", 12, 1));
    expect(seqEvents(f, "link", 12)).toHaveLength(1);
    expect(rowsOf(f.db, "forge/cloud")).toHaveLength(1);
  }
}, 60_000);

test("a recorded link whose stored value is no longer valid is refused as INTERNAL on replay, with the lease still held, and nothing changes", async () => {
  // Each row edits one field of the stored record (the receipt's result): the value's relation or url, or the wrapper's revision.
  // The bad scheme passes the input schema and fails only the URL pattern; the bad revision fails only the output schema.
  for (const [name, path, to] of [
    ["relation", "$.result.value.relation", "Delivers"],
    ["url", "$.result.value.url", ""],
    ["scheme", "$.result.value.url", "ftp://h"],
    ["wrapper", "$.result.revision", 0],
  ] as const) {
    const { f, token } = await linkRows();
    const first = await f.send(linkCall("v-1"), { token });
    expect([name, first.status]).toEqual([name, 200]);
    const stored = (at: string) =>
      (
        f.db
          .query(
            "SELECT json_extract(result, ?) AS v FROM domain_cloud_command_receipts WHERE request_id=?",
          )
          .get(at, f.receiptKey("v-1").slice("request:".length)) as {
          v: unknown;
        }
      ).v;
    const was = stored(path.replace("$.result.", "$."));
    // json_set would create a missing path, so the field must exist before and differ from the edit.
    expect([name, was != null && was !== to]).toEqual([name, true]);
    expect([
      name,
      f.db.run(
        "UPDATE domain_cloud_command_receipts SET result=json_set(result, ?, ?) WHERE request_id=?",
        [
          path.replace("$.result.", "$."),
          to,
          f.receiptKey("v-1").slice("request:".length),
        ],
      ).changes,
      stored(path.replace("$.result.", "$.")),
    ]).toEqual([name, 1, to]);
    const done = f.snapshot();
    for (const via of ["direct", createWorker()] as const) {
      const got = await f.send(linkCall("v-1"), { token, via });
      expect([name, got.status, got.code, got.exit]).toEqual([
        name,
        500,
        "INTERNAL",
        1,
      ]);
      expect([name, got.json.error?.message, got.json.result]).toEqual([
        name,
        "Stored link is not valid",
        undefined,
      ]);
      expect([name, f.snapshot()]).toEqual([name, done]);
    }
  }
}, 60_000);

test("a link record that fails the declared output schema, even when its readback is the same record, is refused before the receipt commits and leaves no link, event or receipt", async () => {
  const { f } = await linkRows();
  const db = sqlOf(f.db);
  const owner = new StateOwner(db, { now: f.now });
  const context = {
    variant: "leased",
    leaseMode: "held",
    actor,
    session: { id: "s1", device: "laptop" },
    project: { id: "p" },
    leaseGeneration: 2,
  } as const;
  const run = (requestId: string, via: StateOwner) =>
    linkIssue(db, via, {
      requestId,
      input: linkIn(),
      context,
      device: "laptop",
      prefix: "forge",
      principal: receiptPrincipal,
      recheck: () => {},
      expiresAt: start + day,
    });
  // The seam bends every link record the owner writes or reads to the same malformed one: the clock is a number.
  // The link is written through putNext (forge-1306), so that is the write the seam bends; the old seam on put
  // is no longer reached by a link and would let a bad record through unchecked.
  const bend = (record: unknown) => ({
    ...(record as object),
    updatedAt: 5,
  });
  const seam = new Proxy(owner, {
    get(target, name) {
      const member = Reflect.get(target, name, target) as unknown;
      if (typeof member !== "function") return member;
      const call = member as (...args: unknown[]) => unknown;
      if (name === "putNext")
        return (...args: unknown[]) => bend(call.apply(target, args));
      if (name === "get")
        return (namespace: string, key: string) => {
          const record = call.call(target, namespace, key);
          return record !== undefined && key.startsWith("link:")
            ? bend(record)
            : record;
        };
      return call.bind(target);
    },
  });
  const before = writes(f);
  expect(() => run("o-1", seam)).toThrow("Link result is not valid");
  expect(writes(f)).toBe(before);
  // Without the seam the same request appends the first link: nothing of the refused one was kept.
  expect(run("o-2", owner)).toMatchObject({ key: linkKey(12, 1), revision: 1 });
  expect(linksOf(f, 12)).toHaveLength(1);
  // The link's event and its floor's first event: the refused request kept neither.
  expect(eventsOf(f.db, "forge/work")).toHaveLength(2);
  expect(seqFloor(f, "link", 12)).toEqual(seqAt("link", 12, 1));
  expect(receiptOf(f, "o-1")).toBeUndefined();
}, 30_000);

// forge-1306 B1 begin: comment and link numbers are never reused. Each issue and kind keeps a floor record at
// allocation:<kind>:<stored issue id>: that holds the highest number ever accepted; the next number is above it.
type Family = "comment" | "link";
const NUMBERED = ["comment", "link"] as const;
interface Numbered {
  value: (n: number, i: number) => object;
  send: (id: string, issue?: string, more?: object) => object;
  key: (result: unknown) => string;
}
const FAMILY: Record<Family, Numbered> = {
  comment: {
    value: (n, i) => ({ id: `work-${n}`, body: `c${i}` }),
    send: (id, issue = "forge-1", more = {}) =>
      note(id, { id: issue, body: "next" }, more),
    key: (result) => (result as { commentId: string }).commentId,
  },
  link: {
    value: (n, i) => ({
      id: `work-${n}`,
      relation: "references",
      url: `https://e.example/${i}`,
    }),
    send: (id, issue = "forge-1", more = {}) =>
      linkCall(id, linkIn({ id: issue }), more),
    key: (result) => (result as { key: string }).key,
  },
};
const seqKey = (kind: Family, n = 1) => `allocation:${kind}:work-${n}:`;
const seqAt = (kind: Family, n: number, number: number) => ({
  prefix: `${kind}:work-${n}:`,
  number,
});
const seqFloor = (f: F, kind: Family, n = 1) => {
  const row = rowsOf(f.db, "forge/work").find((r) => r.key === seqKey(kind, n));
  return row === undefined
    ? undefined
    : (JSON.parse(row.body) as { value: unknown }).value;
};
const seqEvents = (f: F, kind: Family, n = 1) =>
  eventsOf(f.db, "forge/work").filter((e) =>
    e.includes(`"key":"${seqKey(kind, n)}"`),
  );
const seqKeyed = (key: string) => `"key":"${key}"`;
/**
 * Issues 1 and 2, held by the caller, each with children 1.. of both kinds accepted through the real owner, then
 * the ones in `gone` deleted (an accepted deletion, with its event). With `floors` the children go in through
 * putNext, so their floors exist; without, this is a project from before the floors: live and deleted children
 * and no floor. Noise a number must ignore: other issues' and other namespaces' children.
 */
async function accepted(
  live: readonly number[],
  gone: readonly number[],
  floors: boolean,
) {
  const f = fixture();
  const token = await f.device();
  f.tables();
  const owner = owned(f);
  const numbers = [...live, ...gone].sort((a, b) => a - b);
  for (const n of [1, 2]) {
    owner.put(
      "forge/work",
      `issue:work-${n}`,
      stored({ id: `work-${n}` }),
      actor,
      {
        expectRevision: 0,
      },
    );
    f.lease({ holder }, `issue:work-${n}`);
    for (const kind of NUMBERED)
      for (const i of numbers) {
        const value = FAMILY[kind].value(n, i);
        if (floors)
          owner.putNext(
            "forge/work",
            `${kind}:work-${n}:`,
            () => ({ value }),
            actor,
          );
        else
          owner.put("forge/work", `${kind}:work-${n}:${i}`, value, actor, {
            expectRevision: 0,
          });
      }
    for (const kind of NUMBERED)
      for (const i of gone)
        owner.delete("forge/work", `${kind}:work-${n}:${i}`, actor, {
          expectRevision: 1,
        });
  }
  for (const kind of NUMBERED) {
    f.put(FAMILY[kind].value(10, 99), {}, `${kind}:work-10:99`);
    f.put(FAMILY[kind].value(1, 50), {}, `${kind}:work-1:50`, "forge/other");
  }
  return { f, token };
}
const everything = (f: F) => ({
  rows: rowsOf(f.db, "forge/work").filter(
    (r) => !r.key.startsWith("allocation:"),
  ),
  floors: rowsOf(f.db, "forge/work").filter((r) =>
    r.key.startsWith("allocation:"),
  ),
  events: eventsOf(f.db, "forge/work"),
  other: rowsOf(f.db, "forge/other"),
  leases: f.db.query("SELECT * FROM state_leases ORDER BY subject").all(),
});
/**
 * One accepted add on issue 1 that must get suffix `want`: the returned key is compared first, then the child at
 * revision 1, its floor and nothing else: no other row, floor, event, lease or namespace, and the same eligibility.
 */
async function add(
  kind: Family,
  f: F,
  token: string,
  requestId: string,
  want: number,
  issue = "forge-1",
) {
  const before = everything(f);
  const eligible = await readyIds(f, token);
  const floorEvents = seqEvents(f, kind).length;
  const got = await f.send(FAMILY[kind].send(requestId, issue), { token });
  expect([requestId, got.status, got.exit]).toEqual([requestId, 200, 0]);
  const key = `${kind}:work-1:${want}`;
  expect(FAMILY[kind].key(got.json.result)).toBe(key);
  const after = everything(f);
  const row = JSON.parse(after.rows.find((r) => r.key === key)!.body) as object;
  expect(row).toMatchObject({ key, revision: 1 });
  if (kind === "link") expect(got.json.result).toEqual(row);
  expect(after.rows.filter((r) => r.key !== key)).toEqual(before.rows);
  expect(after.floors.filter((r) => r.key !== seqKey(kind))).toEqual(
    before.floors.filter((r) => r.key !== seqKey(kind)),
  );
  expect(after.events.slice(0, before.events.length)).toEqual(before.events);
  expect(after.events.slice(before.events.length).sort()).toEqual(
    [
      ...after.events.filter((e) => e.includes(seqKeyed(key))),
      ...seqEvents(f, kind).slice(floorEvents),
    ].sort(),
  );
  expect(after.events).toHaveLength(before.events.length + 2);
  expect([after.other, after.leases]).toEqual([before.other, before.leases]);
  expect(seqFloor(f, kind)).toEqual(seqAt(kind, 1, want));
  expect(seqEvents(f, kind)).toHaveLength(floorEvents + 1);
  expect(await readyIds(f, token)).toEqual(eligible);
  expect(receiptOf(f, requestId)).toMatchObject({
    outcome: "ok",
    result: got.json.result,
  });
  return got;
}

// The route test the CI counterfactual runs by name: the returned key is compared after a valid 200 setup.
for (const kind of NUMBERED)
  test(`cloud ${kind} after deleted highest allocates above it`, async () => {
    for (const floors of [false, true]) {
      const { f, token } = await accepted([1], [2], floors);
      await add(kind, f, token, "n-1", 3);
    }
  }, 60_000);

// [name, live, gone, floors kept, the suffix the next add must get]
const NUMBERINGS: [string, number[], number[], boolean, number][] = [
  ["the highest deleted, no floor", [1], [2], false, 3],
  ["the highest deleted, floor kept", [1], [2], true, 3],
  ["every child deleted, no floor", [], [1, 2], false, 3],
  ["every child deleted, floor kept", [], [1, 2], true, 3],
  ["past suffix 9, no floor", [1], [10], false, 11],
  ["past suffix 9, floor kept", [], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], true, 11],
  ["a lower deletion under a higher live child", [10], [2], false, 11],
  ["sparse live suffixes 1 and 3", [1, 3], [], false, 4],
];
for (const kind of NUMBERED)
  test(`a ${kind} add takes a suffix above every number ever accepted for its issue, under any spelling of the id, and moves only its own floor`, async () => {
    const spellings = ["forge-1", "FORGE-1", "work-1"];
    for (const [i, [name, live, gone, floors, want]] of NUMBERINGS.entries()) {
      const { f, token } = await accepted(live, gone, floors);
      const spelled = spellings[i % 3]!;
      await add(kind, f, token, "n-1", want, spelled);
      // Issue 2, the other kind and the other namespace's higher numbers never moved the number.
      expect(seqFloor(f, kind, 2)).toEqual(
        floors ? seqAt(kind, 2, want - 1) : undefined,
      );
      const other = NUMBERED.find((k) => k !== kind)!;
      expect(seqFloor(f, other)).toEqual(
        floors ? seqAt(other, 1, want - 1) : undefined,
      );
      expect([name, seqFloor(f, kind, 10)]).toEqual([name, undefined]);
    }
  }, 120_000);

for (const kind of NUMBERED)
  test(`${kind} replays keep their original answer and burn no number across a deletion`, async () => {
    const { f, token } = await accepted([], [], false);
    const first: Sent[] = [];
    for (const id of ["p-1", "p-2"])
      first.push(await f.send(FAMILY[kind].send(id), { token }));
    expect(first.map((got) => FAMILY[kind].key(got.json.result))).toEqual([
      `${kind}:work-1:1`,
      `${kind}:work-1:2`,
    ]);
    owned(f).delete("forge/work", `${kind}:work-1:2`, actor, {
      expectRevision: 1,
    });
    const replays = async () => {
      const done = f.snapshot();
      for (const [id, original] of [
        ["p-1", first[0]!],
        ["p-2", first[1]!],
      ] as const)
        for (const [via, bearer] of [
          ["direct", token],
          [createWorker(), token],
        ] as const) {
          const again = await f.send(FAMILY[kind].send(id), {
            token: bearer,
            via,
          });
          expect([id, again.status, again.text]).toEqual([
            id,
            200,
            original.text,
          ]);
          expect(f.snapshot()).toBe(done);
        }
    };
    await replays();
    await add(kind, f, token, "p-3", 3);
    await replays();
    await add(kind, f, token, "p-4", 4);
    expect(seqFloor(f, kind)).toEqual(seqAt(kind, 1, 4));
  }, 60_000);

for (const kind of NUMBERED)
  test(`two concurrent ${kind} adds from two clients get distinct consecutive numbers above deleted history, and one repeated request id is one add`, async () => {
    const { f, token } = await accepted([1], [2], false);
    const second = await f.device();
    // Allocation follows completion order, not the order the calls were started, so the results are sorted by key.
    const keys = async (calls: Promise<Sent>[]) =>
      (await Promise.all(calls))
        .map((got) => [got.status, FAMILY[kind].key(got.json.result)] as const)
        .sort((x, y) => x[1].localeCompare(y[1]));
    expect(
      await keys([
        f.send(FAMILY[kind].send("c-1"), { token }),
        f.send(FAMILY[kind].send("c-2"), { token: second, via: "direct" }),
      ]),
    ).toEqual([
      [200, `${kind}:work-1:3`],
      [200, `${kind}:work-1:4`],
    ]);
    // Both children, the floor at the second number and its two events, and one receipt each.
    expect(
      rowsOf(f.db, "forge/work")
        .filter((r) => r.key.startsWith(`${kind}:work-1:`))
        .map((r) => r.key),
    ).toEqual([1, 3, 4].map((i) => `${kind}:work-1:${i}`));
    expect(seqFloor(f, kind)).toEqual(seqAt(kind, 1, 4));
    expect(seqEvents(f, kind)).toHaveLength(2);
    expect(rowsOf(f.db, "forge/cloud").map((r) => r.key)).toEqual(
      [f.receiptKey("c-1"), f.receiptKey("c-2")].sort(),
    );
    const same = await Promise.all([
      f.send(FAMILY[kind].send("c-3"), { token }),
      f.send(FAMILY[kind].send("c-3"), { token, via: "direct" }),
    ]);
    expect(same.map((got) => got.status)).toEqual([200, 200]);
    expect(same[1].text).toBe(same[0].text);
    expect(FAMILY[kind].key(same[0].json.result)).toBe(`${kind}:work-1:5`);
    expect(seqFloor(f, kind)).toEqual(seqAt(kind, 1, 5));
    expect(seqEvents(f, kind)).toHaveLength(3);
    expect(rowsOf(f.db, "forge/cloud")).toHaveLength(3);
  }, 60_000);

for (const kind of NUMBERED)
  test(`a ${kind} first floor uses durable reservations and all adds read no history`, async () => {
    const { f, token } = await accepted([1], [2], false);
    const seen = spyOn(f.storage.sql, "exec");
    const history = () =>
      seen.mock.calls.filter(
        ([sql, ...bindings]) =>
          /FROM state_events/.test(sql) && bindings[0] === "forge/work",
      );
    await add(kind, f, token, "d-1", 3);
    expect(history()).toEqual([]);
    expect(
      seen.mock.calls.some(([sql]) =>
        /^SELECT .* FROM state_allocation_keys/.test(sql),
      ),
    ).toBe(true);
    seen.mockClear();
    await add(kind, f, token, "d-2", 4);
    expect(history()).toEqual([]);
    seen.mockRestore();
  }, 60_000);

// [name, how the floor is spoiled, status, code, exit, the suffix the retry gets once it is repaired]
const SPOILED: [
  string,
  (f: F, kind: Family) => void,
  number,
  string,
  number,
  number,
][] = [
  [
    "floor text that is not JSON",
    (f, kind) => {
      f.db.run(
        "INSERT INTO state_records(namespace,key,revision,body) VALUES ('forge/work',?,3,'{not json')",
        [seqKey(kind)],
      );
    },
    400,
    "INPUT_INVALID",
    6,
    2,
  ],
  [
    "a floor of another prefix",
    (f, kind) =>
      f.put({ prefix: `${kind}:work-9:`, number: 1 }, {}, seqKey(kind)),
    400,
    "INPUT_INVALID",
    6,
    2,
  ],
  [
    "an exhausted floor",
    (f, kind) =>
      f.put(
        { prefix: `${kind}:work-1:`, number: Number.MAX_SAFE_INTEGER },
        {},
        seqKey(kind),
      ),
    400,
    "INPUT_INVALID",
    6,
    2,
  ],
  [
    "an occupied candidate",
    (f, kind) => {
      f.put(seqAt(kind, 1, 2), {}, seqKey(kind));
      f.put(FAMILY[kind].value(1, 3), {}, `${kind}:work-1:3`);
    },
    409,
    "INPUT_CONFLICT",
    4,
    3,
  ],
];
for (const kind of NUMBERED)
  test(`a ${kind} add refused for its floor or candidate allocates nothing, writes no row, event, floor or receipt, and the retry after repair takes the next number`, async () => {
    for (const [name, spoil, status, code, exit, want] of SPOILED) {
      const { f, token } = await accepted([1], [], false);
      spoil(f, kind);
      const before = f.snapshot();
      const got = await f.send(FAMILY[kind].send("s-1"), { token });
      expect([name, got.status, got.code, got.exit]).toEqual([
        name,
        status,
        code,
        exit,
      ]);
      expect([name, f.snapshot()]).toEqual([name, before]);
      expect(receiptOf(f, "s-1")).toBeUndefined();
      // Repair: the occupied child is removed; any other floor is replaced by a valid one at the highest child.
      f.db.run("DELETE FROM state_records WHERE key IN (?,?)", [
        seqKey(kind),
        `${kind}:work-1:3`,
      ]);
      f.put(
        seqAt(kind, 1, code === "INPUT_CONFLICT" ? 2 : 1),
        {},
        seqKey(kind),
      );
      await add(kind, f, token, "s-1", want);
    }
  }, 120_000);

test("a link refused for its lease allocates nothing, writes nothing and records nothing, and the retry holds the lease and takes the next number", async () => {
  const other = { actor, session: { id: "s2" }, leaseGeneration: 2 };
  for (const [name, more, lose, code] of [
    ["an expired lease", {}, (f: F) => f.advance(1001), "LEASE_EXPIRED"],
    ["another session", { context: other }, () => {}, "LEASE_NOT_HELD"],
    [
      "an older generation",
      { context: { ...leased, leaseGeneration: 1 } },
      () => {},
      "LEASE_STALE",
    ],
  ] as const) {
    const { f, token } = await accepted([1], [2], false);
    lose(f);
    const before = f.snapshot();
    const got = await f.send(FAMILY.link.send("l-1", "forge-1", more), {
      token,
    });
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      409,
      code,
      4,
    ]);
    expect([name, f.snapshot()]).toEqual([name, before]);
    expect([name, seqFloor(f, "link")]).toEqual([name, undefined]);
    f.lease({ holder, expiresAt: iso(f.now() + 1000) }, "issue:work-1");
    await add("link", f, token, "l-1", 3);
  }
}, 60_000);

// Each point of the numbered write that can fail: the write must roll back whole, the retry must get the same number.
const POINTS: [string, RegExp, (kind: Family, id: string) => string][] = [
  [
    "receipt record",
    /^(INSERT INTO|UPDATE) domain_cloud_command_receipts/,
    (_k, _id) => "request:",
  ],
  [
    "receipt readback",
    /^SELECT result FROM domain_cloud_command_receipts/,
    (_k, _id) => "request:",
  ],
  [
    "child record",
    /^(INSERT INTO|UPDATE) state_records/,
    (k) => `${k}:work-1:3`,
  ],
  ["child event", /^INSERT INTO state_events/, (k) => `${k}:work-1:3`],
  ["floor record", /^(INSERT INTO|UPDATE) state_records/, (k) => seqKey(k)],
  ["floor event", /^INSERT INTO state_events/, (k) => seqKey(k)],
];
for (const kind of NUMBERED)
  test(`a ${kind} write whose receipt, child or floor fails rolls everything back, with or without an existing floor, and the retry gets the same number`, async () => {
    for (const floors of [false, true])
      for (const [name, table, keyOf] of POINTS) {
        const { f, token } = await accepted([1], [2], floors);
        const before = f.snapshot();
        const original = f.storage.sql.exec.bind(f.storage.sql);
        const key = keyOf(kind, "x-1");
        const fault = spyOn(f.storage.sql, "exec").mockImplementation(
          (sql, ...bindings) => {
            if (
              table.test(sql) &&
              bindings.some((v) =>
                key === "request:"
                  ? typeof v === "string" && v.startsWith("c2:")
                  : v === key,
              )
            )
              throw new Error("injected write failure");
            return original(sql, ...bindings);
          },
        );
        const failed = await f.send(FAMILY[kind].send("x-1"), { token });
        fault.mockRestore();
        expect([floors, name, failed.status]).toEqual([floors, name, 500]);
        expect([floors, name, f.snapshot()]).toEqual([floors, name, before]);
        await add(kind, f, token, "x-1", 3);
      }
  }, 120_000);

// The accepted write is read back and compared with what was written, for the comment as for the link.
for (const [kind, from, to] of [
  ["comment", '"body":"next"', '"body":"other"'],
  ["link", '"delivers"', '"references"'],
] as const)
  test(`a ${kind} whose readback is missing or different is INTERNAL and rolls the child, floor, event and receipt back, and a retry appends once`, async () => {
    for (const [name, change] of [
      [
        "different",
        `UPDATE state_records SET body=replace(body,'${from}','${to}') WHERE namespace=NEW.namespace AND key=NEW.key`,
      ],
      [
        "missing",
        "DELETE FROM state_records WHERE namespace=NEW.namespace AND key=NEW.key",
      ],
    ] as const) {
      const { f, token } = await accepted([1], [2], false);
      const before = f.snapshot();
      f.db.run(
        `CREATE TRIGGER skew AFTER INSERT ON state_records WHEN NEW.key='${kind}:work-1:3' BEGIN ${change}; END`,
      );
      const got = await f.send(FAMILY[kind].send("rb-1"), { token });
      expect([name, got.status, got.code, got.exit]).toEqual([
        name,
        500,
        "INTERNAL",
        1,
      ]);
      expect([name, got.json.error?.message]).toEqual([name, readback]);
      expect([name, f.snapshot()]).toEqual([name, before]);
      f.db.run("DROP TRIGGER skew");
      await add(kind, f, token, "rb-1", 3);
    }
  }, 60_000);
// forge-1306 B1 end

// The replay scenarios update, claim, renew and release share: a leased write is answered from its receipt only while
// the caller still holds the lease (a committed release always, as it grants nothing), and a reused id with other input conflicts.
type Lose = (f: F, token: string) => Promise<void> | void;
interface Replay {
  name: string;
  rows: () => Promise<{ f: F; token: string }>;
  /** The default request for an id, or the same request with other input or fields. */
  send: (id: string, input?: object, more?: object) => object;
  /** What the first request returns. */
  result: object;
  /** Text only the old result carries: no refusal or failed login may contain it. */
  old: string;
  /** Changes the issue or the lease so that the recorded answer is no longer the current state, while the grant holds. */
  moveOn: (f: F, token: string) => Promise<void> | void;
  /** Other input, fence or device under the same request id: [name, on the tablet's token, input, fields]. */
  conflicts: [string, boolean, object?, object?][];
  /** Ways the caller can lose the lease. */
  losses: [string, Lose][];
  /** A recorded answer that stays valid after each loss, as a release's does. */
  kept?: true;
}
const takeover = (id: string, device: string) => (f: F) =>
  f.lease(
    { holder: { actor, session: { id, device } }, generation: 3 },
    "issue:work-12",
  );
const REPLAYS: Replay[] = [
  {
    name: "link",
    rows: linkRows,
    send: (id, input = linkIn(), more = {}) => linkCall(id, input, more),
    result: { key: linkKey(12, 1), revision: 1 },
    old: `"url":"${linkIn().url}"`,
    // A later link moves the issue's count on; the replay still answers with the original record.
    moveOn: async (f, token) => {
      const next = await f.send(
        linkCall("r-2", linkIn({ url: "https://github.com/o/r/pull/2" })),
        { token },
      );
      expect([next.status, linksOf(f, 12).length]).toEqual([200, 2]);
    },
    conflicts: [
      ["relation", false, linkIn({ relation: "references" })],
      ["url", false, linkIn({ url: "https://github.com/o/r/pull/2" })],
      ["issue", false, linkIn({ id: "forge-1" })],
      [
        "generation",
        false,
        linkIn(),
        { context: { ...leased, leaseGeneration: 3 } },
      ],
      [
        "session",
        false,
        linkIn(),
        { context: { ...leased, session: { id: "s2" } } },
      ],
    ],
    losses: [
      [
        "released",
        (f) => f.lease({ holder, releasedAt: iso(start) }, "issue:work-12"),
      ],
      ["expired", (f) => f.advance(1001)],
      ["exactly at expiry", (f) => f.advance(1000)],
      ["taken over", takeover("s2", "laptop")],
      ["taken over by another device", takeover("s1", "tablet")],
      [
        "gone",
        (f) => {
          f.db.run("DELETE FROM state_leases WHERE subject='issue:work-12'");
        },
      ],
    ],
  },
  {
    name: "update",
    rows: updateRows,
    send: (id, input = patch(), more = {}) => revise(id, input, more),
    result: { title: "Edited", revision: 4 },
    old: "Edited",
    moveOn: async (f, token) => {
      // A later update moves the issue on; the replay still answers with the original.
      const next = await f.send(
        revise("r-2", patch({ expectRevision: 4, title: "Later" })),
        { token },
      );
      expect(next.status).toBe(200);
    },
    conflicts: [
      ["title", false, patch({ title: "Twice" })],
      ["revision", false, patch({ expectRevision: 4 })],
      ["issue", false, patch({ id: "forge-1" })],
      [
        "generation",
        false,
        patch(),
        { context: { ...leased, leaseGeneration: 3 } },
      ],
      [
        "session",
        false,
        patch(),
        { context: { ...leased, session: { id: "s2" } } },
      ],
    ],
    losses: [
      [
        "released",
        (f) => f.lease({ holder, releasedAt: iso(start) }, "issue:work-12"),
      ],
      ["expired", (f) => f.advance(1001)],
      ["exactly at expiry", (f) => f.advance(1000)],
      ["taken over", takeover("s2", "laptop")],
      ["taken over by another device", takeover("s1", "tablet")],
      [
        "gone",
        (f) => {
          f.db.run("DELETE FROM state_leases WHERE subject='issue:work-12'");
        },
      ],
    ],
  },
  {
    name: "dep",
    rows: updateRows,
    send: (id, input = depIn(), more = {}) => depCall(id, input, more),
    result: { dependsOn: ["forge-1"], revision: 4 },
    old: '"dependsOn":["forge-1"]',
    // A later change moves the issue on; the replay still answers with the original.
    moveOn: async (f, token) => {
      const next = await f.send(
        depCall("r-2", depIn({ action: "remove", expectRevision: 4 })),
        { token },
      );
      expect(next.status).toBe(200);
    },
    conflicts: [
      ["target", false, depIn({ target: "forge-4" })],
      ["action", false, depIn({ action: "remove" })],
      ["revision", false, depIn({ expectRevision: 4 })],
      ["issue", false, depIn({ id: "forge-1", target: "forge-4" })],
      [
        "generation",
        false,
        depIn(),
        { context: { ...leased, leaseGeneration: 3 } },
      ],
      [
        "session",
        false,
        depIn(),
        { context: { ...leased, session: { id: "s2" } } },
      ],
    ],
    losses: [
      [
        "released",
        (f) => f.lease({ holder, releasedAt: iso(start) }, "issue:work-12"),
      ],
      ["expired", (f) => f.advance(1001)],
      ["exactly at expiry", (f) => f.advance(1000)],
      ["taken over", takeover("s2", "laptop")],
      ["taken over by another device", takeover("s1", "tablet")],
      [
        "gone",
        (f) => {
          f.db.run("DELETE FROM state_leases WHERE subject='issue:work-12'");
        },
      ],
    ],
  },
  {
    name: "close",
    rows: updateRows,
    send: (id, input = closeIn(), more = {}) => closeCall(id, input, more),
    result: { status: "closed", withoutReceipt: "done", revision: 4 },
    old: '"withoutReceipt":"done"',
    // A later close moves the issue on; the replay still answers with the original.
    moveOn: async (f, token) => {
      const next = await f.send(
        closeCall("r-2", closeIn({ withoutReceipt: "later" })),
        { token },
      );
      expect(next.status).toBe(200);
    },
    conflicts: [
      ["exemption", false, closeIn({ withoutReceipt: "other" })],
      ["reason", false, closeIn({ reason: "why" })],
      ["issue", false, closeIn({ id: "forge-1" })],
      [
        "generation",
        false,
        closeIn(),
        { context: { ...leased, leaseGeneration: 3 } },
      ],
      [
        "session",
        false,
        closeIn(),
        { context: { ...leased, session: { id: "s2" } } },
      ],
    ],
    losses: [
      [
        "released",
        (f) => f.lease({ holder, releasedAt: iso(start) }, "issue:work-12"),
      ],
      ["expired", (f) => f.advance(1001)],
      ["exactly at expiry", (f) => f.advance(1000)],
      ["taken over", takeover("s2", "laptop")],
      ["taken over by another device", takeover("s1", "tablet")],
      [
        "gone",
        (f) => {
          f.db.run("DELETE FROM state_leases WHERE subject='issue:work-12'");
        },
      ],
    ],
  },
  {
    name: "claim",
    rows: claimRows,
    send: (id, input = { id: "forge-12" }, more = {}) => claim(id, input, more),
    result: {
      id: "forge-12",
      generation: 1,
      expiresAt: iso(start + 3_600_000),
    },
    old: '"result"',
    // A renewal moves the expiry on at the same generation: the replay still answers with the original.
    moveOn: (f) =>
      f.lease(
        { holder, generation: 1, expiresAt: iso(start + 7_200_000) },
        "issue:work-12",
      ),
    conflicts: [
      ["ttl", false, { id: "forge-12", ttlSeconds: 60 }],
      ["issue", false, { id: "forge-1" }],
      ["session", false, { id: "forge-12" }, asSession("s2")],
    ],
    losses: [
      [
        "released",
        async (f, token) => {
          await release(f, token, 12, 1);
        },
      ],
      ["expired", (f) => f.advance(3_600_000)],
      [
        "taken over after expiry",
        (f) => {
          f.advance(3_600_001);
          f.lease(
            {
              holder: { actor, session: { id: "s2", device: "laptop" } },
              generation: 2,
              expiresAt: iso(f.now() + 1000),
            },
            "issue:work-12",
          );
        },
      ],
      [
        "released, then claimed on another device",
        async (f, token) => {
          await release(f, token, 12, 1);
          const tablet = await f.device(day, "tablet");
          const took = await f.send(
            claim("r-2", { id: "forge-12" }, asSession("b1")),
            { token: tablet },
          );
          expect([took.status, took.json.result]).toMatchObject([
            200,
            { generation: 2 },
          ]);
        },
      ],
      [
        "gone",
        (f) => {
          f.db.run("DELETE FROM state_leases WHERE subject='issue:work-12'");
        },
      ],
    ],
  },
  {
    name: "renew",
    rows: updateRows,
    send: (id, input = { id: "forge-12" }, more = {}) =>
      renewal(id, input, more),
    result: {
      id: "forge-12",
      generation: 2,
      expiresAt: iso(start + 3_600_000),
    },
    old: '"result"',
    // An update leaves the lease as renewed, so the grant is still the live one.
    moveOn: async (f, token) => {
      const next = await f.send(revise("r-2", patch({ title: "Later" })), {
        token,
      });
      expect(next.status).toBe(200);
    },
    conflicts: [
      ["ttl", false, { id: "forge-12", ttlSeconds: 60 }],
      ["issue", false, { id: "forge-1" }],
      [
        "generation",
        false,
        { id: "forge-12" },
        { context: { ...leased, leaseGeneration: 3 } },
      ],
      [
        "session",
        false,
        { id: "forge-12" },
        { context: { ...leased, session: { id: "s2" } } },
      ],
    ],
    losses: [
      [
        "released",
        (f) => f.lease({ holder, releasedAt: iso(start) }, "issue:work-12"),
      ],
      ["expired", (f) => f.advance(3_600_000)],
      [
        "renewed again",
        (f) =>
          f.lease(
            { holder, generation: 2, expiresAt: iso(start + 7_200_000) },
            "issue:work-12",
          ),
      ],
      ["taken over", takeover("s2", "laptop")],
      ["taken over by another device", takeover("s1", "tablet")],
      [
        "gone",
        (f) => {
          f.db.run("DELETE FROM state_leases WHERE subject='issue:work-12'");
        },
      ],
    ],
  },
  {
    name: "release",
    rows: updateRows,
    send: (id, input = { id: "forge-12" }, more = {}) =>
      giveUp(id, input, more),
    result: { id: "forge-12" },
    old: '"result"',
    moveOn: takeover("s2", "laptop"),
    conflicts: [
      ["issue", false, { id: "forge-1" }],
      [
        "generation",
        false,
        { id: "forge-12" },
        { context: { ...leased, leaseGeneration: 3 } },
      ],
      [
        "session",
        false,
        { id: "forge-12" },
        { context: { ...leased, session: { id: "s2" } } },
      ],
    ],
    kept: true,
    losses: [
      ["taken over", takeover("s2", "laptop")],
      ["taken over by another device", takeover("s1", "tablet")],
      ["expired", (f) => f.advance(1001)],
      [
        "gone",
        (f) => {
          f.db.run("DELETE FROM state_leases WHERE subject='issue:work-12'");
        },
      ],
    ],
  },
];

for (const r of REPLAYS) {
  test(`a ${r.name} retry with the lease still held returns the original result with no second write or event, and a reused id with other input or fence conflicts`, async () => {
    const { f, token } = await r.rows();
    const other = await f.device();
    const first = await f.send(r.send("r-1"), { token });
    expect([first.status, first.exit, first.json.result]).toMatchObject([
      200,
      0,
      r.result,
    ]);
    // One write and its one event; the receipt adds its own record and its own event. A link also moves its
    // issue's link floor (forge-1306): one more record and one more event, here the floor's first.
    expect(eventsOf(f.db, "forge/work")).toHaveLength(
      r.name === "link" ? 2 : 1,
    );
    if (r.name === "link") {
      expect(seqFloor(f, "link", 12)).toEqual(seqAt("link", 12, 1));
      expect(seqEvents(f, "link", 12)).toHaveLength(1);
    }
    expect(rowsOf(f.db, "forge/cloud").map((row) => row.key)).toEqual([
      f.receiptKey("r-1"),
    ]);
    expect(commandRows(f.db)).toHaveLength(1);
    expect(eventsOf(f.db, "forge/cloud")).toHaveLength(0);
    const receipt = receiptOf(f, "r-1")!;
    expect(Object.keys(receipt).sort()).toEqual([
      "fingerprint",
      "outcome",
      "result",
    ]);
    expect([receipt.outcome, receipt.result]).toEqual([
      "ok",
      first.json.result,
    ]);
    const done = f.snapshot();
    for (const [via, bearer] of [
      ["direct", token],
      [createWorker(), token],
    ] as const) {
      const again = await f.send(r.send("r-1"), { token: bearer, via });
      expect([again.status, again.text]).toEqual([200, first.text]);
      expect(f.snapshot()).toBe(done);
    }
    await r.moveOn(f, token);
    const later = f.snapshot();
    const again = await f.send(r.send("r-1"), { token });
    expect([again.status, again.text]).toEqual([200, first.text]);
    expect(f.snapshot()).toBe(later);
    const sent = JSON.stringify(receiptOf(f, "r-1"));
    for (const [name, _onTablet, input, more] of r.conflicts) {
      const got = await f.send(r.send("r-1", input, more), {
        token,
      });
      expect([name, got.status, got.code, got.exit]).toEqual([
        name,
        409,
        "INPUT_CONFLICT",
        4,
      ]);
      expect([name, f.snapshot(), JSON.stringify(receiptOf(f, "r-1"))]).toEqual(
        [name, later, sent],
      );
    }
    // A replay is authenticated first: a revoked token never reads the receipt.
    revoke(f, other);
    const revoked = f.snapshot();
    const denied = await f.send(r.send("r-1"), { token: other });
    expect([denied.status, denied.code]).toEqual([401, "AUTH_REVOKED"]);
    expect(denied.text).not.toContain(r.old);
    const dry = await f.send(r.send("r-3", undefined, { dryRun: true }), {
      token,
    });
    expect([dry.status, dry.code, dry.exit]).toEqual([503, "UNAVAILABLE", 1]);
    expect(f.snapshot()).toBe(revoked);
  }, 60_000);

  test(`a ${r.name} replay after the lease was released, expired or taken over is ${r.kept ? "answered as recorded, with no second release" : "LEASE_STALE and never the old result"}`, async () => {
    for (const [name, lose] of r.losses) {
      const { f, token } = await r.rows();
      const first = await f.send(r.send("r-1"), { token });
      expect([name, first.status]).toEqual([name, 200]);
      await lose(f, token);
      const done = f.snapshot();
      for (const via of ["direct", createWorker()] as const) {
        const got = await f.send(r.send("r-1"), { token, via });
        if (r.kept) {
          expect([name, got.status, got.text]).toEqual([name, 200, first.text]);
          expect([name, f.snapshot()]).toEqual([name, done]);
          continue;
        }
        expect([name, got.status, got.code, got.exit]).toEqual([
          name,
          409,
          "LEASE_STALE",
          4,
        ]);
        expect([name, got.json.ok, got.json.result]).toEqual([
          name,
          false,
          undefined,
        ]);
        expect(got.text).not.toContain(r.old);
        expect([name, f.snapshot()]).toEqual([name, done]);
      }
      // Other input under the id is a conflict whatever the lease is, and never replaces the receipt.
      const [, , input, more] = r.conflicts[0]!;
      const changed = await f.send(r.send("r-1", input, more), { token });
      expect([name, changed.code]).toEqual([name, "INPUT_CONFLICT"]);
      expect([name, f.snapshot()]).toEqual([name, done]);
    }
  }, 120_000);
}

// The receipt scenarios every write shares, run for create, comment, claim and update, each with its own rows.
type Sent = Awaited<ReturnType<F["send"]>>;
interface Write {
  name: string;
  rows: () => Promise<{ f: F; token: string }>;
  /** The envelope for a request id; the input is the write's default unless given. */
  send: (id: string, input?: object) => object;
  /** Input its check refuses, recorded as a refusal, and the refusal it gets. */
  bad: object;
  badWant: readonly [number, string];
  /** Input the schema refuses, for the dump. */
  empty: object;
  /** Input for the dump's accepted write, when the default is not it. */
  ok?: object;
  /** A valid fresh request after the first write, when the default is no longer valid. */
  next?: object;
  /** The work record a successful write leaves in the dump. */
  record: string;
  /** The lease a successful write leaves in the dump, when it takes one. */
  lease?: string;
  /** The number a create allocates: it advances the floor to it, with one more work event. Other writes leave the floor alone. */
  floor?: number;
  /** The comment or link floor a first numbered write records, with its number: one more work record and one more work event. */
  numbered?: { key: string; number: number };
  /** What the first successful write returns, after a failed receipt write was rolled back. */
  result: (f: F, got: Sent) => void;
}
const WRITES: Write[] = [
  {
    name: "link",
    rows: linkRows,
    send: (id, input) => linkCall(id, input),
    // The schema refuses a key link does not take: the refusal is recorded.
    bad: linkIn({ expectRevision: 0 }),
    badWant: [400, "INPUT_INVALID"],
    empty: linkIn({ url: "" }),
    record: `forge/work/${linkKey(12, 1)}`,
    numbered: { key: "allocation:link:work-12:", number: 1 },
    result: (f, got) => {
      expect([got.status, got.json.result]).toMatchObject([
        200,
        { key: linkKey(12, 1), revision: 1 },
      ]);
      // forge-1306: the link's event and the first event of its number floor, in the same rolled-back transaction.
      const events = eventsOf(f.db, "forge/work");
      expect(events).toHaveLength(2);
      expect(
        events.filter((e) => e.includes('"key":"allocation:link:work-12:"')),
      ).toHaveLength(1);
    },
  },
  {
    name: "create",
    rows: createRows,
    send: make,
    bad: { title: "New", parent: "forge-1" },
    badWant: [400, "INPUT_INVALID"],
    empty: { title: "" },
    ok: { title: "New", kind: "task" },
    record: "forge/work/issue:work-13",
    floor: 13,
    result: (_f, got) =>
      expect([got.status, got.json.result]).toMatchObject([
        200,
        { id: "forge-13" },
      ]),
  },
  {
    name: "comment",
    rows: commentRows,
    send: note,
    bad: { id: "forge-99", body: "x" },
    badWant: [404, "NOT_FOUND"],
    empty: { id: "forge-12", body: "" },
    record: "forge/work/comment:work-12:4",
    numbered: { key: "allocation:comment:work-12:", number: 4 },
    result: (_f, got) =>
      expect([got.status, got.json.result]).toEqual([
        200,
        { id: "forge-12", commentId: "comment:work-12:4" },
      ]),
  },
  {
    name: "claim",
    rows: claimRows,
    send: claim,
    // Reopen and reason are refused by name, so the refusal is recorded; the schema refuses a zero ttl.
    bad: { id: "forge-12", reason: "x" },
    badWant: [400, "INPUT_INVALID"],
    empty: { id: "forge-12", ttlSeconds: 0 },
    record: "forge/cloud/request:s-1",
    lease: "forge/work/issue:work-12",
    result: (f, got) => {
      expect([got.status, got.json.result]).toEqual([
        200,
        { id: "forge-12", generation: 1, expiresAt: iso(start + 3_600_000) },
      ]);
      expect(eventsOf(f.db, "forge/work")).toHaveLength(1);
    },
  },
  {
    name: "update",
    rows: updateRows,
    send: revise,
    bad: patch({ id: "forge-99" }),
    badWant: [404, "NOT_FOUND"],
    empty: patch({ title: "" }),
    next: patch({ expectRevision: 4 }),
    record: "forge/work/issue:work-12",
    result: (f, got) => {
      expect([got.status, got.json.result]).toMatchObject([
        200,
        { title: "Edited", revision: 4 },
      ]);
      expect(eventsOf(f.db, "forge/work")).toHaveLength(1);
    },
  },
  {
    name: "dep",
    rows: updateRows,
    send: (id, input) => depCall(id, input),
    // The schema refuses an action it does not know: the refusal is recorded.
    bad: depIn({ action: "toggle" }),
    badWant: [400, "INPUT_INVALID"],
    empty: depIn({ target: "" }),
    next: depIn({ action: "remove", expectRevision: 4 }),
    record: "forge/work/issue:work-12",
    result: (f, got) => {
      expect([got.status, got.json.result]).toMatchObject([
        200,
        { dependsOn: ["forge-1"], revision: 4 },
      ]);
      expect(eventsOf(f.db, "forge/work")).toHaveLength(1);
    },
  },
  {
    name: "close",
    rows: updateRows,
    send: (id, input) => closeCall(id, input),
    // A receipt is refused by name: the refusal is recorded.
    bad: closeIn({ receipt: "forge-5" }),
    badWant: [400, "INPUT_INVALID"],
    empty: closeIn({ withoutReceipt: "" }),
    record: "forge/work/issue:work-12",
    result: (f, got) => {
      expect([got.status, got.json.result]).toMatchObject([
        200,
        { status: "closed", withoutReceipt: "done", revision: 4 },
      ]);
      expect(eventsOf(f.db, "forge/work")).toHaveLength(1);
    },
  },
  {
    name: "renew",
    rows: updateRows,
    send: renewal,
    // The schema refuses a key renew does not take: the refusal is recorded.
    bad: { id: "forge-12", reason: "x" },
    badWant: [400, "INPUT_INVALID"],
    empty: { id: "forge-12", ttlSeconds: 0 },
    record: "forge/cloud/request:s-1",
    lease: "forge/work/issue:work-12",
    result: (f, got) => {
      expect([got.status, got.json.result]).toEqual([
        200,
        { id: "forge-12", generation: 2, expiresAt: iso(start + 3_600_000) },
      ]);
      expect(eventsOf(f.db, "forge/work")).toHaveLength(1);
    },
  },
  {
    name: "release",
    rows: updateRows,
    send: giveUp,
    bad: { id: "forge-12", reason: "x" },
    badWant: [400, "INPUT_INVALID"],
    empty: { id: "" },
    record: "forge/cloud/request:s-1",
    lease: "forge/work/issue:work-12",
    result: (f, got) => {
      expect([got.status, got.json.result]).toEqual([200, { id: "forge-12" }]);
      expect(eventsOf(f.db, "forge/work")).toHaveLength(1);
    },
  },
];

test("a command write rechecks the token before it asks to open the store", async () => {
  const f = fixture();
  await f.device();
  goCold(f);
  const recheck = mock(() => {
    throw new Error("rechecked");
  });
  // Reaching open is the failure: opening would set up the old store.
  const open = mock((): never => {
    throw new Error("opened");
  });
  const host = {
    device: "laptop",
    project: "p",
    storage: f.storage,
    idPrefix: "forge",
    now: start,
    recheck,
    open,
    principal: ["token", "fixture", "laptop"] as const,
  };
  expect(() => runCommand(JSON.stringify(make("p-1")), host)).toThrow(
    "rechecked",
  );
  expect(recheck).toHaveBeenCalledTimes(1);
  expect(open).not.toHaveBeenCalled();
}, 30_000);

for (const w of WRITES) {
  test(`a cold object is not set up for a ${w.name} whose request id carries a token, or whose token expires before the store opens`, async () => {
    const { f, token } = await w.rows();
    const before = goCold(f);
    const fixed = "requestId must not carry a credential";
    for (const [name, id, input] of [
      ["valid input", token, undefined],
      ["refused input", token, w.bad],
      ["upper case", token.toUpperCase(), undefined],
      ["inside other text", `x-${token}`, undefined],
    ] as const) {
      const got = await f.send(w.send(id, input), { token });
      const r = [name, got.status, got.code, got.exit, got.json.error?.message];
      expect(r).toEqual([name, 400, "INPUT_INVALID", 6, fixed]);
      const u = [name, strayCalls(got.touched), f.snapshot() === before];
      expect(u).toEqual([name, [], true]);
    }
    // The clock passes expiry once the post-body check has read the token row, as the write is about to open.
    const real = f.storage.sql.exec.bind(f.storage.sql);
    let lookups = 0;
    f.storage.sql.exec = (sql, ...bindings) => {
      const rows = real(sql, ...bindings);
      if (sql === TOKEN_LOOKUP && ++lookups === 2) f.advance(2 * day);
      return rows;
    };
    const got = await f.send(w.send("e-2"), { token });
    const r = [lookups >= 2, got.status, got.code, got.exit];
    expect(r).toEqual([true, 401, "AUTH_EXPIRED", 1]);
    const u = [strayCalls(got.touched), f.snapshot() === before];
    expect(u).toEqual([[], true]);
  }, 30_000);

  test(`a request id that carries a device token is refused for ${w.name} before any lookup or write, and no part of the token is stored or echoed`, async () => {
    const { f, token } = await w.rows();
    const before = f.snapshot();
    const secret = token.split(".")[1]!;
    const texts: string[] = [];
    for (const [name, id, input] of [
      ["valid input", token, undefined],
      ["refused input", token, w.bad],
      ["upper case", token.toUpperCase(), undefined],
      ["inside other text", `x-${token}`, undefined],
    ] as const) {
      const got = await f.send(w.send(id, input), { token });
      expect([name, got.status, got.code, got.exit]).toEqual([
        name,
        400,
        "INPUT_INVALID",
        6,
      ]);
      expect(got.json.error?.message).toBe(
        "requestId must not carry a credential",
      );
      texts.push(got.text);
    }
    expect(f.snapshot()).toBe(before);
    texts.push(await f.dump());
    for (const text of texts)
      for (const part of [token, secret])
        expect(text.toLowerCase()).not.toContain(part.toLowerCase());
  }, 30_000);

  test(`a token that expires between the route's check and the transaction writes and records nothing, for a ${w.name} and for a refusal`, async () => {
    for (const input of [undefined, w.bad]) {
      const { f, token } = await w.rows();
      const before = f.snapshot();
      const real = f.storage.sql.exec.bind(f.storage.sql);
      let tripped = false;
      // The first statement after the route's checks is the receipt lookup: the clock passes expiry there.
      f.storage.sql.exec = (sql, ...bindings) => {
        if (
          !tripped &&
          bindings.some(
            (v) =>
              typeof v === "string" &&
              (v.startsWith("request:") || v.startsWith("c2:")),
          )
        ) {
          tripped = true;
          f.advance(2 * day);
        }
        return real(sql, ...bindings);
      };
      const got = await f.send(w.send("e-1", input), { token });
      expect([tripped, got.status, got.code, got.exit]).toEqual([
        true,
        401,
        "AUTH_EXPIRED",
        1,
      ]);
      expect(f.snapshot()).toBe(before);
    }
  }, 30_000);

  test(`at the receipt limit a fresh ${w.name} and invalid input leave denial witnesses without business effects`, async () => {
    const { f, token } = await w.rows();
    const first = await f.send(w.send("l-0"), { token });
    expect(first.status).toBe(200);
    f.db.run(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?) INSERT INTO domain_cloud_command_receipts(request_id,fingerprint,outcome,result,created_at,expires_at) SELECT 'c2:fill-' || i, '{}', 'ok', '{}', ?, ? FROM n",
      [MAX_RECEIPTS - 1, f.now(), f.now() + day],
    );
    const business = () =>
      JSON.stringify(
        [
          "state_records",
          "state_events",
          "state_leases",
          "state_requests",
          "state_retention",
          "state_namespace_watermarks",
          "state_allocation_keys",
        ].map((table) => f.db.query(`SELECT * FROM ${table}`).all()),
      );
    const full = business();
    const got = await f.send(w.send("l-1", w.next), { token });
    expect([got.status, got.code, got.exit]).toEqual([503, "UNAVAILABLE", 1]);
    expect(got.json.error?.message).toContain("receipts");
    expect(got.json.error?.message).toContain("expire");
    expect(business()).toBe(full);
    expect(
      f.db
        .query(
          "SELECT COUNT(*) AS n FROM domain_cloud_command_receipts WHERE outcome='refused'",
        )
        .get(),
    ).toEqual({ n: 1 });
    const refused = await f.send(w.send("l-2", w.bad), { token });
    expect([refused.status, refused.code]).toEqual([...w.badWant]);
    expect(business()).toBe(full);
    expect(
      f.db
        .query(
          "SELECT COUNT(*) AS n FROM domain_cloud_command_receipts WHERE outcome='refused'",
        )
        .get(),
    ).toEqual({ n: 2 });
    const again = await f.send(w.send("l-0"), { token });
    expect([again.status, again.text]).toEqual([200, first.text]);
    expect(business()).toBe(full);
    f.db.run(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 8) INSERT INTO domain_cloud_command_receipts(request_id,fingerprint,outcome,result,created_at,expires_at) SELECT 'expired-' || i, '{}', 'ok', '{}', ?, ? FROM n",
      [f.now() - day, f.now() - 1],
    );
    const mixedRefusal = await f.send(w.send("l-3", w.bad), { token });
    expect([mixedRefusal.status, mixedRefusal.code]).toEqual([...w.badWant]);
    expect(business()).toBe(full);
    expect(
      f.db
        .query(
          "SELECT COUNT(*) AS n FROM domain_cloud_command_receipts WHERE outcome='refused'",
        )
        .get(),
    ).toEqual({ n: 3 });
    expect(
      f.db
        .query(
          "SELECT COUNT(*) AS n FROM domain_cloud_command_receipts WHERE request_id LIKE 'expired-%'",
        )
        .get(),
    ).toEqual({ n: 0 });
  }, 60_000);

  test(`a failed receipt write rolls the whole ${w.name} back, and the retry applies it once`, async () => {
    const { f, token } = await w.rows();
    const before = f.snapshot();
    f.db.run(
      "CREATE TRIGGER no_receipt BEFORE INSERT ON domain_cloud_command_receipts BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    try {
      const got = await f.send(w.send("t-1"), { token });
      expect([got.status, got.code, got.exit]).toEqual([500, "INTERNAL", 1]);
    } finally {
      quiet.mockRestore();
    }
    expect(f.snapshot()).toBe(before);
    f.db.run("DROP TRIGGER no_receipt");
    w.result(f, await f.send(w.send("t-1"), { token }));
  }, 30_000);

  test(`a ${w.name} leaves its record, event and receipt in the dump, and no credential or login state anywhere`, async () => {
    const { f, token } = await w.rows();
    const floorBefore = floorOf(f);
    const ok = await f.send(w.send("s-1", w.ok), { token });
    const bad = await f.send(w.send("s-2", w.empty), { token });
    expect([ok.status, bad.status]).toEqual([200, 400]);
    const dump = await f.dump();
    const { value } = JSON.parse(dump) as {
      value: {
        tables: Record<
          string,
          {
            namespace?: string;
            key?: string;
            subject?: string;
            body?: string;
          }[]
        >;
      };
    };
    expect(Object.keys(value.tables).sort()).toEqual([
      "domain_cloud_command_receipts",
      "domain_cloud_requests",
      "state_events",
      "state_leases",
      "state_records",
      "state_requests",
    ]);
    const at = (table: string) =>
      (value.tables[table] ?? []).map(
        (r) => `${r.namespace}/${r.key ?? r.subject ?? ""}`,
      );
    const floorRecord = "forge/work/allocation:issue:work-";
    // Only a create moves the floor; every other write leaves the one its project already had.
    const floorAfter = w.floor === undefined ? floorBefore : floorAt(w.floor);
    for (const record of [
      ...(w.record === "forge/cloud/request:s-1" ? [] : [w.record]),
      ...(floorAfter === undefined ? [] : [floorRecord]),
      ...(w.numbered === undefined ? [] : [`forge/work/${w.numbered.key}`]),
    ])
      expect(at("state_records")).toContain(record);
    expect(
      (value.tables.domain_cloud_command_receipts ?? [])
        .map((r) => (r as unknown as { request_id: string }).request_id)
        .sort(),
    ).toEqual(
      [f.receiptKey("s-1"), f.receiptKey("s-2")]
        .map((key) => key.slice("request:".length))
        .sort(),
    );
    if (w.lease !== undefined) expect(at("state_leases")).toContain(w.lease);
    // A create also writes the floor's record.updated, so dump and restore keep the floor.
    expect(
      at("state_events")
        .map((row) => row.split("/").slice(0, 2).join("/"))
        .sort(),
    ).toEqual([
      "forge/work",
      ...(w.floor === undefined ? [] : ["forge/work"]),
      // forge-1306: a comment or link also writes its number floor's record.updated, so dump and restore keep it.
      ...(w.numbered === undefined ? [] : ["forge/work"]),
    ]);
    const numbered = w.numbered;
    if (numbered !== undefined)
      expect(
        (value.tables.state_records ?? [])
          .filter(
            (r) => `${r.namespace}/${r.key}` === `forge/work/${numbered.key}`,
          )
          .map(
            (r) => (JSON.parse(r.body ?? "null") as { value: unknown }).value,
          ),
      ).toEqual([
        {
          prefix: numbered.key.slice("allocation:".length),
          number: numbered.number,
        },
      ]);
    // The token is the canary: it is in no response, receipt, dump or row of the project.
    const secret = token.split(".")[1]!;
    const rows = JSON.stringify(
      ["forge/work", "forge/cloud"].map((ns) => rowsOf(f.db, ns)),
    );
    const floorRows = (value.tables.state_records ?? []).filter(
      (r) => `${r.namespace}/${r.key}` === floorRecord,
    );
    const floorRow = JSON.stringify(floorRows);
    expect(floorOf(f)).toEqual(floorAfter);
    expect(
      floorRows.map(
        (r) => (JSON.parse(r.body ?? "null") as { value: unknown }).value,
      ),
    ).toEqual(floorAfter === undefined ? [] : [floorAfter]);
    for (const text of [ok.text, bad.text, dump, rows, floorRow])
      for (const canary of [token, secret, "authorization", "fct_"])
        expect([
          canary,
          text.toLowerCase().includes(canary.toLowerCase()),
        ]).toEqual([canary, false]);
  }, 60_000);
}

// The largest legal issue and comment, their receipts and events, and two real refusals, through the admin
// routes. The source runs the real commands as project "target" and device "laptop", and its tables are read
// with plain SQL, never by export, so a restore case reaches the parser even while export is broken. The
// restored target has the same name, actor and device, so a replay carries the fingerprint that made each receipt.
async function largest(settings: Record<string, unknown> = vars, body = BODY) {
  const f = fixture(settings, "target");
  const token = await f.device();
  const calls = maxCalls("forge-1", body);
  const sent = {
    create: await f.send(calls.create, { token }),
    comment: await f.send(calls.comment, { token }),
    badCreate: await f.send(calls.badCreate, { token }),
    badComment: await f.send(calls.badComment, { token }),
  };
  expect(Object.values(sent).map((got) => got.status)).toEqual([
    200, 200, 400, 400,
  ]);
  return { f, token, calls, sent, tables: tablesOf(f.db) };
}
// The tables that differ, by name, so a failure prints names and never megabytes of body.
const differing = (a: Tables, b: Tables) =>
  Object.keys(b).filter((t) => JSON.stringify(a[t]) !== JSON.stringify(b[t]));
const ids = (t: Tables, table: string) =>
  (t[table] ?? []).map((r) => `${r.namespace}/${r.key}`);
// The accepted create also writes the allocation floor, so its record and its record.updated event are named too.
// forge-1306: so does the accepted comment, which starts the comment number floor of its issue.
const named = () =>
  [
    "forge/work/allocation:comment:work-1:",
    "forge/work/allocation:issue:work-",
    "forge/work/comment:work-1:1",
    "forge/work/issue:work-1",
  ].sort();
interface Receipt {
  fingerprint: string;
  outcome: string;
  result: { code?: string };
}
const receipt = (t: Tables, id: string, f: F) => {
  const row = t.domain_cloud_command_receipts!.find(
    (r) => r.request_id === f.receiptKey(id).slice("request:".length),
  )!;
  return {
    fingerprint: String(row.fingerprint),
    outcome: String(row.outcome),
    result: JSON.parse(String(row.result)) as Receipt["result"],
  };
};
const storedBytes = (t: Tables) =>
  Object.values(t)
    .flat()
    .flatMap((row) => Object.values(row))
    .reduce<number>((sum, cell) => sum + Buffer.byteLength(String(cell)), 0);

test("a whole export carries the maximum bodies, receipts and events intact, and no credential", async () => {
  const { f, token, sent, tables } = await largest();
  // Credential canaries beside the data: the token's stored hash, and a browser-attempt counter.
  const { hash } = f.db.query("SELECT hash FROM domain_cloud_tokens").get() as {
    hash: string;
  };
  f.db.run(
    "INSERT INTO domain_cloud_browser_attempts(bucket, count, reset_at) VALUES ('attempt-canary-bucket', 3, 987654321)",
  );
  const before = f.snapshot();
  const got = await f.admin("dump");
  expect(got.status).toBe(200);
  // Exactly the version-2 tables: differing() only looks at the keys of its second argument.
  expect(Object.keys(got.json.value!.tables)).toEqual(Object.keys(tables));
  expect(Object.keys(tables)).toEqual([
    "state_records",
    "state_events",
    "state_leases",
    "state_requests",
    "domain_cloud_requests",
    "domain_cloud_command_receipts",
  ]);
  expect(differing(got.json.value!.tables, tables)).toEqual([]);
  expect(f.snapshot()).toBe(before);
  // Every named record and event is there, and the project is under the 3 MiB a whole export allows.
  expect(ids(tables, "state_records")).toEqual(named());
  expect(ids(tables, "state_events").sort()).toEqual(named());
  expect(storedBytes(tables)).toBeLessThan(3 * 1024 * 1024);
  expect(String(tables.state_records!.at(-1)!.body).length).toBeGreaterThan(
    393_216,
  );
  const outcomes = ["create", "comment", "bad-create", "bad-comment"].map(
    (id) => {
      const { outcome, result } = receipt(tables, `max-${id}`, f);
      return [outcome, result.code];
    },
  );
  expect(outcomes).toEqual([
    ["ok", undefined],
    ["ok", undefined],
    ["refused", "INPUT_INVALID"],
    ["refused", "INPUT_INVALID"],
  ]);
  expect(JSON.stringify(receipt(tables, "max-create", f).result)).toBe(
    JSON.stringify(sent.create.json.result),
  );
  const fingerprint = JSON.parse(
    receipt(tables, "max-create", f).fingerprint,
  ) as {
    scope: unknown;
    input: string;
  };
  expect(Object.keys(fingerprint).sort()).toEqual(["input", "scope"]);
  expect(fingerprint.scope).toEqual(
    receiptScope(["token", token.slice(4, 20), "laptop"]),
  );
  expect(fingerprint.input).toMatch(/^sha256:[a-f0-9]{64}$/);
  // A refusal records the error, never the input it refused.
  expect(
    JSON.stringify(receipt(tables, "max-bad-create", f)).length,
  ).toBeLessThan(2000);
  for (const canary of [
    token,
    token.split(".")[1]!,
    "fct_",
    "authorization",
    hash,
    "attempt-canary-bucket",
  ])
    expect([canary, got.text.includes(canary)]).toEqual([canary, false]);
}, 120_000);

test("a paged export cuts consecutive pages, each complete page within its budget, and loses no row", async () => {
  const budget = 1_000_000;
  const { f, tables } = await largest({
    ...vars,
    DUMP_PAGE_BYTES: String(budget),
  });
  const before = f.snapshot();
  const merged: Tables = Object.fromEntries(
    Object.keys(tables).map((t) => [t, []]),
  );
  let cursor = "start";
  for (let n = 0; ; n += 1) {
    expect(n).toBeLessThan(20);
    const got = await f.admin(`dump?cursor=${encodeURIComponent(cursor)}`);
    expect([n, got.status]).toEqual([n, 200]);
    const page = got.json.value!;
    expect(page.page).toBe(n);
    expect(
      new TextEncoder().encode(JSON.stringify(page)).length,
    ).toBeLessThanOrEqual(budget);
    for (const [table, rows] of Object.entries(page.tables))
      merged[table]!.push(...rows);
    if (page.next === null) {
      expect(n).toBeGreaterThan(1);
      break;
    }
    cursor = page.next!;
  }
  expect(differing(merged, tables)).toEqual([]);
  expect(f.snapshot()).toBe(before);
}, 120_000);

test("a page budget that cannot hold one row with its envelope is refused with 413, never returned", async () => {
  const f = fixture({ ...vars, DUMP_PAGE_BYTES: "100" }, "target");
  const token = await f.device();
  expect((await f.send(make("p-1"), { token })).status).toBe(200);
  const got = await f.admin("dump?cursor=start");
  expect([got.status, got.json.error?.code]).toEqual([413, "DUMP_TOO_LARGE"]);
}, 30_000);

for (const mode of ["whole", "paged"] as const)
  test(`a ${mode} admin restore of the maximum project reads back exactly, serves it, isolates replacement-token receipts and takes a fresh command`, async () => {
    const { calls, sent, tables } = await largest();
    const t = fixture(vars, "target");
    const parts =
      mode === "whole" ? [{ format: DUMP, tables }] : pagesOf(tables, 2);
    for (const [i, part] of parts.entries()) {
      const got = await t.admin("restore", JSON.stringify(part));
      expect([mode, i, got.status]).toEqual([mode, i, 200]);
      const last = i === parts.length - 1;
      if (mode === "paged") expect(got.json.value!.done).toBe(last);
      // Unprovisioned until the whole project is in.
      expect((await t.admin("status")).json.value!.initialized).toBe(last);
    }
    const restored = await restoredTables(t.db, tables, "target");
    expect(differing(restored, tables)).toEqual([]);
    expect(ids(restored, "state_events").sort()).toEqual(named());
    expect(
      t.db.query("SELECT COUNT(*) AS n FROM domain_cloud_tokens").get(),
    ).toEqual({ n: 0 });
    // Only now does the target get a device token, and then it serves the originals in full.
    const token = await t.device();
    const read = (op: string, requestId: string) =>
      t.send(
        { requestId, op, input: { id: "forge-1" }, context: { actor } },
        { token },
      );
    const shown = await read("issue.show", "r-show");
    expect([
      shown.status,
      shown.exit,
      (shown.json.result as { body: string }).body === BODY,
    ]).toEqual([200, 0, true]);
    const listed = await read("issue.comments", "r-comments");
    const records = (
      listed.json.result as { records: { value: { body: string } }[] }
    ).records;
    expect([
      listed.status,
      listed.exit,
      records.map((r) => r.value.body === BODY),
    ]).toEqual([200, 0, [true]]);
    // Replacement credentials execute independently, preserving every imported receipt and event.
    const kept = tablesOf(t.db);
    for (const key of [
      "create",
      "comment",
      "badCreate",
      "badComment",
    ] as const) {
      const again = await t.send(calls[key], { token });
      expect([key, again.status]).toEqual([key, sent[key].status]);
      if (key === "create" || key === "comment")
        expect([key, again.text === sent[key].text]).toEqual([key, false]);
      await ownRetry(t, calls[key], { token }, again);
    }
    const independentlyWritten = tablesOf(t.db);
    for (const table of ["state_records", "state_events"]) {
      const current = new Set(
        independentlyWritten[table]!.map((r) => JSON.stringify(r)),
      );
      for (const row of kept[table]!)
        if (!(
          table === "state_records" && String(row.key).startsWith("allocation:")
        ))
          expect(current.has(JSON.stringify(row))).toBe(true);
    }
    expect(issuesIn(t)).toBe(2);
    // A fresh command is one comment and one receipt, their two events and the comment floor's advance event.
    // Only the comment floor row changes; no other earlier row moves. The count is against the source's own rows.
    const fresh = await t.send(
      note("fresh-1", { id: "forge-1", body: "later" }),
      { token },
    );
    expect([fresh.status, fresh.json.result]).toEqual([
      200,
      { id: "forge-1", commentId: "comment:work-1:3" },
    ]);
    const after = tablesOf(t.db);
    expect([
      after.state_records!.length - independentlyWritten.state_records!.length,
      after.state_events!.length - independentlyWritten.state_events!.length,
    ]).toEqual([1, 2]);
    expect(
      after.domain_cloud_command_receipts!.length -
        independentlyWritten.domain_cloud_command_receipts!.length,
    ).toBe(1);
    const commentFloor = "allocation:comment:work-1:";
    const advanced = after.state_records!.find((r) => r.key === commentFloor)!;
    expect([
      advanced.revision,
      (JSON.parse(String(advanced.body)) as { value: unknown }).value,
    ]).toEqual([3, { prefix: "comment:work-1:", number: 3 }]);
    for (const table of Object.keys(independentlyWritten)) {
      const now = new Set(after[table]!.map((r) => JSON.stringify(r)));
      expect([
        table,
        independentlyWritten[table]!.filter(
          (r) =>
            !(
              table === "state_records" &&
              r.namespace === "forge/work" &&
              r.key === commentFloor
            ) && !now.has(JSON.stringify(r)),
        ),
      ]).toEqual([table, []]);
    }
  }, 120_000);

// Small bodies, so these refusals are reached on the row checks themselves.
const lease = (subject: string) =>
  JSON.stringify({
    subject,
    holder: { actor, session: { id: "s1", device: "laptop" } },
    generation: 1,
    expiresAt: iso(start + day),
  });
const forged =
  (request_id: string, route: string, subject: string) => (t: Tables) =>
    t.domain_cloud_requests!.push({
      request_id,
      fingerprint: JSON.stringify({ route, subject: "issue:a" }),
      outcome: "ok",
      result: lease(subject),
      created_at: 0,
    });
for (const [name, change] of [
  [
    "a typed receipt changed without its event",
    (t: Tables) => {
      const prior = t.domain_cloud_command_receipts!.find(
        (r) =>
          (JSON.parse(String(r.result)) as { id?: string }).id === "forge-1",
      )!;
      const value = {
        fingerprint: String(prior.fingerprint),
        outcome: String(prior.outcome),
        result: JSON.parse(String(prior.result)) as unknown,
      };
      const key = "request:" + String(prior.request_id);
      const row = {
        namespace: "forge/cloud",
        key,
        revision: 1,
        body: JSON.stringify({
          namespace: "forge/cloud",
          key,
          revision: 1,
          value,
          updatedAt: iso(start),
          updatedBy: actor,
        }),
      };
      t.state_records!.push(row);
      t.state_records!.sort((a, b) =>
        String(a.namespace) + "/" + String(a.key) <
        String(b.namespace) + "/" + String(b.key)
          ? -1
          : 1,
      );
      t.state_events!.push({
        sequence: t.state_events!.length + 1,
        namespace: "forge/cloud",
        key,
        body: JSON.stringify({
          type: "forge/cloud:record.updated@1",
          namespace: "forge/cloud",
          key,
          revision: 1,
          at: iso(start),
          actor,
          data: value,
        }),
      });
      const stored = JSON.parse(String(row.body)) as { value: Receipt };
      stored.value.fingerprint = `sha256:${"0".repeat(64)}`;
      row.body = JSON.stringify(stored);
    },
  ],
  [
    "a raw receipt forged with a typed-command route",
    forged("forged-1", "issue.create", "issue:a"),
  ],
  [
    "a raw lease receipt whose result names another subject",
    forged("forged-2", "claim", "issue:b"),
  ],
  [
    "an issue row carrying an oversized selection",
    (t: Tables) => {
      const row = t.state_records!.find(
        (r) =>
          r.namespace === "forge/work" &&
          /^issue:work-\d+$/.test(String(r.key)),
      )!;
      const event = [...t.state_events!]
        .reverse()
        .find((e) => e.namespace === "forge/work" && e.key === row.key)!;
      const grow = (body: unknown, field: "value" | "data") => {
        const parsed = JSON.parse(String(body)) as Record<
          string,
          Record<string, unknown>
        >;
        parsed[field]!.selection = selection("k".repeat(1_048_576));
        return JSON.stringify(parsed);
      };
      row.body = grow(row.body, "value");
      event.body = grow(event.body, "data");
    },
  ],
  ...[
    null,
    [],
    {},
    { version: 1, principal: "sha256:" + "a".repeat(64) },
    { version: 2, principal: 0 },
    { version: 2, principal: "not-a-digest" },
    { version: 2, principal: "sha256:" + "a".repeat(64), extra: true },
  ].map(
    (scope) =>
      [
        `a raw receipt with malformed scope ${JSON.stringify(scope)}`,
        (t: Tables) => {
          t.domain_cloud_requests!.push({
            request_id: "bad-scope",
            outcome: "ok",
            result: lease("issue:a"),
            fingerprint: JSON.stringify({
              route: "claim",
              subject: "issue:a",
              scope,
            }),
            created_at: 0,
          });
        },
      ] as const,
  ),
] as const)
  test(`a restore of ${name} is RESTORE_INVALID_ROW and leaves the target unprovisioned and empty`, async () => {
    const bad = structuredClone((await largest(vars, "small")).tables);
    change(bad);
    const t = fixture(vars, "target");
    const got = await t.admin(
      "restore",
      JSON.stringify({ format: DUMP, tables: bad }),
    );
    expect([got.status, got.json.error?.code]).toEqual([
      400,
      "RESTORE_INVALID_ROW",
    ]);
    expect((await t.admin("status")).json.value!.initialized).toBe(false);
    expect(Object.values(tablesOf(t.db)).flat()).toEqual([]);
  }, 60_000);

for (const trip of ["whole", "paged"] as const)
  test(`a ${trip} restore of an issue with a null value is RESTORE_INVALID_ROW`, async () => {
    const { tables } = await projectWith((w) => w.issue(1));
    const matchesIssue = (row: { namespace?: unknown; key?: unknown }) =>
      row.namespace === WORK && row.key === issueKey(1);
    const record = tables.state_records!.find(matchesIssue)!;
    const event = tables.state_events!.find(matchesIssue)!;
    const recordBody = JSON.parse(String(record.body)) as { value: unknown };
    const eventBody = JSON.parse(String(event.body)) as { data: unknown };
    recordBody.value = null;
    eventBody.data = null;
    record.body = JSON.stringify(recordBody);
    event.body = JSON.stringify(eventBody);
    await refuses(trip, tables, "RESTORE_INVALID_ROW", 400);
  }, 60_000);

// A token bound to a session proves it: a body that names another session, on the same device, is refused.
test("a session-bound token cannot act as another session, on a first write or a replay, and a sessionless token keeps the device as the boundary", async () => {
  const { f, token: sessionless } = await updateRows();
  const s1 = await f.device(day, "laptop", "s1");
  const s2 = await f.device(day, "laptop", "s2");
  const before = writes(f);
  // The holder is laptop session s1 at generation 2: a token bound to s2 cannot name s1.
  for (const [name, send] of [
    ["update", revise("m-1")],
    ["dep", depCall("m-9")],
    ["close", closeCall("m-10")],
    ["link", linkCall("m-11")],
    ["claim", claim("m-6", { id: "forge-12" })],
    ["renew", renewal("m-7")],
    ["release", giveUp("m-8")],
    [
      "create",
      make(
        "m-2",
        { title: "New" },
        { context: { actor, session: { id: "s1" } } },
      ),
    ],
    [
      "comment",
      note(
        "m-3",
        { id: "forge-12", body: "x" },
        { context: { actor, session: { id: "s1" } } },
      ),
    ],
  ] as const) {
    const got = await f.send(send, { token: s2 });
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      403,
      "AUTH_DEVICE_MISMATCH",
      1,
    ]);
    expect(got.json.error?.message).toBe(
      "The request names a session other than the token's",
    );
    expect([name, writes(f)]).toEqual([name, before]);
  }
  // A matching session passes; so does a token with no session, which names s1 itself.
  const first = await f.send(revise("m-4"), { token: s1 });
  expect([first.status, first.json.result]).toMatchObject([
    200,
    { title: "Edited", revision: 4 },
  ]);
  const kept = f.snapshot();
  // A replay is checked the same way: s2 cannot read or repeat the s1 result.
  const forged = await f.send(revise("m-4"), { token: s2 });
  expect([forged.status, forged.code]).toEqual([403, "AUTH_DEVICE_MISMATCH"]);
  expect(forged.text).not.toContain("Edited");
  expect(f.snapshot()).toBe(kept);
  const again = await f.send(revise("m-4"), { token: s1 });
  expect([again.status, again.text]).toEqual([200, first.text]);
  const open = await f.send(
    revise("m-5", patch({ expectRevision: 4, title: "Open" })),
    { token: sessionless },
  );
  expect([open.status, open.json.result]).toMatchObject([
    200,
    { title: "Open", revision: 5 },
  ]);
}, 60_000);

test("the cloud issue.claim agrees with the local handler on whole results, rows, leases and events", async () => {
  const { f, token } = await claimRows();
  const twin = Database.deserialize(f.db.serialize());
  const ready = () => readyIds(f, token);
  const claimed = [12, 1, 25, 26, 27];
  const others = () =>
    JSON.stringify(
      f.db
        .query(
          `SELECT * FROM state_leases WHERE subject NOT IN (${claimed.map((n) => `'issue:work-${n}'`).join()}) ORDER BY subject`,
        )
        .all(),
    );
  const records = JSON.stringify(rowsOf(f.db, "forge/work"));
  const before = [others(), await ready()];
  const cases: [string, object, number][] = [
    ["c-0", { id: "forge-12" }, 1],
    ["c-1", { id: "acme-1", ttlSeconds: 60 }, 1],
    ["c-2", { id: "work-25" }, 1],
    ["c-3", { id: "FORGE-26", ttlSeconds: 86_400 }, 1],
    ["c-4", { id: "forge-27" }, 3],
  ];
  const results: unknown[] = [];
  for (const [i, [requestId, input, generation]] of cases.entries()) {
    const got = await f.send(claim(requestId, input), {
      token,
      via: i % 2 ? "direct" : createWorker(),
    });
    const want = localClaim(twin, f, requestId, input);
    expect([requestId, got.status, got.exit]).toEqual([requestId, 200, 0]);
    expect(got.json).toEqual({
      ok: true,
      op: "issue.claim",
      status: "OK",
      result: want.result,
      warnings: [],
    } as never);
    expect(want.result).toMatchObject({ generation });
    results.push(got.json.result);
  }
  // The first claim: generation 1 and the server's now plus the default 3,600 seconds.
  expect(results[0]).toEqual({
    id: "forge-12",
    generation: 1,
    expiresAt: iso(start + 3_600_000),
  });
  const withoutFreezePin = (bodies: string[]) =>
    bodies.map((body) =>
      body.replace(',{"expectRevision":0,"key":"autopilot:global"}', ""),
    );
  expect(eventsOf(f.db, "forge/work")).toEqual(
    withoutFreezePin(eventsOf(twin, "forge/work")),
  );
  expect(eventsOf(f.db, "forge/work")).toHaveLength(cases.length);
  expect(leasesIn(f.db)).toBe(leasesIn(twin));
  expect(requestsIn(f.db)).toBe(requestsIn(twin));
  expect(rowsOf(f.db, "forge/work")).toEqual(rowsOf(twin, "forge/work"));
  // Each claim leaves its issue record, and every other lease, as it was; each is removed from ready.
  expect(JSON.stringify(rowsOf(f.db, "forge/work"))).toBe(records);
  expect(rowsOf(f.db, "forge/cloud")).toHaveLength(cases.length);
  const after = [others(), await ready()];
  expect(after[0]).toBe(before[0]);
  expect(after[1]).toEqual(
    (before[1] as string[]).filter((id) => !claimed.map(String).includes(id)),
  );
  expect((before[1] as string[]).length - (after[1] as string[]).length).toBe(
    claimed.length,
  );
}, 60_000);

test("every refusal agrees with the local handler, writes nothing, and is not recorded, so a retry runs again", async () => {
  const { f, token } = await claimRows();
  const tablet = await f.device(day, "tablet");
  const twin = Database.deserialize(f.db.serialize());
  const before = writes(f);
  const s1 = { session: "s1", device: "laptop" };
  const s2 = { session: "s2", device: "laptop" };
  const b1 = { session: "b1", device: "tablet" };
  // [name, issue as the caller wrote it, who, [status, code, exit]]
  const cases: [
    string,
    string,
    { session: string; device: string },
    readonly [number, string, number],
  ][] = [
    ["same device", "forge-4", s2, [409, "LEASE_HELD", 4]],
    ["another device", "forge-4", b1, [409, "LEASE_HELD", 4]],
    ["same holder again", "forge-4", s1, [409, "LEASE_HELD", 4]],
    ["held and blocked", "forge-28", s1, [409, "LEASE_HELD", 4]],
    ["blocked", "forge-20", s1, [409, "CLAIM_BLOCKED", 1]],
    ["closed", "forge-23", s1, [409, "INPUT_CONFLICT", 4]],
    ["cleanup reserved", "forge-24", s1, [409, "INPUT_CONFLICT", 4]],
    ["cleanup on an absent issue", "forge-98", s1, [409, "INPUT_CONFLICT", 4]],
    ["absent", "forge-99", s1, [404, "NOT_FOUND", 3]],
    ["absent, as written", "FORGE-99", s1, [404, "NOT_FOUND", 3]],
  ];
  for (const [i, [name, id, who, want]] of cases.entries()) {
    const send = () =>
      f.send(claim(`f-${i}`, { id }, asSession(who.session)), {
        token: who.device === "tablet" ? tablet : token,
      });
    const got = await send();
    const local = localClaim(twin, f, `f-${i}`, { id }, who);
    expect([name, got.status, got.code, got.exit]).toEqual([name, ...want]);
    expect(local.error).toBeDefined();
    expect([name, got.json.error]).toEqual([
      name,
      withoutRepair(local.error),
    ] as never);
    expect([name, writes(f)]).toEqual([name, before]);
    const again = await send();
    expect([name, again.text]).toEqual([name, got.text]);
    expect([name, writes(f)]).toEqual([name, before]);
  }
  // A held issue names the full current holder and expiry; a blocked one names each blocker, with its holder.
  const held = await f.send(claim("h-1", { id: "forge-4" }, asSession("s2")), {
    token,
  });
  expect(held.json.error).toMatchObject({
    lease: { holder, generation: 2, expiresAt: iso(start + 1) },
  });
  const blocked = await f.send(claim("h-2", { id: "forge-20" }), { token });
  expect(blocked.json.error).toMatchObject({
    observed: {
      blockers: [
        { id: "forge-21", holder, holderUnverified: true },
        { id: "forge-99" },
      ],
    },
  });
  expect(blocked.json.error?.message).toContain("forge-21 (open)");
  expect(blocked.json.error?.message).toContain("forge-99 (missing)");
  // Competing and collaborative issues are refused as they are for a read.
  for (const n of [29, 30]) {
    const got = await f.send(claim(`m-${n}`, { id: `forge-${n}` }), { token });
    expect([n, got.status, got.code, got.exit]).toEqual([
      n,
      400,
      "INPUT_INVALID",
      6,
    ]);
    expect(got.json.error?.message).toContain("Competing and collaborative");
  }
  expect(writes(f)).toBe(before);
}, 60_000);

test("bad input and reopen or reason are refused as INPUT_INVALID with one refusal receipt per fresh request id, replayed unchanged, and nothing is claimed", async () => {
  const { f, token } = await claimRows();
  const kept = () => JSON.stringify([work(f), leasesIn(f.db)]);
  const before = kept();
  const id = "forge-12";
  const cases: [string, object, boolean][] = [
    ["no id", {}, false],
    ["unknown key", { id, extra: marker }, false],
    ["caller key", { id, key: "issue:work-12" }, false],
    ["ttl zero", { id, ttlSeconds: 0 }, false],
    ["ttl fraction", { id, ttlSeconds: 1.5 }, false],
    ["ttl as text", { id, ttlSeconds: "5" }, false],
    ["ttl over the schema's week", { id, ttlSeconds: 604_801 }, false],
    ["malformed id", { id: "nope" }, false],
    ["unknown prefix", { id: "zzz-1" }, false],
    ["id not text", { id: 12 }, false],
    ["reopen", { id, reopen: "x" }, true],
    ["reason", { id, reason: "x" }, true],
    ["reopen and reason", { id, reopen: "x", reason: "y" }, true],
    ["empty reason", { id, reason: "" }, true],
    ["null reopen", { id, reopen: null }, true],
  ];
  const texts: string[] = [];
  for (const [i, [name, input, named]] of cases.entries()) {
    const got = await f.send(claim(`b-${i}`, input), { token });
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      400,
      "INPUT_INVALID",
      6,
    ]);
    // A refusal by name says so; none repeats what the caller sent.
    expect(got.json.error?.message.includes(unsupported)).toBe(named);
    expect(JSON.stringify(got.json)).not.toContain(marker);
    expect([name, kept()]).toEqual([name, before]);
    expect(receiptOf(f, `b-${i}`)).toMatchObject({
      outcome: "refused",
      result: got.json.error,
    });
    expect(commandRows(f.db)).toHaveLength(i + 1);
    expect(eventsOf(f.db, "forge/cloud")).toHaveLength(0);
    texts.push(got.text);
  }
  const done = f.snapshot();
  const again = await f.send(claim("b-0", cases[0]![1]), { token });
  expect([again.status, again.text]).toEqual([400, texts[0]!]);
  const changed = await f.send(claim("b-0"), { token });
  expect([changed.status, changed.code, changed.exit]).toEqual([
    409,
    "INPUT_CONFLICT",
    4,
  ]);
  // No receipt without a valid fresh request id, and none for a dry run.
  for (const [more, status] of [
    [{ requestId: "bad id!" }, 400],
    [{ dryRun: true }, 503],
  ] as const)
    expect(
      (await f.send(claim("b-99", { id, reopen: "x" }, more), { token }))
        .status,
    ).toBe(status);
  expect(f.snapshot()).toBe(done);
  // Nothing was held back: the same issue is claimed by the next valid request.
  const next = await f.send(claim("b-ok"), { token });
  expect([next.status, next.json.result]).toMatchObject([
    200,
    { id: "forge-12", generation: 1 },
  ]);
}, 60_000);

test("a ttl over 24 hours or past the token's expiry is INPUT_INVALID and never clamped, and the cap and the expiry themselves are accepted", async () => {
  const { f, token } = await claimRows();
  // Expires 3,599 seconds from now: the default 3,600 seconds does not fit.
  const short = await f.device(3_599_000, "tablet");
  const before = writes(f);
  // A message is a refusal that writes nothing; an expiry is a grant: 24 hours is the cap and this
  // token's whole life, and 3,599 seconds is the short token's.
  const cases: [string, string, object, string | number][] = [
    ["over the cap", token, { id: "forge-12", ttlSeconds: 86_401 }, "24 hours"],
    ["the default past expiry", short, { id: "forge-12" }, "token expiry"],
    [
      "one second past expiry",
      short,
      { id: "forge-12", ttlSeconds: 3600 },
      "token expiry",
    ],
    ["the cap", token, { id: "forge-12", ttlSeconds: 86_400 }, start + day],
    [
      "the token's expiry",
      short,
      { id: "forge-1", ttlSeconds: 3599 },
      start + 3_599_000,
    ],
  ];
  for (const [i, [name, bearer, input, want]] of cases.entries()) {
    const got = await f.send(claim(`t-${i}`, input), { token: bearer });
    if (typeof want === "number") {
      expect([name, got.status, got.json.result]).toMatchObject([
        name,
        200,
        { expiresAt: iso(want) },
      ]);
      continue;
    }
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      400,
      "INPUT_INVALID",
      6,
    ]);
    expect(got.json.error?.message).toContain(want);
    expect([name, writes(f)]).toEqual([name, before]);
  }
}, 60_000);

test("after a release by the raw route another session claims with a fresh id and gets the next generation, and an earlier refusal does not block the same id", async () => {
  const { f, token } = await claimRows();
  const tablet = await f.device(day, "tablet");
  const issue = JSON.stringify(issueRow(f));
  const ready = () => readyIds(f, token);
  const first = await f.send(claim("k-1"), { token });
  expect([first.status, first.json.result]).toMatchObject([
    200,
    { generation: 1 },
  ]);
  expect(await ready()).not.toContain("12");
  const again = () =>
    f.send(claim("k-2", { id: "forge-12" }, asSession("b1")), {
      token: tablet,
    });
  const refused = await again();
  expect([refused.status, refused.code]).toEqual([409, "LEASE_HELD"]);
  const released = await release(f, token, 12, 1);
  expect(released.status).toBe(200);
  expect(await ready()).toContain("12");
  const second = await again();
  expect([second.status, second.exit, second.json.result]).toEqual([
    200,
    0,
    { id: "forge-12", generation: 2, expiresAt: iso(start + 3_600_000) },
  ]);
  expect(await ready()).not.toContain("12");
  expect(JSON.stringify(issueRow(f))).toBe(issue);
  // Acquired, released, acquired: the engine's own three events.
  expect(eventsOf(f.db, "forge/work")).toHaveLength(3);
}, 60_000);

const LEASE_OPS = [
  ["issue.renew", renewal],
  ["issue.release", giveUp],
] as const;
// updateRows, plus issues 31 to 35 for the ways a held lease is lost: none, held on the tablet, held by session s2,
// expired, and released. Issue 12 is held by laptop session s1 at generation 2, so the caller can name another one.
async function fenceRows() {
  const rows = await updateRows();
  const { f } = rows;
  for (const n of [31, 32, 33, 34, 35])
    f.put(stored({ id: `work-${n}` }), {}, `issue:work-${n}`);
  const named = (id: string, device: string) => ({
    actor,
    session: { id, device },
  });
  f.lease({ holder: named("s1", "tablet") }, "issue:work-32");
  f.lease({ holder: named("s2", "laptop") }, "issue:work-33");
  f.lease({ holder, expiresAt: iso(start - 1) }, "issue:work-34");
  f.lease({ holder, releasedAt: iso(start - 5) }, "issue:work-35");
  return rows;
}

for (const [op, send] of LEASE_OPS) {
  const renews = op === "issue.renew";
  const cases: [string, object][] = renews
    ? [
        ["c-0", { id: "forge-12" }],
        ["c-1", { id: "acme-1", ttlSeconds: 60 }],
        ["c-2", { id: "FORGE-20", ttlSeconds: 86_400 }],
        ["c-3", { id: "work-12", ttlSeconds: 7200 }],
      ]
    : [
        ["c-0", { id: "forge-12" }],
        ["c-1", { id: "acme-1" }],
        ["c-2", { id: "FORGE-20" }],
      ];
  test(`the cloud ${op} agrees with the local handler on whole results, rows, leases and events, for the current, historical and upper case ids`, async () => {
    const { f, token } = await updateRows();
    const twin = Database.deserialize(f.db.serialize());
    const touched = ["issue:work-1", "issue:work-12", "issue:work-20"];
    const others = () =>
      JSON.stringify(
        f.db
          .query(
            `SELECT * FROM state_leases WHERE subject NOT IN (${touched.map((s) => `'${s}'`).join()}) ORDER BY subject`,
          )
          .all(),
      );
    const records = JSON.stringify(rowsOf(f.db, "forge/work"));
    const before = [others(), await readyIds(f, token)];
    const results: unknown[] = [];
    for (const [i, [requestId, input]] of cases.entries()) {
      const got = await f.send(send(requestId, input), {
        token,
        via: i % 2 ? "direct" : createWorker(),
      });
      const want = localLease(op, twin, f, requestId, input);
      expect([requestId, got.status, got.exit]).toEqual([requestId, 200, 0]);
      expect(got.json).toEqual({
        ok: true,
        op,
        status: "OK",
        result: want.result,
        warnings: [],
      } as never);
      results.push(got.json.result);
    }
    // The first request: the same generation, and for a renew the server's now plus the default 3,600 seconds.
    expect(results[0]).toEqual(
      renews
        ? { id: "forge-12", generation: 2, expiresAt: iso(start + 3_600_000) }
        : { id: "forge-12" },
    );
    if (renews)
      expect(results.slice(1, 3)).toEqual([
        { id: "forge-1", generation: 2, expiresAt: iso(start + 60_000) },
        { id: "forge-20", generation: 2, expiresAt: iso(start + day) },
      ]);
    expect(eventsOf(f.db, "forge/work")).toEqual(eventsOf(twin, "forge/work"));
    expect(eventsOf(f.db, "forge/work")).toHaveLength(cases.length);
    expect(leasesIn(f.db)).toBe(leasesIn(twin));
    expect(rowsOf(f.db, "forge/work")).toEqual(rowsOf(twin, "forge/work"));
    // Issue rows and every other lease stay as they were; a renewed issue stays held, a released one is eligible again.
    expect(JSON.stringify(rowsOf(f.db, "forge/work"))).toBe(records);
    expect(rowsOf(f.db, "forge/cloud")).toHaveLength(cases.length);
    expect(others()).toBe(before[0] as string);
    const after = await readyIds(f, token);
    if (renews) expect(after).toEqual(before[1] as string[]);
    else {
      expect((before[1] as string[]).includes("12")).toBe(false);
      expect(["1", "12"].filter((n) => !after.includes(n))).toEqual([]);
    }
  }, 60_000);

  test(`${op} refuses every lease the caller does not hold with the local code and message, writes nothing, and is not recorded, so a retry runs again`, async () => {
    const { f, token } = await fenceRows();
    const twin = Database.deserialize(f.db.serialize());
    const before = writes(f);
    const held = [409, "LEASE_NOT_HELD", 4] as const;
    const stale = [409, "LEASE_STALE", 4] as const;
    // [name, issue as the caller wrote it, the generation and session it names, [status, code, exit]]
    const refusals: [
      string,
      string,
      { generation?: number; session?: string },
      readonly [number, string, number],
    ][] = [
      ["no lease", "forge-31", {}, held],
      ["another device", "forge-32", {}, held],
      ["another session", "forge-33", {}, held],
      ["the caller names another session", "forge-12", { session: "s2" }, held],
      ["an older generation", "forge-12", { generation: 1 }, stale],
      ["a newer generation", "forge-12", { generation: 3 }, stale],
      ["expired", "forge-34", {}, [409, "LEASE_EXPIRED", 4]],
      ["released", "forge-35", {}, held],
      ["absent", "forge-99", {}, [404, "NOT_FOUND", 3]],
      ["absent, as written", "FORGE-99", {}, [404, "NOT_FOUND", 3]],
    ];
    for (const [i, [name, id, who, want]] of refusals.entries()) {
      const context = {
        actor,
        session: { id: who.session ?? "s1" },
        leaseGeneration: who.generation ?? 2,
      };
      const run = () => f.send(send(`f-${i}`, { id }, { context }), { token });
      const got = await run();
      const local = localLease(op, twin, f, `f-${i}`, { id }, who);
      expect([name, got.status, got.code, got.exit]).toEqual([name, ...want]);
      expect(local.error).toBeDefined();
      expect([name, got.json.error]).toEqual([
        name,
        withoutRepair(local.error),
      ] as never);
      expect([name, writes(f)]).toEqual([name, before]);
      const again = await run();
      expect([name, again.text]).toEqual([name, got.text]);
      expect([name, writes(f)]).toEqual([name, before]);
    }
    // No refusal receipt blocks a retry: the same request id works once the caller holds the lease.
    f.lease({ holder }, "issue:work-31");
    const retry = await f.send(
      send("f-0", { id: "forge-31" }, { context: leased }),
      { token },
    );
    expect(retry.status).toBe(200);
  }, 60_000);

  test(`${op} refuses bad input as INPUT_INVALID with one refusal receipt per fresh request id, replayed unchanged, and leaves the lease held`, async () => {
    const { f, token } = await updateRows();
    const kept = () => JSON.stringify([work(f), leasesIn(f.db)]);
    const before = kept();
    const id = "forge-12";
    const ttls: [string, object][] = renews
      ? [
          ["ttl zero", { id, ttlSeconds: 0 }],
          ["ttl fraction", { id, ttlSeconds: 1.5 }],
          ["ttl as text", { id, ttlSeconds: "5" }],
          ["ttl over the schema's week", { id, ttlSeconds: 604_801 }],
        ]
      : [["a ttl", { id, ttlSeconds: 60 }]];
    const cases: [string, object][] = [
      ["no id", {}],
      ["unknown key", { id, extra: marker }],
      ["caller key", { id, key: "issue:work-12" }],
      ["caller subject", { id, subject: "issue:work-12" }],
      ["caller holder", { id, holder }],
      ["reason", { id, reason: "x" }],
      ["malformed id", { id: "nope" }],
      ["unknown prefix", { id: "zzz-1" }],
      ["id not text", { id: 12 }],
      ...ttls,
    ];
    const texts: string[] = [];
    for (const [i, [name, input]] of cases.entries()) {
      const got = await f.send(send(`b-${i}`, input), { token });
      expect([name, got.status, got.code, got.exit]).toEqual([
        name,
        400,
        "INPUT_INVALID",
        6,
      ]);
      expect(JSON.stringify(got.json)).not.toContain(marker);
      expect([name, kept()]).toEqual([name, before]);
      expect(receiptOf(f, `b-${i}`)).toMatchObject({
        outcome: "refused",
        result: got.json.error,
      });
      expect(commandRows(f.db)).toHaveLength(i + 1);
      expect(eventsOf(f.db, "forge/cloud")).toHaveLength(0);
      texts.push(got.text);
    }
    const done = f.snapshot();
    const again = await f.send(send("b-0", cases[0]![1]), { token });
    expect([again.status, again.text]).toEqual([400, texts[0]!]);
    const changed = await f.send(send("b-0"), { token });
    expect([changed.status, changed.code, changed.exit]).toEqual([
      409,
      "INPUT_CONFLICT",
      4,
    ]);
    // No receipt without a valid fresh request id, and none for a dry run.
    for (const [more, status] of [
      [{ requestId: "bad id!" }, 400],
      [{ dryRun: true }, 503],
    ] as const)
      expect(
        (await f.send(send("b-99", { id, reason: "x" }, more), { token }))
          .status,
      ).toBe(status);
    expect(f.snapshot()).toBe(done);
    // Nothing was spent: the next valid request still holds the lease.
    expect((await f.send(send("b-ok"), { token })).status).toBe(200);
  }, 60_000);
}

test("a renew ttl over 24 hours or past the token's expiry is INPUT_INVALID and never clamped, and the cap and the expiry themselves are accepted", async () => {
  const { f, token } = await updateRows();
  // Expires 3,599 seconds from now: the default 3,600 seconds does not fit.
  const short = await f.device(3_599_000);
  const before = writes(f);
  const cases: [string, string, object, string | number][] = [
    ["over the cap", token, { id: "forge-12", ttlSeconds: 86_401 }, "24 hours"],
    ["the default past expiry", short, { id: "forge-12" }, "token expiry"],
    [
      "one second past expiry",
      short,
      { id: "forge-12", ttlSeconds: 3600 },
      "token expiry",
    ],
    ["the cap", token, { id: "forge-12", ttlSeconds: 86_400 }, start + day],
    [
      "the token's expiry",
      short,
      { id: "forge-1", ttlSeconds: 3599 },
      start + 3_599_000,
    ],
  ];
  for (const [i, [name, bearer, input, want]] of cases.entries()) {
    const got = await f.send(renewal(`t-${i}`, input), { token: bearer });
    if (typeof want === "number") {
      expect([name, got.status, got.json.result]).toMatchObject([
        name,
        200,
        { expiresAt: iso(want) },
      ]);
      continue;
    }
    expect([name, got.status, got.code, got.exit]).toEqual([
      name,
      400,
      "INPUT_INVALID",
      6,
    ]);
    expect(got.json.error?.message).toContain(want);
    expect([name, writes(f)]).toEqual([name, before]);
  }
}, 60_000);

test("after a release a renew is refused and another session claims the issue at the next generation", async () => {
  const { f, token } = await updateRows();
  const tablet = await f.device(day, "tablet");
  expect((await f.send(giveUp("k-1"), { token })).status).toBe(200);
  const renewed = await f.send(renewal("k-2"), { token });
  expect([renewed.status, renewed.code, renewed.exit]).toEqual([
    409,
    "LEASE_NOT_HELD",
    4,
  ]);
  const took = await f.send(claim("k-3", { id: "forge-12" }, asSession("b1")), {
    token: tablet,
  });
  expect([took.status, took.json.result]).toMatchObject([
    200,
    { id: "forge-12", generation: 3 },
  ]);
}, 60_000);

// forge-1311: a restore gives the project an issue number floor, so create works on a restored legacy project.
const WORK = "forge/work";
const FLOOR = "allocation:issue:work-";
const RESTORER = { kind: "agent", id: "cloud-restore" } as const;
const TRIPS = ["whole", "paged"] as const;
type Trip = (typeof TRIPS)[number];
type Part = { format: string; tables: Tables };
const issueKey = (n: number) => `issue:work-${n}`;
interface FloorWrite {
  put: (key: string, value: unknown, revision?: number, ns?: string) => void;
  drop: (key: string, revision: number) => void;
  issue: (number: number) => void;
  floor: (value: unknown, revision?: number) => void;
}
type Build = (w: FloorWrite, owner: StateOwner) => void;

/** A project whose history is written through the state owner; its five tables are read with plain SQL. */
async function projectWith(
  build: Build,
  settings: Record<string, unknown> = vars,
) {
  const f = fixture(settings);
  await f.device();
  const owner = owned(f);
  const put = (key: string, value: unknown, revision = 0, ns = WORK) => {
    owner.put(ns, key, value, actor, { expectRevision: revision });
  };
  build(
    {
      put,
      drop: (key, revision) => {
        owner.delete(WORK, key, actor, { expectRevision: revision });
      },
      issue: (n) => put(issueKey(n), stored({ id: `work-${n}` })),
      floor: (value, revision = 0) => put(FLOOR, value, revision),
    },
    owner,
  );
  return { f, tables: tablesOf(f.db) };
}
// Live work-1, and work-2 created, renamed and deleted, with no floor: a project from before floors.
const legacy: Build = (w) => {
  w.issue(1);
  w.issue(2);
  w.put(issueKey(2), stored({ id: "work-2", title: "Renamed" }), 1);
  w.drop(issueKey(2), 2);
};

/** The source's real export: the whole dump, or every page of it in order. */
async function exported(f: F, trip: Trip): Promise<Part[]> {
  if (trip === "whole")
    return [(await f.admin("dump")).json.value as unknown as Part];
  const pages: Part[] = [];
  let cursor = "start";
  for (;;) {
    const page = (await f.admin(`dump?cursor=${encodeURIComponent(cursor)}`))
      .json.value!;
    pages.push(page as unknown as Part);
    expect(pages.length).toBeLessThan(30);
    if ((page.next ?? null) === null) return pages;
    cursor = page.next!;
  }
}
const asText = (row: object) => JSON.stringify(row);

/** Restores `tables` through the real admin route, whole or in pages, checking what each earlier page staged. */
async function restoreInto(
  trip: Trip,
  tables: Tables,
  o: {
    per?: number;
    settings?: Record<string, unknown>;
    target?: F;
    parts?: Part[];
    fail?: (sql: string, bindings: unknown[]) => boolean;
  } = {},
) {
  const t = o.target ?? fixture(o.settings ?? vars);
  const parts: Part[] =
    o.parts ??
    (trip === "whole"
      ? [{ format: DUMP, tables }]
      : pagesOf(tables, o.per ?? 2));
  const calls: { sql: string; bindings: unknown[] }[] = [];
  const original = t.storage.sql.exec.bind(t.storage.sql);
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  const spy = spyOn(t.storage.sql, "exec").mockImplementation(
    (sql, ...bindings) => {
      calls.push({ sql, bindings });
      if (o.fail?.(sql, bindings)) throw new Error("injected restore failure");
      return original(sql, ...bindings);
    },
  );
  const staged: Tables = Object.fromEntries(
    Object.keys(tables).map((table) => [table, []]),
  );
  let got!: Awaited<ReturnType<F["admin"]>>;
  let at = -1;
  try {
    for (const [i, part] of parts.entries()) {
      got = await t.admin("restore", JSON.stringify(part));
      at = i;
      if (got.status !== 200) break;
      if (i === parts.length - 1) break;
      // Before the last page the project holds exactly the rows sent so far: no derived row, and not provisioned.
      for (const [table, rows] of Object.entries(part.tables))
        staged[table]!.push(...rows);
      expect(differing(tablesOf(t.db), staged)).toEqual([]);
      expect((await t.admin("status")).json.value!.initialized).toBe(false);
    }
  } finally {
    spy.mockRestore();
    quiet.mockRestore();
  }
  return { t, got, parts, calls, at };
}
for (const trip of TRIPS)
  for (const prefix of ["s2:", "l2:", "x2:"])
    test(`state receipt restore table: ${trip}/${prefix}`, async () => {
      const f = await stateFixture(),
        target = fixture();
      try {
        expect((await f.commit(await f.plan(stateEntries("one")))).status).toBe(
          200,
        );
        const tables = (await f.admin("dump")).json.value!.tables;
        const receipt = tables.domain_cloud_command_receipts![0]!;
        expect(String(receipt.request_id)).toMatch(/^s2:[a-f0-9]{64}$/);
        receipt.request_id = String(receipt.request_id).replace("s2:", prefix);
        const { got } = await restoreInto(trip, tables, { target, per: 1 });
        expect([got.status, got.json.error?.code]).toEqual(
          prefix === "s2:" ? [200, undefined] : [400, "RESTORE_INVALID_ROW"],
        );
        if (prefix === "s2:")
          await expectFloor(target, tables, [issueFloor(0)]);
        else expect(Object.values(tablesOf(target.db)).flat()).toEqual([]);
      } finally {
        f.db.close();
        target.db.close();
        mock.restore();
      }
    }, 30_000);

async function refuses(
  trip: Trip,
  tables: Tables,
  code: string,
  status: number,
  o: Parameters<typeof restoreInto>[2] = {},
) {
  const { t, got } = await restoreInto(trip, tables, o);
  expect([got.status, got.json.error?.code]).toEqual([status, code]);
  expect(got.text).toContain('"retry":"never"');
  expect((await t.admin("status")).json.value!.initialized).toBe(false);
  expect(Object.values(tablesOf(t.db)).flat()).toEqual([]);
  expect(await t.storage.get("restore:next")).toBeUndefined();
  return got;
}
/** A floor the restore added: its record key, value and revision (default 1). */
type Added = { key: string; value: unknown; revision?: number };
const issueFloor = (number: number, revision = 1): Added => ({
  key: FLOOR,
  value: floorAt(number),
  revision,
});
/** One comment or link floor per `allocation:<prefix>` key, at `number`, all at `revision`. */
const childFloors = (want: Record<string, number>, revision = 1): Added[] =>
  Object.entries(want).map(([key, number]) => ({
    key,
    value: { prefix: key.slice("allocation:".length), number },
    revision,
  }));
/**
 * Imported history is retained, live leases are released, and the restore adds exactly `floors`,
 * each as one record and event before the release events.
 */
async function expectFloor(t: F, tables: Tables, floors: readonly Added[]) {
  const after = await restoredTables(t.db, tables);
  const importedEvents = tables.state_events!.length;
  tables = releasedTables(tables, iso(start), floors.length);
  const fresh = (table: string) => {
    const had = new Set(tables[table]!.map(asText));
    return after[table]!.filter((row) => !had.has(asText(row)));
  };
  for (const [table, rows] of Object.entries(tables)) {
    const have = new Set(after[table]!.map(asText));
    expect([table, rows.filter((row) => !have.has(asText(row)))]).toEqual([
      table,
      [],
    ]);
    const made =
      table === "state_records" || table === "state_events" ? floors.length : 0;
    expect([table, after[table]!.length - rows.length]).toEqual([table, made]);
    expect([table, fresh(table).length]).toEqual([table, made]);
  }
  const records = fresh("state_records");
  const events = fresh("state_events");
  expect(records.map((r) => r.key).sort()).toEqual(
    floors.map((f) => f.key).sort(),
  );
  expect(events.map((e) => Number(e.sequence)).sort((x, y) => x - y)).toEqual(
    floors.map((_, i) => importedEvents + 1 + i),
  );
  for (const { key, value, revision: rev = 1 } of floors) {
    const record = records.find((r) => r.key === key);
    expect([record?.namespace, record?.key, record?.revision]).toEqual([
      WORK,
      key,
      rev,
    ]);
    expect(JSON.parse(String(record?.body))).toEqual({
      namespace: WORK,
      key,
      revision: rev,
      value,
      updatedAt: iso(start),
      updatedBy: RESTORER,
    });
    const event = events.find((e) => e.key === key);
    expect([event?.namespace, event?.key]).toEqual([WORK, key]);
    expect(JSON.parse(String(event?.body))).toEqual({
      type: `${WORK}:record.updated@1`,
      namespace: WORK,
      key,
      revision: rev,
      at: iso(start),
      actor: RESTORER,
      data: value,
    });
  }
}
/** Issues a device, then creates once per number: each is the next number at revision 1, and the floor follows it. */
async function createsNext(t: F, numbers: number[]) {
  const token = await t.device();
  for (const [i, n] of numbers.entries()) {
    const got = await t.send(make(`next-${i}`), { token });
    expect([got.status, got.exit, got.json.result]).toMatchObject([
      200,
      0,
      { id: `forge-${n}`, revision: 1 },
    ]);
    expect(floorOf(t)).toEqual(floorAt(n));
  }
}
// Append-only history survives a create: every imported event, and every imported record but the floor.
function historyKept(t: F, tables: Tables) {
  const after = tablesOf(t.db);
  for (const [table, rows] of [
    ["state_events", tables.state_events!],
    ["state_records", tables.state_records!.filter((row) => row.key !== FLOOR)],
  ] as const) {
    const have = new Set(after[table]!.map(asText));
    expect([table, rows.filter((row) => !have.has(asText(row)))]).toEqual([
      table,
      [],
    ]);
  }
}

// Guard: a supplied floor already round-trips on main. The export and restore are the real routes.
for (const trip of TRIPS)
  test(`a ${trip} export and restore keep a supplied floor, its revision and its history exactly, and create allocates above it`, async () => {
    const { f, tables } = await projectWith(
      (w) => {
        w.issue(1);
        w.issue(2);
        w.drop(issueKey(2), 1);
        w.floor(floorAt(12));
      },
      { ...vars, DUMP_PAGE_BYTES: "1500" },
    );
    const parts = await exported(f, trip);
    if (trip === "paged") expect(parts.length).toBeGreaterThan(1);
    const { t, got } = await restoreInto(trip, tables, { parts });
    expect(got.status).toBe(200);
    expect(differing(await restoredTables(t.db, tables), tables)).toEqual([]);
    await createsNext(t, [13]);
    historyKept(t, tables);
    expect(rowsOf(t.db, WORK).map((row) => row.key)).not.toContain(issueKey(2));
  }, 60_000);

for (const trip of TRIPS)
  test(`a ${trip} restore of a legacy project with no floor saves floor 2, and create then allocates 3 and 4 at revision 1`, async () => {
    const { tables } = await projectWith(legacy);
    const { t, got } = await restoreInto(trip, tables);
    expect(got.status).toBe(200);
    await expectFloor(t, tables, [issueFloor(2)]);
    // The counts describe the imported rows, never the generated pair.
    if (trip === "whole")
      expect(
        (got.json.value as unknown as { restored: object }).restored,
      ).toEqual({
        state_records: 1,
        state_events: 4,
        state_leases: 0,
        state_requests: 0,
        domain_cloud_requests: 0,
        domain_cloud_command_receipts: 0,
      });
    await createsNext(t, [3, 4]);
    historyKept(t, tables);
    expect(rowsOf(t.db, WORK).map((row) => row.key)).not.toContain(issueKey(2));
  }, 60_000);

for (const trip of TRIPS)
  test(`a ${trip} restore of only deleted history saves its number, derived only when the last page lands`, async () => {
    const { tables } = await projectWith((w) => {
      w.issue(10);
      w.drop(issueKey(10), 1);
    });
    const { t, got, parts } = await restoreInto(trip, tables, { per: 1 });
    // The update and the delete are on separate pages.
    expect(parts.length).toBe(trip === "paged" ? 2 : 1);
    expect(got.status).toBe(200);
    await expectFloor(t, tables, [issueFloor(10)]);
    await createsNext(t, [11]);
  }, 60_000);

for (const [name, build] of [
  ["no records at all", () => {}],
  [
    "a lease on issue 99 and no records",
    (_w, owner) => {
      owner.acquire(
        WORK,
        "issue:work-99",
        { actor, session: { id: "s1" } },
        day,
        "lease-1",
      );
    },
  ],
] as [string, Build][])
  for (const trip of TRIPS)
    test(`a ${trip} restore of a project with ${name} saves floor 0, and the first create is number 1`, async () => {
      const { tables } = await projectWith(build);
      const { t, got } = await restoreInto(trip, tables);
      expect(got.status).toBe(200);
      await expectFloor(t, tables, [issueFloor(0)]);
      await createsNext(t, [1]);
      historyKept(t, tables);
    }, 60_000);

for (const [name, build] of [
  [
    "below a deleted issue",
    (w: FloorWrite) => {
      w.issue(1);
      w.issue(2);
      w.drop(issueKey(2), 1);
      w.floor(floorAt(1));
    },
  ],
  [
    "below a live issue",
    (w: FloorWrite) => {
      w.issue(5);
      w.floor(floorAt(4));
    },
  ],
  [
    "lowered after a higher earlier value",
    (w: FloorWrite) => {
      w.floor(floorAt(20));
      w.floor(floorAt(15), 1);
    },
  ],
] as const)
  for (const trip of TRIPS)
    test(`a ${trip} restore of a floor ${name} is RESTORE_INVALID_ROW naming the allocation row, and leaves nothing`, async () => {
      const { tables } = await projectWith(build);
      const got = await refuses(trip, tables, "RESTORE_INVALID_ROW", 400);
      expect(got.text).toContain(FLOOR);
    }, 60_000);

for (const [name, value] of [
  ["null", null],
  ["an extra field", { ...floorAt(5), extra: true }],
  ["another prefix", { prefix: "issue:other-", number: 5 }],
  ["a fraction", floorAt(1.5)],
  ["a negative number", floorAt(-1)],
  ["an unsafe number", floorAt(2 ** 53)],
  ["a string number", { prefix: "issue:work-", number: "5" }],
] as const)
  for (const trip of TRIPS)
    test(`a ${trip} restore of a floor holding ${name} is RESTORE_INVALID_ROW and never replaced by a derived value`, async () => {
      const { tables } = await projectWith((w) => {
        w.issue(1);
        w.floor(value);
      });
      const got = await refuses(trip, tables, "RESTORE_INVALID_ROW", 400);
      expect(got.text).toContain(FLOOR);
    }, 60_000);

for (const trip of TRIPS) {
  const numbers: Build = (w, owner) => {
    w.issue(9);
    w.issue(10);
    // None of these is an issue number: another prefix, a non-numeric or zero-padded suffix, another namespace.
    w.put("comment:work-99:1", { id: "work-1", body: "c" });
    w.put("issue:other-50", stored({ id: "other-50" }));
    w.put("issue:work-x77", stored());
    w.put("issue:work-007", stored());
    w.put("link:work-300", { from: "work-1" });
    w.put(issueKey(500), stored({ id: "work-500" }), 0, "forge/cloud");
    owner.acquire(
      WORK,
      "issue:work-99",
      { actor, session: { id: "s1" } },
      day,
      "lease-1",
    );
  };
  test(`a ${trip} restore takes the numerically highest issue key in its namespace and prefix, and ignores every other key`, async () => {
    const { tables } = await projectWith(numbers);
    const { t, got } = await restoreInto(trip, tables);
    expect(got.status).toBe(200);
    // The live comment:work-99:1 is an observed comment group, so the restore also settles its floor (forge-1306).
    await expectFloor(t, tables, [
      issueFloor(10),
      {
        key: "allocation:comment:work-99:",
        value: { prefix: "comment:work-99:", number: 1 },
      },
    ]);
    await createsNext(t, [11]);
  }, 60_000);

  test(`a ${trip} restore refuses an unsafe issue number instead of rounding it`, async () => {
    const { tables } = await projectWith((w) => {
      w.issue(1);
      w.put("issue:work-9007199254740993", stored());
    });
    await refuses(trip, tables, "RESTORE_INVALID_ROW", 400);
  }, 60_000);

  test(`a ${trip} restore keeps a deleted floor number at the next historical revision`, async () => {
    const { tables } = await projectWith((w) => {
      w.issue(1);
      w.floor(floorAt(12));
      w.drop(FLOOR, 1);
    });
    const { t, got } = await restoreInto(trip, tables);
    expect(got.status).toBe(200);
    await expectFloor(t, tables, [issueFloor(12, 3)]);
    await createsNext(t, [13]);
  }, 60_000);

  // forge-1313: a repeated label is refused as a bad row; the duplicate-free history below is what keeps restoring.
  test(`a ${trip} restore with duplicate type labels in its events is RESTORE_INVALID_ROW naming the first event, and leaves nothing`, async () => {
    const { f, tables: plain } = await projectWith((w) => {
      w.issue(10);
      w.put(issueKey(10), stored({ id: "work-10", title: "Renamed" }), 1);
      w.drop(issueKey(10), 2);
    });
    f.db.run(
      `UPDATE state_events SET body=replace(body,'"type":','"type":"ignored","type":')`,
    );
    const tables = tablesOf(f.db);
    expect(tables.state_events!.map((row) => row.body)).not.toEqual(
      plain.state_events!.map((row) => row.body),
    );
    const got = await refuses(trip, tables, "RESTORE_INVALID_ROW", 400, {
      per: 1,
    });
    expect(got.json.error?.message).toBe(
      `state_events row ["${WORK}","${issueKey(10)}"] is not valid state`,
    );
  }, 60_000);

  test(`a ${trip} restore of a deleted floor under duplicate type labels is RESTORE_INVALID_ROW naming the floor event, and leaves nothing`, async () => {
    const { f, tables: plain } = await projectWith((w) => {
      w.issue(1);
      w.floor(floorAt(12));
      w.drop(FLOOR, 1);
    });
    f.db.run(
      `UPDATE state_events SET body=replace(body,'"type":','"type":"ignored","type":') WHERE key=?`,
      [FLOOR],
    );
    const tables = tablesOf(f.db);
    expect(tables.state_events!.map((row) => row.body)).not.toEqual(
      plain.state_events!.map((row) => row.body),
    );
    const got = await refuses(trip, tables, "RESTORE_INVALID_ROW", 400, {
      per: 1,
    });
    expect(got.json.error?.message).toBe(
      `state_events row ["${WORK}","${FLOOR}"] is not valid state`,
    );
  }, 60_000);

  test(`a ${trip} restore of a deleted floor continues at revision 3 with no repeated label, and its own dump restores again`, async () => {
    const { tables } = await projectWith((w) => {
      w.issue(1);
      w.floor(floorAt(12));
      w.drop(FLOOR, 1);
    });
    const { t, got } = await restoreInto(trip, tables, { per: 1 });
    expect(got.status).toBe(200);
    // The floor update was revision 1 and its deletion 2, so the restored floor is revision 3.
    await expectFloor(t, tables, [issueFloor(12, 3)]);
    // The restored history must itself replay: dump the target and restore that dump into a new project.
    const copied = tablesOf(t.db);
    const again = await restoreInto(trip, copied, {
      parts: await exported(t, trip),
    });
    expect(again.got.status).toBe(200);
    expect(differing(await restoredTables(again.t.db, copied), copied)).toEqual(
      [],
    );
    await createsNext(again.t, [13]);
  }, 60_000);

  test(`a ${trip} restore with the identities, the deletion and the floor on different pages derives nothing and overwrites nothing`, async () => {
    const { tables } = await projectWith((w) => {
      w.issue(1);
      w.issue(2);
      w.drop(issueKey(2), 1);
      w.floor(floorAt(12));
    });
    const { t, got, parts } = await restoreInto(trip, tables, { per: 1 });
    if (trip === "paged") expect(parts.length).toBeGreaterThan(3);
    expect(got.status).toBe(200);
    expect(differing(await restoredTables(t.db, tables), tables)).toEqual([]);
  }, 60_000);
}

for (const trip of TRIPS)
  for (const [name, build, limit] of [
    ["event", legacy, 4],
    [
      "record",
      (w: FloorWrite) => {
        w.issue(1);
        w.issue(2);
      },
      2,
    ],
  ] as const)
    test(`a ${trip} restore whose generated ${name} crosses the ${limit} row limit is RESTORE_TOO_LARGE and leaves nothing`, async () => {
      const { tables } = await projectWith(build);
      expect(
        Math.max(...Object.values(tables).map((rows) => rows.length)),
      ).toBe(limit);
      await refuses(trip, tables, "RESTORE_TOO_LARGE", 413, {
        settings: { ...vars, DUMP_MAX_ROWS: String(limit) },
      });
    }, 60_000);

for (const trip of TRIPS)
  test(`a ${trip} restore whose generated floor passes the byte limit is RESTORE_TOO_LARGE, and one exactly at it is restored`, async () => {
    const { tables } = await projectWith(legacy);
    // The same history with the floor written the way the restore writes it: its stored size is the budget.
    const { tables: whole } = await projectWith((w, owner) => {
      legacy(w, owner);
      owner.put(WORK, FLOOR, floorAt(2), RESTORER, { expectRevision: 0 });
    });
    const at = storedBytes(await stoppedTables(whole, start));
    expect(storedBytes(tables)).toBeLessThan(at);
    await refuses(trip, tables, "RESTORE_TOO_LARGE", 413, {
      settings: { ...vars, DUMP_MAX_BYTES: String(at - 1) },
    });
    const { t, got } = await restoreInto(trip, tables, {
      settings: { ...vars, DUMP_MAX_BYTES: String(at) },
    });
    expect(got.status).toBe(200);
    await expectFloor(t, tables, [issueFloor(2)]);
  }, 60_000);

for (const trip of TRIPS)
  for (const [what, table] of [
    ["record", /^INSERT INTO state_records/],
    ["event", /^INSERT INTO state_events\(namespace,key,body(?:,sequence)?\)/],
    ["readback", /^SELECT body, \(SELECT MAX\(sequence\)/],
  ] as const)
    test(`a ${trip} restore whose floor ${what} fails rolls everything back, and a retry saves the same floor`, async () => {
      const { tables } = await projectWith(legacy);
      const failed = await restoreInto(trip, tables, {
        fail: (sql, bindings) =>
          table.test(sql) && (what === "readback" || bindings.includes(FLOOR)),
      });
      expect([failed.got.status, failed.got.json.error?.code]).toEqual([
        500,
        "INTERNAL",
      ]);
      expect((await failed.t.admin("status")).json.value!.initialized).toBe(
        false,
      );
      expect(Object.values(tablesOf(failed.t.db)).flat()).toEqual([]);
      expect(await failed.t.storage.get("restore:next")).toBeUndefined();
      const { t, got } = await restoreInto(trip, tables, {
        target: failed.t,
      });
      expect(got.status).toBe(200);
      await expectFloor(t, tables, [issueFloor(2)]);
      await createsNext(t, [3]);
    }, 60_000);

// forge-1306 B2 begin: comment and link number floors in a restore. Every source is real owner history, with
// deletions made through owner.delete, so each dump is valid; none of them has a comment or link floor.
const KINDS = ["comment", "link"] as const;
type Kind = (typeof KINDS)[number];
const childKey = (kind: Kind, issue: string, n: number) =>
  `${kind}:${issue}:${n}`;
const childValue = (kind: Kind, issue: string, n: number) =>
  kind === "comment"
    ? { id: issue, body: `c${n}` }
    : { id: issue, relation: "references", url: `https://e.example/${n}` };
const numKey = (kind: Kind, issue = "work-1") => `allocation:${kind}:${issue}:`;
const numFloor = (kind: Kind, number: number, issue = "work-1") => ({
  prefix: `${kind}:${issue}:`,
  number,
});
const numRow = (t: F, key: string) => {
  const row = rowsOf(t.db, WORK).find((r) => r.key === key);
  return row === undefined
    ? undefined
    : (JSON.parse(row.body) as { revision: number; value: unknown });
};
/** Live and deleted children of one kind on one issue; an updated child is rewritten once before its deletion. */
function children(
  w: FloorWrite,
  kind: Kind,
  issue: string,
  live: number[],
  gone: number[],
  updated = false,
) {
  for (const n of [...live, ...gone])
    w.put(childKey(kind, issue, n), childValue(kind, issue, n));
  for (const n of gone) {
    if (updated)
      w.put(
        childKey(kind, issue, n),
        { ...childValue(kind, issue, n), edited: true },
        1,
      );
    w.drop(childKey(kind, issue, n), updated ? 2 : 1);
  }
}
// Issues 1 and 2 and their issue floor, so only comment and link floors are missing.
const settled = (w: FloorWrite) => {
  w.issue(1);
  w.issue(2);
  w.floor(floorAt(2));
};
// Higher numbers a restore must ignore: another namespace, another numbered family, a suffix that is not a
// canonical number, a key with no suffix, and a lease-only number.
const noise: Build = (w, owner) => {
  w.put(childKey("comment", "work-1", 99), {}, 0, "forge/other");
  w.put("participant:work-9:50", { holder: "x" });
  w.put("comment:work-1:007", childValue("comment", "work-1", 7));
  w.put("link:work-300", { from: "work-1" });
  owner.acquire(
    WORK,
    childKey("comment", "work-1", 77),
    { actor, session: { id: "s1" } },
    day,
    "lease-77",
  );
};
// A small source: one live child of each kind and a supplied issue floor, so a restore adds two floor pairs.
const smallSource = (w: FloorWrite) => {
  w.issue(1);
  w.floor(floorAt(1));
  for (const kind of KINDS) children(w, kind, "work-1", [1], []);
};
const FLOORS_20 = { [numKey("comment")]: 20, [numKey("link")]: 20 };
const FLOORS_1 = { [numKey("comment")]: 1, [numKey("link")]: 1 };

/** Through the real routes, a comment and a link (by two spellings of the issue) take the numbers above the floors. */
async function appendsAbove(t: F, token: string, want: Record<string, number>) {
  const claimed = await t.send(claim("ap-claim", { id: "forge-1" }), { token });
  expect(claimed.status).toBe(200);
  const leaseGeneration = (claimed.json.result as { generation: number })
    .generation;
  const held = { actor, session: { id: "s1" }, leaseGeneration };
  for (const kind of KINDS) {
    const base = want[numKey(kind)]!;
    for (const [i, alias] of ["forge-1", "work-1"].entries()) {
      const id = `ap-${kind}-${i}`;
      const got = await t.send(
        kind === "comment"
          ? note(id, { id: alias, body: "later" })
          : linkCall(id, linkIn({ id: alias }), { context: held }),
        { token },
      );
      const result = got.json.result as { commentId?: string; key?: string };
      const next = childKey(kind, "work-1", base + 1 + i);
      expect([
        kind,
        got.status,
        got.exit,
        result.commentId ?? result.key,
      ]).toEqual([kind, 200, 0, next]);
      expect(numRow(t, next)?.revision).toBe(1);
    }
    expect(numRow(t, numKey(kind))?.value).toEqual(numFloor(kind, base + 2));
  }
}

const GROUPS: [string, Build, Record<string, number>][] = [
  [
    "live child 1 and deleted child 10 on two issues",
    (w) => {
      for (const kind of KINDS) children(w, kind, "work-1", [1], [10]);
      children(w, "comment", "work-2", [3], [12]);
      children(w, "link", "work-2", [4], []);
    },
    {
      [numKey("comment")]: 10,
      [numKey("link")]: 10,
      [numKey("comment", "work-2")]: 12,
      [numKey("link", "work-2")]: 4,
    },
  ],
  [
    "only deleted children",
    (w) => {
      for (const kind of KINDS) children(w, kind, "work-1", [], [10]);
    },
    { [numKey("comment")]: 10, [numKey("link")]: 10 },
  ],
  [
    "deleted children that were updated first, below a live one",
    (w) => {
      children(w, "comment", "work-1", [2], [7, 10], true);
      children(w, "link", "work-1", [], [10], true);
    },
    { [numKey("comment")]: 10, [numKey("link")]: 10 },
  ],
];
const WAYS = [
  ["whole", "real"],
  ["paged", 1],
  ["paged", 2],
  ["paged", "real"],
] as const;
for (const [name, build, want] of GROUPS)
  for (const [trip, way] of WAYS)
    test(`a ${trip} restore of ${name}, ${way === "real" ? "as exported" : `${way} rows a page`}, saves every missing floor, reads each back before any append, and the next numbers are above them`, async () => {
      const { f, tables } = await projectWith(
        (w, owner) => {
          settled(w);
          build(w, owner);
          noise(w, owner);
        },
        { ...vars, DUMP_PAGE_BYTES: "1500" },
      );
      const { t, got, parts } = await restoreInto(
        trip,
        tables,
        way === "real" ? { parts: await exported(f, trip) } : { per: way },
      );
      if (trip === "paged") expect(parts.length).toBeGreaterThan(1);
      expect(got.status).toBe(200);
      await expectFloor(t, tables, childFloors(want));
      const token = await t.device();
      expect(await readyIds(t, token)).toEqual(
        await readyIds(f, await f.device()),
      );
      await appendsAbove(t, token, want);
    }, 60_000);

test("whole restore derives both deleted child floors before any append", async () => {
  const { tables } = await projectWith((w) => {
    settled(w);
    for (const kind of KINDS) children(w, kind, "work-1", [1], [10]);
  });
  const { t, got } = await restoreInto("whole", tables);
  expect(got.status).toBe(200);
  // Read back before the project serves anything, so a later append cannot derive them lazily.
  for (const kind of KINDS)
    expect([kind, numRow(t, numKey(kind))?.value]).toEqual([
      kind,
      numFloor(kind, 10),
    ]);
  const want = { [numKey("comment")]: 10, [numKey("link")]: 10 };
  await expectFloor(t, tables, childFloors(want));
  await appendsAbove(t, await t.device(), want);
}, 60_000);

for (const trip of TRIPS) {
  test(`a ${trip} restore keeps supplied comment and link floors above their children byte for byte, and the next numbers are above them`, async () => {
    const { f, tables } = await projectWith(
      (w) => {
        settled(w);
        for (const kind of KINDS) {
          children(w, kind, "work-1", [1], [10]);
          w.put(numKey(kind), numFloor(kind, 20));
        }
      },
      { ...vars, DUMP_PAGE_BYTES: "1500" },
    );
    const parts = await exported(f, trip);
    if (trip === "paged") expect(parts.length).toBeGreaterThan(1);
    const { t, got } = await restoreInto(trip, tables, { parts });
    expect(got.status).toBe(200);
    // No pair is generated: every table is exactly what was sent.
    expect(differing(await restoredTables(t.db, tables), tables)).toEqual([]);
    await appendsAbove(t, await t.device(), FLOORS_20);
  }, 60_000);

  test(`a ${trip} restore recreates deleted comment and link floors at the next revision, and its own dump restores again with no new floor`, async () => {
    const { tables } = await projectWith((w) => {
      settled(w);
      for (const kind of KINDS) {
        children(w, kind, "work-1", [1], [10]);
        // Updated at revision 1 and deleted at revision 2, so the recreated floor is revision 3.
        w.put(numKey(kind), numFloor(kind, 20));
        w.drop(numKey(kind), 1);
      }
    });
    const { t, got } = await restoreInto(trip, tables, { per: 1 });
    expect(got.status).toBe(200);
    await expectFloor(t, tables, childFloors(FLOORS_20, 3));
    const copied = tablesOf(t.db);
    const again = await restoreInto(trip, copied, {
      parts: await exported(t, trip),
    });
    expect(again.got.status).toBe(200);
    expect(differing(await restoredTables(again.t.db, copied), copied)).toEqual(
      [],
    );
    await appendsAbove(again.t, await again.t.device(), FLOORS_20);
  }, 60_000);

  for (const kind of KINDS) {
    for (const [name, value] of [
      ["null", null],
      ["an extra field", { ...numFloor(kind, 20), extra: true }],
      ["another prefix", { prefix: `${kind}:work-2:`, number: 20 }],
      ["a fraction", numFloor(kind, 1.5)],
      ["a string number", { prefix: `${kind}:work-1:`, number: "20" }],
    ] as const)
      test(`a ${trip} restore of a ${kind} floor holding ${name} is RESTORE_INVALID_ROW naming the allocation row, and leaves nothing`, async () => {
        const { tables } = await projectWith((w) => {
          settled(w);
          children(w, kind, "work-1", [1], []);
          w.put(numKey(kind), value);
        });
        const got = await refuses(trip, tables, "RESTORE_INVALID_ROW", 400);
        expect(got.text).toContain(numKey(kind));
      }, 60_000);

    for (const [name, build] of [
      [
        "below a live child",
        (w: FloorWrite) => {
          children(w, kind, "work-1", [12], []);
          w.put(numKey(kind), numFloor(kind, 11));
        },
      ],
      [
        "below a deleted child",
        (w: FloorWrite) => {
          children(w, kind, "work-1", [], [10]);
          w.put(numKey(kind), numFloor(kind, 9));
        },
      ],
      [
        "lowered after a higher earlier value",
        (w: FloorWrite) => {
          w.put(numKey(kind), numFloor(kind, 20));
          w.put(numKey(kind), numFloor(kind, 15), 1);
        },
      ],
    ] as const)
      test(`a ${trip} restore of a ${kind} floor ${name} is RESTORE_INVALID_ROW naming the allocation row, and leaves nothing`, async () => {
        const { tables } = await projectWith((w, _owner) => {
          settled(w);
          build(w);
        });
        const got = await refuses(trip, tables, "RESTORE_INVALID_ROW", 400);
        expect(got.text).toContain(numKey(kind));
      }, 60_000);

    test(`a ${trip} restore refuses an unsafe ${kind} number instead of rounding it`, async () => {
      const { tables } = await projectWith((w) => {
        settled(w);
        w.put(`${kind}:work-1:9007199254740993`, childValue(kind, "work-1", 1));
      });
      await refuses(trip, tables, "RESTORE_INVALID_ROW", 400);
    }, 60_000);
  }

  test(`a ${trip} restore whose generated comment and link floors cross the row limit is RESTORE_TOO_LARGE, and one exactly at it is restored`, async () => {
    const { tables } = await projectWith(smallSource);
    expect(Math.max(...Object.values(tables).map((rows) => rows.length))).toBe(
      4,
    );
    await refuses(trip, tables, "RESTORE_TOO_LARGE", 413, {
      settings: { ...vars, DUMP_MAX_ROWS: "5" },
    });
    await refuses(trip, tables, "RESTORE_TOO_LARGE", 413, {
      settings: { ...vars, DUMP_MAX_ROWS: "6" },
    });
    const rows = Math.max(
      ...Object.values(await stoppedTables(tables, start)).map((r) => r.length),
    );
    await refuses(trip, tables, "RESTORE_TOO_LARGE", 413, {
      settings: { ...vars, DUMP_MAX_ROWS: String(rows - 1) },
    });
    const { t, got } = await restoreInto(trip, tables, {
      settings: { ...vars, DUMP_MAX_ROWS: String(rows) },
    });
    expect(got.status).toBe(200);
    await expectFloor(t, tables, childFloors(FLOORS_1));
  }, 60_000);

  test(`a ${trip} restore whose generated comment and link floors pass the byte limit is RESTORE_TOO_LARGE, and one exactly at it is restored`, async () => {
    const { tables } = await projectWith(smallSource);
    // The same history with both floors written the way the restore writes them: its stored size is the budget.
    const { tables: whole } = await projectWith((w, owner) => {
      smallSource(w);
      for (const kind of KINDS)
        owner.put(WORK, numKey(kind), numFloor(kind, 1), RESTORER, {
          expectRevision: 0,
        });
    });
    const at = storedBytes(await stoppedTables(whole, start));
    expect(storedBytes(tables)).toBeLessThan(at);
    await refuses(trip, tables, "RESTORE_TOO_LARGE", 413, {
      settings: { ...vars, DUMP_MAX_BYTES: String(at - 1) },
    });
    const { t, got } = await restoreInto(trip, tables, {
      settings: { ...vars, DUMP_MAX_BYTES: String(at) },
    });
    expect(got.status).toBe(200);
    await expectFloor(t, tables, childFloors(FLOORS_1));
  }, 60_000);

  for (const [what, table, key] of [
    ["comment floor record", /^INSERT INTO state_records/, numKey("comment")],
    ["link floor record", /^INSERT INTO state_records/, numKey("link")],
    [
      "comment floor event",
      /^INSERT INTO state_events\(namespace,key,body(?:,sequence)?\)/,
      numKey("comment"),
    ],
    [
      "link floor event",
      /^INSERT INTO state_events\(namespace,key,body(?:,sequence)?\)/,
      numKey("link"),
    ],
    ["floor readback", /^SELECT body, \(SELECT MAX\(sequence\)/, undefined],
  ] as const)
    test(`a ${trip} restore whose ${what} fails rolls everything back, and a retry saves both floors`, async () => {
      const { tables } = await projectWith(smallSource);
      const failed = await restoreInto(trip, tables, {
        fail: (sql, bindings) =>
          table.test(sql) && (key === undefined || bindings.includes(key)),
      });
      expect([failed.got.status, failed.got.json.error?.code]).toEqual([
        500,
        "INTERNAL",
      ]);
      expect((await failed.t.admin("status")).json.value!.initialized).toBe(
        false,
      );
      expect(Object.values(tablesOf(failed.t.db)).flat()).toEqual([]);
      expect(await failed.t.storage.get("restore:next")).toBeUndefined();
      const { t, got } = await restoreInto(trip, tables, { target: failed.t });
      expect(got.status).toBe(200);
      await expectFloor(t, tables, childFloors(FLOORS_1));
      await appendsAbove(t, await t.device(), FLOORS_1);
    }, 60_000);
}
// forge-1306 B2 end

for (const trip of TRIPS)
  test(`a ${trip} restore reads history sixteen rows at a time, however long it is, and still finds a late deletion`, async () => {
    const { tables } = await projectWith((w) => {
      for (let n = 1; n <= 20; n++) w.issue(n);
      w.drop(issueKey(20), 1);
    });
    // Twenty-one events: the deletion of the highest number is in the second batch of sixteen.
    expect(tables.state_events!.length).toBe(21);
    const { t, got, calls } = await restoreInto(trip, tables, { per: 15 });
    expect(got.status).toBe(200);
    await expectFloor(t, tables, [issueFloor(20)]);
    const lists = calls.filter(
      ({ sql }) => /ORDER BY/.test(sql) && /FROM state_/.test(sql),
    );
    expect(lists.length).toBeGreaterThan(0);
    for (const { sql, bindings } of lists) {
      const limit = /LIMIT (\d+|\?)/.exec(sql)?.[1];
      const rows = limit === "?" ? Number(bindings.at(-1)) : Number(limit);
      expect([sql.slice(0, 80), rows <= 16]).toEqual([sql.slice(0, 80), true]);
    }
  }, 60_000);

// forge-1313: a restore refuses a JSON body that repeats a label anywhere in it. JSON.parse keeps the last
// label and SQLite json_extract the first, so the two would read the row differently. Each case edits one
// row of a real project's rows and keeps the last value, so the repeated label is the only fault.
const MARKER = "private-marker-1313";
const labelled: Build = (w, owner) => {
  w.issue(1);
  w.put("note:nested", {
    meta: { kind: "a" },
    list: [{ id: 1 }],
    secret: MARKER,
  });
  owner.acquire(
    WORK,
    "issue:work-9",
    { actor, session: { id: "s1" } },
    day,
    "lease-1",
  );
  owner.put(WORK, issueKey(2), stored({ id: "work-2" }), actor, {
    expectRevision: 0,
    requestId: "put-1",
  });
};
/** The labelled project plus two raw lease receipts, so every dumped table holds a row and one is not last. */
async function labelledTables() {
  const { tables } = await projectWith(labelled);
  for (const id of ["dup-1", "dup-2"])
    tables.domain_cloud_requests!.push({
      request_id: id,
      fingerprint: JSON.stringify({ route: "claim", subject: "issue:a" }),
      outcome: "ok",
      result: lease("issue:a"),
      created_at: 0,
    });
  return tables;
}
const label = (from: string, to: string) => (text: string) =>
  text.replace(from, to);
const nested = label('"kind":"a"', '"kind":"b","kind":"a"');
const inArray = label('{"id":1}', '{"id":0,"id":1}');
const escaped = label('"kind":"a"', '"\\u006bind":"a","kind":"a"');
const at = (name: string) => JSON.stringify([WORK, name]);
type Pick = (row: Tables[string][number]) => boolean;
const byKey =
  (key: string): Pick =>
  (row) =>
    row.key === key;
// [name, table, which row, column, the edit, the row the refusal names]
const REPEATS: [
  string,
  string,
  Pick,
  string,
  (text: string) => string,
  string,
][] = [
  [
    "event type",
    "state_events",
    byKey(issueKey(1)),
    "body",
    label('"type":', '"type":"ignored","type":'),
    at(issueKey(1)),
  ],
  [
    "record",
    "state_records",
    byKey(issueKey(1)),
    "body",
    label('"key":', '"key":"other","key":'),
    at(issueKey(1)),
  ],
  [
    "event nested object",
    "state_events",
    byKey("note:nested"),
    "body",
    nested,
    at("note:nested"),
  ],
  [
    "event object inside an array",
    "state_events",
    byKey("note:nested"),
    "body",
    inArray,
    at("note:nested"),
  ],
  [
    "event label spelled with an escape",
    "state_events",
    byKey("note:nested"),
    "body",
    escaped,
    at("note:nested"),
  ],
  [
    "record nested object",
    "state_records",
    byKey("note:nested"),
    "body",
    nested,
    at("note:nested"),
  ],
  [
    "record object inside an array",
    "state_records",
    byKey("note:nested"),
    "body",
    inArray,
    at("note:nested"),
  ],
  [
    "record label spelled with an escape",
    "state_records",
    byKey("note:nested"),
    "body",
    escaped,
    at("note:nested"),
  ],
  [
    "lease body",
    "state_leases",
    (row) => row.subject === "issue:work-9",
    "body",
    label('"generation":', '"generation":9,"generation":'),
    at("issue:work-9"),
  ],
  [
    "request result",
    "state_requests",
    (row) => row.request_id === "put-1",
    "result",
    label('"revision":', '"revision":9,"revision":'),
    at("put-1"),
  ],
  [
    "request fingerprint",
    "state_requests",
    (row) => row.request_id === "put-1",
    "fingerprint",
    label('"kind":"put"', '"kind":"get","kind":"put"'),
    at("put-1"),
  ],
  [
    "server receipt fingerprint",
    "domain_cloud_requests",
    (row) => row.request_id === "dup-1",
    "fingerprint",
    label('"route":"claim"', '"route":"renew","route":"claim"'),
    "dup-1",
  ],
  [
    "server receipt result",
    "domain_cloud_requests",
    (row) => row.request_id === "dup-1",
    "result",
    label('"generation":', '"generation":9,"generation":'),
    "dup-1",
  ],
];

for (const trip of TRIPS)
  test(`a ${trip} restore of the same project with no repeated label restores it`, async () => {
    const tables = await labelledTables();
    const { t, got } = await restoreInto(trip, tables, { per: 1 });
    expect(got.status).toBe(200);
    await expectFloor(t, tables, [issueFloor(2)]);
  }, 60_000);

for (const trip of TRIPS)
  test(`a ${trip} restore of legal bodies keeps them exactly: spaces, escaped labels, sibling labels and label-like strings`, async () => {
    const { tables } = await projectWith((w) => {
      w.issue(1);
      w.put("note:legal", {
        a: { kind: "x" },
        b: { kind: "x" },
        list: [{ id: 1 }, { id: 1 }],
        text: '{"id":1,"id":2} "kind": }{][',
        escaped: "\\u006bind",
        big: "x".repeat(100_000),
      });
    });
    const edit = (
      table: string,
      key: string,
      change: (text: string) => string,
    ) => {
      const row = tables[table]!.find(byKey(key))!;
      row.body = change(String(row.body));
    };
    // Spaces after commas and an escaped spelling of a label that appears once are legal JSON.
    const spaced = (text: string) => text.replaceAll(',"', ', "');
    edit("state_events", issueKey(1), (text) =>
      spaced(text).replace('"type":', '"\\u0074ype":'),
    );
    edit("state_records", issueKey(1), spaced);
    const { t, got } = await restoreInto(trip, tables, { per: 1 });
    expect(got.status).toBe(200);
    await expectFloor(t, tables, [issueFloor(1)]);
  }, 60_000);

// The route test the duplicate-labels counterfactual runs: one whole restore, one repeated event label.
test("a whole restore with a duplicate event label is RESTORE_INVALID_ROW and leaves nothing", async () => {
  const tables = await labelledTables();
  const row = tables.state_events!.find(byKey(issueKey(1)))!;
  row.body = String(row.body).replace('"type":', '"type":"ignored","type":');
  const t = fixture(vars);
  const got = await t.admin(
    "restore",
    JSON.stringify({ format: DUMP, tables }),
  );
  expect([got.status, got.json.error?.code]).toEqual([
    400,
    "RESTORE_INVALID_ROW",
  ]);
  expect(got.json.error?.message).toBe(
    `state_events row ${at(issueKey(1))} is not valid state`,
  );
  expect((await t.admin("status")).json.value!.initialized).toBe(false);
  expect(Object.values(tablesOf(t.db)).flat()).toEqual([]);
}, 60_000);

for (const trip of TRIPS)
  for (const [name, table, pick, column, edit, row] of REPEATS)
    test(`a ${trip} restore whose ${name} repeats a label is RESTORE_INVALID_ROW naming its row, and leaves nothing`, async () => {
      const tables = await labelledTables();
      const target = tables[table]!.find(pick)!;
      const original = String(target[column]);
      const repeated = edit(original);
      expect(repeated).not.toBe(original);
      // The last value is the original, so the repeated label is the only fault in the row.
      expect(JSON.parse(repeated)).toEqual(JSON.parse(original));
      target[column] = repeated;
      const parts: Part[] =
        trip === "whole" ? [{ format: DUMP, tables }] : pagesOf(tables, 1);
      // On pages the repeated row is staged before the last page, which is where it is refused.
      if (trip === "paged")
        expect(
          parts.findIndex((part) => part.tables[table]!.includes(target)),
        ).toBeLessThan(parts.length - 1);
      const {
        t,
        got,
        at: refusedAt,
      } = await restoreInto(trip, tables, { parts });
      expect([got.status, got.json.error?.code]).toEqual([
        400,
        "RESTORE_INVALID_ROW",
      ]);
      expect(got.text).toContain('"retry":"never"');
      expect(got.json.error?.message).toBe(
        `${table} row ${row} is not valid state`,
      );
      expect(got.text).not.toContain(MARKER);
      expect(got.text).not.toContain(repeated);
      expect(refusedAt).toBe(parts.length - 1);
      expect((await t.admin("status")).json.value!.initialized).toBe(false);
      expect(Object.values(tablesOf(t.db)).flat()).toEqual([]);
      expect(await t.storage.get("restore:next")).toBeUndefined();
      // The refusal is clean: the unmodified rows restore into the same target from page 0.
      target[column] = original;
      const retry = await restoreInto(trip, tables, { per: 1, target: t });
      expect(retry.got.status).toBe(200);
      expect((await t.admin("status")).json.value!.initialized).toBe(true);
    }, 60_000);

// All ownership cases share callers, exact retries, receipt preservation and state deltas.
type TokenSpec = readonly [string, string | undefined];
const laptop = ["laptop", undefined] as const,
  tablet = ["tablet", undefined] as const;
const tokenPairs = [
  ["bound sessions", ["laptop", "s1"], ["laptop", "s2"]],
  ["same bound session", ["laptop", "s1"], ["laptop", "s1"]],
  ["sessionless tokens", laptop, laptop],
  ["different devices", laptop, tablet],
] as const;
const rawClaim = (subject = "issue:work-12", ttlMs = 60_000) => ({
  requestId: "x",
  subject,
  holder,
  ttlMs,
});
async function scopeFixture(mode: string, left: TokenSpec, right: TokenSpec) {
  const raw = ["raw", "typed/raw", "held", "raw refusal"].includes(mode);
  const f = raw ? (await claimRows()).f : fixture();
  const a = await f.device(day, ...left),
    b = await f.device(day, ...right);
  f.tables();
  if (mode === "comment") f.put(stored());
  const refused = mode.endsWith("refusal"),
    preempted = mode.startsWith("preempt");
  let first: object = make(
    "x",
    preempted ? { title: refused ? "" : "other" } : { title: "New" },
  );
  if (mode === "comment") first = note("x", { id: "forge-1", body: "same" });
  if (raw)
    first =
      mode === "typed/raw"
        ? claim("x")
        : rawClaim(undefined, refused ? 0 : 60_000);
  let second = first;
  if (raw)
    second = rawClaim(mode === "held" ? "issue:work-12" : "issue:work-1");
  if (preempted) second = make("x");
  const one: Options = { token: a },
    two: Options = { token: mode === "typed/raw" ? a : b };
  if (raw && mode !== "typed/raw") one.path = "claim";
  if (raw) two.path = "claim";
  return { f, a, b, raw, refused, preempted, first, second, one, two };
}
async function ownRetry(f: F, call: object, options: Options, prior: Sent) {
  const before = f.snapshot(),
    again = await f.send(call, options);
  const fields =
    options.path === undefined
      ? (["status", "text"] as const)
      : (["status", "type", "bytes", "json"] as const);
  expect(fields.map((key) => again[key])).toEqual(
    fields.map((key) => prior[key]),
  );
  expect(f.snapshot()).toBe(before);
}
function scopeCase(
  name: string,
  mode: string,
  left: TokenSpec,
  right: TokenSpec,
) {
  test(`a pinned id belongs to its token: ${name}`, async () => {
    const scope = await scopeFixture(mode, left, right);
    const { f, a, b } = scope;
    const before = [
      rowsOf(f.db, "forge/work").length,
      eventsOf(f.db, "forge/work").length,
    ];
    const first = await f.send(scope.first, scope.one);
    expect([first.status, first.exit]).toEqual(
      scope.refused ? [400, 6] : [200, 0],
    );
    const saved = tablesOf(f.db),
      receipts = rowsOf(f.db, "forge/cloud");
    const second = await f.send(scope.second, scope.two);
    expect([second.status, second.code, second.exit]).toEqual(
      mode === "held" ? [409, "LEASE_HELD", 4] : [200, undefined, 0],
    );
    for (const receipt of receipts)
      expect(rowsOf(f.db, "forge/cloud")).toContainEqual(receipt);
    if (scope.raw) {
      const after = tablesOf(f.db);
      for (const table of ["state_requests", "domain_cloud_requests"]) {
        for (const prior of saved[table]!)
          expect(after[table]).toContainEqual(prior);
      }
      for (const table of ["state_requests", "state_leases"])
        expect(after[table]!.length - saved[table]!.length).toBe(
          mode === "held" ? 0 : 1,
        );
    } else {
      expect(second.text === first.text).toBe(false);
      expect(rowsOf(f.db, "forge/cloud")).toHaveLength(2);
      if (scope.preempted) expect(issuesIn(f)).toBe(scope.refused ? 1 : 2);
      else
        expect([
          rowsOf(f.db, "forge/work").length - before[0]!,
          eventsOf(f.db, "forge/work").length - before[1]!,
          rowsOf(f.db, "forge/cloud").length,
          eventsOf(f.db, "forge/cloud").length,
        ]).toEqual([3, 4, 2, 0]);
    }
    await ownRetry(f, scope.first, scope.one, first);
    await ownRetry(f, scope.second, scope.two, second);
    if (scope.preempted) {
      const unchanged = f.snapshot();
      for (const [call, token] of [
        [make("x", { title: "corrected" }), a],
        [note("x", { id: "forge-1", body: "changed op" }), b],
      ] as const) {
        const changed = await f.send(call, { token });
        expect([changed.status, changed.code, changed.exit]).toEqual([
          409,
          "INPUT_CONFLICT",
          4,
        ]);
        expect(f.snapshot()).toBe(unchanged);
      }
    }
  }, 60_000);
}
for (const [name, a, b] of tokenPairs)
  for (const op of ["create", "comment"]) scopeCase(`${op}: ${name}`, op, a, b);
for (const mode of [
  "preempt success",
  "preempt refusal",
  "raw",
  "typed/raw",
  "held",
  "raw refusal",
])
  scopeCase(mode, mode, mode.startsWith("preempt") ? tablet : laptop, laptop);

for (const family of [
  "typed success",
  "typed refusal",
  "raw",
  "inner",
] as const)
  for (const id of ["x", `c2:${"a".repeat(64)}`, `l2:${"b".repeat(64)}`])
    test(`a genuine legacy ${family} receipt refuses id ${id.slice(0, 3)} without writing, including after restore`, async () => {
      const source = await legacySource(family, id);
      const { t, got: restored } = await restoreInto("whole", source.tables);
      expect(restored.status).toBe(200);
      const token = await t.device();
      const before = t.snapshot();
      const got = family.startsWith("typed")
        ? await t.send(make(id), { token })
        : await t.send(
            { requestId: id, subject: "issue:work-2", holder, ttlMs: 60_000 },
            { token, path: "claim" },
          );
      expect([got.status, got.code, got.exit]).toEqual([503, "UNAVAILABLE", 1]);
      expect((got.json.error as { retry?: string }).retry).toBe("never");
      expect(t.snapshot()).toBe(before);
    }, 60_000);

const OLD = { DUMP_MAX_ROWS: "10000", DUMP_MAX_BYTES: "8388608" };
for (const [name, given, want] of [
  [
    "the defaults",
    {},
    { maxRows: 30_000, maxBytes: 67_108_864, pageBytes: 4_194_304 },
  ],
  [
    "explicit old limits",
    OLD,
    { maxRows: 10_000, maxBytes: 8_388_608, pageBytes: 4_194_304 },
  ],
] as const)
  test(`limitsFrom reads ${name}`, () => {
    expect(limitsFrom(given)).toMatchObject(want);
  }, 10_000);

const none = (): Tables => ({
  state_records: [],
  state_events: [],
  state_leases: [],
  state_requests: [],
  domain_cloud_requests: [],
  domain_cloud_command_receipts: [],
});
const six = (i: number) => String(i).padStart(6, "0");
const RAW: Record<string, (i: number) => Tables[string][number]> = {
  state_records: (i) => ({
    namespace: WORK,
    key: `k${six(i)}`,
    revision: 1,
    body: "{}",
  }),
  state_events: (i) => ({
    sequence: i + 1,
    namespace: WORK,
    key: `k${six(i)}`,
    body: "{}",
  }),
  state_leases: (i) => ({
    namespace: WORK,
    subject: `s${six(i)}`,
    generation: 1,
    body: "{}",
  }),
  state_requests: (i) => ({
    namespace: WORK,
    request_id: `r${six(i)}`,
    fingerprint: "{}",
    result: "{}",
  }),
  domain_cloud_requests: (i) => ({
    request_id: `r${six(i)}`,
    fingerprint: "{}",
    outcome: "ok",
    result: "{}",
    created_at: 0,
  }),
};
// Each table's row edge, alone, by its own COUNT: one over is refused at admission, and the limit itself is not.
for (const [name, settings, rows, refused] of [
  ["explicit old limits, one row over", { ...vars, ...OLD }, 10_001, true],
  ["the defaults, one row over", vars, 30_001, true],
  ["the defaults, at the limit", vars, 30_000, false],
] as const)
  for (const table of Object.keys(RAW))
    test(`a paged restore of ${rows} ${table} rows under ${name} is ${refused ? "RESTORE_TOO_LARGE" : "not refused for size"}`, async () => {
      const parts = pagesOf(
        {
          ...none(),
          [table]: Array.from({ length: rows }, (_, i) => RAW[table]!(i)),
        },
        10_000,
      );
      if (refused) {
        await refuses("paged", none(), "RESTORE_TOO_LARGE", 413, {
          parts,
          settings,
        });
        return;
      }
      const { got } = await restoreInto("paged", none(), { parts, settings });
      expect(got.json.error?.code).not.toBe("RESTORE_TOO_LARGE");
    }, 120_000);

test("a paged restore of a project of about 10 MB stored restores under the defaults", async () => {
  const { tables } = await projectWith((w) => {
    w.issue(1);
    w.floor(floorAt(1));
    for (let i = 0; i < 25; i += 1) w.put(`note:big${i}`, "x".repeat(200_000));
  });
  const stored = storedBytes(tables);
  expect(stored).toBeGreaterThan(8_388_608);
  expect(stored).toBeLessThan(33_554_432);
  const { t, got } = await restoreInto("paged", tables, {
    per: 4,
    settings: vars,
  });
  expect(got.status).toBe(200);
  await expectFloor(t, tables, []);
}, 120_000);

test("a paged restore of raw rows past 64 MiB stored is RESTORE_TOO_LARGE under the defaults", async () => {
  const body = `{"p":"${"x".repeat(1_000_000)}"}`;
  const rows = Array.from({ length: 68 }, (_, i) => ({
    ...RAW.state_records!(i),
    body,
  }));
  const parts = pagesOf({ ...none(), state_records: rows }, 4);
  await refuses("paged", none(), "RESTORE_TOO_LARGE", 413, {
    parts,
    settings: vars,
  });
}, 120_000);

// The stored-byte cap is inclusive, after any floor rows: a project of exactly N bytes restores under N and not under N - 1.
for (const trip of TRIPS)
  for (const [name, delta] of [
    ["at the limit", 0],
    ["one byte over", -1],
  ] as const)
    test(`a ${trip} restore of a project ${name} of the stored-byte cap is ${delta === 0 ? "accepted" : "RESTORE_TOO_LARGE"}`, async () => {
      const { tables } = await projectWith((w) => {
        w.issue(1);
        w.floor(floorAt(1));
        w.put("note:size", "x".repeat(500));
      });
      const settings = {
        ...vars,
        DUMP_MAX_BYTES: String(
          storedBytes(await stoppedTables(tables, start)) + delta,
        ),
      };
      if (delta !== 0) {
        await refuses(trip, tables, "RESTORE_TOO_LARGE", 413, {
          per: 2,
          settings,
        });
        return;
      }
      const { t, got } = await restoreInto(trip, tables, { per: 2, settings });
      expect(got.status).toBe(200);
      await expectFloor(t, tables, []);
    }, 60_000);

// The inner budget. The oracle counts a parsed body: depth is open containers, a value is any object, array or
// scalar, root included, object labels excluded. The cases restore a legal project whose one note is at or past an edge.
const countValues = (v: unknown): number =>
  v !== null && typeof v === "object"
    ? 1 + Object.values(v).reduce<number>((n, c) => n + countValues(c), 0)
    : 1;
const depthOf = (v: unknown): number =>
  v !== null && typeof v === "object"
    ? 1 + Math.max(0, ...Object.values(v).map(depthOf))
    : 0;
const overBudget = (body: unknown) =>
  depthOf(body) > 32 || countValues(body) > 5_000;
const withValue = (value: unknown) =>
  projectWith((w) => {
    w.issue(1);
    w.floor(floorAt(1));
    w.put("note:deep", value);
  });
const widest = (tables: Tables) =>
  Math.max(
    ...[...tables.state_records!, ...tables.state_events!]
      .filter((r) => r.key === "note:deep")
      .map((r) => countValues(JSON.parse(String(r.body)))),
  );
const ones = (n: number) => Array.from({ length: n }, () => 1);
const levels = (n: number): unknown =>
  Array.from({ length: n }).reduce<unknown>((v) => [v], 1);
const SIZE_MODES = [
  ["whole", "whole", 2],
  ["pages of 1", "paged", 1],
  ["pages of 2", "paged", 2],
] as const;
// [name, the value given the count of an empty one, whether the body is past the budget]
const INNER: [string, (base: number) => unknown, boolean][] = [
  ["32 levels of depth", () => levels(31), false],
  ["33 levels of depth", () => levels(32), true],
  ["5,000 values", (base) => ones(5_000 - base), false],
  ["5,001 values", (base) => ones(5_001 - base), true],
];
for (const [name, make, bad] of INNER)
  for (const [mode, trip, per] of SIZE_MODES)
    test(`a ${mode} restore of a body with ${name} ${bad ? "is RESTORE_INVALID_ROW naming its row, and leaves nothing" : "restores exactly"}`, async () => {
      const { tables } = await withValue(
        make(widest((await withValue([])).tables)),
      );
      // The first row in dump order that is past the budget: records come before events.
      const first = ["state_records", "state_events"]
        .map(
          (table) =>
            [
              table,
              tables[table]!.find(
                (r) =>
                  r.key === "note:deep" &&
                  overBudget(JSON.parse(String(r.body))),
              ),
            ] as const,
        )
        .find(([, row]) => row !== undefined);
      expect(first !== undefined).toBe(bad);
      const { t, got } = await restoreInto(trip, tables, { per });
      if (!bad) {
        expect(got.status).toBe(200);
        await expectFloor(t, tables, []);
        return;
      }
      expect([
        got.status,
        got.json.error?.code,
        got.json.error?.message,
      ]).toEqual([
        400,
        "RESTORE_INVALID_ROW",
        `${first![0]} row ${at("note:deep")} is not valid state`,
      ]);
      expect(got.text).toContain('"retry":"never"');
      expect(got.text.length).toBeLessThan(1_000);
      expect((await t.admin("status")).json.value!.initialized).toBe(false);
      expect(Object.values(tablesOf(t.db)).flat()).toEqual([]);
      expect(await t.storage.get("restore:next")).toBeUndefined();
      // The refusal is clean: a legal project restores into the same target from page 0.
      const retry = await restoreInto(trip, (await withValue(1)).tables, {
        per,
        target: t,
      });
      expect(retry.got.status).toBe(200);
    }, 60_000);

// The PR 341 shape: 31 event bodies of about 252,000 characters of singleton arrays, 126,000 levels deep, which
// expanded to millions of arrays inside the Worker. No inner JSON.parse may read one. The parse probe comes first:
// the old code also refuses these rows, by a native parse failure, so only the probe tells the two apart.
test("a paged restore of 31 deeply nested bodies is refused before any inner JSON.parse reads them", async () => {
  const { tables } = await projectWith((w) => {
    for (let i = 0; i < 31; i += 1) w.put(`note:a${i}`, i);
  });
  const deep = `{"data":${"[".repeat(126_000)}${"]".repeat(126_000)}}`;
  for (const row of tables.state_events!) row.body = deep;
  const parse = spyOn(JSON, "parse");
  let probed: number[];
  let run!: Awaited<ReturnType<typeof restoreInto>>;
  try {
    run = await restoreInto("paged", tables, { per: 4 });
    probed = parse.mock.calls
      .map(([text]) => String(text))
      .filter(
        (text) =>
          !text.startsWith('{"format":') && text.includes("[".repeat(1_000)),
      )
      .map((text) => text.length);
  } finally {
    parse.mockRestore();
  }
  expect(probed).toEqual([]);
  expect([
    run.got.status,
    run.got.json.error?.code,
    run.got.json.error?.message,
  ]).toEqual([
    400,
    "RESTORE_INVALID_ROW",
    `state_events row ${at("note:a0")} is not valid state`,
  ]);
  expect(run.got.text.length).toBeLessThan(1_000);
  expect((await run.t.admin("status")).json.value!.initialized).toBe(false);
  expect(Object.values(tablesOf(run.t.db)).flat()).toEqual([]);
}, 120_000);

for (const trip of TRIPS)
  test(`a version 1 ${trip} dump restores with an empty command receipt table`, async () => {
    const { f, tables } = await projectWith((w) => {
      w.issue(1);
      w.floor(floorAt(1));
    });
    const parts = (await exported(f, trip)).map((part) => {
      const old = { ...part.tables };
      delete old.domain_cloud_command_receipts;
      return {
        ...part,
        format:
          trip === "whole" ? "forge-cloud-dump/1" : "forge-cloud-dump-page/1",
        tables: old,
      };
    });
    const { t, got } = await restoreInto(trip, tables, { parts });
    expect(got.status).toBe(200);
    expect(await restoredTables(t.db, tables)).toEqual(tables);
    expect(tablesOf(t.db).domain_cloud_command_receipts).toEqual([]);
  }, 30_000);

for (const [name, expiry, count] of [
  ["expired", -1, MAX_RECEIPTS],
  ["mixed", -1, MAX_RECEIPTS - 1],
] as const)
  test(`typed receipt retention: ${name} rows are pruned eight at a time in expiry order`, async () => {
    const f = fixture();
    const token = await f.device();
    f.db.run(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?) INSERT INTO domain_cloud_command_receipts(request_id,fingerprint,outcome,result,created_at,expires_at) SELECT 'fill-' || printf('%04d',i), '{}', 'ok', '{}', ?, ? + i FROM n",
      [count, start - day, start + expiry - count],
    );
    const live = ["c2:live", "{}", "ok", "{}", start, start + day];
    if (name === "mixed")
      f.db.run(
        "INSERT INTO domain_cloud_command_receipts(request_id,fingerprint,outcome,result,created_at,expires_at) VALUES (?,?,?,?,?,?)",
        live,
      );
    const got = await f.send(make("retention"), { token });
    expect([got.status, got.exit]).toEqual([200, 0]);
    const rows = f.db
      .query(
        "SELECT * FROM domain_cloud_command_receipts ORDER BY expires_at,request_id",
      )
      .all() as SqlRow[];
    expect(rows).toHaveLength(MAX_RECEIPTS - 8 + 1);
    expect(rows[0]!.request_id).toBe("fill-0009");
    if (name === "mixed")
      expect(rows.some((r) => r.request_id === "c2:live")).toBe(true);
    const prior = f.snapshot();
    expect((await f.send(make("retention"), { token })).text).toBe(got.text);
    expect(f.snapshot()).toBe(prior);
    expect(eventsOf(f.db, "forge/cloud")).toEqual([]);
  }, 30_000);

for (const [refused, ttl] of [
  [false, 1000],
  [true, 1000],
  [false, 30 * day],
  [true, 30 * day],
] as const)
  test(`typed receipt retention: ${refused ? "refusal" : "success"} with ttl ${ttl} uses the earlier deadline and replays byte-identically`, async () => {
    const f = fixture();
    const token = await f.device(ttl);
    const input = refused ? {} : { title: "Expiry" };
    const first = await f.send(make("expiry", input), { token });
    expect(first.status).toBe(refused ? 400 : 200);
    const rows = f.db
      .query("SELECT * FROM domain_cloud_command_receipts")
      .all() as SqlRow[];
    expect(rows).toHaveLength(1);
    expect([
      rows[0]!.created_at,
      rows[0]!.expires_at,
      rows[0]!.outcome,
    ]).toEqual([
      start,
      start + (refused ? ttl : Math.min(ttl, day)),
      refused ? "refused" : "ok",
    ]);
    const before = f.snapshot();
    expect((await f.send(make("expiry", input), { token })).text).toBe(
      first.text,
    );
    expect(
      (await f.send(make("expiry", { title: "Different" }), { token })).code,
    ).toBe("INPUT_CONFLICT");
    expect(f.snapshot()).toBe(before);
    f.advance(ttl);
    const expired = await f.send(make("expiry", input), { token });
    expect([expired.status, expired.code]).toEqual([401, "AUTH_EXPIRED"]);
    expect(f.snapshot()).toBe(before);
    const replacement = await f.device();
    expect((await f.send(make("expiry"), { token: replacement })).status).toBe(
      200,
    );
    expect(
      f.db
        .query("SELECT COUNT(*) AS n FROM domain_cloud_command_receipts")
        .get(),
    ).toEqual({ n: 1 });
  }, 30_000);

for (const [offset, backlog] of [
  [-1, false],
  [0, false],
  [1, false],
  [0, true],
] as const)
  test(`typed receipt age boundary: offset ${offset}, backlog ${backlog}`, async () => {
    const f = fixture();
    const token = await f.device(30 * day);
    const first = await f.send(make("age"), { token });
    const key = f.receiptKey("age").slice("request:".length);
    // Model a pre-upgrade row whose credential has 30 days left.
    f.db.run("UPDATE domain_cloud_command_receipts SET expires_at=?", [
      start + 30 * day,
    ]);
    if (backlog)
      f.db.run(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 9) INSERT INTO domain_cloud_command_receipts(request_id,fingerprint,outcome,result,created_at,expires_at) SELECT 'older-' || i, '{}', 'ok', '{}', ?, ? FROM n",
        [start - day, start + 29 * day],
      );
    f.advance(day + offset);
    const before = f.snapshot();
    const retry = await f.send(make("age"), { token });
    expect([retry.status, retry.exit]).toEqual([200, 0]);
    if (offset < 0) {
      expect(retry.text).toBe(first.text);
      expect(f.snapshot()).toBe(before);
      expect(
        (await f.send(make("age", { title: "Other" }), { token })).code,
      ).toBe("INPUT_CONFLICT");
    } else {
      expect(retry.text).not.toBe(first.text);
      expect(
        f.db
          .query(
            "SELECT created_at, expires_at FROM domain_cloud_command_receipts WHERE request_id=?",
          )
          .get(key),
      ).toEqual({ created_at: f.now(), expires_at: f.now() + day });
      if (backlog)
        expect(
          f.db
            .query("SELECT COUNT(*) AS n FROM domain_cloud_command_receipts")
            .get(),
        ).toEqual({ n: 2 });
    }
  }, 30_000);

for (const [age, invalid] of [
  [day - 1, false],
  [day, false],
  [day + 1, false],
  [day, true],
] as const)
  test(`typed receipt upgrade: age ${age}, invalid ${invalid}`, async () => {
    const f = fixture();
    const token = await f.device(30 * day);
    const other = await f.device(30 * day, "other");
    const first = await f.send(make("protected"), { token });
    f.db.run("UPDATE domain_cloud_command_receipts SET expires_at=?", [
      start + 30 * day,
    ]);
    f.db.run(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?) INSERT INTO domain_cloud_command_receipts(request_id,fingerprint,outcome,result,created_at,expires_at) SELECT 'old-' || i, '{}', 'ok', '{}', ?, ? FROM n",
      [MAX_RECEIPTS - 2, start - age, start + 30 * day],
    );
    // 2,999 live rows admit the other principal's 3,000th receipt.
    expect((await f.send(make("last"), { token: other })).status).toBe(200);
    const before = f.snapshot();
    const got = await f.send(make("next", invalid ? {} : { title: "Next" }), {
      token: other,
    });
    expect([got.status, got.exit]).toEqual(
      invalid ? [400, 6] : age < day ? [503, 1] : [200, 0],
    );
    if (age < day) {
      expect(f.snapshot()).not.toBe(before);
      expect(
        f.db
          .query(
            "SELECT COUNT(*) AS n FROM domain_cloud_command_receipts WHERE outcome='refused'",
          )
          .get(),
      ).toEqual({ n: 1 });
    } else
      expect(
        f.db
          .query(
            "SELECT COUNT(*) AS n FROM domain_cloud_command_receipts WHERE request_id LIKE 'old-%'",
          )
          .get(),
      ).toEqual({ n: MAX_RECEIPTS - 18 });
    expect((await f.send(make("protected"), { token })).text).toBe(first.text);
  }, 30_000);

for (const trip of TRIPS)
  test(`typed receipt retention: ${trip} restore keeps legacy fallback and safely prunes expired server receipts`, async () => {
    const f = fixture();
    const token = await f.device(1000);
    const first = await f.send(make("legacy-live"), { token });
    const key = f.receiptKey("legacy-live").slice("request:".length);
    const row = f.db
      .query("SELECT * FROM domain_cloud_command_receipts WHERE request_id=?")
      .get(key) as SqlRow;
    const owner = new StateOwner(sqlOf(f.db), { now: f.now });
    owner.put(
      "forge/cloud",
      "request:" + key,
      {
        fingerprint: row.fingerprint,
        outcome: row.outcome,
        result: JSON.parse(String(row.result)) as unknown,
      },
      actor,
      { expectRevision: 0 },
    );
    f.db.run("DELETE FROM domain_cloud_command_receipts WHERE request_id=?", [
      key,
    ]);
    const frozen = f.snapshot();
    expect((await f.send(make("legacy-live"), { token })).text).toBe(
      first.text,
    );
    expect(f.snapshot()).toBe(frozen);
    expect((await f.send(make("expires"), { token })).status).toBe(200);
    const tables = tablesOf(f.db);
    const parts = await exported(f, trip);
    const { t, got } = await restoreInto(trip, tables, { parts });
    expect(got.status).toBe(200);
    expect(await restoredTables(t.db, tables)).toEqual(tables);
    t.advance(1000);
    const replacement = await t.device();
    const before = tablesOf(t.db);
    expect(
      (await t.send(make("after-restore"), { token: replacement })).status,
    ).toBe(200);
    expect(tablesOf(t.db).domain_cloud_command_receipts).toHaveLength(1);
    expect(
      tablesOf(t.db).state_records!.filter(
        (r) => r.namespace === "forge/cloud",
      ),
    ).toEqual(
      before.state_records!.filter((r) => r.namespace === "forge/cloud"),
    );
    expect(
      tablesOf(t.db).state_events!.filter((r) => r.namespace === "forge/cloud"),
    ).toEqual(
      before.state_events!.filter((r) => r.namespace === "forge/cloud"),
    );
  }, 30_000);

for (const [first, last, status] of [
  [1, 1, 200],
  [2, 2, 200],
  [1, 2, 400],
  [2, 1, 400],
] as const)
  test(`paged restore version ${first} then ${last} returns ${status} and preserves its target on refusal`, async () => {
    const { tables } = await projectWith((w) => {
      w.issue(1);
      w.floor(floorAt(1));
    });
    const parts = pagesOf(tables, 2);
    expect(parts).toHaveLength(2);
    const page = (index: number, version: number) => ({
      ...parts[index]!,
      format: `forge-cloud-dump-page/${version}`,
      tables: Object.fromEntries(
        Object.entries(parts[index]!.tables).filter(
          ([table]) =>
            version === 2 || table !== "domain_cloud_command_receipts",
        ),
      ),
    });
    const t = fixture();
    const before = (await t.admin("dump")).json;
    expect(
      (await t.admin("restore", JSON.stringify(page(0, first)))).status,
    ).toBe(200);
    t.reopen();
    const got = await t.admin("restore", JSON.stringify(page(1, last)));
    expect([first, last, got.status]).toEqual([first, last, status]);
    if (status === 400) {
      expect(got.json.error?.code).toBe("INPUT_INVALID");
      expect(got.json.error?.message).toContain("version");
      expect(await t.storage.get("restore:next")).toBeUndefined();
      expect((await t.admin("status")).json.value!.initialized).toBe(false);
      expect(Object.values(tablesOf(t.db)).flat()).toEqual([]);
      expect((await t.admin("dump")).json).toEqual(before);
    } else expect(await restoredTables(t.db, tables)).toEqual(tables);
  }, 30_000);

for (const [trip, upgrade] of [
  ["whole", false],
  ["paged", false],
  ["whole", true],
] as const)
  test(`restored ${trip} receipts with tampered distant expiry cannot pin live admission${upgrade ? " after a 005 upgrade" : ""}`, async () => {
    const f = fixture();
    const token = await f.device();
    expect((await f.send(make("audit-source"), { token })).status).toBe(200);
    const tables = tablesOf(f.db);
    const sample = tables.domain_cloud_command_receipts![0]!;
    tables.domain_cloud_command_receipts = Array.from(
      { length: MAX_RECEIPTS },
      (_, i) => ({
        ...sample,
        request_id: "c2:" + i.toString(16).padStart(64, "0"),
        expires_at: Number.MAX_SAFE_INTEGER,
      }),
    );
    const { t, got } = await restoreInto(trip, tables, { per: 1000 });
    expect(got.status).toBe(200);
    expect(await restoredTables(t.db, tables)).toEqual(tables);
    if (upgrade) {
      t.db.run("DROP INDEX command_receipts_live");
      t.db.run(
        "ALTER TABLE domain_cloud_command_receipts DROP COLUMN imported",
      );
      t.db.run(
        "DELETE FROM state_migrations WHERE id='006_cloud_imported_receipts'",
      );
      t.reopen();
    }
    const current = await t.device();
    const wrote = await t.send(make("audit-fresh"), { token: current });
    expect([wrote.status, wrote.exit]).toEqual([200, 0]);
    expect(tablesOf(t.db).domain_cloud_command_receipts).toHaveLength(
      MAX_RECEIPTS - 8 + 1,
    );
  }, 60_000);

test("an imported receipt never proves ownership of an unowned inner acquisition", async () => {
  const id = "c2:" + "a".repeat(64);
  const source = await legacySource("inner", id);
  const rows = source.tables.domain_cloud_command_receipts!;
  rows.push({
    ...rows[0]!,
    request_id: id,
    expires_at: Number.MAX_SAFE_INTEGER,
  });
  rows.sort((a, b) => (String(a.request_id) < String(b.request_id) ? -1 : 1));
  const { t, got } = await restoreInto("whole", source.tables);
  expect(got.status).toBe(200);
  const token = await t.device();
  const before = t.snapshot();
  const attempted = await t.send(make(id), { token });
  expect([attempted.status, attempted.code]).toEqual([503, "UNAVAILABLE"]);
  expect(t.snapshot()).toBe(before);
}, 30_000);

test("paged invalid receipt preserves committed unprovisioned target", async () => {
  const { tables } = await projectWith(legacy);
  const target = fixture();
  const token = await target.device();
  expect(
    (await target.send(make("committed-before-paged-refusal"), { token }))
      .status,
  ).toBe(200);
  target.lease();
  await target.storage.delete("provisioned");
  target.reopen();
  expect(await target.storage.get("restore:next")).toBeUndefined();
  const saved = tablesOf(target.db);
  for (const table of [
    "state_leases",
    "state_events",
    "domain_cloud_command_receipts",
  ])
    expect(saved[table]!.length).toBeGreaterThan(0);
  const before = target.snapshot();
  tables.domain_cloud_requests = [
    {
      request_id: "SQLITE_FULL",
      fingerprint: "{}",
      outcome: "INPUT_INVALID",
      result: "{}",
      created_at: 0,
    },
  ];
  const page = pagesOf(tables, 100)[0]!;
  expect([page.page, page.last]).toEqual([0, true]);
  target.calls.length = 0;
  const { got, calls } = await restoreInto("paged", tables, {
    target,
    parts: [page],
  });
  const cleared = calls.findIndex(({ sql }) =>
    /^DELETE FROM state_records/.test(sql),
  );
  const imported = calls.findIndex(
    ({ sql, bindings }) =>
      /^INSERT INTO domain_cloud_requests/.test(sql) &&
      bindings.includes("SQLITE_FULL"),
  );
  expect(cleared).toBeGreaterThan(-1);
  expect(imported).toBeGreaterThan(cleared);
  expect([got.status, got.json.error?.code]).toEqual([
    400,
    "RESTORE_INVALID_ROW",
  ]);
  expect(got.json.error?.message).toContain("SQLITE_FULL");
  expect(target.snapshot()).toBe(before);
  expect(target.calls).not.toContain("put restore:next");
  expect(await target.storage.get("restore:next")).toBeUndefined();
}, 60_000);

test("whole restore preserves committed rows without a provisioning flag", async () => {
  const { tables } = await projectWith(legacy);
  const target = fixture();
  const token = await target.device();
  expect(
    (await target.send(make("committed-before-activation"), { token })).status,
  ).toBe(200);
  target.lease();
  await target.storage.delete("provisioned");
  target.reopen();
  const before = tablesOf(target.db);
  for (const table of [
    "state_leases",
    "state_events",
    "domain_cloud_command_receipts",
  ])
    expect(before[table]!.length).toBeGreaterThan(0);
  const snapshot = target.snapshot();
  target.calls.length = 0;
  const { got } = await restoreInto("whole", tables, { target });
  expect([got.status, got.json.error?.code]).toEqual([
    409,
    "RESTORE_TARGET_NOT_EMPTY",
  ]);
  expect(tablesOf(target.db)).toEqual(before);
  expect(target.snapshot()).toBe(snapshot);
  expect(target.calls).not.toContain("put restore:next");
  expect(await target.storage.get("restore:next")).toBeUndefined();
  expect(await target.storage.get("provisioned")).not.toBe(true);
}, 60_000);

test("missing issues return the complete local error with the supplied alias", async () => {
  const { f, token } = await updateRows();
  const twin = Database.deserialize(f.db.serialize());
  try {
    const id = "OLD-99";
    for (const [op, input, request] of [
      ["issue.show", { id }, { ...call, input: { id } }],
      [
        "issue.comment",
        { id, body: "x" },
        note("missing-note", { id, body: "x" }),
      ],
      ["issue.update", patch({ id }), revise("missing-update", patch({ id }))],
    ] as const) {
      const got = await f.send(request, { token });
      expect(got.status).toBe(404);
      expect(localLease(op, twin, f, op, input).error).toEqual(got.json.error);
    }
  } finally {
    twin.close();
  }
}, 30_000);

function directLease(status = "open") {
  const f = fixture();
  const db = sqlOf(f.db);
  migrate(db, [...stateMigrations, ...domain.migrations]);
  if (status !== "missing") f.put(stored({ status }));
  const owner = owned(f);
  const id = "forge-1";
  function run(
    op: "claim" | "renew" | "release",
    requestId: string,
    session = "s1",
    generation = 1,
    input: object = op === "release" ? { id } : { id, ttlSeconds: 1 },
    expiresAt = start + day,
  ) {
    const base = {
      variant: "leased",
      actor,
      project: { id: "p" },
      session: { id: session, device: "laptop" },
    } as const;
    const execute = {
      claim: claimIssue,
      renew: renewIssue,
      release: releaseIssue,
    }[op];
    return execute(db, owner, {
      requestId,
      input,
      expiresAt,
      context:
        op === "claim"
          ? { ...base, leaseMode: "acquire" }
          : { ...base, leaseMode: "held", leaseGeneration: generation },
      principal: receiptPrincipal,
      device: "laptop",
      prefix: "forge",
      recheck: () => {},
    });
  }
  function unchanged(
    action: () => unknown,
    code?: string,
    snapshot = f.snapshot,
  ) {
    const before = snapshot();
    if (code) {
      let failure: unknown;
      try {
        action();
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(ForgeFailure);
      expect((failure as ForgeFailure).error.code).toBe(code);
    } else action();
    expect(snapshot()).toBe(before);
  }
  return {
    f,
    run,
    unchanged,
    id,
    current: () => owner.lease("forge/work", "issue:work-1"),
  };
}

test("direct hosted lease claim replay, competing sessions and expired takeover fence the old generation", () => {
  const { f, run, unchanged, id, current } = directLease();
  const first = { id, generation: 1, expiresAt: iso(start + 1000) };
  expect(run("claim", "first")).toEqual(first);
  f.advance(999);
  unchanged(() => expect(run("claim", "first")).toEqual(first));
  for (const session of ["s1", "s2"])
    unchanged(() => run("claim", "busy", session), "LEASE_HELD");
  for (const op of ["renew", "release"] as const)
    unchanged(() => run(op, "wrong", "s2"), "LEASE_NOT_HELD");
  f.advance(2);
  expect(run("claim", "next", "s2")).toEqual({
    id,
    generation: 2,
    expiresAt: iso(start + 2001),
  });
  expect(current()?.holder.session.id).toBe("s2");
  unchanged(() => run("claim", "first"), "LEASE_STALE");
  for (const op of ["renew", "release"] as const)
    for (const session of ["s1", "s2"])
      unchanged(() => run(op, "old", session), "LEASE_STALE");
}, 5000);

test("direct hosted lease renew replay requires the exact grant and release replay survives reacquisition", () => {
  const { f, run, unchanged, id, current } = directLease();
  run("claim", "first");
  f.advance(999);
  const renewed = { id, generation: 1, expiresAt: iso(start + 1999) };
  expect(run("renew", "extend")).toEqual(renewed);
  f.advance(1);
  unchanged(() => expect(run("renew", "extend")).toEqual(renewed));
  expect(run("renew", "again")).toEqual({
    ...renewed,
    expiresAt: iso(start + 2000),
  });
  unchanged(() => run("renew", "extend"), "LEASE_STALE");
  expect(run("release", "drop")).toEqual({ id });
  expect(current()?.releasedAt).toBe(iso(start + 1000));
  unchanged(() => run("release", "repeat"), "LEASE_NOT_HELD");
  unchanged(() => run("renew", "again"), "LEASE_STALE");
  expect(run("claim", "new")).toEqual({
    id,
    generation: 2,
    expiresAt: iso(start + 2000),
  });
  unchanged(() => expect(run("release", "drop")).toEqual({ id }));
}, 5000);

for (const elapsed of [1000, 1001])
  test(`direct hosted lease lapses at 1000 ms, checked at ${elapsed} ms`, () => {
    const { f, run, unchanged } = directLease();
    run("claim", "first");
    f.advance(elapsed);
    for (const op of ["renew", "release"] as const)
      unchanged(() => run(op, "late"), "LEASE_EXPIRED");
    unchanged(() => run("claim", "first"), "LEASE_STALE");
    expect(run("claim", "take", "s2")).toMatchObject({ generation: 2 });
  }, 5000);

for (const op of ["claim", "renew", "release"] as const) {
  test(`direct hosted lease ${op} checks existence before the lease`, () => {
    const { run, unchanged } = directLease("missing");
    unchanged(() => run(op, "absent"), "NOT_FOUND");
  }, 5000);

  test(`direct hosted lease ${op} on a closed issue`, () => {
    const { f, run, unchanged, id } = directLease("closed");
    if (op === "claim") unchanged(() => run(op, "closed"), "INPUT_CONFLICT");
    else {
      f.lease({ holder, generation: 1 });
      f.advance(10);
      expect(run(op, "closed")).toEqual(
        op === "release"
          ? { id }
          : { id, generation: 1, expiresAt: iso(start + 1010) },
      );
    }
  }, 5000);

  test(`direct hosted lease ${op} rejects malformed input and force overrides`, () => {
    const { f, run, unchanged, id } = directLease();
    run("claim", "first");
    for (const input of [
      { id, force: true },
      op === "release" ? { id, ttlSeconds: 1 } : { id, ttlSeconds: 0 },
    ]) {
      const request = () => run(op, JSON.stringify(input), "s1", 1, input);
      unchanged(request, "INPUT_INVALID", () => {
        const state = JSON.parse(f.snapshot()) as {
          sql: [string, { table_name?: string }[]][];
        };
        return JSON.stringify({
          ...state,
          sql: state.sql.flatMap(([name, rows]) => {
            if (
              name === "domain_cloud_command_receipts" ||
              name === "domain_cloud_export"
            )
              return [];
            return [
              [
                name,
                name === "state_usage"
                  ? rows.filter(
                      (row) =>
                        row.table_name !== "domain_cloud_command_receipts",
                    )
                  : rows,
              ],
            ];
          }),
        });
      });
      unchanged(request, "INPUT_INVALID");
    }
  }, 5000);
}

for (const op of ["claim", "renew"] as const)
  test(`direct hosted lease ${op} checks server time and replay against token expiry`, () => {
    const { f, run, unchanged, id } = directLease();
    if (op === "renew") run("claim", "first");
    f.advance(100);
    const timed = (end: number) =>
      run(op, "timed", "s1", 1, { id, ttlSeconds: 1 }, start + end);
    unchanged(() => timed(1099), "INPUT_INVALID");
    expect(timed(1100)).toEqual({
      id,
      generation: 1,
      expiresAt: iso(start + 1100),
    });
    unchanged(() => timed(1099), "INPUT_INVALID");
  }, 5000);

test("direct hosted lease cleanup reservation ends exactly on the server clock and omitted ttl grants one hour", () => {
  const { f, run, unchanged, id } = directLease();
  f.put({ expiresAt: iso(start + 1) }, {}, "cleanup:work-1");
  const acquire = () => run("claim", "cleanup", "s1", 1, { id });
  unchanged(acquire, "INPUT_CONFLICT");
  f.advance(1);
  expect(acquire()).toEqual({
    id,
    generation: 1,
    expiresAt: iso(start + 3600001),
  });
}, 5000);
