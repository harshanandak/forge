import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { selectCloud } from "../../src/assembly/cloud-authority.ts";
import {
  credentialStore,
  openCloudFiles,
} from "../../src/assembly/cloud-profile.ts";
import {
  openReplyCache,
  replyCachePath,
} from "../../src/adapters/store-sqlite/reply-cache.ts";
import { loadBinding } from "../../src/adapters/store-sqlite/index.ts";
import {
  isInternalRead,
  markInternalRead,
} from "../../src/contract/internal-read.ts";
import type { InvocationRequest } from "../../src/generated/types.ts";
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
    declaration: { output: "schemas/TrackerItem.json" },
  },
});
const runtime = {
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
    steps?: fx.Step[];
    bind?: boolean;
    creds?: boolean;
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
      return selectCloud(deps, runtime as never, request);
    },
    close: () => s.close(),
  };
}

const opsOf = (net: ReturnType<typeof fx.network>) =>
  net.calls.map((call) => (call.body as { op: string }).op);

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

test("a successful write drops the list entries and the touched show entry but keeps another show entry", async () => {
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
    expect(opsOf(r.net)).toEqual([
      "issue.list",
      "issue.show",
      "issue.show",
      "issue.update",
      "issue.list",
      "issue.show",
    ]);
    const before = r.net.calls.length;
    await r.select("issue.show", { id: "forge-2" });
    expect(r.net.calls).toHaveLength(before);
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

test("a cache file with group-readable mode is rebuilt privately and the read falls back to the cloud once", async () => {
  const r = await rig();
  try {
    await r.select("issue.show", { id: "forge-1" });
    chmodSync(r.cache, 0o644);
    const read = (await r.select("issue.show", { id: "forge-1" })) as {
      ok: boolean;
    };
    expect(read.ok).toBe(true);
    expect(r.net.calls).toHaveLength(2);
    if (process.platform !== "win32")
      expect(lstatSync(r.cache).mode & 0o777).toBe(0o600);
    await r.select("issue.show", { id: "forge-1" });
    expect(r.net.calls).toHaveLength(2);
  } finally {
    r.close();
  }
});

test.skipIf(process.platform === "win32")(
  "a symlinked cache file is replaced by a real file and the read falls back to the cloud once",
  async () => {
    const r = await rig();
    try {
      await r.select("issue.show", { id: "forge-1" });
      const target = join(r.s.dir, "target");
      writeFileSync(target, "sentinel");
      rmSync(r.cache);
      symlinkSync(target, r.cache);
      const read = (await r.select("issue.show", { id: "forge-1" })) as {
        ok: boolean;
      };
      expect(read.ok).toBe(true);
      expect(r.net.calls).toHaveLength(2);
      expect(lstatSync(r.cache).isSymbolicLink()).toBe(false);
      expect(readFileSync(target, "utf8")).toBe("sentinel");
      await r.select("issue.show", { id: "forge-1" });
      expect(r.net.calls).toHaveLength(2);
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
    expect(existsSync(join(r.s.home, ".forge", "cloud", "replica"))).toBe(
      false,
    );
  } finally {
    r.close();
  }
});

test("an internal read goes to the cloud even when the cache holds a warm entry", async () => {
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
    expect(isInternalRead(request)).toBe(false);
    markInternalRead(request);
    expect(isInternalRead(request)).toBe(true);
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

test("the cache path is the first 32 hex of sha256 over origin, identity and project inside the private replica folder", () => {
  const digest = createHash("sha256")
    .update(`${fx.ORIGIN}|${fx.PROJECT_ID}|${fx.PROJECT}`)
    .digest("hex")
    .slice(0, 32);
  expect(replyCachePath("/home/x", KEY)).toBe(
    join("/home/x", ".forge", "cloud", "replica", `${digest}.sqlite`),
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
  try {
    const path = replyCachePath(s.home, KEY);
    const writer = await openReplyCache(s.home, KEY);
    if (writer === undefined) throw new Error("writer cache did not open");
    writer.write("issue.show", '{"id":"x"}', "{}", 1);
    const connect = await loadBinding();
    const first = connect(path, false);
    const second = connect(path, false);
    try {
      for (const db of [first, second]) db.exec("PRAGMA busy_timeout=5000");
      const mode = first.prepare("PRAGMA journal_mode").get() as {
        journal_mode?: string;
      };
      expect(String(mode.journal_mode).toLowerCase()).toBe("wal");
      first.exec("BEGIN");
      second.exec("BEGIN");
      try {
        for (let n = 0; n < 100; n++)
          writer.write("issue.show", `{"id":"x${n}"}`, "{}", n);
        const inFirst = first
          .prepare("SELECT count(*) AS n FROM replies")
          .get() as { n?: number | bigint };
        const inSecond = second
          .prepare("SELECT count(*) AS n FROM replies")
          .get() as { n?: number | bigint };
        expect(Number(inFirst.n)).toBeGreaterThanOrEqual(0);
        expect(Number(inSecond.n)).toBeGreaterThanOrEqual(0);
      } finally {
        first.exec("COMMIT");
        second.exec("COMMIT");
      }
    } finally {
      first.close();
      second.close();
      writer.close();
    }
  } finally {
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
