import { cpus, platform, arch } from "node:os";
import { Database } from "bun:sqlite";
import { Project } from "../../cloud/src/project.ts";
import { writableStore, type DurableState } from "../../cloud/src/store.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
} from "../../src/core/config/pointer.ts";
import {
  digestProjection,
  inventory,
  pack,
  roster,
} from "../../cloud/src/v3-checkpoint.ts";
import {
  commentEffect,
  linkEffect,
} from "../../cloud/src/v3-record-transitions.ts";
import { decisionEffect, noteEffect } from "../../cloud/src/v3-memory.ts";
import {
  archive,
  COMMIT_FORMAT,
  PAGE_BYTES,
  recoverPortableTranscript,
  transcriptDigestOf,
  TRANSCRIPT_PAGES,
} from "../../cloud/src/v3-store.ts";
import { signRoot, type Seal } from "../../cloud/src/v3-seal.ts";
import {
  fakeSyncSocket,
  fixture,
  probe,
  type FakeSyncSocket,
} from "../cloud/v3-project.fixture.ts";

export const BENCH_TIME = Date.parse("2026-12-20T12:00:00.000Z");
export const BENCH_TTL_MS = 3_600_000;
const ACTOR = { kind: "agent", id: "bench-seed" } as const;
const PREFIX = "forge";
const STORED_PREFIX = "work";
const PRINCIPAL = `sha256:${"0".repeat(64)}`;
const BATCH = 400;

export interface OpMetrics {
  sqlExecs: number;
  sqlRowsRead: number;
  sqlWrites: number;
  sqlChanges: number;
  sqlBytesRead: number;
  kvGets: number;
  kvPuts: number;
  kvDeletes: number;
  alarmGets: number;
  alarmSets: number;
  logLines: number;
  logBytes: number;
  responseBytes: number;
  wallMs: number;
  cpuMs: number;
  jsonParses: number;
  textEncodes: number;
  textDecodes: number;
  hmacCalls: number;
}

export interface RunnerInfo {
  platform: string;
  arch: string;
  cpuModel: string;
  cpuCount: number;
  bunVersion: string;
  nodeVersion: string;
}

export function runnerInfo(): RunnerInfo {
  const list = cpus();
  return {
    platform: platform(),
    arch: arch(),
    cpuModel: list[0]?.model ?? "unknown",
    cpuCount: list.length,
    bunVersion: typeof Bun === "undefined" ? "none" : Bun.version,
    nodeVersion: process.version,
  };
}

export function summarize(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (p: number) => {
    if (sorted.length === 0) return 0;
    const idx = Math.min(
      sorted.length - 1,
      Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
    );
    return Number(sorted[idx]!.toFixed(3));
  };
  return {
    min: pick(0),
    median: pick(50),
    p95: pick(95),
    samples: sorted.length,
  };
}

export function emitBench(payload: Record<string, unknown>): void {
  process.stdout.write(`BENCH ${JSON.stringify(payload)}\n`);
}

export function emptyMetrics(): OpMetrics {
  return {
    sqlExecs: 0,
    sqlRowsRead: 0,
    sqlWrites: 0,
    sqlChanges: 0,
    sqlBytesRead: 0,
    kvGets: 0,
    kvPuts: 0,
    kvDeletes: 0,
    alarmGets: 0,
    alarmSets: 0,
    logLines: 0,
    logBytes: 0,
    responseBytes: 0,
    wallMs: 0,
    cpuMs: 0,
    jsonParses: 0,
    textEncodes: 0,
    textDecodes: 0,
    hmacCalls: 0,
  };
}

const MUTATION_SQL = /^\s*(ALTER|CREATE|DELETE|DROP|INSERT|REPLACE|UPDATE)\b/i;

export interface InstrumentedFixture {
  readonly f: ReturnType<typeof fixture>;
  readonly token: string;
  readonly tokenId: string;
  readonly metrics: OpMetrics;
  readonly reset: () => void;
  readonly measure: <T>(fn: () => Promise<T> | T) => Promise<{ value: T; m: OpMetrics }>;
  readonly openSocket: () => FakeSyncSocket;
  readonly restart: () => void;
  readonly close: () => void;
}

export function wrapConsole(metrics: OpMetrics): () => void {
  const origLog = console.log;
  const origError = console.error;
  const origWarn = console.warn;
  const count = (args: unknown[]) => {
    const text = args
      .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
      .join(" ");
    metrics.logLines += 1;
    metrics.logBytes += Buffer.byteLength(text);
  };
  console.log = (...args: unknown[]) => {
    count(args);
  };
  console.error = (...args: unknown[]) => {
    count(args);
  };
  console.warn = (...args: unknown[]) => {
    count(args);
  };
  return () => {
    console.log = origLog;
    console.error = origError;
    console.warn = origWarn;
  };
}

function seedOutcome(
  seed: string,
  operation: string,
  input: unknown,
  result: unknown,
) {
  return {
    id: `c2:${digestValue(seed).slice(7)}`,
    fingerprint: canonicalJson({
      scope: { principal: PRINCIPAL, version: 2 },
      input: digestValue({
        op: operation,
        requestId: `bench-${seed}`,
        input,
        context: { actor: ACTOR },
        device: "bench-device",
      }),
    }),
    scope: { family: "command", principal: PRINCIPAL, version: 2 },
    status: "ok",
    result,
    retryUntil: BENCH_TIME + 3_600_000,
  };
}

function buildSeedFrames(
  issues: number,
  comments: number,
  notes: number,
  decisions: number,
  links: number,
): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = [];
  for (let start = 1; start <= issues; start += BATCH) {
    const end = Math.min(issues, start + BATCH - 1);
    const events = [];
    for (let n = start; n <= end; n++) {
      const dependsOn = n > 5 && n % 4 === 0 ? [`work-${n - 3}`] : [];
      const createdAt = new Date(BENCH_TIME + n * 1000).toISOString();
      const value = {
        id: `work-${n}`,
        prefix: STORED_PREFIX,
        title: `Bench issue ${n} cloud scaling measurement`,
        body: `Body text for issue ${n} covering durable object storage reads and latency.`,
        status: n % 3 === 0 ? "closed" : "open",
        labels: ["bench", n % 2 === 0 ? "p1" : "p2"],
        dependsOn,
        createdAt,
      };
      events.push({ key: `r${n}`, revision: 1, value });
    }
    frames.push({
      operation: "fixture.put",
      time: BENCH_TIME,
      events,
      changes: events.map(({ key, revision, value }) => ({
        key,
        value: { revision, value },
      })),
    });
  }
  const commentStep = comments > 0 ? Math.max(1, Math.floor(issues / comments)) : issues + 1;
  let emittedComments = 0;
  for (let n = 1; n <= issues && emittedComments < comments; n += commentStep) {
    emittedComments++;
    const id = `work-${n}`;
    const body = `Bench comment ${emittedComments} on ${id} discussing sql rows and cpu cost.`;
    const effect = commentEffect({
      id,
      body,
      actor: ACTOR,
      floor: 0,
      time: BENCH_TIME + n,
      prefix: STORED_PREFIX,
    });
    frames.push({
      operation: "issue.comment",
      time: BENCH_TIME + n,
      events: effect.events,
      outcome: seedOutcome(`c-${n}`, "issue.comment", { id, body }, effect.result),
    });
  }
  const linkStep = links > 0 ? Math.max(1, Math.floor(issues / links)) : issues + 1;
  let emittedLinks = 0;
  for (let n = 1; n <= issues && emittedLinks < links; n += linkStep) {
    emittedLinks++;
    const id = `work-${n}`;
    const url = `https://example.invalid/bench/${n}`;
    const effect = linkEffect({
      id,
      relation: "related",
      url,
      actor: ACTOR,
      floor: 0,
      time: BENCH_TIME + n + 1,
      prefix: STORED_PREFIX,
    });
    frames.push({
      operation: "issue.link",
      time: BENCH_TIME + n + 1,
      events: effect.events,
      outcome: seedOutcome(
        `l-${n}`,
        "issue.link",
        { id, relation: "related", url },
        effect.result,
      ),
    });
  }
  for (let i = 1; i <= notes; i++) {
    const text = `Memory note ${i} about ${i % 5 === 0 ? "hibernation" : "indexing"} and durable object cost in scope alpha-${i % 10}.`;
    const tags = ["bench", i % 2 === 0 ? "cloud" : "perf"];
    const scope = `project/alpha-${i % 10}`;
    const effect = noteEffect({
      kind: "note",
      text,
      scope,
      tags,
      links: [],
      number: i,
      time: BENCH_TIME + i,
    });
    frames.push({
      operation: "memory.add",
      time: BENCH_TIME + i,
      events: effect.events,
      outcome: seedOutcome(
        `n-${i}`,
        "memory.add",
        { kind: "note", text, scope, tags, links: [] },
        effect.result,
      ),
    });
  }
  for (let i = 1; i <= decisions; i++) {
    const title = `Decision ${i} on cloud v3 architecture`;
    const text = `We chose approach ${i % 4} to keep durable object reads bounded under load.`;
    const effect = decisionEffect({
      title,
      text,
      number: i,
      time: BENCH_TIME + i,
    });
    frames.push({
      operation: "decision.propose",
      time: BENCH_TIME + i,
      events: effect.events,
      outcome: seedOutcome(
        `d-${i}`,
        "decision.propose",
        { title, text },
        effect.result,
      ),
    });
  }
  return frames;
}

function packTranscript(frames: readonly Record<string, unknown>[]) {
  const archived = frames.map((frame, index) =>
    archive(
      canonicalJson({
        ...frame,
        format: COMMIT_FORMAT,
        sequence: index + 1,
      }),
    ),
  );
  const bodies: string[] = [];
  let current: unknown[] = [];
  const flush = () => {
    if (current.length === 0) return;
    bodies.push(canonicalJson(current));
    current = [];
  };
  for (const frame of archived) {
    const next = [...current, frame];
    if (
      current.length > 0 &&
      Buffer.byteLength(canonicalJson(next)) > PAGE_BYTES
    )
      flush();
    current.push(frame);
  }
  flush();
  return { bodies, count: archived.length };
}

export function writeSeededProject(
  db: Database,
  seal: Seal,
  counts: {
    issues: number;
    comments: number;
    notes: number;
    decisions: number;
    links: number;
  },
) {
  const sqlDb = writableStore({
    sql: {
      exec: (stmt: string, ...args: unknown[]) => ({
        toArray: () => db.query(stmt).all(...(args as never[])),
      }),
    },
    get: () => Promise.resolve(undefined),
    put: () => Promise.resolve(),
    delete: () => Promise.resolve(),
    transaction: <T>(fn: () => Promise<T>) => fn(),
    transactionSync: <T>(fn: () => T) => db.transaction(fn)(),
  } as unknown as DurableState["storage"]);
  const genesisRow = sqlDb.get("SELECT body FROM cloud_v3_root WHERE id=1") as {
    body: string;
  };
  const frames = buildSeedFrames(
    counts.issues,
    counts.comments,
    counts.notes,
    counts.decisions,
    counts.links,
  );
  const transcript = packTranscript(frames);
  const image = recoverPortableTranscript(sqlDb, transcript.bodies, () => {
    throw new Error("seed transcript must not contain lease frames");
  });
  const items = inventory(image, new Map());
  let buckets = 1;
  let projectionPages = pack(items, buckets);
  while (
    buckets < 64 &&
    [...projectionPages.values()].some(
      (body) => Buffer.byteLength(body) > PAGE_BYTES / 2,
    )
  ) {
    buckets *= 2;
    projectionPages = pack(items, buckets);
  }
  const pages = new Map(projectionPages);
  transcript.bodies.forEach((body, ordinal) =>
    pages.set(`transcript:${ordinal}`, body),
  );
  const projection = roster(
    pages,
    items,
    image.head,
    undefined,
    TRANSCRIPT_PAGES,
  );
  const genesis = JSON.parse(genesisRow.body) as Record<string, unknown>;
  const root = {
    ...genesis,
    ...projection,
    generation: 1,
    parentDigest: digestBytes(genesisRow.body),
    coveredHead: image.head,
    eventWatermark: image.eventWatermark,
    transcriptDigest: transcriptDigestOf(transcript.bodies),
    publicDigest: digestProjection(items),
    privateDigest: digestValue([]),
  };
  const body = canonicalJson(root);
  const sealedRoot = signRoot(seal, body);
  db.transaction(() => {
    db.run("DELETE FROM cloud_v3_commits");
    db.run("DELETE FROM cloud_v3_pages");
    for (const page of projection.pages)
      db.run("INSERT INTO cloud_v3_pages(id,body) VALUES (?,?)", [
        page.id,
        pages.get(page.id)!,
      ]);
    db.run("UPDATE cloud_v3_root SET body=?, seal=? WHERE id=1", [
      body,
      sealedRoot,
    ]);
  })();
  return {
    head: image.head,
    buckets,
    transcriptPages: transcript.bodies.length,
    totalPages: projection.pages.length,
    snapshotBytes: projection.bytes.snapshot ?? 0,
    directoryBytes: projection.bytes.directory ?? 0,
    transcriptBytes: projection.bytes.transcript ?? 0,
  };
}

export async function createInstrumentedProject(counts: {
  issues: number;
  comments: number;
  notes: number;
  decisions: number;
  links: number;
  extraTokens?: number;
  checkpointBucketsMax?: number;
}): Promise<{ inst: InstrumentedFixture; seedInfo: ReturnType<typeof writeSeededProject> }> {
  const env: Record<string, unknown> = {
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: PREFIX,
    FORGE_V3_PROJECTS: "a",
    ...(counts.checkpointBucketsMax === undefined
      ? {}
      : {
          FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX: String(
            counts.checkpointBucketsMax,
          ),
        }),
    DIRECTORY: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () =>
          Promise.resolve(Response.json({ ok: true, value: { active: true } })),
      }),
    },
  };
  const f = fixture(undefined, env);
  const provisioned = await f.send(probe, {});
  if (provisioned.status !== 200)
    throw new Error(`provision failed: ${JSON.stringify(provisioned)}`);
  const seedInfo = writeSeededProject(f.db, f.seal(), counts);
  f.restart(true);
  const issued = await f.send("devices", {
    device: "laptop",
    session: "bench",
    ttlMs: BENCH_TTL_MS * 24,
  });
  if (issued.status !== 200)
    throw new Error(`token issue failed: ${JSON.stringify(issued)}`);
  const { id: tokenId, token } = (
    issued.body as { value: { id: string; token: string } }
  ).value;
  for (let i = 0; i < (counts.extraTokens ?? 0); i++) {
    const extra = await f.send("devices", {
      device: `dev-${i}`,
      session: `s-${i}`,
      ttlMs: BENCH_TTL_MS,
    });
    if (extra.status !== 200)
      throw new Error(`extra token ${i} failed: ${JSON.stringify(extra)}`);
  }
  const metrics = emptyMetrics();
  const rawExec = f.storage.sql.exec.bind(f.storage.sql);
  f.storage.sql.exec = (statement: string, ...bindings: unknown[]) => {
    metrics.sqlExecs += 1;
    const isWrite = MUTATION_SQL.test(statement);
    if (isWrite) metrics.sqlWrites += 1;
    const cursor = rawExec(statement, ...bindings);
    const rows = cursor.toArray();
    if (isWrite) {
      const ch = f.db.query<{ c: number }, []>("SELECT changes() AS c").get();
      metrics.sqlChanges += ch?.c ?? 0;
    } else {
      metrics.sqlRowsRead += rows.length;
    }
    for (const row of rows) {
      for (const value of Object.values(row)) {
        metrics.sqlBytesRead +=
          typeof value === "string"
            ? Buffer.byteLength(value)
            : value instanceof Uint8Array
              ? value.byteLength
              : typeof value === "number"
                ? 8
                : 0;
      }
    }
    return { toArray: () => rows };
  };
  const rawGet = f.storage.get.bind(f.storage);
  const rawPut = f.storage.put.bind(f.storage);
  const rawDel = f.storage.delete.bind(f.storage);
  f.storage.get = async (key: string) => {
    metrics.kvGets += 1;
    return rawGet(key);
  };
  f.storage.put = async (key: string, value: unknown) => {
    metrics.kvPuts += 1;
    return rawPut(key, value);
  };
  f.storage.delete = async (key: string) => {
    metrics.kvDeletes += 1;
    return rawDel(key);
  };
  const rawGetAlarm = f.storage.getAlarm?.bind(f.storage);
  const rawSetAlarm = f.storage.setAlarm?.bind(f.storage);
  f.storage.getAlarm = async () => {
    metrics.alarmGets += 1;
    return rawGetAlarm ? rawGetAlarm() : null;
  };
  f.storage.setAlarm = async (time: number) => {
    metrics.alarmSets += 1;
    if (rawSetAlarm) await rawSetAlarm(time);
  };
  const reset = () => {
    Object.assign(metrics, emptyMetrics());
  };
  const measure = async <T>(fn: () => Promise<T> | T) => {
    reset();
    const restoreConsole = wrapConsole(metrics);
    const origParse = JSON.parse;
    const origEncode = TextEncoder.prototype.encode;
    const origDecode = TextDecoder.prototype.decode;
    JSON.parse = function (
      text: string,
      reviver?: (this: unknown, key: string, value: unknown) => unknown,
    ) {
      metrics.jsonParses += 1;
      return origParse.call(this, text, reviver);
    };
    TextEncoder.prototype.encode = function (input?: string) {
      metrics.textEncodes += 1;
      return origEncode.call(this, input);
    };
    TextDecoder.prototype.decode = function (
      input?: AllowSharedBufferSource,
      options?: TextDecodeOptions,
    ) {
      metrics.textDecodes += 1;
      return origDecode.call(this, input, options);
    };
    const cpuStart = process.cpuUsage();
    const t0 = performance.now();
    try {
      const value = await fn();
      metrics.wallMs = Number((performance.now() - t0).toFixed(3));
      const cpu = process.cpuUsage(cpuStart);
      metrics.cpuMs = Number(((cpu.user + cpu.system) / 1000).toFixed(3));
      return { value, m: { ...metrics } };
    } finally {
      JSON.parse = origParse;
      TextEncoder.prototype.encode = origEncode;
      TextDecoder.prototype.decode = origDecode;
      restoreConsole();
    }
  };
  const openSocket = () => fakeSyncSocket();
  const inst: InstrumentedFixture = {
    f,
    token,
    tokenId,
    metrics,
    reset,
    measure,
    openSocket,
    restart: () => f.restart(true),
    close: () => f.db.close(),
  };
  return { inst, seedInfo };
}

export async function sendCommand(
  inst: InstrumentedFixture,
  op: string,
  input: Record<string, unknown>,
  requestId: string,
  extraContext: Record<string, unknown> = {},
) {
  const req = new Request("https://fixture.example/p/a/command", {
    method: "POST",
    headers: {
      authorization: `Bearer ${inst.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      op,
      requestId,
      input,
      context: {
        actor: { kind: "agent", id: "bench" },
        session: { id: "bench" },
        ...extraContext,
      },
    }),
  });
  const res = await inst.f.fetch(req);
  const text = await res.text();
  return { status: res.status, text, bytes: Buffer.byteLength(text) };
}

export function newProjectInstance(inst: InstrumentedFixture): Project {
  return new Project(inst.f.context, inst.f.env);
}

export function aggregateMetrics(samples: readonly OpMetrics[]) {
  const keys: (keyof OpMetrics)[] = [
    "sqlExecs",
    "sqlRowsRead",
    "sqlWrites",
    "sqlChanges",
    "sqlBytesRead",
    "kvGets",
    "kvPuts",
    "kvDeletes",
    "alarmGets",
    "alarmSets",
    "logLines",
    "logBytes",
    "responseBytes",
    "wallMs",
    "cpuMs",
    "jsonParses",
    "textEncodes",
    "textDecodes",
  ];
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    out[key] = summarize(samples.map((s) => s[key]));
  }
  return out;
}
