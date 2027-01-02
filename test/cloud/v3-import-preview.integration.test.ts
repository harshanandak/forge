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
import { fileURLToPath } from "node:url";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import { sourceManifest } from "../../tools/import-source.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { StateOwner } from "../../src/core/state/index.ts";
import { limitsFrom } from "../../cloud/src/dump.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { importV3 } from "../../cloud/src/v3-import.ts";
import {
  PAGE_BYTES,
  bucketAdmissionBytes,
  transcriptAdmissionBytes,
} from "../../cloud/src/v3-store.ts";
import {
  convertV3,
  type V3LocalOptions,
  type V3LocalProjection,
} from "../../tools/import-v3.ts";
import * as f from "./local-import.fixture.ts";
import { guardFixture, newKey } from "./v3-project.fixture.ts";

setDefaultTimeout(120_000);

interface Limit {
  name: string;
  limit: number;
  measured: number | "unknown";
  fits: boolean | "unknown";
}
interface Report {
  wouldBeRefused: boolean;
  blockers: { name: string; reason: string }[];
  limits: Limit[];
  laterUse: Limit[];
  warnings: string[];
}
interface Preview extends Report {
  carried: Record<string, number>;
  leftBehind: {
    namespace: string;
    shape: string;
    count: number;
    reason: string;
  }[];
  liveLeases: number;
  acknowledgementNeeded: boolean;
}

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
});
const folder = () => {
  const directory = mkdtempSync(join(tmpdir(), "forge-import-preview-"));
  directories.push(directory);
  return directory;
};
const sha256 = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");
const iso = (n: number) => new Date(f.at + n * 1000).toISOString();
const SECRET_BODY = "placeholder-record-content";

interface Seed {
  linked?: boolean;
  issues: number;
  comments?: number;
  closed?: number;
  body?: (record: number) => string;
  edit?: (state: StateOwner) => void;
}

function seed({ linked, issues, comments = 0, closed = 0, body, edit }: Seed) {
  const directory = folder();
  const backup = join(directory, "backup.sqlite");
  const db = f.database(backup);
  const state = f.owner(db);
  state.initialize();
  const text = body ?? (() => SECRET_BODY);
  const put = (key: string, value: unknown, namespace = f.ns) =>
    state.put(namespace, key, value, f.actor, { expectRevision: 0 });
  db.transaction(() => {
    for (let n = 1; n <= issues; n++)
      put(`issue:work-${n}`, {
        ...f.issueValue(`work-${n}`, `Synthetic ${n}`),
        prefix: "forge",
        body: text(n),
        ...(linked && n % 2 === 0 ? { parent: "work-1" } : {}),
        ...(linked && n % 4 >= 2 ? { dependsOn: ["work-1"] } : {}),
        createdAt: iso(n),
        ...(n <= closed ? { status: "closed", receipt: `receipt-${n}` } : {}),
      });
    for (let n = 0; n < comments; n++) {
      const id = `work-${(n % issues) + 1}`;
      put(`comment:${id}:${Math.floor(n / issues) + 1}`, {
        id,
        body: text(issues + n + 1),
      });
    }
    edit?.(state);
  });
  db.exec("PRAGMA journal_mode=DELETE");
  const count = (sql: string) => Number(db.get(sql)!.n);
  const pinned = {
    eventHighWaterMark: count(
      "SELECT COALESCE(MAX(sequence),0) AS n FROM state_events",
    ),
    records: count("SELECT COUNT(*) AS n FROM state_records"),
    at: new Date(f.at).toISOString(),
  };
  f.cleanup();
  const manifest = join(directory, "source.json");
  writeFileSync(
    manifest,
    JSON.stringify({ sha256: sha256(backup), ...pinned }),
  );
  return { directory, backup, manifest };
}

const mixed = (state: StateOwner) => {
  const put = (namespace: string, key: string, value: unknown) =>
    state.put(namespace, key, value, f.actor, { expectRevision: 0 });
  for (const n of [1, 2])
    put(f.ns, `landing:work-1:${n}`, {
      id: "work-1",
      pr: n,
      receipt: "landing-receipt",
      branch: "feature-x",
      worktree: "wt-x",
      generation: 1,
      head: "a".repeat(40),
      mergeCommit: "b".repeat(40),
      note: "landed",
    });
  for (const n of [1, 2, 3]) put("forge/memory", `note/${n}`, { text: "kept" });
  put("forge/check", "runs/one", { status: "PASS" });
};

const tool = fileURLToPath(
  new URL("../../tools/import-v3.ts", import.meta.url),
);

async function cli(
  source: { backup: string; manifest: string },
  ...extra: string[]
) {
  const root = folder();
  const temp = join(root, "temp");
  const cwd = join(root, "cwd");
  mkdirSync(temp);
  mkdirSync(cwd);
  const child = Bun.spawn(
    [
      process.execPath,
      tool,
      "--backup",
      source.backup,
      "--manifest",
      source.manifest,
      ...extra,
    ],
    {
      cwd,
      env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    },
  );
  const [text, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const reply = JSON.parse(text) as {
    ok: boolean;
    result: Preview;
    error?: { code: string; message: string; observed?: { reason?: string } };
  };
  return { text: text + errors, code, reply, temp, cwd };
}

async function preview(source: { backup: string; manifest: string }) {
  const run = await cli(source, "--preview");
  expect(run.reply.error).toBeUndefined();
  expect(run.code).toBe(0);
  return { ...run, report: run.reply.result };
}

async function converted(source: { backup: string; manifest: string }) {
  let acknowledgeLeftBehind: string | undefined;
  try {
    await convertV3(source);
  } catch (error) {
    if (!(error instanceof ForgeFailure)) throw error;
    acknowledgeLeftBehind = (error.error.observed as { reason: string }).reason;
  }
  return convertV3({ ...source, acknowledgeLeftBehind });
}

async function imported(
  source: { backup: string; manifest: string },
  acknowledgment?: string,
) {
  const { bundle } =
    acknowledgment === undefined
      ? await converted(source)
      : await convertV3({ ...source, acknowledgeLeftBehind: acknowledgment });
  const host = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key: newKey() },
  );
  using _db = host.db;
  const result = importV3(
    writableStore(host.storage),
    host.seal(),
    bundle,
    bundle.leftBehind.sha256,
  );
  return { bundle, result };
}

const limitOf = (limits: readonly Limit[], name: string) => {
  const found = limits.find((limit) => limit.name === name);
  if (found === undefined) throw new Error(`no limit named ${name}`);
  return found;
};

function projection(count: number, body: string): V3LocalProjection {
  const at = iso(0);
  const source = {
    sha256: "1".repeat(64),
    eventHighWaterMark: 0,
    records: count,
    at,
  };
  return {
    manifest: source,
    prefix: "forge",
    repaired: { records: 0, historicalUpdates: 0 },
    issues: Array.from({ length: count }, (_value, index) => ({
      number: index + 1,
      value: {
        ...f.issueValue(`work-${index + 1}`),
        prefix: "forge",
        body,
      },
      updatedAt: at,
      updatedBy: f.actor,
    })),
    comments: [],
    links: [],
    issueFloor: count,
    commentFloors: new Map(),
    linkFloors: new Map(),
    leftBehind: {
      report: {
        format: "forge-current-left-behind/1",
        source,
        records: [],
        liveLeases: 0,
      },
      bytes: "{}",
      sha256: "0".repeat(64),
    },
  };
}

async function measured(source: V3LocalProjection): Promise<Report> {
  const helper = new URL("../../tools/import-v3-preview.ts", import.meta.url);
  const { measureImport } = (await import(helper.href)) as {
    measureImport: (projection: V3LocalProjection) => Promise<Report>;
  };
  return measureImport(source);
}

async function previewImport(options: V3LocalOptions): Promise<Preview> {
  const helper = new URL("../../tools/import-v3-preview.ts", import.meta.url);
  const tool = (await import(helper.href)) as {
    previewImport: typeof previewImport;
  };
  return tool.previewImport(options);
}

test("a preview writes nothing, prints no content or path and leaves the source backup unchanged", async () => {
  const source = seed({ issues: 3, comments: 2, edit: mixed });
  const before = sha256(source.backup);
  const { text, temp, cwd } = await preview(source);
  expect(readdirSync(temp)).toEqual([]);
  expect(readdirSync(cwd)).toEqual([]);
  expect(readdirSync(source.directory).sort()).toEqual([
    "backup.sqlite",
    "source.json",
  ]);
  expect(sha256(source.backup)).toBe(before);
  for (const hidden of [SECRET_BODY, "Synthetic 1", "forge-import-preview-"])
    expect(text).not.toContain(hidden);
});

test("a preview that cannot read its backup refuses without a path or a raw error", async () => {
  const source = seed({ issues: 1 });
  const { reply, text, code } = await cli(
    { ...source, backup: join(source.directory, "missing.sqlite") },
    "--preview",
  );
  expect(reply.ok).toBe(false);
  expect(code).not.toBe(0);
  expect(text).not.toMatch(/missing\.sqlite|ENOENT|forge-import-preview-/);
});

test("every excluded kind is named with its count and reason, as the conversion reports it", async () => {
  const source = seed({ issues: 3, comments: 2, closed: 1, edit: mixed });
  const report = await previewImport(source);
  const counts = new Map(
    report.leftBehind.map((kind) => [`${kind.namespace} ${kind.shape}`, kind]),
  );
  expect(counts.get("forge/work landing:*")?.count).toBe(2);
  expect(counts.get("forge/memory note/*")?.count).toBe(3);
  expect(counts.get("forge/check runs/*")?.count).toBe(1);
  expect(counts.get("forge/work closed-receipt:*")?.count).toBe(1);
  for (const { reason } of report.leftBehind) expect(reason).toMatch(/\w/);
  const { bundle } = await converted(source);
  const shown = (kinds: readonly { shape: string; count: number }[]) =>
    kinds.map(({ shape, count }) => [shape, count]);
  expect(shown(report.leftBehind)).toEqual(
    shown(bundle.leftBehind.report.records),
  );
});

test("a preview's counts and file size equal what a real conversion and import of the same source produce", async () => {
  const source = seed({
    issues: 40,
    comments: 60,
    closed: 12,
    edit: (state) => {
      state.put(f.ns, "issue:work-42", f.issueValue("work-42"), f.actor, {
        expectRevision: 0,
      });
    },
  });
  const report = await previewImport(source);
  const { bundle, result } = await imported(source);
  expect(report.carried).toEqual({ ...bundle.counts });
  expect(report.carried.placeholders).toBe(1);
  expect(report.wouldBeRefused).toBe(false);
  expect(report.blockers).toEqual([]);
  expect(limitOf(report.limits, "transcriptPages").measured).toBe(
    bundle.pages.length,
  );
  expect(limitOf(report.limits, "checkpointBuckets").measured).toBe(
    result.bucketCount,
  );
  expect(limitOf(report.limits, "portableObjectBytes")).toMatchObject({
    measured: result.portable.byteLength,
    fits: true,
  });
});

test("a project over the host's byte limits names each exceeded limit with its measured value", async () => {
  const report = await measured(projection(500, "é".repeat(40_000)));
  expect(limitOf(report.limits, "transcriptPages").fits).toBe(true);
  const limits = new Map(report.limits.map(({ name, limit }) => [name, limit]));
  expect(limits.get("transcriptBytes")).toBe(transcriptAdmissionBytes());
  expect(limits.get("snapshotBytes")).toBe(bucketAdmissionBytes());
  expect(report.wouldBeRefused).toBe(true);
  expect(report.blockers.map(({ name }) => name)).toEqual([
    "transcriptBytes",
    "snapshotBytes",
  ]);
  for (const { name, reason } of report.blockers) {
    const exceeded = limitOf(report.limits, name);
    expect(exceeded.measured).toBeGreaterThan(exceeded.limit);
    expect(exceeded.fits).toBe(false);
    expect(reason).toContain(String(exceeded.measured));
  }
  for (const name of ["checkpointBuckets", "portableObjectBytes"])
    expect(limitOf(report.limits, name)).toMatchObject({
      measured: "unknown",
      fits: "unknown",
    });
});

test("one oversized frame without a lease is the only blocker", async () => {
  const report = await measured(projection(1, "漢".repeat(50_000)));
  expect(report.wouldBeRefused).toBe(true);
  expect(report.blockers.map(({ name }) => name)).toEqual(["frameBytes"]);
});

test("a live lease and an oversized frame are both named and later sizes stay unknown", async () => {
  const source = seed({
    issues: 2,
    body: (record) => (record === 1 ? "漢".repeat(50_000) : SECRET_BODY),
    edit: (state) => {
      state.acquire(f.ns, "issue:work-2", f.holder, 60_000, "live-claim");
    },
  });
  const report = await previewImport(source);
  expect(report.liveLeases).toBe(1);
  expect(report.wouldBeRefused).toBe(true);
  expect(report.blockers.map(({ name }) => name).sort()).toEqual([
    "frameBytes",
    "liveLeases",
  ]);
  const frame = limitOf(report.limits, "frameBytes");
  expect(frame.limit).toBe(PAGE_BYTES);
  expect(frame.measured).toBeGreaterThan(300_000);
  for (const name of [
    "transcriptPages",
    "transcriptBytes",
    "snapshotBytes",
    "portableObjectBytes",
  ])
    expect(limitOf(report.limits, name).measured).toBe("unknown");
});

test("a size that only stops later reads is a warning and not a blocker", async () => {
  const report = await measured(projection(250, "x".repeat(40_000)));
  expect(report.wouldBeRefused).toBe(false);
  expect(report.blockers).toEqual([]);
  expect(report.warnings).toEqual(["preflightBytes", "issueListPageBytes"]);
  expect(limitOf(report.laterUse, "preflightRows")).toMatchObject({
    measured: 250,
    fits: true,
  });
});

test("a synthetic project of 12,507 work records gives its full report", async () => {
  const records = 12_507;
  const bodyBytes = 11_117_534;
  const issues = 3_084;
  const each = Math.floor(bodyBytes / records);
  const longer = bodyBytes - each * records;
  const source = seed({
    issues,
    comments: records - issues,
    closed: 2_500,
    body: (record) => "x".repeat(each + (record <= longer ? 1 : 0)),
  });
  const report = await previewImport(source);
  console.log(
    JSON.stringify({ limits: report.limits, laterUse: report.laterUse }),
  );
  expect(report.carried.issues! + report.carried.comments!).toBe(records);
  expect(report.carried.frames).toBe(records + 2_500);
  const empty = [
    "state_leases",
    "state_requests",
    "domain_cloud_requests",
    "domain_cloud_command_receipts",
  ];
  for (const name of empty)
    expect(limitOf(report.limits, name).measured).toBe(0);
  for (const { name, limit, measured: size, fits } of [
    ...report.limits,
    ...report.laterUse,
  ]) {
    if (size === "unknown") continue;
    if (!empty.includes(name)) expect(size).toBeGreaterThan(0);
    expect(fits).toBe(size <= limit);
  }
  for (const name of ["transcriptBytes", "snapshotBytes", "directoryBytes"])
    expect(limitOf(report.limits, name).measured).not.toBe("unknown");
  const acknowledgment = createHash("sha256")
    .update(
      canonicalJson({
        format: "forge-current-left-behind/1",
        source: sourceManifest(source.manifest),
        records: report.leftBehind,
        liveLeases: report.liveLeases,
      }),
    )
    .digest("hex");
  const { result } = await imported(source, acknowledgment);
  expect(limitOf(report.limits, "portableObjectBytes").measured).toBe(
    result.portable.byteLength,
  );
  expect(report.wouldBeRefused).toBe(false);
  expect(report.blockers).toEqual([]);
  expect(report.warnings).toEqual([]);
});

test("a backup within the default limits but over a supplied one is reported as refused, naming that limit", async () => {
  const source = seed({ issues: 3 });
  expect((await previewImport(source)).blockers).toEqual([]);
  for (const [cap, name] of [
    ["maxRows", "state_records"],
    ["maxBytes", "projectionBytes"],
  ] as const) {
    const limits = { ...limitsFrom({}), [cap]: 2 };
    const report = await previewImport({ ...source, limits });
    expect(report.wouldBeRefused).toBe(true);
    expect(limitOf(report.limits, name)).toMatchObject({
      limit: 2,
      fits: false,
    });
    expect(
      report.blockers.find((blocker) => blocker.name === name)?.reason,
    ).toEndWith("limit 2");
    const refusal: unknown = await convertV3({ ...source, limits }).catch(
      (error: unknown) => error,
    );
    if (!(refusal instanceof ForgeFailure)) throw refusal;
    expect(refusal.error.code).toBe("RESTORE_TOO_LARGE");
  }
});

test("a preview says the records left behind still need an acknowledgement and never gives one", async () => {
  const source = seed({ issues: 2, edit: mixed });
  const { report, text } = await preview(source);
  expect(report.leftBehind.length).toBeGreaterThan(0);
  expect(report.acknowledgementNeeded).toBe(true);
  const gated = await cli(source, "--out", join(source.directory, "out"));
  expect(gated.code).toBe(6);
  const digest = gated.reply.error!.observed!.reason!;
  expect(digest).toMatch(/^[a-f0-9]{64}$/);
  expect(text).not.toContain(digest);
  for (const [acknowledgeLeftBehind, needed] of [
    ["0".repeat(64), true],
    [digest, false],
  ] as const)
    expect(
      (await previewImport({ ...source, acknowledgeLeftBehind }))
        .acknowledgementNeeded,
    ).toBe(needed);
  const later = await cli(source, "--out", join(source.directory, "later"));
  expect(later.code).toBe(6);
});

test("--preview with --out is refused and creates no folder", async () => {
  const source = seed({ issues: 1 });
  const out = join(source.directory, "out");
  const { reply, code } = await cli(source, "--preview", "--out", out);
  expect(code).toBe(6);
  expect(reply.error?.code).toBe("INPUT_INVALID");
  expect(reply.error?.message).toContain("--preview");
  expect(existsSync(out)).toBe(false);
});

test("without --preview the tool still needs --out and still gates on the left-behind report", async () => {
  const source = seed({ issues: 2 });
  const bare = await cli(source);
  expect(bare.code).toBe(6);
  expect(bare.reply.error?.message).toBe(
    "Expected --backup, --manifest, --out and optional --acknowledge-left-behind SHA256",
  );
  const out = join(source.directory, "out");
  const gated = await cli(source, "--out", out);
  expect(gated.code).toBe(6);
  expect(readdirSync(out)).toEqual(["left-behind.json"]);
  const accepted = await cli(
    source,
    "--out",
    out,
    "--acknowledge-left-behind",
    gated.reply.error!.observed!.reason!,
  );
  expect(accepted.code).toBe(0);
  expect(readdirSync(out).sort()).toEqual(["bundle.json", "left-behind.json"]);
});

test("preview completes for 400 issues with 200 parents and mixed dependencies", async () => {
  const source = seed({ issues: 400, linked: true });
  const report = await previewImport(source);
  expect(report.blockers).toEqual([]);
});
