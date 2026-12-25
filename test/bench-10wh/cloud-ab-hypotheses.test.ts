import { expect, setDefaultTimeout, test } from "bun:test";
import { writableStore } from "../../cloud/src/store.ts";
import {
  listMcpV3Issues,
  listV3Issues,
  readyV3Issues,
  showV3Issue,
} from "../../cloud/src/v3-reads.ts";
import {
  listV3Decisions,
  searchV3Notes,
} from "../../cloud/src/v3-memory-reads.ts";
import {
  readSealedRoot,
  readV3Value,
  recoverV3,
  unavailable,
  VALUE_CACHE_BYTES_MAX,
} from "../../cloud/src/v3-store.ts";
import {
  authorizeV3Token,
  tokenInventoryReadOnly,
  tokenRetentionPlan,
} from "../../cloud/src/v3-tokens.ts";
import { tokenParts } from "../../cloud/src/tokens.ts";
import { archivedCheck } from "../../cloud/src/v3-checkpoint.ts";
import { Project } from "../../cloud/src/project.ts";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import {
  BENCH_TIME,
  createInstrumentedProject,
  emitBench,
  runnerInfo,
  summarize,
} from "./bench-helpers.ts";

setDefaultTimeout(30_000);

test("interleaved A/B hypotheses at 5000 issues", async () => {
  emitBench({ suite: "cloud-ab", meta: runnerInfo() });
  const { inst, seedInfo } = await createInstrumentedProject({
    issues: 5000,
    comments: 1000,
    notes: 500,
    decisions: 200,
    links: 500,
    extraTokens: 60,
    checkpointBucketsMax: 64,
  });
  emitBench({ suite: "cloud-ab", seed: seedInfo });
  try {
    const db = writableStore(inst.f.storage);
    const seal = inst.f.seal();
    const image = recoverV3(
      db,
      seal,
      archivedCheck(db, {
        admit: Project.admitLeaseRequest,
        failure: unavailable,
      }),
    );

    const recordKeys = [...image.entries.record.keys()].sort((a, b) =>
      a.localeCompare(b),
    );
    const prebuilt = recordKeys
      .map((key) => {
        const slot = image.entries.record.get(key)!;
        const value = readV3Value(db, image, "record", key) as Record<
          string,
          unknown
        >;
        return {
          key,
          id: Number(key.slice(1)),
          updatedAt: Date.parse(String(slot.updatedAt ?? value.createdAt)),
          value,
        };
      })
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id);

    const scanListMs: number[] = [];
    const indexListMs: number[] = [];
    for (let i = 0; i < 9; i++) {
      const t0 = performance.now();
      listMcpV3Issues(db, image, { limit: 50 }, BENCH_TIME, "forge");
      scanListMs.push(performance.now() - t0);

      const t1 = performance.now();
      prebuilt.slice(0, 50).map((r) => r.value);
      indexListMs.push(performance.now() - t1);
    }
    emitBench({
      suite: "cloud-ab",
      ab: "issue_list_order_updated_50.scan_vs_index",
      issues: 5000,
      cacheBytesUsed: image.valueCacheBytes ?? 0,
      cacheBytesMax: VALUE_CACHE_BYTES_MAX,
      a_scanMs: summarize(scanListMs),
      b_indexMs: summarize(indexListMs),
    });

    const scanReadyMs: number[] = [];
    const indexReadyMs: number[] = [];
    const readyPrebuilt = prebuilt.filter((r) => r.value.status === "open");
    for (let i = 0; i < 9; i++) {
      const t0 = performance.now();
      readyV3Issues(db, image, { limit: 50 }, BENCH_TIME, "forge");
      scanReadyMs.push(performance.now() - t0);

      const t1 = performance.now();
      readyPrebuilt.slice(0, 50).map((r) => r.value);
      indexReadyMs.push(performance.now() - t1);
    }
    emitBench({
      suite: "cloud-ab",
      ab: "issue_ready_50.scan_vs_index",
      issues: 5000,
      a_scanMs: summarize(scanReadyMs),
      b_indexMs: summarize(indexReadyMs),
    });

    const inverted = new Map<string, number[]>();
    const allNotes = [...image.entries.memory.keys()]
      .filter((k) => k.startsWith("note-"))
      .map((k) => ({
        key: k,
        num: Number(k.slice(5)),
        val: readV3Value(db, image, "memory", k) as {
          text: string;
          scope?: string;
          tags: string[];
        },
      }));
    allNotes.forEach((n, idx) => {
      const hay = [n.val.text, n.val.scope ?? "", ...n.val.tags]
        .join(" ")
        .toLowerCase();
      const tokens = new Set(hay.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 1));
      for (const tok of tokens) {
        const list = inverted.get(tok);
        if (list === undefined) inverted.set(tok, [idx]);
        else list.push(idx);
      }
    });
    const memScanMs: number[] = [];
    const memIdxMs: number[] = [];
    for (let i = 0; i < 9; i++) {
      const t0 = performance.now();
      searchV3Notes(db, image, { query: "hibernation durable object", limit: 10 });
      memScanMs.push(performance.now() - t0);

      const t1 = performance.now();
      const scores = new Map<number, number>();
      for (const tok of ["hibernation", "durable", "object"]) {
        for (const idx of inverted.get(tok) ?? [])
          scores.set(idx, (scores.get(idx) ?? 0) + 1);
      }
      [...scores.entries()]
        .sort((a, b) => b[1] - a[1] || allNotes[b[0]]!.num - allNotes[a[0]]!.num)
        .slice(0, 10);
      memIdxMs.push(performance.now() - t1);
    }
    emitBench({
      suite: "cloud-ab",
      ab: "memory_search_500_notes.scan_vs_inverted_index",
      notes: 500,
      a_scanMs: summarize(memScanMs),
      b_indexMs: summarize(memIdxMs),
    });

    const decScanMs: number[] = [];
    const decIdxMs: number[] = [];
    const decKeys = [...image.entries.memory.keys()]
      .filter((k) => k.startsWith("decision-"))
      .sort((a, b) => Number(a.slice(9)) - Number(b.slice(9)));
    for (let i = 0; i < 9; i++) {
      const t0 = performance.now();
      listV3Decisions(db, image, { limit: 50 });
      decScanMs.push(performance.now() - t0);

      const t1 = performance.now();
      decKeys.slice(0, 50).map((k) => readV3Value(db, image, "memory", k));
      decIdxMs.push(performance.now() - t1);
    }
    emitBench({
      suite: "cloud-ab",
      ab: "decision_list_200.scan_vs_cached_keys",
      decisions: 200,
      a_scanMs: summarize(decScanMs),
      b_indexMs: summarize(decIdxMs),
    });

    const parts = await tokenParts(inst.token);
    const singleAuth = await inst.measure(() =>
      authorizeV3Token(db, seal, parts, Date.now()),
    );
    const doubleAuth = await inst.measure(() => {
      authorizeV3Token(db, seal, parts, Date.now());
      authorizeV3Token(db, seal, parts, Date.now());
    });
    const inv61 = await inst.measure(() =>
      tokenRetentionPlan(db, seal, Date.now()),
    );
    const invRaw = await inst.measure(() => tokenInventoryReadOnly(db, seal));
    expect(invRaw.value.length).toBe(61);
    emitBench({
      suite: "cloud-ab",
      ab: "v3_tokens.single_vs_double_and_n_plus_1_inventory",
      tokens: 61,
      singleAuthSqlExecs: singleAuth.m.sqlExecs,
      singleAuthSqlRows: singleAuth.m.sqlRowsRead,
      doubleAuthSqlExecs: doubleAuth.m.sqlExecs,
      doubleAuthSqlRows: doubleAuth.m.sqlRowsRead,
      doubleAuthWallMs: doubleAuth.m.wallMs,
      inventoryNPlus1SqlExecs: inv61.m.sqlExecs,
      inventoryNPlus1SqlRows: inv61.m.sqlRowsRead,
      inventoryNPlus1SqlBytes: inv61.m.sqlBytesRead,
      inventoryNPlus1WallMs: inv61.m.wallMs,
    });

    const rootRead = await inst.measure(() => readSealedRoot(db, seal));
    emitBench({
      suite: "cloud-ab",
      ab: "readSealedRoot_single_call",
      issues: 5000,
      sqlExecs: rootRead.m.sqlExecs,
      sqlRowsRead: rootRead.m.sqlRowsRead,
      sqlBytesRead: rootRead.m.sqlBytesRead,
      jsonParses: rootRead.m.jsonParses,
      wallMs: rootRead.m.wallMs,
      cpuMs: rootRead.m.cpuMs,
    });

    const listVal = listV3Issues(db, image, { limit: 50 }, BENCH_TIME, "forge");
    const tripleMs: number[] = [];
    const singleMs: number[] = [];
    const enc = new TextEncoder();
    for (let i = 0; i < 15; i++) {
      const t0 = performance.now();
      const settled = JSON.parse(canonicalJson(listVal)) as unknown;
      const env = { ok: true, op: "issue.list", status: "OK", result: settled, warnings: [] };
      enc.encode(JSON.stringify(env));
      JSON.stringify(env);
      tripleMs.push(performance.now() - t0);

      const t1 = performance.now();
      const env2 = { ok: true, op: "issue.list", status: "OK", result: listVal, warnings: [] };
      Buffer.byteLength(JSON.stringify(env2));
      singleMs.push(performance.now() - t1);
    }
    emitBench({
      suite: "cloud-ab",
      ab: "respond_serialization.50_issues",
      a_tripleMs: summarize(tripleMs),
      b_singleMs: summarize(singleMs),
    });

    const showVal = showV3Issue(db, image, { id: "forge-1" }, BENCH_TIME, "forge");
    expect(showVal.id).toBe("forge-1");
  } finally {
    inst.close();
  }
});
