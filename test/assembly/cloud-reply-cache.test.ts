import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  CLOUD_REPLY_FRESH_MS,
  selectCloud,
} from "../../src/assembly/cloud-authority.ts";
import {
  credentialStore,
  openCloudFiles,
} from "../../src/assembly/cloud-profile.ts";
import {
  READ_THROTTLE_MS,
  SCHEMA_VERSION,
  openReplyCache,
  replyCachePath,
} from "../../src/adapters/store-sqlite/reply-cache.ts";
import { replyCacheSession } from "../../src/assembly/cloud-replica.ts";
import { loadBinding } from "../../src/adapters/store-sqlite/index.ts";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import type { InvocationRequest } from "../../src/generated/types.ts";
import type { ProcessHandoffPort } from "../../src/ports/process-handoff.ts";
import {
  CLOUD_REPLY_REFRESH_ENV,
  CLOUD_REPLY_REFRESH_RESPAWN_MS,
  type CloudReplyRefresherLaunchOptions,
} from "../../src/assembly/cloud-refresher-launch.ts";
import * as fx from "./cloud-fixture.ts";

setDefaultTimeout(30_000);

const NOW = Date.UTC(2026, 10, 11);
const iso = (ms: number) => new Date(ms).toISOString();
const TOKEN = fx.entry(NOW).token;
const KEY = {
  origin: fx.ORIGIN,
  identity: fx.PROJECT_ID,
  project: fx.PROJECT,
};
const ISSUE = {
  id: "forge-1",
  title: "Issue 1",
  status: "open",
  labels: ["a"],
  dependsOn: [],
  createdAt: iso(NOW - 1000),
  updatedAt: iso(NOW),
  revision: 3,
};
const OTHER = { ...ISSUE, id: "forge-2", title: "Issue 2" };
const UPDATED = { ...ISSUE, title: "Renamed", revision: 4 };
const PAGE = { items: [ISSUE], truncated: false };
const answer = (result: object = ISSUE, op = "issue.show") =>
  fx.json({ ok: true, op, status: "OK", result, warnings: [] });
const refusing = (code: string, status = 409) =>
  fx.json(
    { ok: false, status: "FAIL", error: { code, message: code }, warnings: [] },
    status,
  );

const flight = (request: InvocationRequest) => ({
  request,
  context: { variant: "project" },
  config: {},
  block: {
    manifest: { id: "forge/work" },
    shipped: true,
    validate: () => true,
  },
  operation: {
    declaredOp: request.op,
    declaration: {
      output: "schemas/TrackerItem.json",
      effects: request.op === "issue.update" ? ["issue:write"] : [],
    },
  },
});
const runtime = {
  deadline: () => ({ remaining: () => 5000 }),
  preflight: (
    value: InvocationRequest,
    accepted?: (valid: InvocationRequest) => void,
  ) => {
    accepted?.(value);
    return flight(value);
  },
};

interface Rig {
  readonly s: fx.Sandbox;
  readonly net: ReturnType<typeof fx.network>;
  readonly time: ReturnType<typeof fx.clock>;
  readonly cache: string;
  select(
    op: string,
    input: object,
    change?: Partial<InvocationRequest>,
  ): Promise<unknown>;
}

async function rig(
  options: {
    labelOrder?: string[];
    steps?: fx.Step[];
    bind?: boolean;
    creds?: boolean;
    signal?: AbortSignal;
    refresher?: false | CloudReplyRefresherLaunchOptions;
  } = {},
): Promise<Rig & { close(): void }> {
  const s = fx.sandbox();
  if (options.bind !== false)
    writeFileSync(s.binding, `${JSON.stringify(fx.bindingFor())}\n`);
  if (options.creds !== false)
    await credentialStore(openCloudFiles(s.home)).save(fx.entry(NOW));
  const net = fx.network(...(options.steps ?? [() => answer()]));
  const time = fx.clock(NOW);
  const deps = {
    root: s.root,
    deviceRoot: s.deviceRoot,
    scope: () => {},
    env: { HOME: s.home, FORGE_DEVICE_ID: "dev-1" },
    cloud: { fetch: net.fetch, now: time.now },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.refresher === undefined
      ? {}
      : { refresher: options.refresher }),
  };
  const cache = replyCachePath(s.home, KEY);
  return {
    s,
    net,
    time,
    cache,
    select(op, input, change = {}) {
      const request: InvocationRequest = {
        schemaVersion: "forge.invocation/1",
        requestId: randomUUID(),
        op,
        input,
        caller: "agent",
        context: {},
        ...change,
      };
      return selectCloud(
        deps,
        (options.labelOrder
          ? {
              ...runtime,
              preflight: (...args: Parameters<typeof runtime.preflight>) => ({
                ...runtime.preflight(...args),
                config: { labelOrder: options.labelOrder },
              }),
            }
          : runtime) as never,
        request,
        undefined,
        undefined,
        {
          cacheReplies: true,
        },
      );
    },
    close: () => s.close(),
  };
}

const opsOf = (net: ReturnType<typeof fx.network>) =>
  net.calls.map((call) => (call.body as { op: string }).op);

interface StoredRow {
  readonly op: string;
  readonly input: string;
  readonly result: string;
  readonly fetchedAt: number;
  readonly readAt: number;
}

const storedRows = (path: string): Promise<StoredRow[]> =>
  withConnection(path, (db) => {
    const statement = db.prepare(
      "SELECT op, input, result, fetched_at, read_at FROM replies",
    );
    try {
      return (statement.all() as readonly Record<string, unknown>[]).map(
        (row) => ({
          op: String(row.op),
          input: String(row.input),
          result: String(row.result),
          fetchedAt: Number(row.fetched_at),
          readAt: Number(row.read_at),
        }),
      );
    } finally {
      statement.finalize?.();
    }
  });

const userVersion = (path: string): Promise<number> =>
  withConnection(path, (db) => {
    const statement = db.prepare("PRAGMA user_version");
    try {
      const row = statement.get() as Record<string, unknown> | null | undefined;
      return Number(
        row === null || row === undefined ? 0 : Object.values(row)[0],
      );
    } finally {
      statement.finalize?.();
    }
  });

const invalidationCount = (path: string): Promise<number> =>
  withConnection(path, (db) => {
    const statement = db.prepare(
      "SELECT value FROM meta WHERE name = 'invalidations'",
    );
    try {
      const row = statement.get() as { value?: unknown } | null | undefined;
      return Number(row?.value);
    } finally {
      statement.finalize?.();
    }
  });

const hostSecurity = () =>
  process.platform === "win32"
    ? privateFileGuard(windowsPrivateFiles(), { requireOwner: true })
    : undefined;

const execute = (path: string, ...statements: readonly string[]) =>
  withConnection(path, (db) => {
    for (const sql of statements) db.exec(sql);
  });

const removeCheckpointedSidecars = async (path: string) => {
  await execute(path, "PRAGMA wal_checkpoint(TRUNCATE)");
  for (const suffix of ["-wal", "-shm"]) rmSync(path + suffix, { force: true });
};

async function withConnection<T>(
  path: string,
  run: (db: ReturnType<Awaited<ReturnType<typeof loadBinding>>>) => T,
): Promise<T> {
  const connect = await loadBinding();
  const db = connect(path, false);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

test("a warm issue.show hit makes no cloud request and returns a byte-identical result with a freshness warning", async () => {
  const r = await rig();
  try {
    const first = (await r.select("issue.show", { id: "forge-1" })) as {
      ok: true;
      result: unknown;
      warnings: readonly { code: string; message: string }[];
    };
    expect(first.ok).toBe(true);
    expect(r.net.calls).toHaveLength(1);
    const second = (await r.select("issue.show", { id: "forge-1" })) as {
      ok: true;
      result: unknown;
      warnings: readonly { code: string; message: string }[];
    };
    expect(r.net.calls).toHaveLength(1);
    expect(second.ok).toBe(true);
    expect(JSON.stringify(second.result)).toBe(JSON.stringify(first.result));
    expect(second.result).toEqual(first.result);
    expect(second.warnings).toHaveLength(1);
    expect(second.warnings[0]!.code).not.toBe("");
    expect(second.warnings[0]!.message).toMatch(/\d+ ms/);
  } finally {
    r.close();
  }
});

test("a warm hit reports its age in ms and a list hit also makes no cloud request", async () => {
  const r = await rig({ steps: [() => answer(PAGE, "issue.list")] });
  try {
    await r.select("issue.list", {});
    r.time.advance(300);
    const hit = (await r.select("issue.list", {})) as {
      ok: true;
      warnings: readonly { code: string; message: string }[];
    };
    expect(r.net.calls).toHaveLength(1);
    expect(hit.warnings).toHaveLength(1);
    expect(hit.warnings[0]!.message).toContain("300 ms");
  } finally {
    r.close();
  }
});

test("an entry exactly FRESH_MS old is stale and goes to the cloud, while a younger one is served", async () => {
  const r = await rig();
  try {
    await r.select("issue.show", { id: "forge-1" });
    r.time.advance(1999);
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(1);
    r.time.advance(1);
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(2);
  } finally {
    r.close();
  }
});

test("a successful write drops the list entries and every show entry, since the cloud accepts one issue under several id spellings", async () => {
  const r = await rig({
    steps: [
      (call) => {
        const body = call.body as { op: string; input?: { id?: string } };
        if (body.op === "issue.list") return answer(PAGE, "issue.list");
        if (body.op === "issue.update") return answer(ISSUE, "issue.update");
        return answer(
          body.input?.id === "forge-2" ? OTHER : ISSUE,
          "issue.show",
        );
      },
    ],
  });
  try {
    await r.select("issue.list", {});
    await r.select("issue.show", { id: "forge-1" });
    await r.select("issue.show", { id: "forge-2" });
    expect(r.net.calls).toHaveLength(3);
    await r.select("issue.list", {});
    await r.select("issue.show", { id: "forge-1" });
    await r.select("issue.show", { id: "forge-2" });
    expect(r.net.calls).toHaveLength(3);
    await r.select("issue.update", {
      id: "forge-1",
      expectRevision: 3,
      title: "Renamed",
    });
    expect(opsOf(r.net)).toEqual([
      "issue.list",
      "issue.show",
      "issue.show",
      "issue.update",
    ]);
    await r.select("issue.list", {});
    await r.select("issue.show", { id: "forge-1" });
    await r.select("issue.show", { id: "forge-2" });
    expect(opsOf(r.net)).toEqual([
      "issue.list",
      "issue.show",
      "issue.show",
      "issue.update",
      "issue.list",
      "issue.show",
      "issue.show",
    ]);
  } finally {
    r.close();
  }
});

test("a refused write also drops the list entries and the touched show entry", async () => {
  const r = await rig({
    steps: [
      (call) =>
        (call.body as { op: string }).op === "issue.update"
          ? refusing("REVISION_CONFLICT")
          : (call.body as { op: string }).op === "issue.list"
            ? answer(PAGE, "issue.list")
            : answer(ISSUE, "issue.show"),
    ],
  });
  try {
    await r.select("issue.list", {});
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(2);
    const refused = await r
      .select("issue.update", { id: "forge-1", expectRevision: 3 })
      .then(
        () => "resolved",
        (error: unknown) =>
          (error as { error?: { code?: string } }).error?.code,
      );
    expect(refused).toBe("REVISION_CONFLICT");
    await r.select("issue.list", {});
    await r.select("issue.show", { id: "forge-1" });
    expect(opsOf(r.net)).toEqual([
      "issue.list",
      "issue.show",
      "issue.update",
      "issue.list",
      "issue.show",
    ]);
  } finally {
    r.close();
  }
});

test("an ambiguous write whose transport fails still drops the cache entries", async () => {
  const r = await rig({
    steps: [
      (call) => {
        if ((call.body as { op: string }).op === "issue.update")
          throw new Error("connection reset");
        return (call.body as { op: string }).op === "issue.list"
          ? answer(PAGE, "issue.list")
          : answer(ISSUE, "issue.show");
      },
    ],
  });
  try {
    await r.select("issue.list", {});
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(2);
    await r.select("issue.update", { id: "forge-1" }).then(
      () => "resolved",
      () => "thrown",
    );
    await r.select("issue.list", {});
    await r.select("issue.show", { id: "forge-1" });
    expect(opsOf(r.net)).toEqual([
      "issue.list",
      "issue.show",
      "issue.update",
      "issue.list",
      "issue.show",
    ]);
  } finally {
    r.close();
  }
});

test("an entry whose fetch time is in the future is stale, so a clock stepped back an hour goes to the cloud and re-stamps it", async () => {
  const r = await rig();
  try {
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(1);
    r.time.advance(-60 * 60 * 1000);
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(2);
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(2);
  } finally {
    r.close();
  }
});

test("a write through an id alias drops every show row, so a show under the original spelling goes to the cloud", async () => {
  const r = await rig({
    steps: [
      (call) => {
        const body = call.body as { op: string };
        return body.op === "issue.update"
          ? answer(ISSUE, "issue.update")
          : answer(ISSUE, "issue.show");
      },
    ],
  });
  try {
    await r.select("issue.show", { id: "work-1" });
    await r.select("issue.update", { id: "forge-1", expectRevision: 3 });
    await r.select("issue.show", { id: "work-1" });
    expect(opsOf(r.net)).toEqual(["issue.show", "issue.update", "issue.show"]);
  } finally {
    r.close();
  }
});

test("a read whose reply arrives after another process invalidated the cache is not stored, so the next read goes to the cloud", async () => {
  let concurrent: Awaited<ReturnType<typeof openReplyCache>>;
  const r = await rig({
    steps: [
      () => answer(),
      () => {
        concurrent?.invalidate(["issue.show"]);
        return answer();
      },
    ],
  });
  try {
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(1);
    r.time.advance(CLOUD_REPLY_FRESH_MS + 1);
    concurrent = await openReplyCache(r.s.home, KEY);
    if (concurrent === undefined)
      throw new Error("the concurrent reply cache did not open");
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(2);
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(3);
  } finally {
    concurrent?.close();
    r.close();
  }
});

test("a SQLITE_BUSY open falls back to the cloud without deleting the live cache file or its entry", async () => {
  const r = await rig();
  try {
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(1);
    const connect = await loadBinding();
    const lock = connect(r.cache, false);
    try {
      lock.exec("PRAGMA busy_timeout=250");
      lock.exec("BEGIN EXCLUSIVE");
      const fallback = (await r.select("issue.show", { id: "forge-1" })) as {
        ok: boolean;
        warnings: readonly { code: string }[];
      };
      expect(fallback.ok).toBe(true);
      expect(fallback.warnings.map((warning) => warning.code)).toContain(
        "CLOUD_REPLY_CACHE_UNAVAILABLE",
      );
      expect(r.net.calls).toHaveLength(2);
    } finally {
      lock.exec("ROLLBACK");
      lock.close();
    }
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(2);
  } finally {
    r.close();
  }
});

test("the reply cache connection takes a 250 ms busy timeout because the cache is disposable", async () => {
  const s = fx.sandbox();
  const exec = spyOn(Database.prototype, "exec");
  try {
    const cache = await openReplyCache(s.home, KEY);
    expect(cache).toBeDefined();
    cache?.close();
    const statements = exec.mock.calls.map((call) => call[0]);
    expect(statements).toContain("PRAGMA busy_timeout=250");
    expect(statements).not.toContain("PRAGMA busy_timeout=5000");
  } finally {
    exec.mockRestore();
    s.close();
  }
});

test("a cached reply is never served without a usable credential, so a removed credential is AUTH_REQUIRED with no request", async () => {
  const r = await rig();
  try {
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(1);
    rmSync(r.s.credentials);
    const code = await r.select("issue.show", { id: "forge-1" }).then(
      () => "served",
      (error: unknown) => (error as { error?: { code?: string } }).error?.code,
    );
    expect(code).toBe("AUTH_REQUIRED");
    expect(r.net.calls).toHaveLength(1);
  } finally {
    r.close();
  }
});

test.skipIf(process.platform === "win32")(
  "a replica folder that is a symlink is never deleted through: its files and sidecars stay unchanged",
  async () => {
    const r = await rig();
    try {
      await r.select("issue.show", { id: "forge-1" });
      expect(r.net.calls).toHaveLength(1);
      const replica = dirname(r.cache);
      const holder = join(r.s.dir, "holder");
      mkdirSync(holder);
      const kept = ["", "-wal", "-shm"].map((suffix) => {
        const target = join(holder, `${basename(r.cache)}${suffix}`);
        const bytes = Buffer.from(`sentinel${suffix}`);
        writeFileSync(target, bytes);
        return { target, bytes };
      });
      rmSync(replica, { recursive: true, force: true });
      symlinkSync(holder, replica);
      const read = (await r.select("issue.show", { id: "forge-1" })) as {
        ok: boolean;
      };
      expect(read.ok).toBe(true);
      expect(r.net.calls).toHaveLength(2);
      expect(lstatSync(replica).isSymbolicLink()).toBe(true);
      for (const { target, bytes } of kept) {
        expect(existsSync(target)).toBe(true);
        expect(readFileSync(target).equals(bytes)).toBe(true);
      }
      await r.select("issue.show", { id: "forge-1" });
      expect(r.net.calls).toHaveLength(3);
    } finally {
      r.close();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a -wal sidecar that is a symlink gives a fallback without touching the target or the cache file",
  async () => {
    const r = await rig();
    try {
      await r.select("issue.show", { id: "forge-1" });
      expect(r.net.calls).toHaveLength(1);
      await removeCheckpointedSidecars(r.cache);
      const target = join(r.s.dir, "wal-target");
      writeFileSync(target, "wal-sentinel");
      symlinkSync(target, r.cache + "-wal");
      const read = (await r.select("issue.show", { id: "forge-1" })) as {
        ok: boolean;
      };
      expect(read.ok).toBe(true);
      expect(r.net.calls).toHaveLength(2);
      expect(lstatSync(r.cache + "-wal").isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("wal-sentinel");
      await r.select("issue.show", { id: "forge-1" });
      expect(r.net.calls).toHaveLength(3);
    } finally {
      r.close();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a POSIX group-readable -shm sidecar gives a fallback without deleting the sidecar or the cache file",
  async () => {
    const r = await rig();
    try {
      await r.select("issue.show", { id: "forge-1" });
      expect(r.net.calls).toHaveLength(1);
      await removeCheckpointedSidecars(r.cache);
      writeFileSync(r.cache + "-shm", "shm-sentinel", { mode: 0o644 });
      chmodSync(r.cache + "-shm", 0o644);
      const read = (await r.select("issue.show", { id: "forge-1" })) as {
        ok: boolean;
      };
      expect(read.ok).toBe(true);
      expect(r.net.calls).toHaveLength(2);
      expect(readFileSync(r.cache + "-shm", "utf8")).toBe("shm-sentinel");
      expect(lstatSync(r.cache + "-shm").mode & 0o777).toBe(0o644);
      await r.select("issue.show", { id: "forge-1" });
      expect(r.net.calls).toHaveLength(3);
    } finally {
      r.close();
    }
  },
);

test("an abort after the reply cache opens but before the request closes the session", async () => {
  const controller = new AbortController();
  const r = await rig({ signal: controller.signal });
  try {
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(1);
    r.time.advance(CLOUD_REPLY_FRESH_MS + 1);
    const stopped = await Promise.resolve()
      .then(() => {
        queueMicrotask(() => controller.abort());
        return r.select("issue.show", { id: "forge-1" });
      })
      .then(
        () => "resolved",
        () => "rejected",
      );
    expect(stopped).toBe("rejected");
    const connect = await loadBinding();
    const probe = connect(r.cache, false);
    try {
      probe.exec("PRAGMA busy_timeout=0");
      const switchMode = probe.prepare("PRAGMA journal_mode=DELETE");
      let mode: { journal_mode?: string };
      try {
        mode = switchMode.get() as { journal_mode?: string };
      } finally {
        switchMode.finalize?.();
      }
      expect(String(mode.journal_mode).toLowerCase()).toBe("delete");
    } finally {
      probe.close();
    }
  } finally {
    r.close();
  }
});

test("a write whose cache invalidation fails still returns the cloud reply with a cache-unavailable warning and leaves no show entry fresh", async () => {
  const r = await rig({
    steps: [
      (call) =>
        (call.body as { op: string }).op === "issue.update"
          ? answer(UPDATED, "issue.update")
          : (call.body as { op: string }).op === "issue.list"
            ? answer(PAGE, "issue.list")
            : answer(ISSUE, "issue.show"),
    ],
  });
  try {
    await r.select("issue.show", { id: "forge-1" });
    await r.select("issue.list", {});
    expect(opsOf(r.net)).toEqual(["issue.show", "issue.list"]);
    const beforeList = (await storedRows(r.cache)).find(
      (row) => row.op === "issue.list",
    );
    expect(beforeList).toEqual({
      op: "issue.list",
      input: "{}",
      result: JSON.stringify(PAGE),
      fetchedAt: NOW,
      readAt: NOW,
    });
    const beforeInvalidations = await invalidationCount(r.cache);
    expect(beforeInvalidations).toBeGreaterThan(0);
    const connect = await loadBinding();
    const trigger = connect(r.cache, false);
    try {
      trigger.exec(
        "CREATE TRIGGER refuse_list_stale BEFORE UPDATE ON replies WHEN old.op = 'issue.list' BEGIN SELECT RAISE(ABORT, 'stale refused'); END",
      );
    } finally {
      trigger.close();
    }
    const write = (await r.select("issue.update", {
      id: "forge-1",
      expectRevision: 3,
    })) as {
      ok: boolean;
      result: unknown;
      warnings: readonly { code: string }[];
    };
    expect(write.ok).toBe(true);
    expect(write.result).toEqual(UPDATED);
    expect(write.warnings.map((warning) => warning.code)).toContain(
      "CLOUD_REPLY_CACHE_UNAVAILABLE",
    );
    const afterList = (await storedRows(r.cache)).find(
      (row) => row.op === "issue.list",
    );
    expect(afterList).toBeUndefined();
    expect(await invalidationCount(r.cache)).toBe(beforeInvalidations + 4);
    await r.select("issue.show", { id: "forge-1" });
    expect(opsOf(r.net)).toEqual([
      "issue.show",
      "issue.list",
      "issue.update",
      "issue.show",
    ]);
  } finally {
    r.close();
  }
});

test("a corrupt cache file is rebuilt and the read still succeeds", async () => {
  const r = await rig();
  try {
    await r.select("issue.show", { id: "forge-1" });
    expect(existsSync(r.cache)).toBe(true);
    writeFileSync(r.cache, Buffer.alloc(4096, 7));
    const read = (await r.select("issue.show", { id: "forge-1" })) as {
      ok: boolean;
    };
    expect(read.ok).toBe(true);
    expect(r.net.calls).toHaveLength(2);
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(2);
  } finally {
    r.close();
  }
});

test.skipIf(process.platform === "win32")(
  "a POSIX group-readable cache file is never deleted or rebuilt, and every read falls back to the cloud",
  async () => {
    const r = await rig();
    try {
      await r.select("issue.show", { id: "forge-1" });
      expect(r.net.calls).toHaveLength(1);
      chmodSync(r.cache, 0o644);
      const read = (await r.select("issue.show", { id: "forge-1" })) as {
        ok: boolean;
      };
      expect(read.ok).toBe(true);
      expect(r.net.calls).toHaveLength(2);
      expect(lstatSync(r.cache).mode & 0o777).toBe(0o644);
      await r.select("issue.show", { id: "forge-1" });
      expect(r.net.calls).toHaveLength(3);
    } finally {
      r.close();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a cache file replaced by a symlink is never deleted through, and every read falls back to the cloud",
  async () => {
    const r = await rig();
    try {
      await r.select("issue.show", { id: "forge-1" });
      expect(r.net.calls).toHaveLength(1);
      const target = join(r.s.dir, "target");
      writeFileSync(target, "sentinel");
      rmSync(r.cache);
      symlinkSync(target, r.cache);
      const read = (await r.select("issue.show", { id: "forge-1" })) as {
        ok: boolean;
      };
      expect(read.ok).toBe(true);
      expect(r.net.calls).toHaveLength(2);
      expect(lstatSync(r.cache).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("sentinel");
      await r.select("issue.show", { id: "forge-1" });
      expect(r.net.calls).toHaveLength(3);
    } finally {
      r.close();
    }
  },
);

test("the bearer token never appears in the cache file bytes or sidecars", async () => {
  const r = await rig({
    steps: [
      (call) =>
        (call.body as { op: string }).op === "issue.list"
          ? answer(PAGE, "issue.list")
          : answer(ISSUE, "issue.show"),
    ],
  });
  try {
    await r.select("issue.list", {});
    await r.select("issue.show", { id: "forge-1" });
    for (const suffix of ["", "-wal", "-shm"]) {
      const path = r.cache + suffix;
      if (!existsSync(path)) continue;
      const bytes = readFileSync(path);
      expect(bytes.includes(TOKEN)).toBe(false);
      expect(bytes.includes(Buffer.from(TOKEN).toString("hex"))).toBe(false);
    }
  } finally {
    r.close();
  }
});

test("an unbound project never creates the cache file", async () => {
  const r = await rig({ bind: false, creds: false });
  try {
    const result = await r.select("issue.show", { id: "forge-1" });
    expect(result).toBeUndefined();
    expect(existsSync(join(r.s.home, ".forge", "cache", "cloud"))).toBe(false);
  } finally {
    r.close();
  }
});

test("a read without the entry point's explicit cache option goes to the cloud even when the cache holds a warm entry", async () => {
  const r = await rig();
  try {
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(1);
    const request: InvocationRequest = {
      schemaVersion: "forge.invocation/1",
      requestId: randomUUID(),
      op: "issue.show",
      input: { id: "forge-1" },
      caller: "agent",
      context: {},
    };
    const deps = {
      root: r.s.root,
      deviceRoot: r.s.deviceRoot,
      scope: () => {},
      env: { HOME: r.s.home, FORGE_DEVICE_ID: "dev-1" },
      cloud: { fetch: r.net.fetch, now: r.time.now },
    };
    const result = (await selectCloud(deps, runtime as never, request)) as {
      ok: boolean;
      warnings: readonly unknown[];
    };
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(0);
    expect(r.net.calls).toHaveLength(2);
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(2);
  } finally {
    r.close();
  }
});

test("the cache path is the first 32 hex of sha256 over schema version, origin, identity and project inside the private replica folder", () => {
  const digest = createHash("sha256")
    .update(`${SCHEMA_VERSION}|${fx.ORIGIN}|${fx.PROJECT_ID}|${fx.PROJECT}`)
    .digest("hex")
    .slice(0, 32);
  expect(replyCachePath("/home/x", KEY)).toBe(
    join("/home/x", ".forge", "cache", "cloud", `${digest}.sqlite`),
  );
});

test("cache rows key the same input canonically regardless of property order", async () => {
  const r = await rig({ steps: [() => answer(PAGE, "issue.list")] });
  try {
    await r.select("issue.list", { label: ["a"], limit: 5 });
    await r.select("issue.list", { limit: 5, label: ["a"] });
    expect(r.net.calls).toHaveLength(1);
  } finally {
    r.close();
  }
});

test("two reading connections and one writing connection never surface SQLITE_BUSY", async () => {
  const s = fx.sandbox();
  const opened: { close(): void }[] = [];
  try {
    const path = replyCachePath(s.home, KEY);
    const writer = await openReplyCache(s.home, KEY);
    if (writer === undefined) throw new Error("writer cache did not open");
    opened.push(writer);
    writer.write(
      "issue.show",
      '{"id":"x"}',
      "{}",
      1,
      0,
      writer.invalidations(),
    );
    const connect = await loadBinding();
    const first = connect(path, false);
    opened.push(first);
    const second = connect(path, false);
    opened.push(second);
    for (const db of [first, second]) db.exec("PRAGMA busy_timeout=5000");
    const modeStatement = first.prepare("PRAGMA journal_mode");
    let mode: { journal_mode?: string };
    try {
      mode = modeStatement.get() as { journal_mode?: string };
    } finally {
      modeStatement.finalize?.();
    }
    expect(String(mode.journal_mode).toLowerCase()).toBe("wal");
    first.exec("BEGIN");
    second.exec("BEGIN");
    try {
      for (let n = 0; n < 100; n++)
        writer.write(
          "issue.show",
          `{"id":"x${n}"}`,
          "{}",
          n,
          0,
          writer.invalidations(),
        );
      const countFirst = first.prepare("SELECT count(*) AS n FROM replies");
      const countSecond = second.prepare("SELECT count(*) AS n FROM replies");
      let inFirst: { n?: number | bigint };
      let inSecond: { n?: number | bigint };
      try {
        inFirst = countFirst.get() as { n?: number | bigint };
        inSecond = countSecond.get() as { n?: number | bigint };
      } finally {
        countFirst.finalize?.();
        countSecond.finalize?.();
      }
      expect(Number(inFirst.n)).toBeGreaterThanOrEqual(0);
      expect(Number(inSecond.n)).toBeGreaterThanOrEqual(0);
    } finally {
      first.exec("COMMIT");
      second.exec("COMMIT");
    }
  } finally {
    for (const connection of opened.reverse()) {
      try {
        connection.close();
      } catch (closed) {
        void closed;
      }
    }
    s.close();
  }
});

test("measurements: cached issue.show p50 and p95, zero cloud requests per 100 warm reads, RSS delta on open", async () => {
  const r = await rig();
  try {
    await r.select("issue.show", { id: "forge-1" });
    const before = r.net.calls.length;
    const durations: number[] = [];
    for (let n = 0; n < 100; n++) {
      const start = performance.now();
      await r.select("issue.show", { id: "forge-1" });
      durations.push(performance.now() - start);
    }
    const cloudRequests = r.net.calls.length - before;
    durations.sort((a, b) => a - b);
    const p50 = durations[Math.floor(durations.length * 0.5)]!;
    const p95 = durations[Math.floor(durations.length * 0.95)]!;
    const rssBefore = process.memoryUsage().rss;
    const opened = await openReplyCache(r.s.home, KEY);
    const rssDelta = process.memoryUsage().rss - rssBefore;
    opened?.close();
    console.log(
      `reply-cache measurements: p50=${p50.toFixed(3)}ms p95=${p95.toFixed(3)}ms cloudRequestsPer100=${cloudRequests} rssDeltaOnOpen=${(rssDelta / 1024).toFixed(1)}KiB`,
    );
    expect(cloudRequests).toBe(0);
  } finally {
    r.close();
  }
});

test("a foreground miss-store marks the row read at the store time", async () => {
  const r = await rig();
  try {
    await r.select("issue.show", { id: "forge-1" });
    const [row] = await storedRows(r.cache);
    expect(row).toBeDefined();
    expect(row!.fetchedAt).toBe(NOW);
    expect(row!.readAt).toBe(NOW);
  } finally {
    r.close();
  }
});

test("a store that passes no read time keeps the row's earlier read time", async () => {
  const r = await rig();
  try {
    await r.select("issue.show", { id: "forge-1" });
    const [first] = await storedRows(r.cache);
    const cache = await openReplyCache(r.s.home, KEY);
    if (cache === undefined) throw new Error("reply cache did not open");
    try {
      cache.write(
        "issue.show",
        first!.input,
        JSON.stringify(UPDATED),
        NOW + 1000,
        0,
        cache.invalidations(),
      );
    } finally {
      cache.close();
    }
    const [next] = await storedRows(r.cache);
    expect(next!.result).toBe(JSON.stringify(UPDATED));
    expect(next!.fetchedAt).toBe(NOW + 1000);
    expect(next!.readAt).toBe(first!.readAt);
    expect(next!.readAt).toBe(NOW);
  } finally {
    r.close();
  }
});

test("a store under a stale invalidation counter is dropped while a store under the bumped counter lands", async () => {
  const s = fx.sandbox();
  const cache = await openReplyCache(s.home, KEY);
  if (cache === undefined) throw new Error("reply cache did not open");
  try {
    const stale = cache.invalidations();
    cache.write(
      "issue.show",
      '{"id":"a"}',
      JSON.stringify(ISSUE),
      NOW,
      0,
      stale,
    );
    expect(cache.read("issue.show", '{"id":"a"}', NOW)).toBeDefined();
    cache.invalidate(["issue.show"]);
    cache.write(
      "issue.show",
      '{"id":"b"}',
      JSON.stringify(ISSUE),
      NOW,
      0,
      stale,
    );
    expect(cache.read("issue.show", '{"id":"b"}', NOW)).toBeUndefined();
    cache.write(
      "issue.show",
      '{"id":"b"}',
      JSON.stringify(ISSUE),
      NOW,
      0,
      cache.invalidations(),
    );
    expect(cache.read("issue.show", '{"id":"b"}', NOW)).toEqual({
      result: JSON.stringify(ISSUE),
      fetchedAt: NOW,
    });
    expect(cache.invalidations()).toBe(stale + 1);
  } finally {
    cache.close();
    s.close();
  }
});

test("a hit marks read_at at most once per 500 ms for one key", async () => {
  const s = fx.sandbox();
  const path = replyCachePath(s.home, KEY);
  const cache = await openReplyCache(s.home, KEY);
  if (cache === undefined) throw new Error("reply cache did not open");
  try {
    const input = '{"id":"a"}';
    const firstRead = 10_000;
    cache.write("issue.show", input, "{}", NOW, 1000, cache.invalidations());
    cache.read("issue.show", input, firstRead);
    const [marked] = await storedRows(path);
    expect(marked!.readAt).toBe(firstRead);
    cache.read("issue.show", input, firstRead + READ_THROTTLE_MS - 100);
    const [throttled] = await storedRows(path);
    expect(throttled!.readAt).toBe(firstRead);
    const laterRead = firstRead + READ_THROTTLE_MS + 1;
    cache.read("issue.show", input, laterRead);
    const [renewed] = await storedRows(path);
    expect(renewed!.readAt).toBe(laterRead);
  } finally {
    cache.close();
    s.close();
  }
});

test("a failed read_at update still returns a hit and raises no cache-unavailable warning", async () => {
  const s = fx.sandbox();
  const path = replyCachePath(s.home, KEY);
  let warnings = 0;
  try {
    const seed = await openReplyCache(s.home, KEY, hostSecurity());
    if (seed === undefined) throw new Error("reply cache did not open");
    try {
      seed.write(
        "issue.show",
        '{"id":"a"}',
        JSON.stringify(ISSUE),
        NOW,
        0,
        seed.invalidations(),
      );
    } finally {
      seed.close();
    }
    await execute(
      path,
      "CREATE TRIGGER refuse_read_mark BEFORE UPDATE ON replies BEGIN SELECT RAISE(ABORT, 'read mark refused'); END",
    );
    const session = await replyCacheSession(
      s.home,
      KEY,
      undefined,
      true,
      () => {
        warnings += 1;
      },
    );
    try {
      const hit = session.hit("issue.show", '{"id":"a"}', () => true, NOW);
      expect(hit).toBeDefined();
      expect(hit!.result).toEqual(ISSUE);
      expect(hit!.fetchedAt).toBe(NOW);
      expect(warnings).toBe(0);
    } finally {
      session.close();
    }
    const [row] = await storedRows(path);
    expect(row!.readAt).toBe(0);
  } finally {
    s.close();
  }
});

test("a schema v2 cache file at the current path is rebuilt to v3 under a new counter seed", async () => {
  const s = fx.sandbox();
  const path = replyCachePath(s.home, KEY);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, "", { mode: 0o600 });
    await execute(
      path,
      "CREATE TABLE replies (op TEXT NOT NULL, input TEXT NOT NULL, result TEXT NOT NULL, fetched_at INTEGER NOT NULL, PRIMARY KEY (op, input))",
      "CREATE TABLE meta (name TEXT NOT NULL PRIMARY KEY, value INTEGER NOT NULL)",
      "INSERT INTO replies (op, input, result, fetched_at) VALUES ('issue.show', '{\"id\":\"a\"}', '{}', 1)",
      "PRAGMA user_version=2",
    );
    expect(await userVersion(path)).toBe(2);
    const cache = await openReplyCache(s.home, KEY);
    if (cache === undefined) throw new Error("reply cache did not open");
    try {
      expect(cache.read("issue.show", '{"id":"a"}', NOW)).toBeUndefined();
      const counter = cache.invalidations();
      expect(counter).toBeGreaterThan(0);
      expect(counter).toBeLessThan(2 ** 31);
      cache.write("issue.show", '{"id":"a"}', "{}", NOW, 0, counter);
      expect(cache.read("issue.show", '{"id":"a"}', NOW)).toEqual({
        result: "{}",
        fetchedAt: NOW,
      });
    } finally {
      cache.close();
    }
    expect(await userVersion(path)).toBe(SCHEMA_VERSION);
  } finally {
    s.close();
  }
});

test("a corrupt cache file is rebuilt with an invalidation counter that is not zero", async () => {
  const s = fx.sandbox();
  const path = replyCachePath(s.home, KEY);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, Buffer.alloc(4096, 7), { mode: 0o600 });
    const cache = await openReplyCache(s.home, KEY);
    if (cache === undefined) throw new Error("reply cache did not open");
    try {
      const counter = cache.invalidations();
      expect(counter).toBeGreaterThan(0);
      expect(counter).toBeLessThan(2 ** 31);
    } finally {
      cache.close();
    }
  } finally {
    s.close();
  }
});

test("the cache path digest carries the schema version so two installed Forge versions never rebuild each other's file", () => {
  const digestFor = (version: number) =>
    createHash("sha256")
      .update(`${version}|${fx.ORIGIN}|${fx.PROJECT_ID}|${fx.PROJECT}`)
      .digest("hex")
      .slice(0, 32);
  expect(SCHEMA_VERSION).toBe(3);
  expect(replyCachePath("/home/x", KEY)).toBe(
    join(
      "/home/x",
      ".forge",
      "cache",
      "cloud",
      `${digestFor(SCHEMA_VERSION)}.sqlite`,
    ),
  );
  expect(digestFor(SCHEMA_VERSION)).not.toBe(digestFor(SCHEMA_VERSION - 1));
});

test("hot honours the op allowlist, the read-time floor, the newest-first order and the limit, and lastRead reports the newest read", async () => {
  const s = fx.sandbox();
  const cache = await openReplyCache(s.home, KEY);
  if (cache === undefined) throw new Error("reply cache did not open");
  try {
    expect(cache.lastRead()).toBe(0);
    const counter = cache.invalidations();
    const written = [
      { op: "issue.show", at: 3000 },
      { op: "issue.list", at: 2000 },
      { op: "issue.update", at: 4000 },
      { op: "issue.comment", at: 5000 },
    ];
    for (const row of written) {
      const input = `{"id":"${row.op}"}`;
      cache.write(row.op, input, "{}", NOW, row.at, counter);
    }
    expect(
      cache
        .hot(1000, 2, ["issue.show", "issue.list", "issue.comment"])
        .map((row) => row.op),
    ).toEqual(["issue.comment", "issue.show"]);
    expect(cache.hot(2500, 10, ["issue.show", "issue.list"])).toEqual([
      {
        op: "issue.show",
        input: '{"id":"issue.show"}',
        result: "{}",
        fetchedAt: NOW,
        readAt: 3000,
      },
    ]);
    expect(cache.hot(1000, 10, [])).toEqual([]);
    expect(cache.lastRead()).toBe(5000);
  } finally {
    cache.close();
    s.close();
  }
});

test("invalidate marks only the named op rows stale at fetched_at 0 so lastRead and the hot set survive for the refresher, while the invalidations counter still bumps", async () => {
  const s = fx.sandbox();
  const cache = await openReplyCache(s.home, KEY);
  if (cache === undefined) throw new Error("reply cache did not open");
  try {
    const counter = cache.invalidations();
    cache.write(
      "issue.show",
      '{"id":"forge-1"}',
      JSON.stringify(ISSUE),
      NOW,
      5000,
      counter,
    );
    cache.write("issue.list", "{}", JSON.stringify(PAGE), NOW, 4000, counter);
    cache.invalidate(["issue.show"]);
    expect(cache.invalidations()).toBe(counter + 1);
    expect(cache.lastRead()).toBe(5000);
    expect(cache.hot(0, 10, ["issue.show", "issue.list"])).toEqual([
      {
        op: "issue.show",
        input: '{"id":"forge-1"}',
        result: JSON.stringify(ISSUE),
        fetchedAt: 0,
        readAt: 5000,
      },
      {
        op: "issue.list",
        input: "{}",
        result: JSON.stringify(PAGE),
        fetchedAt: NOW,
        readAt: 4000,
      },
    ]);
  } finally {
    cache.close();
    s.close();
  }
});

test("an invalidated row is not served as a fresh hit even inside the freshness window, so the next read goes to the cloud and re-stores it", async () => {
  let concurrent: Awaited<ReturnType<typeof openReplyCache>>;
  const r = await rig();
  try {
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(1);
    concurrent = await openReplyCache(r.s.home, KEY);
    if (concurrent === undefined)
      throw new Error("the concurrent reply cache did not open");
    concurrent.invalidate(["issue.show"]);
    r.time.advance(100);
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(2);
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(2);
  } finally {
    concurrent?.close();
    r.close();
  }
});

test("a cached cloud read starts one hidden refresher without blocking the read or exposing the token", async () => {
  const starts: Parameters<ProcessHandoffPort["start"]>[] = [];
  const handoff: ProcessHandoffPort = {
    start: (...args) => {
      starts.push(args);
      return Promise.resolve();
    },
  };
  const r = await rig({ refresher: { handoff } });
  try {
    await r.select("issue.show", { id: "forge-1" });
    expect(starts).toHaveLength(1);
    const [executable, argv, options] = starts[0]!;
    expect(executable.path).toBe(process.execPath);
    expect(argv).toEqual([
      "--no-wasm-dynamic-tiering",
      "--no-wasm-tier-up",
      expect.stringMatching(/cloud-reply-refresher\.ts$/),
    ]);
    const encoded = options.env[CLOUD_REPLY_REFRESH_ENV];
    expect(encoded).toBeDefined();
    expect(encoded).not.toContain(TOKEN);
    expect(JSON.parse(encoded!)).toMatchObject({
      schema: 2,
      origin: fx.ORIGIN,
      home: r.s.home,
      device: "dev-1",
      projects: [{ identity: fx.PROJECT_ID, project: fx.PROJECT }],
    });
    await r.select("issue.show", { id: "forge-1" });
    expect(starts).toHaveLength(1);
    expect(r.net.calls).toHaveLength(1);
  } finally {
    r.close();
  }
});

test("a cached read spawns the refresher with every bound project for the origin on this device", async () => {
  const starts: Parameters<ProcessHandoffPort["start"]>[] = [];
  const handoff: ProcessHandoffPort = {
    start: (...args) => {
      starts.push(args);
      return Promise.resolve();
    },
  };
  const r = await rig({ refresher: { handoff } });
  try {
    await credentialStore(openCloudFiles(r.s.home)).save(
      fx.entry(NOW, {
        identity: fx.OTHER_PROJECT_ID,
        project: "proj2",
      }),
    );
    await r.select("issue.show", { id: "forge-1" });
    expect(starts).toHaveLength(1);
    const encoded = starts[0]![2].env[CLOUD_REPLY_REFRESH_ENV];
    const parsed = JSON.parse(encoded!) as { projects: unknown };
    expect(parsed.projects).toEqual([
      { identity: fx.PROJECT_ID, project: fx.PROJECT },
      { identity: fx.OTHER_PROJECT_ID, project: "proj2" },
    ]);
  } finally {
    r.close();
  }
});

test("a failing refresher spawn is not retried until the respawn interval lapses", async () => {
  let spawnNow = 10_000;
  const starts: unknown[] = [];
  const handoff: ProcessHandoffPort = {
    start: () => {
      starts.push(true);
      return Promise.reject(new Error("spawn failed"));
    },
  };
  const r = await rig({
    refresher: { handoff, now: () => spawnNow },
  });
  try {
    await r.select("issue.show", { id: "forge-1" });
    expect(starts).toHaveLength(1);
    spawnNow += CLOUD_REPLY_REFRESH_RESPAWN_MS - 1;
    await r.select("issue.show", { id: "forge-1" });
    expect(starts).toHaveLength(1);
    spawnNow += 1;
    await r.select("issue.show", { id: "forge-1" });
    expect(starts).toHaveLength(2);
    expect(r.net.calls).toHaveLength(1);
  } finally {
    r.close();
  }
});

test("a spawn timestamp ahead of the clock expires after a clock step-back", async () => {
  let spawnNow = 20_000;
  const starts: unknown[] = [];
  const handoff: ProcessHandoffPort = {
    start: () => {
      starts.push(true);
      return Promise.resolve();
    },
  };
  const r = await rig({
    refresher: { handoff, now: () => spawnNow },
  });
  try {
    await r.select("issue.show", { id: "forge-1" });
    expect(starts).toHaveLength(1);
    spawnNow = 10_000;
    await r.select("issue.show", { id: "forge-1" });
    expect(starts).toHaveLength(2);
    expect(r.net.calls).toHaveLength(1);
  } finally {
    r.close();
  }
});

test("a reply cache session asked to create with no home calls unavailable once, and stays silent when create is false", async () => {
  let calls = 0;
  const unavailable = () => {
    calls += 1;
  };
  const creating = await replyCacheSession(
    undefined,
    KEY,
    undefined,
    true,
    unavailable,
  );
  creating.close();
  expect(calls).toBe(1);
  const passive = await replyCacheSession(
    undefined,
    KEY,
    undefined,
    false,
    unavailable,
  );
  passive.close();
  expect(calls).toBe(1);
});

const show = (id = "forge-1") => ({ id });
const rowTuple = async (path: string) => {
  const [r] = await storedRows(path);
  return [r!.result, r!.fetchedAt, r!.readAt];
};
const putShow = async (
  home: string,
  res: object,
  at: number,
  readAt = 0,
  stale = false,
) => {
  const c = (await openReplyCache(home, KEY))!;
  try {
    if (stale) c.invalidate(["issue.show"]);
    return c.write(
      "issue.show",
      '{"id":"forge-1"}',
      JSON.stringify(res),
      at,
      readAt,
      c.invalidations(),
    );
  } finally {
    c.close();
  }
};

test("a slow normal read landing after a later refresh does not replace it", async () => {
  let release!: (response: Response) => void;
  let saw!: () => void;
  const fetched = new Promise<void>((res) => (saw = res));
  const r = await rig({
    steps: [
      () =>
        new Promise<Response>((res) => {
          release = res;
          saw();
        }),
    ],
  });
  try {
    const slow = r.select("issue.show", show());
    await fetched;
    r.time.advance(500);
    expect(await putShow(r.s.home, UPDATED, r.time.now())).toBe(true);
    r.time.advance(500);
    release(answer(ISSUE));
    await slow;
    expect(await rowTuple(r.cache)).toEqual([
      JSON.stringify(UPDATED),
      NOW + 500,
      NOW + 1000,
    ]);
  } finally {
    r.close();
  }
});

test("a slow refresh landing after a later normal read does not replace it", async () => {
  const r = await rig({ steps: [() => answer(UPDATED)] });
  try {
    r.time.advance(500);
    await r.select("issue.show", show());
    expect(await putShow(r.s.home, ISSUE, NOW)).toBe(false);
    expect(await rowTuple(r.cache)).toEqual([
      JSON.stringify(UPDATED),
      NOW + 500,
      NOW + 500,
    ]);
  } finally {
    r.close();
  }
});

test("a later request still replaces an earlier one", async () => {
  const s = fx.sandbox();
  try {
    expect(await putShow(s.home, ISSUE, NOW)).toBe(true);
    expect(await putShow(s.home, UPDATED, NOW + 1)).toBe(true);
    expect(await rowTuple(replyCachePath(s.home, KEY))).toEqual([
      JSON.stringify(UPDATED),
      NOW + 1,
      0,
    ]);
  } finally {
    s.close();
  }
});

test("a stored stamp from the future is replaced by the next normal read", async () => {
  const r = await rig({ steps: [() => answer(ISSUE), () => answer(UPDATED)] });
  try {
    await r.select("issue.show", show());
    r.time.advance(-60 * 60 * 1000);
    expect(await putShow(r.s.home, OTHER, r.time.now() - 1000)).toBe(false);
    await r.select("issue.show", show());
    const expectedAt = NOW - 60 * 60 * 1000;
    expect(await rowTuple(r.cache)).toEqual([
      JSON.stringify(UPDATED),
      expectedAt,
      NOW,
    ]);
  } finally {
    r.close();
  }
});

test("a row marked stale is still replaced", async () => {
  const s = fx.sandbox();
  try {
    expect(await putShow(s.home, ISSUE, NOW + 500, NOW + 500)).toBe(true);
    expect(await putShow(s.home, UPDATED, NOW + 100, 0, true)).toBe(true);
    expect(await rowTuple(replyCachePath(s.home, KEY))).toEqual([
      JSON.stringify(UPDATED),
      NOW + 100,
      NOW + 500,
    ]);
  } finally {
    s.close();
  }
});

test("confirm moves only the stamp it was shown and never revives an invalidated row", async () => {
  const s = fx.sandbox();
  try {
    await putShow(s.home, ISSUE, NOW, NOW);
    const c = (await openReplyCache(s.home, KEY))!;
    const input = '{"id":"forge-1"}';
    try {
      expect(c.confirm("issue.show", input, NOW, NOW + 1000)).toBe(true);
      expect(c.confirm("issue.show", input, NOW, NOW + 2000)).toBe(false);
      expect(await rowTuple(replyCachePath(s.home, KEY))).toEqual([
        JSON.stringify(ISSUE),
        NOW + 1000,
        NOW,
      ]);
      c.invalidate(["issue.show"]);
      expect(c.confirm("issue.show", input, NOW + 1000, NOW + 2000)).toBe(
        false,
      );
    } finally {
      c.close();
    }
  } finally {
    s.close();
  }
});

test("a fresh hit whose stamp write fails carries both warnings and returns the cached result", async () => {
  let spawnNow = NOW;
  const handoff: ProcessHandoffPort = {
    start: () => Promise.resolve(),
  };
  const r = await rig({ refresher: { handoff, now: () => spawnNow } });
  try {
    await r.select("issue.show", show());
    expect(r.net.calls).toHaveLength(1);
    await execute(
      r.cache,
      "CREATE TRIGGER refuse_spawn_stamp BEFORE INSERT ON meta WHEN NEW.name = 'cloud_reply_refresher_spawned_at' BEGIN SELECT RAISE(ABORT, 'stamp refused'); END",
      "CREATE TRIGGER refuse_spawn_update BEFORE UPDATE ON meta WHEN NEW.name = 'cloud_reply_refresher_spawned_at' BEGIN SELECT RAISE(ABORT, 'stamp refused'); END",
    );
    r.time.advance(100);
    spawnNow += CLOUD_REPLY_REFRESH_RESPAWN_MS;
    openCloudFiles(r.s.home).write("settings.json", "{");
    const hit = (await r.select("issue.show", show())) as {
      ok: boolean;
      result: unknown;
      warnings: readonly { code: string; message: string }[];
    };
    expect(hit.ok).toBe(true);
    expect(hit.result).toEqual(ISSUE);
    expect(r.net.calls).toHaveLength(1);
    expect(hit.warnings.map((warning) => warning.code)).toEqual([
      "CLOUD_REPLY_CACHED",
      "CLOUD_REPLY_CACHE_UNAVAILABLE",
    ]);
    expect(hit.warnings[1]!.message).toContain("local cache");
    expect(hit.warnings[1]!.message).not.toContain("straight from the cloud");
  } finally {
    r.close();
  }
});

test("ready sends one request per cache miss and accepts legacy replies", async () => {
  const labelOrder = ["优先, high", "b"];
  const page = () => answer(PAGE, "issue.ready");
  const r = await rig({ labelOrder, steps: [page, page] });
  try {
    for (const count of [1, 2]) {
      const reply = await r.select("issue.ready", {});
      expect(reply).toMatchObject({ ok: true, result: PAGE });
      expect(r.net.calls).toHaveLength(count);
      const call = r.net.calls[count - 1]!;
      expect(call.body).not.toHaveProperty("labelOrder");
      expect(call.headers["x-forge-label-order"]).toBe(
        encodeURIComponent(JSON.stringify(labelOrder)),
      );
      await r.select("issue.ready", {});
      expect(r.net.calls).toHaveLength(count);
      labelOrder.reverse();
    }
  } finally {
    r.close();
  }
}, 30000);

test("oversized ready orders warn on fresh and cached replies", async () => {
  const labelOrder = Array.from({ length: 64 }, (_, i) =>
    String(i).padStart(100, "x"),
  );
  const r = await rig({
    labelOrder,
    steps: [() => answer(PAGE, "issue.ready")],
  });
  try {
    for (const _ of [1, 2]) {
      const reply = (await r.select("issue.ready", {})) as {
        warnings: { message: string }[];
      };
      expect(
        reply.warnings.some((w) => /too long.*stored order/.test(w.message)),
      ).toBe(true);
      expect(r.net.calls).toHaveLength(1);
      expect(r.net.calls[0]!.headers["x-forge-label-order"]).toBeUndefined();
    }
  } finally {
    r.close();
  }
}, 30000);
for (const scenario of [
  "revoked",
  "replacement",
  "age",
  "gateway",
  "gateway-json",
  "settings",
  "list-revoked",
  "list-replacement",
  "list-age",
]) {
  const list = scenario.startsWith("list-");
  const mode = scenario.replace(/^list-/, "");
  test(
    (list ? "numbered issue list" : "offline copy") + " after " + mode,
    async () => {
      const away = () => {
        throw new Error("away");
      };
      const r = await rig({
        steps: [
          () => (list ? answer(PAGE, "issue.list") : answer()),
          ...(mode === "revoked"
            ? [() => refusing("AUTH_FORBIDDEN", 403)]
            : mode === "age"
              ? [() => answer(UPDATED, "issue.update")]
              : []),
          mode === "gateway"
            ? () => new Response("bad gateway", { status: 502 })
            : mode === "gateway-json"
              ? () => Response.json({ message: "Bad Gateway" }, { status: 502 })
              : away,
        ],
      });
      try {
        const files = openCloudFiles(r.s.home);
        files.write(
          "settings.json",
          mode === "settings" ? "{" : '{"offlineEdits":"on"}',
        );
        const show = () =>
          list
            ? r.select("issue.list", {})
            : r.select("issue.show", { id: "forge-1" });
        const first = await show();
        expect(first).toMatchObject({ ok: true, warnings: [] });
        if (mode === "settings") return;
        if (mode === "revoked")
          await expect(show()).rejects.toMatchObject({
            error: { code: "AUTH_FORBIDDEN" },
          });
        if (mode === "replacement") {
          const { openCommandOutbox } =
            await import("../../src/assembly/command-outbox.ts");
          const box = await openCommandOutbox(r.s.deviceRoot);
          try {
            const ref = box.enqueue(
              {
                ...KEY,
                tokenId: fx.entry(NOW).id,
                epoch: "epoch",
                requestId: "request",
                savedAt: NOW,
                actor: { id: "agent", kind: "agent" },
                session: { id: "session", device: "dev-1" },
                ...(list
                  ? {
                      op: "issue.create" as const,
                      input: { title: "private text" },
                    }
                  : {
                      op: "issue.comment" as const,
                      input: { id: "forge-1", body: "private text" },
                    }),
              },
              () => true,
            );
            box.block(ref, "expired");
          } finally {
            await box.close();
          }
          rmSync(r.s.credentials);
          await credentialStore(files).save(
            fx.entry(NOW, {
              id: "bbbbbbbbbbbbbbbb",
              token: fx.tokenFor("bbbbbbbbbbbbbbbb"),
            }),
          );
        }
        if (mode === "age")
          await r.select("issue.update", {
            id: "forge-1",
            title: "Renamed",
            expectRevision: 3,
          });
        r.time.advance(120000);
        const reply = await show();
        if (mode === "replacement") {
          expect(JSON.stringify(reply)).not.toContain("private text");
          expect(JSON.stringify(reply)).toContain("Q1 needs a decision");
          const { inspectCommands } =
            await import("../../src/assembly/command-outbox.ts");
          expect(
            (await inspectCommands(r.s.deviceRoot))[0]?.notified,
          ).toBeUndefined();
        }
        if (list)
          expect(JSON.stringify(reply).includes("Issue 1")).toBe(
            !["replacement", "revoked"].includes(mode),
          );
        expect(JSON.stringify(reply)).toContain(
          mode === "replacement" || mode === "revoked"
            ? "no copy"
            : "2 minutes ago",
        );
      } finally {
        r.close();
      }
    },
    15000,
  );
}

test("offline renewal refuses a sign-in replaced during a read", async () => {
  const r = await rig({
    refresher: false,
    steps: [
      async () => {
        const id = "bbbbbbbbbbbbbbbb";
        await credentialStore(openCloudFiles(r.s.home)).save(
          fx.entry(NOW, { id, token: fx.tokenFor(id, "B".repeat(43)) }),
        );
        return answer();
      },
    ],
  });
  try {
    openCloudFiles(r.s.home).write("settings.json", '{"offlineEdits":"on"}');
    await expect(
      r.select("issue.show", { id: "forge-1" }),
    ).rejects.toMatchObject({ error: { code: "AUTH_REQUIRED" } });
    expect(await storedRows(r.cache)).toEqual([]);
  } finally {
    r.close();
  }
});

test("a copy cleared while Home is being asked is not shown", async () => {
  const r = await rig({
    refresher: false,
    steps: [
      () => answer(),
      async () => {
        const refresher = await openReplyCache(r.s.home, KEY);
        refresher?.clear("revoked");
        refresher?.close();
        throw new Error("away");
      },
    ],
  });
  try {
    openCloudFiles(r.s.home).write("settings.json", '{"offlineEdits":"on"}');
    await r.select("issue.show", { id: "forge-1" });
    const reply = await r.select("issue.show", { id: "forge-1" });
    expect(JSON.stringify(reply)).toContain("no copy");
    expect(reply).not.toHaveProperty("result");
  } finally {
    r.close();
  }
}, 15000);

test("a refused read that is never cached clears the offline copies", async () => {
  const r = await rig({
    refresher: false,
    steps: [
      () => answer(),
      () => refusing("AUTH_FORBIDDEN", 403),
      () => {
        throw new Error("away");
      },
    ],
  });
  try {
    openCloudFiles(r.s.home).write("settings.json", '{"offlineEdits":"on"}');
    await r.select("issue.show", { id: "forge-1" });
    await expect(
      r.select("issue.list", { after: "1:abc" }),
    ).rejects.toMatchObject({ error: { code: "AUTH_FORBIDDEN" } });
    const reply = await r.select("issue.show", { id: "forge-1" });
    expect(JSON.stringify(reply)).toContain("no copy");
  } finally {
    r.close();
  }
}, 15000);

test("offline show keeps the latest read after clock rollback", async () => {
  const r = await rig({
    refresher: false,
    steps: [
      () => answer(),
      () => answer(UPDATED),
      () => {
        throw new Error("away");
      },
    ],
  });
  try {
    openCloudFiles(r.s.home).write("settings.json", '{"offlineEdits":"on"}');
    const show = () => r.select("issue.show", { id: "forge-1" });
    await show();
    r.time.advance(-3600000);
    await show();
    expect(JSON.stringify(await show())).toContain("Renamed");
  } finally {
    r.close();
  }
}, 15000);

test("offline read warns once when device access expires soon", async () => {
  const r = await rig({ creds: false, refresher: false });
  try {
    const files = openCloudFiles(r.s.home);
    files.write("settings.json", '{"offlineEdits":"on"}');
    await credentialStore(files).save(
      fx.entry(NOW, {
        expiresAt: new Date(NOW + 86400000).toISOString(),
        renewal: { since: NOW - 86400000 },
      }),
    );
    const reply = await r.select("issue.show", { id: "forge-1" });
    expect(
      JSON.stringify(reply).match(/Device access expires soon/g),
    ).toHaveLength(1);
  } finally {
    r.close();
  }
}, 15000);

for (const body of ["bad gateway", "{}"])
  test(
    "offline edits off preserves gateway failure for " + body,
    async () => {
      const r = await rig({
        refresher: false,
        steps: [() => new Response(body, { status: 502 })],
      });
      try {
        await expect(
          r.select("issue.show", { id: "forge-1" }),
        ).rejects.toMatchObject({
          error: { message: "The Forge cloud gave no usable answer." },
        });
      } finally {
        r.close();
      }
    },
    15000,
  );
