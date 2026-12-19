import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  limitsFrom,
  parseDump,
  restorePage,
  type Page,
} from "../../cloud/src/dump.ts";
import { domain } from "../../cloud/src/project.ts";
import {
  capture,
  compute,
  run,
  type Options,
} from "../../tools/cloud-to-local-delta.ts";
import { currentState, pagesOf } from "../../tools/import-source.ts";
import * as f from "./local-import.fixture.ts";

setDefaultTimeout(120_000);
const limits = { ...limitsFrom({}), pageBytes: 2048 };
const derivedPrefix = "comment:work-2:";
const derivedKey = `allocation:${derivedPrefix}`;

function moved(withDerivedFloor = false) {
  const source = f.source(6, false, false, (_db, state) => {
    state.put(
      f.ns,
      "comment:work-1:1",
      { id: "work-1", body: "local" },
      f.actor,
      { expectRevision: 0 },
    );
    state.put(
      f.ns,
      "allocation:comment:work-1:",
      { prefix: "comment:work-1:", number: 1 },
      f.actor,
      { expectRevision: 1 },
    );
    state.put(
      f.ns,
      "issue:work-2",
      { ...f.issueValue("work-2", "Synthetic 2"), status: "closed" },
      f.actor,
      { expectRevision: 1 },
    );
    if (withDerivedFloor) {
      const key = `${derivedPrefix}10`;
      state.put(
        f.ns,
        key,
        { id: "work-2", body: "deleted before import" },
        f.actor,
        { expectRevision: 0 },
      );
      state.delete(f.ns, key, f.actor, { expectRevision: 1 });
    }
  });
  const backup = String(source.db.all("PRAGMA database_list")[0]!.file),
    root = dirname(backup);
  const manifest = join(root, "source.json"),
    dump = join(root, "bundle");
  writeFileSync(
    manifest,
    JSON.stringify({ ...source.manifest, project: "tracker" }),
  );
  const convertTo = (input: typeof source.manifest, out: string) => {
    const scratch = f.database();
    f.owner(scratch).initialize();
    const projected = currentState(source.db, scratch, input, limits);
    mkdirSync(out, { mode: 0o700 });
    for (const page of pagesOf(scratch, limits))
      writeFileSync(
        join(out, `page-${String(page.page).padStart(4, "0")}.json`),
        JSON.stringify(page),
      );
    return projected;
  };
  const conversion = convertTo(source.manifest, dump);
  const again = (name: string, at: string) => {
    const other = join(root, `${name}.json`),
      out = join(root, name);
    writeFileSync(other, JSON.stringify({ ...source.manifest, at }));
    convertTo({ ...source.manifest, at }, out);
    return out;
  };
  const options = syntheticReceipt({
    dump,
    backup,
    manifest,
    out: join(root, "delta.json"),
    project: "tracker",
    notBefore,
  });
  return { source, dump, root, again, options, conversion };
}
type Row = { key: string; body: string; revision: number };
type Doc = {
  next: string | null;
  tables: Record<string, Row[]> & { state_records: Row[] };
};
const pageNames = (dump: string) =>
  readdirSync(dump)
    .filter((name) => name.startsWith("page-"))
    .sort();
const notBefore = "2026-11-18T12:00:00.000Z";
const capturedAt = "2026-11-18T12:01:00.000Z";
const receiptPath = (dump: string) => join(dump, "export.json");

function syntheticReceipt(options: Omit<Options, "receiptSha256">): Options {
  const { dump, project } = options;
  const path = receiptPath(dump);
  writeFileSync(
    path,
    JSON.stringify({
      format: "forge-cloud-capture/1",
      project,
      capturedAt,
      pages: pageNames(dump).map((name) => ({
        name,
        sha256: sha(join(dump, name)),
      })),
    }),
  );
  return { ...options, receiptSha256: sha(path) };
}

async function workerCapture(options: Options, at = capturedAt) {
  const origin = "https://worker.example";
  const pages = pageNames(options.dump);
  const out = options.dump + "-capture";
  let count = 0;
  let cursor: string | null = "start";
  const result = await capture({
    origin,
    project: options.project,
    out,
    token: "fake-admin",
    now: () => Date.parse(at),
    fetch: (input, init) => {
      const url = new URL(input);
      expect(url.origin).toBe(origin);
      expect(url.pathname).toBe(`/p/${options.project}/dump`);
      expect(url.searchParams.get("cursor")).toBe(cursor);
      expect(init.method).toBe("GET");
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe(
        "Bearer fake-admin",
      );
      const page = JSON.parse(
        readFileSync(join(options.dump, pages[count++]!), "utf8"),
      ) as Page;
      cursor = page.next;
      return Promise.resolve(
        Object.defineProperty(Response.json({ ok: true, value: page }), "url", {
          value: input,
        }),
      );
    },
  });
  expect(count).toBe(pages.length);
  expect(result).toMatchObject({ project: options.project, capturedAt: at });
  expect(result.receiptSha256).toBe(sha(receiptPath(out)));
  return { ...options, dump: out, receiptSha256: result.receiptSha256 };
}

test("refuses rehearsal pages even when their capture is relabelled as tracker", async () => {
  const { options, source, again } = moved();
  const rehearsal = {
    ...options,
    project: "rehearsal",
    dump: again("rehearsal", source.manifest.at),
  };
  const captured = await workerCapture(rehearsal);
  await refused({ ...captured, project: "tracker" }, "different project");
  syntheticReceipt({ ...captured, project: "tracker" });
  await refused({ ...captured, project: "tracker" }, "capture receipt");
}, 120_000);

test("refuses a substituted terminal page even when its new hash is added to the receipt", async () => {
  const { options } = moved();
  const captured = await workerCapture(options);
  const { dump } = captured;
  const last = pageNames(dump).length - 1;
  editPage(dump, last, (page) => {
    const events = page.tables.state_events! as (Row & { sequence: number })[];
    const event = events.at(-1)!;
    const sequence = event.sequence + 1;
    const body = JSON.parse(event.body) as Record<string, unknown>;
    events.push({
      ...event,
      sequence,
      body: JSON.stringify({ ...body, sequence }),
    });
  });
  await refused(captured, "page hash");
  syntheticReceipt(captured);
  await refused(captured, "capture receipt");
}, 120_000);

test("refuses an intact capture older than the rollback fence", async () => {
  const { options } = moved();
  await refused(
    await workerCapture(options, "2026-11-18T11:59:00.000Z"),
    "capture predates",
  );
}, 120_000);

test("requires the capture receipt even if the complete dump is present", async () => {
  const { options } = moved();
  const captured = await workerCapture(options);
  const path = receiptPath(captured.dump);
  const { project, pages } = JSON.parse(readFileSync(path, "utf8")) as {
    project: string;
    pages: unknown[];
  };
  writeFileSync(path, JSON.stringify({ project, pages }));
  await refused(
    { ...captured, receiptSha256: sha(path) },
    "invalid capture receipt",
  );
  rmSync(path);
  await refused(captured, "capture receipt");
}, 120_000);

test("a verified capture of the imported project gives the expected delta", async () => {
  const { dump, options } = moved();
  editCloud(dump, (rows) => {
    const row = rows.find(({ key }) => key === "issue:work-3");
    if (!row) return;
    const record = JSON.parse(row.body) as { value: Record<string, unknown> };
    record.value.title = "Updated after import";
    row.body = JSON.stringify(record);
  });
  const report = await compute(await workerCapture(options));
  expect(report.source.project).toBe(options.project);
  expect(report.delta).toMatchObject([
    {
      key: "issue:work-3",
      change: "changed",
      after: { title: "Updated after import" },
    },
  ]);
  expect(report.absentInCloud).toEqual([]);
}, 120_000);

function editPage(dump: string, index: number, edit: (page: Doc) => void) {
  const file = join(dump, pageNames(dump)[index]!),
    page = JSON.parse(readFileSync(file, "utf8")) as Doc;
  edit(page);
  writeFileSync(file, JSON.stringify(page));
}
function editCloud(dump: string, edit: (rows: Row[], first: boolean) => void) {
  expect(pageNames(dump).length).toBeGreaterThan(1);
  pageNames(dump).forEach((_name, index) =>
    editPage(dump, index, (page) =>
      edit(page.tables.state_records, index === 0),
    ),
  );
}
const cloudRow = (key: string, namespace: string, value: object): Row =>
  ({
    namespace,
    key,
    revision: 1,
    body: JSON.stringify({
      namespace,
      key,
      revision: 1,
      value,
      updatedAt: new Date(f.at).toISOString(),
      updatedBy: f.actor,
    }),
  }) as unknown as Row;
async function refused(options: Options, reason: string) {
  const error = await compute(options).then(
    () => undefined,
    (thrown: unknown) => thrown as { error: { code: string; message: string } },
  );
  expect(error?.error.code).toBe("INPUT_INVALID");
  expect(error?.error.message).toContain(reason);
  expect(existsSync(options.out)).toBe(false);
}
const sha = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");
const state = (options: Options) =>
  [
    sha(options.backup),
    ...pageNames(options.dump).map((name) => sha(join(options.dump, name))),
  ].join();
type Left = {
  scope: string;
  reason: string;
  count: number;
  keys?: { namespace: string; key: string }[];
};

test("a local fixture through the import projection and a fake dump gives an empty delta", async () => {
  const { source, options } = moved();
  const report = await compute(options);
  expect(report.delta).toEqual([]);
  expect(report.absentInCloud).toEqual([]);
  expect(report.counts).toMatchObject({
    new: 0,
    changed: 0,
    cloudRecords: report.counts.localRecords,
  });
  expect(report.pages).toBeGreaterThan(1);
  expect(JSON.parse(readFileSync(options.out, "utf8"))).toEqual(report);
  expect(source.bytes()).toBe(source.manifest.sha256);
}, 120_000);

test("a cloud-only comment and an issue closed in the cloud appear with their content", async () => {
  const { dump, options } = moved();
  editCloud(dump, (rows, first) => {
    for (const row of rows) {
      if (row.key !== "issue:work-3") continue;
      const record = JSON.parse(row.body) as {
        value: object;
        revision: number;
      };
      record.value = {
        ...record.value,
        status: "closed",
        withoutReceipt: "closed in the cloud",
      };
      record.revision = row.revision = 2;
      row.body = JSON.stringify(record);
    }
    if (first)
      rows.splice(
        1,
        0,
        cloudRow("comment:work-1:2", f.ns, {
          id: "work-1",
          body: "cloud only",
        }),
      );
  });
  const report = await compute(syntheticReceipt(options));
  expect(
    report.delta.map((entry) => [
      entry.key,
      entry.kind,
      entry.change,
      entry.beforeRevision,
    ]),
  ).toEqual([
    ["comment:work-1:2", "comment", "new", null],
    ["issue:work-3", "issue", "changed", 1],
  ]);
  expect(report.delta[0]!.after).toEqual({ id: "work-1", body: "cloud only" });
  expect(report.delta[1]!.after).toMatchObject({
    status: "closed",
    withoutReceipt: "closed in the cloud",
  });
  expect(report.counts).toMatchObject({ new: 1, changed: 1 });
  expect(report.absentInCloud).toEqual([]);
}, 120_000);

test("a record removed in the cloud is listed as absent and not as a change", async () => {
  const { dump, options } = moved();
  let removed: string | undefined;
  pageNames(dump).forEach((_name, index) =>
    editPage(dump, index, (page) => {
      const rows = page.tables.state_records;
      const later = Object.entries(page.tables).some(
        ([table, other]) => table !== "state_records" && other.length > 0,
      );
      const at = rows.findIndex(
        (row, place) =>
          /^(issue|comment):/.test(row.key) &&
          (place < rows.length - 1 || later),
      );
      if (removed !== undefined || at < 0) return;
      removed = rows[at]!.key;
      rows.splice(at, 1);
    }),
  );
  expect(removed).toBeDefined();
  const report = await compute(syntheticReceipt(options));
  expect(report.delta).toEqual([]);
  expect(report.absentInCloud).toEqual([removed!]);
}, 120_000);

test("non-invertible tables, families and fields are listed as not carried back with a reason", async () => {
  const { options } = moved();
  const { notCarriedBack } = await compute(options);
  const by = Object.fromEntries(notCarriedBack.map((e) => [e.scope, e]));
  expect(by.state_events!.count).toBeGreaterThan(0);
  expect(by.state_events!.reason).toContain("derives its event locally");
  expect(by["forge/work:allocation:*"]).toBeUndefined();
  const fields = by["state_records fields revision, updatedAt, updatedBy"]!;
  expect(fields.reason).toContain("cloud assigns these");
  expect(fields.count).toBeGreaterThan(0);
  for (const entry of notCarriedBack)
    expect(entry.reason.length).toBeGreaterThan(0);
}, 120_000);

test("cloud-created records outside the mapping are listed by key and said to be lost on rollback", async () => {
  const { dump, options } = moved();
  editCloud(dump, (rows, first) => {
    if (first)
      rows.splice(
        1,
        0,
        cloudRow("autopilot:global", f.ns, { any: 1 }),
        cloudRow("lane-control:global", f.ns, { any: 2 }),
        cloudRow("note", "forge/other", { any: 3 }),
      );
  });
  const left = (await compute(syntheticReceipt(options)))
    .notCarriedBack as Left[];
  const by = Object.fromEntries(left.map((e) => [e.scope, e]));
  const cases = [
    ["forge/work:autopilot:*", f.ns, "autopilot:global"],
    ["forge/work:lane-control:*", f.ns, "lane-control:global"],
    ["forge/other:*", "forge/other", "note"],
  ] as const;
  for (const [scope, namespace, key] of cases) {
    expect(by[scope]!.keys).toEqual([{ namespace, key }]);
    expect(by[scope]!.reason).toContain("lost on rollback");
    expect(by[scope]!.reason).not.toContain("retained in the pre-cutover");
  }
}, 120_000);

test("a backup whose hash differs from source.json is refused", async () => {
  const { options, source } = moved();
  writeFileSync(
    options.manifest,
    JSON.stringify({
      ...source.manifest,
      project: options.project,
      sha256: "0".repeat(64),
    }),
  );
  await refused(options, "backup hash");
}, 120_000);

test("a missing page, an extra page and out-of-order pages are refused", async () => {
  const { options, dump, root } = moved();
  const first = join(dump, "page-0000.json"),
    second = join(dump, "page-0001.json");
  renameSync(first, join(root, "held.json"));
  await refused(options, "page sequence");
  renameSync(join(root, "held.json"), first);
  copyFileSync(first, join(dump, "page-9999.json"));
  await refused(options, "page sequence");
  renameSync(join(dump, "page-9999.json"), join(root, "extra.json"));
  renameSync(first, join(root, "swap.json"));
  renameSync(second, first);
  renameSync(join(root, "swap.json"), second);
  await refused(options, "page sequence");
}, 120_000);

test("a broken next-cursor chain is refused", async () => {
  const { options, dump } = moved();
  editPage(dump, 0, (page) => {
    const cursor = JSON.parse(page.next!) as { k: unknown[] };
    page.next = JSON.stringify({ ...cursor, k: [...cursor.k, "x"] });
  });
  await refused(syntheticReceipt(options), "cursor chain");
}, 120_000);

test("pages from two dumps are refused", async () => {
  const { options, dump, again } = moved();
  const other = again("other", "2027-01-01T00:00:00.000Z");
  expect(pageNames(dump).length).toBeGreaterThan(2);
  copyFileSync(join(other, "page-0001.json"), join(dump, "page-0001.json"));
  await refused(syntheticReceipt(options), "cursor chain");
}, 120_000);

test("a dump from another project is refused", async () => {
  const { options, again } = moved();
  const other = again("other", "2027-01-01T00:00:00.000Z");
  const otherOptions = { ...options, dump: other };
  await refused(syntheticReceipt(otherOptions), "different project");
}, 120_000);

test("a duplicate cloud key is refused, including a key outside the mapping", async () => {
  const { options, dump } = moved();
  editPage(dump, 0, (page) => {
    const rows = page.tables.state_records;
    const allocation = rows.find((row) => row.key.startsWith("allocation:"))!;
    rows.splice(1, 0, { ...allocation });
  });
  await refused(syntheticReceipt(options), "duplicate key");
}, 120_000);

test("the dump and the backup are byte-identical after a run", async () => {
  const { options } = moved();
  const before = state(options);
  await compute(options);
  expect(state(options)).toBe(before);
}, 120_000);

test("a difference only in revision, updatedAt or updatedBy gives an empty delta", async () => {
  const { options, dump } = moved();
  editCloud(dump, (rows) => {
    for (const row of rows) {
      const record = JSON.parse(row.body) as Record<string, unknown>;
      record.revision = row.revision = 7;
      record.updatedAt = "2030-01-01T00:00:00.000Z";
      record.updatedBy = { kind: "agent", id: "cloud-writer" };
      row.body = JSON.stringify(record);
    }
  });
  const report = await compute(syntheticReceipt(options));
  expect(report.delta).toEqual([]);
  expect(report.absentInCloud).toEqual([]);
}, 120_000);

test("a symlinked backup and a backup with a -wal sidecar are refused", async () => {
  const { options, root } = moved();
  writeFileSync(options.backup + "-wal", "");
  await refused(options, "Invalid offline import input");
  rmSync(options.backup + "-wal");
  const link = join(root, "link.sqlite");
  try {
    symlinkSync(options.backup, link);
  } catch (error) {
    const code = (error as { code?: string }).code;
    expect(process.platform === "win32" && code === "EPERM").toBe(true);
    return;
  }
  await refused({ ...options, backup: link }, "Invalid offline import input");
}, 120_000);

test("reports the floor advance when the allocated comment was deleted", async () => {
  const { dump, options } = moved();
  const prefix = "comment:work-1:";
  const key = `allocation:${prefix}`;
  editCloud(dump, (rows) => {
    const floor = rows.find((row) => row.key === key);
    if (!floor) return;
    const record = JSON.parse(floor.body) as {
      revision: number;
      value: object;
    };
    record.revision = floor.revision = 2;
    record.value = { prefix, number: 2 };
    floor.body = JSON.stringify(record);
  });
  const report = await compute(syntheticReceipt(options));
  expect(report.delta).toMatchObject([
    {
      key,
      kind: "allocation",
      change: "changed",
      before: { prefix, number: 1 },
      after: { prefix, number: 2 },
    },
  ]);
  expect(report.counts.changed).toBe(1);
}, 120_000);

test("refuses a stale terminal page that still follows the preceding cursor", async () => {
  const { dump, options } = moved();
  const names = pageNames(dump);
  expect(names.length).toBeGreaterThan(1);
  const last = join(dump, names.at(-1)!);
  const old = readFileSync(last);
  editPage(dump, names.length - 1, (page) => {
    expect(page.next).toBeNull();
    const events = page.tables.state_events! as (Row & { sequence: number })[];
    const event = events.at(-1)!;
    const sequence = event.sequence + 1;
    const body = JSON.parse(event.body) as Record<string, unknown>;
    events.push({
      ...event,
      sequence,
      body: JSON.stringify({ ...body, sequence }),
    });
  });
  const pinned = syntheticReceipt(options);
  writeFileSync(last, old);
  const reply = await run(pinned);
  expect(reply.envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_INVALID", retry: "never" },
  });
  expect(existsSync(options.out)).toBe(false);
}, 120_000);

test("refuses a matching backup when the dump and CLI agree on a different cloud project", async () => {
  const { options } = moved();
  const captured = await workerCapture({ ...options, project: "rehearsal" });
  const before = state(captured);
  const reply = await run(captured);
  expect(reply.exitCode).not.toBe(0);
  expect(reply.stdout).toContain("dump is from a different cloud project");
  expect(state(captured)).toBe(before);
  expect(existsSync(options.out)).toBe(false);
});

test("a legacy manifest requires re-running the converter before rollback", async () => {
  const { options, source } = moved();
  writeFileSync(options.manifest, JSON.stringify(source.manifest));
  const reply = await run(options);
  expect(reply.exitCode).not.toBe(0);
  expect(reply.stdout).toContain(
    "Re-run tools/prepare-tracker-input.ts with --project",
  );
  expect(existsSync(options.out)).toBe(false);
});

test("refuses another project's export of the same import", async () => {
  const { options, source, again } = moved();
  const other = syntheticReceipt({
    ...options,
    dump: again("rehearsal", source.manifest.at),
    project: "rehearsal",
  });
  const wrongProject = { ...other, project: options.project };
  await refused(wrongProject, "different project");
  await refused({ ...options, dump: other.dump }, "capture receipt");
}, 120_000);

test("scans the verified bytes when the source path changes after hashing", async () => {
  const { options, root } = moved();
  const backup = join(root, "swappable.sqlite");
  copyFileSync(options.backup, backup);
  const other = String(f.source(5).db.all("PRAGMA database_list")[0]!.file);
  const importer = JSON.stringify(
    new URL("../../tools/import-source.ts", import.meta.url).href,
  );
  const hooked = `
    import { readFileSync, writeFileSync } from "node:fs";
    import { digest as hash } from ${importer};
    export { isolatedBackup, importFloorBaseline, ordinaryKey, workRecords } from ${importer};
    const source = ${JSON.stringify(backup)};
    const original = readFileSync(source);
    let swapped = false;
    export async function digest(path) {
      const sourcePath = path === source;
      if (swapped && sourcePath) writeFileSync(source, original);
      const result = await hash(path);
      if (!swapped) {
        writeFileSync(source, readFileSync(${JSON.stringify(other)}));
        swapped = true;
      }
      return result;
    }
  `;
  const dependency = `data:text/javascript;base64,${Buffer.from(hooked).toString("base64")}`;
  const url = await f.moduleUrl(
    "../../tools/cloud-to-local-delta.ts",
    undefined,
    ["./import-source.ts", dependency],
  );
  const delta = (await import(
    url
  )) as typeof import("../../tools/cloud-to-local-delta.ts");
  const report = await delta.compute({ ...options, backup });
  expect(report.delta).toEqual([]);
  expect(report.absentInCloud).toEqual([]);
  expect(sha(backup)).toBe(sha(other));
}, 120_000);

test("a fresh import does not report import-derived floors as changes", async () => {
  const { options, source, conversion } = moved(true);
  expect(f.owner(source.db).get(f.ns, derivedKey)).toBeUndefined();
  expect(conversion.floors).toBe(1);
  const report = await compute(options);
  expect(report.delta).toEqual([]);
  expect(report.counts).toMatchObject({ new: 0, changed: 0 });
}, 120_000);

test("a floor advance after import uses the derived baseline even after deletion", async () => {
  const { options, dump, root } = moved(true);
  const cloud = f.cloudDatabase();
  const owner = f.owner(cloud);
  owner.initialize([domain]);
  for (const name of pageNames(dump))
    restorePage(
      cloud,
      owner,
      parseDump(readFileSync(join(dump, name), "utf8")) as Page,
      limits,
    );

  expect(owner.get(f.ns, derivedKey)?.value).toEqual({
    prefix: derivedPrefix,
    number: 10,
  });
  const allocated = owner.putNext(
    f.ns,
    derivedPrefix,
    () => ({ value: { id: "work-2", body: "deleted after import" } }),
    f.actor,
  );
  expect(allocated.key).toBe(`${derivedPrefix}11`);
  owner.delete(f.ns, allocated.key, f.actor, {
    expectRevision: allocated.revision,
  });
  expect(owner.get(f.ns, allocated.key)).toBeUndefined();

  const after = { ...options, dump: join(root, "cloud") };
  mkdirSync(after.dump);
  for (const page of pagesOf(cloud, limits)) {
    const name = `page-${String(page.page).padStart(4, "0")}.json`;
    writeFileSync(join(after.dump, name), JSON.stringify(page));
  }
  const report = await compute(syntheticReceipt(after));
  expect(report.delta).toMatchObject([
    {
      key: derivedKey,
      kind: "allocation",
      change: "changed",
      before: { prefix: derivedPrefix, number: 10 },
      after: { prefix: derivedPrefix, number: 11 },
    },
  ]);
  expect(report.counts).toMatchObject({ new: 0, changed: 1 });
}, 120_000);
