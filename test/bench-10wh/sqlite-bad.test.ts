import { setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { StateOwner, verifyEventDerivedState } from "../../src/core/state/index.ts";
import { classify } from "../../src/core/classify/classify.ts";
import { createStateClient } from "../../src/assembly/state-client.ts";
import { listChannels } from "../../src/assembly/board/store.ts";
import { threadRoutes } from "../../src/assembly/board/threads.ts";
import {
  createCounter,
  emitBench,
  measureAsync,
  measureSync,
  seedRecord,
  wrapCountedDb,
} from "./helper.ts";

setDefaultTimeout(30_000);

const actor = { kind: "agent" as const, id: "bench" };
const at = "2026-12-01T00:00:00.000Z";

for (const count of [500, 5000]) {
  test(`checkpoint replay and initialize ${count}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-bench-ckpt-"));
    const dbPath = join(dir, "state.sqlite");
    const counter = createCounter();
    const opened = await createSqliteStore(dir).open({
      path: dbPath,
      readOnly: false,
    });
    if (!opened.ok) throw new Error(opened.unavailable.reason);
    const clock = { now: () => Date.parse(at) };
    const init = new StateOwner(opened.handle.value, clock);
    init.initialize();
    let seq = 1;
    opened.handle.value.transaction(() => {
      for (let i = 1; i <= count; i++) {
        seq = seedRecord(
          opened.handle.value,
          "forge/work",
          `issue:work-${i}`,
          {
            id: `work-${i}`,
            prefix: "work",
            title: `Issue ${i}`,
            status: "open",
            labels: ["perf"],
            dependsOn: [],
            createdAt: at,
          },
          actor,
          at,
          seq,
        );
      }
    });
    const high = count;
    const tWrite0 = performance.now();
    const cpCounter = createCounter();
    const cpDb = wrapCountedDb(opened.handle.value, cpCounter);
    const cpOwner = new StateOwner(cpDb, clock);
    cpOwner.initialize();
    const wrote = cpOwner.checkpoint(256, high);
    const tWrite = performance.now() - tWrite0;
    emitBench({
      name: "state.checkpoint.write",
      count,
      wrote,
      elapsedMs: Number(tWrite.toFixed(3)),
      sqlStmts: cpCounter.sqlStmts,
      rowsReturned: cpCounter.rowsReturned,
      rowBodyBytes: cpCounter.rowBodyBytes,
      rssBytes: process.memoryUsage().rss,
    });
    await opened.handle.close();

    const reopen = await createSqliteStore(dir).open({
      path: dbPath,
      readOnly: false,
    });
    if (!reopen.ok) throw new Error(reopen.unavailable.reason);
    const db = wrapCountedDb(reopen.handle.value, counter);
    const owner = new StateOwner(db, clock);
    try {
      measureSync(
        "state.initialize.with-checkpoint",
        { area: "state", count },
        counter,
        () => owner.initialize([], false, true),
        { warmup: 0, samples: 3 },
      );
      measureSync(
        "state.verifyEventDerivedState.with-checkpoint",
        { area: "state", count },
        counter,
        () => verifyEventDerivedState(db, high, 16, undefined, true),
        { warmup: 0, samples: 3 },
      );
    } finally {
      await reopen.handle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("state.initialize without checkpoint at 20, 500, 5000", async () => {
  for (const count of [20, 500, 5000]) {
    const dir = mkdtempSync(join(tmpdir(), "forge-bench-init-"));
    const dbPath = join(dir, "state.sqlite");
    const counter = createCounter();
    const opened = await createSqliteStore(dir).open({
      path: dbPath,
      readOnly: false,
    });
    if (!opened.ok) throw new Error(opened.unavailable.reason);
    const clock = { now: () => Date.parse(at) };
    new StateOwner(opened.handle.value, clock).initialize();
    let seq = 1;
    opened.handle.value.transaction(() => {
      for (let i = 1; i <= count; i++) {
        seq = seedRecord(
          opened.handle.value,
          "forge/work",
          `issue:work-${i}`,
          {
            id: `work-${i}`,
            prefix: "work",
            title: `Issue ${i} payload padding for realistic row size`,
            status: "open",
            labels: ["perf"],
            dependsOn: [],
            createdAt: at,
          },
          actor,
          at,
          seq,
        );
      }
    });
    await opened.handle.close();

    const reopen = await createSqliteStore(dir).open({
      path: dbPath,
      readOnly: false,
    });
    if (!reopen.ok) throw new Error(reopen.unavailable.reason);
    const db = wrapCountedDb(reopen.handle.value, counter);
    const owner = new StateOwner(db, clock);
    try {
      measureSync(
        "state.initialize.no-checkpoint",
        { area: "state", count },
        counter,
        () => owner.initialize([], false, true),
        { warmup: 1, samples: 5 },
      );
    } finally {
      await reopen.handle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("bad: large WAL open and inspectExisting", async () => {
  for (const count of [500, 5000]) {
    const dir = mkdtempSync(join(tmpdir(), "forge-bench-wal-"));
    const dbPath = join(dir, "state.sqlite");
    const counter = createCounter();
    const opened = await createSqliteStore(dir).open({
      path: dbPath,
      readOnly: false,
    });
    if (!opened.ok) throw new Error(opened.unavailable.reason);
    const clock = { now: () => Date.parse(at) };
    new StateOwner(opened.handle.value, clock).initialize();
    let seq = 1;
    opened.handle.value.transaction(() => {
      for (let i = 1; i <= count; i++) {
        seq = seedRecord(
          opened.handle.value,
          "forge/work",
          `issue:work-${i}`,
          { id: `work-${i}`, body: "x".repeat(400), status: "open", dependsOn: [], labels: [], createdAt: at },
          actor,
          at,
          seq,
        );
      }
    });
    await opened.handle.close();

    const raw = new Database(dbPath);
    raw.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
    raw.exec("BEGIN;");
    const stmt = raw.prepare(
      "UPDATE state_records SET body = body WHERE namespace='forge/work'",
    );
    stmt.run();
    raw.exec("COMMIT;");
    const walPath = `${dbPath}-wal`;
    const dbBytes = statSync(dbPath).size;
    let walBytes = 0;
    try {
      walBytes = statSync(walPath).size;
    } catch {
      walBytes = 0;
    }
    raw.close();

    const { copyFileSync } = await import("node:fs");
    const times: number[] = [];
    let lastErr: string | undefined;
    let measuredWalBytes = 0;
    for (let i = 0; i < 3; i++) {
      const snapDir = mkdtempSync(join(tmpdir(), "forge-bench-walsnap-"));
      const snapDb = join(snapDir, "state.sqlite");
      const r2 = new Database(dbPath);
      r2.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
      r2.exec(
        "UPDATE state_records SET body = body || ' ' WHERE namespace='forge/work'",
      );
      let wb = 0;
      try {
        wb = statSync(walPath).size;
      } catch {
        wb = 0;
      }
      copyFileSync(dbPath, snapDb);
      if (wb > 0) copyFileSync(walPath, `${snapDb}-wal`);
      r2.close();
      const t0 = performance.now();
      const res = await createSqliteStore(snapDir).open({
        path: snapDb,
        readOnly: false,
        busyTimeoutMs: 500,
        verifyExisting: (db) => {
          db.get("SELECT COUNT(*) AS n FROM state_records");
        },
      });
      const dt = performance.now() - t0;
      if (!res.ok) {
        lastErr = res.unavailable.reason;
      } else {
        await res.handle.close();
      }
      times.push(dt);
      measuredWalBytes = wb;
      rmSync(snapDir, { recursive: true, force: true });
    }
    const sorted = [...times].sort((a, b) => a - b);
    emitBench({
      name: "sqlite.open.large-wal",
      area: "sqlite",
      count,
      dbBytes,
      walBytes: measuredWalBytes,
      lastErr,
      samples: sorted.length,
      minMs: Number(sorted[0]!.toFixed(3)),
      medianMs: Number(sorted[Math.floor(sorted.length / 2)]!.toFixed(3)),
      p95Ms: Number(sorted.at(-1)!.toFixed(3)),
      rssBytes: process.memoryUsage().rss,
    });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bad: 8 concurrent writers contention", async () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-bench-conc-"));
  const dbPath = join(dir, "state.sqlite");
  const init = await createSqliteStore(dir).open({
    path: dbPath,
    readOnly: false,
  });
  if (!init.ok) throw new Error(init.unavailable.reason);
  const clock = { now: () => Date.parse(at) };
  new StateOwner(init.handle.value, clock).initialize();
  await init.handle.close();

  const writers = 8;
  const writesPerWriter = 10;
  const script = `
    import { createSqliteStore } from ${JSON.stringify(join(process.cwd(), "src/adapters/store-sqlite/index.ts"))};
    import { StateOwner } from ${JSON.stringify(join(process.cwd(), "src/core/state/index.ts"))};
    const [dbPath, wid, nStr] = process.argv.slice(-3);
    const n = Number(nStr);
    const opened = await createSqliteStore(${JSON.stringify(dir)}).open({ path: dbPath, readOnly: false, busyTimeoutMs: 5000 });
    if (!opened.ok) { console.log(JSON.stringify({ wid, ok: false, err: opened.unavailable.reason })); process.exit(0); }
    const owner = new StateOwner(opened.handle.value, { now: () => Date.now() });
    const lats = [];
    let errs = 0;
    let firstErr = "";
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      try {
        owner.put("forge/work", "c:" + wid + ":" + i, { wid, i }, { kind: "agent", id: "w" + wid }, { expectRevision: 0 });
        lats.push(performance.now() - t0);
      } catch (e) {
        errs++;
        if (!firstErr) firstErr = String(e);
      }
    }
    await opened.handle.close();
    console.log(JSON.stringify({ wid, ok: true, lats, errs, err: firstErr || undefined }));
  `;
  const tStart = performance.now();
  const procs = Array.from({ length: writers }, (_, idx) =>
    Bun.spawn(["bun", "-e", script, dbPath, String(idx), String(writesPerWriter)], {
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  const outputs = await Promise.all(
    procs.map(async (p) => {
      const [out, err, code] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ]);
      return { out: out.trim(), err: err.trim(), code };
    }),
  );
  const totalMs = performance.now() - tStart;
  const allLats: number[] = [];
  let errs = 0;
  let failedProcs = 0;
  let sampleErr = "";
  for (const { out, err, code } of outputs) {
    try {
      const parsed = JSON.parse(out) as { ok: boolean; lats?: number[]; errs?: number; err?: string };
      if (!parsed.ok) {
        failedProcs += 1;
        if (!sampleErr) sampleErr = parsed.err ?? err.slice(0, 200);
        continue;
      }
      if (parsed.lats) allLats.push(...parsed.lats);
      errs += parsed.errs ?? 0;
    } catch {
      failedProcs += 1;
      if (!sampleErr) sampleErr = `exit=${code} ${err.slice(0, 200)} ${out.slice(0, 100)}`;
    }
  }
  allLats.sort((a, b) => a - b);
  const p50 = allLats[Math.floor(allLats.length * 0.5)] ?? 0;
  const p95 = allLats[Math.floor(allLats.length * 0.95)] ?? 0;
  const max = allLats.at(-1) ?? 0;
  emitBench({
    name: "sqlite.concurrent-8-writers",
    area: "sqlite",
    writers,
    writesPerWriter,
    completedWrites: allLats.length,
    errors: errs,
    failedProcs,
    sampleErr: sampleErr || undefined,
    totalMs: Number(totalMs.toFixed(3)),
    medianWriteMs: Number(p50.toFixed(3)),
    p95WriteMs: Number(p95.toFixed(3)),
    maxWriteMs: Number(max.toFixed(3)),
    rssBytes: process.memoryUsage().rss,
  });
  rmSync(dir, { recursive: true, force: true });
});

test("board threads and channels scaling", async () => {
  for (const threads of [20, 500, 2000]) {
    const dir = mkdtempSync(join(tmpdir(), "forge-bench-board-"));
    const dbPath = join(dir, "state.sqlite");
    const counter = createCounter();
    const opened = await createSqliteStore(dir).open({
      path: dbPath,
      readOnly: false,
    });
    if (!opened.ok) throw new Error(opened.unavailable.reason);
    const clock = { now: () => Date.parse(at) };
    new StateOwner(opened.handle.value, clock).initialize();
    const chan = "eng";
    const { createHash } = await import("node:crypto");
    const cKey = `chan:${createHash("sha256").update(chan).digest("hex")}`;
    let seq = 1;
    opened.handle.value.transaction(() => {
      seq = seedRecord(opened.handle.value, "~builtin/board", cKey, { path: chan }, actor, at, seq);
      seq = seedRecord(opened.handle.value, "~builtin/board", "sequence", String(threads), actor, at, seq);
      for (let i = 1; i <= threads; i++) {
        const id = String(i);
        const pad = id.padStart(128, "0");
        const msg = {
          id,
          channel: chan,
          re: null,
          replyTo: null,
          thread: id,
          text: `Thread ${i}`,
          labels: { status: "open" },
          noSync: false,
          by: { actor, principal: "p1", profile: "default" },
          author: { kind: "agent", handle: "bench", name: "Bench", avatar: null },
          createdAt: at,
          editedAt: null,
          deleted: false,
          version: 1,
          revision: 1,
          reactions: {},
          undelivered: {},
          from: null,
          origin: null,
          blocks: [],
          attachments: [],
          links: [],
        };
        seq = seedRecord(opened.handle.value, "~builtin/board", `msg:${pad}`, msg, actor, at, seq);
        seq = seedRecord(opened.handle.value, "~builtin/board", `head:${id}`, id, actor, at, seq);
        seq = seedRecord(opened.handle.value, "~builtin/board", `thread-activity:${cKey}:${pad}`, id, actor, at, seq);
        seq = seedRecord(opened.handle.value, "~builtin/board", `reply:${id}:${pad}`, id, actor, at, seq);
      }
    });
    await opened.handle.close();

    const reopen = await createSqliteStore(dir).open({
      path: dbPath,
      readOnly: true,
    });
    if (!reopen.ok) throw new Error(reopen.unavailable.reason);
    const db = wrapCountedDb(reopen.handle.value, counter);
    const owner = new StateOwner(db, clock);
    const state = createStateClient({
      owner,
      namespace: "~builtin/board",
      context: { variant: "project", actor, project: { id: "bench" } },
      write: false,
      requestId: "bench-board",
    });
    const routes = threadRoutes(async (_w, _a, _s, run) => run(state));
    const threadsRoute = routes[0]!;
    const caller = {
      actor,
      me: {
        actor,
        principal: "p1",
        profile: "default",
        kind: "agent" as const,
        handle: "bench",
        name: "Bench",
        avatar: null,
      },
      allows: () => true,
    };
    try {
      await measureAsync(
        "board.threads.list50",
        { area: "board", threads, mode: "ro" },
        counter,
        () =>
          Promise.resolve(
            threadsRoute.handle(
              {
                query: new URLSearchParams({ channel: chan, limit: "50" }),
                signal: new AbortController().signal,
                headers: new Headers(),
                body: new Uint8Array(),
                params: [],
              } as never,
              caller as never,
            ),
          ),
        { warmup: 1, samples: 5 },
      );
      measureSync(
        "board.channels.list",
        { area: "board", threads, mode: "ro" },
        counter,
        () => listChannels(state, { prefix: "", after: "", limit: 50 }, () => true),
        { warmup: 1, samples: 5 },
      );
    } finally {
      await reopen.handle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("classify secret scanning interleaved A/B", () => {
  const counter = createCounter();
  const prose10k = "The local state engine keeps durable records and verifies every revision cleanly. ".repeat(125);
  const prose50k = prose10k.repeat(5);
  const hex50k = ("commit a1b2c3d4e5f60718293a4b5c6d7e8f9012345678 sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef ").repeat(380);
  const b64Frag50k = ("abcdefghij klmnopqrst uvwxyz0123 456789ABCD EFGHIJKLMN\n").repeat(850);
  const b64Blob50k = ("ZXhhbXBsZS1ub24tc2VjcmV0LXBheWxvYWQtMTIzNDU2Nzg5MA== ").repeat(900);

  const cases: { label: string; text: string }[] = [
    { label: "prose-10k", text: prose10k.slice(0, 10_000) },
    { label: "prose-50k", text: prose50k.slice(0, 50_000) },
    { label: "hex-digests-50k", text: hex50k.slice(0, 50_000) },
    { label: "b64-fragmented-50k", text: b64Frag50k.slice(0, 50_000) },
    { label: "b64-blobs-50k", text: b64Blob50k.slice(0, 50_000) },
  ];
  for (const c of cases) classify(c.text);
  const samples = 7;
  const times = new Map<string, number[]>();
  for (const c of cases) times.set(c.label, []);
  for (let i = 0; i < samples; i++) {
    for (const c of cases) {
      const t0 = performance.now();
      const res = classify(c.text);
      const dt = performance.now() - t0;
      times.get(c.label)!.push(dt);
      if (i === 0) {
        emitBench({
          name: "classify.findings",
          label: c.label,
          inputBytes: c.text.length,
          findings: res.findings.length,
        });
      }
    }
  }
  for (const c of cases) {
    const sorted = times.get(c.label)!.sort((a, b) => a - b);
    emitBench({
      name: "classify.scan",
      area: "classify",
      label: c.label,
      inputBytes: c.text.length,
      samples,
      minMs: Number(sorted[0]!.toFixed(3)),
      medianMs: Number(sorted[Math.floor(sorted.length / 2)]!.toFixed(3)),
      p95Ms: Number(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!.toFixed(3)),
    });
  }
  counter.reset();
});
