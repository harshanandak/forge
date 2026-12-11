import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReportCapture } from "../../../src/assembly/report-capture.ts";
import {
  ingestReportFallback,
  type ReportFallbackServices,
} from "../../../src/assembly/report-jsonl.ts";
import { dispatch } from "../../../src/surface/dispatch.ts";
import { reportFixture, withDeviceReportState } from "./fixtures.ts";
import { namespace } from "./probes.ts";

setDefaultTimeout(30_000);

const fallbackName = "report-fallback.jsonl";
const firstId = "11111111-1111-4111-8111-111111111111";
const secondId = "22222222-2222-4222-8222-222222222222";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function fingerprint(
  op: string,
  code: string,
  kind: "bug" | "missing",
  message: string,
): string {
  return `fp1:${sha256(JSON.stringify(["fp1", op, code, kind, message]))}`;
}

function line(id: string, message: string, extra: object = {}): string {
  return `${JSON.stringify({
    v: 1,
    id,
    ts: "2026-12-11T00:00:00.000Z",
    op: "sample.echo",
    code: "INTERNAL",
    kind: "bug",
    message,
    ...extra,
  })}\n`;
}

async function reportRows(device: string) {
  return withDeviceReportState(device, async (state) => {
    const owner = await state.open(false);
    return (owner?.list(namespace) ?? []).filter((row) =>
      row.key.startsWith("fp1:"),
    );
  });
}

async function markerKeys(device: string) {
  return withDeviceReportState(device, async (state) => {
    const owner = await state.open(false);
    return (owner?.list(namespace) ?? [])
      .map((row) => row.key)
      .filter((key) => key.startsWith("jsonl/"));
  });
}

function fakeServices(
  recorded: string[],
  markers: Set<string>,
  onRecord?: (message: string) => void,
): ReportFallbackServices {
  return {
    sha256,
    fingerprint: (report) =>
      fingerprint(report.op, report.code, report.kind, report.message),
    record: (report, markerKey) => {
      onRecord?.(report.message);
      recorded.push(report.message);
      markers.add(markerKey);
      return fingerprint(report.op, report.code, report.kind, report.message);
    },
    seen: (key) => markers.has(key),
  };
}

test("jsonl-ingests-then-truncates", async () => {
  using f = reportFixture();
  f.configure({});
  mkdirSync(f.device, { recursive: true });
  const key = fingerprint(
    "sample.echo",
    "INTERNAL",
    "bug",
    "Synthetic fallback failure",
  );
  const secondKey = fingerprint(
    "config.unknown",
    "UNKNOWN_COMMAND",
    "missing",
    "Synthetic fallback missing",
  );
  writeFileSync(
    join(f.device, fallbackName),
    `${line(firstId, "Synthetic fallback failure")}{not json\n${line(
      secondId,
      "Synthetic fallback missing",
      { op: "config.unknown", code: "UNKNOWN_COMMAND", kind: "missing" },
    )}`,
  );
  await f.withAssembly(async ({ assembly, options }) => {
    const result = await dispatch(assembly.catalog, "config.show", {}, options);
    expect(result.ok).toBe(true);
  });
  const rows = await reportRows(f.device);
  expect(rows.map((row) => row.key).sort()).toEqual([key, secondKey].sort());
  expect(rows.find((row) => row.key === key)?.value).toMatchObject({
    op: "sample.echo",
    code: "INTERNAL",
    kind: "bug",
    summary: "Synthetic fallback failure",
    count: 1,
  });
  expect((await markerKeys(f.device)).sort()).toEqual(
    [
      `jsonl/${sha256(firstId + key)}`,
      `jsonl/${sha256(secondId + secondKey)}`,
    ].sort(),
  );
  expect(existsSync(join(f.device, fallbackName))).toBe(false);
  expect(
    readdirSync(f.device).filter((name) => name.includes(".ingesting-")),
  ).toEqual([]);
  expect(readFileSync(join(f.device, `${fallbackName}.bad`), "utf8")).toBe(
    "{not json\n",
  );
});

test("jsonl-append-during-ingest-preserved", () => {
  const device = mkdtempSync(join(tmpdir(), "forge-jsonl-"));
  try {
    const recorded: string[] = [];
    const markers = new Set<string>();
    const main = join(device, fallbackName);
    writeFileSync(main, line(firstId, "First fallback failure"));
    const services = fakeServices(recorded, markers, (message) => {
      if (message === "First fallback failure")
        appendFileSync(main, line(secondId, "Second fallback failure"));
    });
    ingestReportFallback(device, services, 4242);
    expect(recorded).toEqual(["First fallback failure"]);
    expect(readFileSync(main, "utf8")).toBe(
      line(secondId, "Second fallback failure"),
    );
    ingestReportFallback(device, services, 4242);
    expect(recorded).toEqual([
      "First fallback failure",
      "Second fallback failure",
    ]);
    expect(existsSync(main)).toBe(false);
  } finally {
    rmSync(device, { recursive: true, force: true });
  }
});

test("jsonl-partial-last-line-deferred", () => {
  const device = mkdtempSync(join(tmpdir(), "forge-jsonl-"));
  try {
    const recorded: string[] = [];
    const markers = new Set<string>();
    const main = join(device, fallbackName);
    const partial = line(secondId, "Partial fallback failure").trimEnd();
    writeFileSync(main, `${line(firstId, "First fallback failure")}${partial}`);
    const services = fakeServices(recorded, markers);
    ingestReportFallback(device, services, 4242);
    expect(recorded).toEqual(["First fallback failure"]);
    expect(readFileSync(main, "utf8")).toBe(`${partial}\n`);
    expect(existsSync(join(device, `${fallbackName}.bad`))).toBe(false);
    ingestReportFallback(device, services, 4242);
    expect(recorded).toEqual([
      "First fallback failure",
      "Partial fallback failure",
    ]);
    expect(existsSync(main)).toBe(false);
    const stale = line(secondId, "Stale partial failure").trimEnd();
    writeFileSync(main, stale);
    const old = new Date(Date.now() - 120_000);
    utimesSync(main, old, old);
    ingestReportFallback(device, services, 4242);
    expect(recorded).toEqual([
      "First fallback failure",
      "Partial fallback failure",
    ]);
    expect(existsSync(main)).toBe(false);
    expect(readFileSync(join(device, `${fallbackName}.bad`), "utf8")).toBe(
      `${stale}\n`,
    );
  } finally {
    rmSync(device, { recursive: true, force: true });
  }
});

test("jsonl-crash-before-truncate-no-double-count", () => {
  const device = mkdtempSync(join(tmpdir(), "forge-jsonl-"));
  try {
    const recorded: string[] = [];
    const markers = new Set<string>();
    const main = join(device, fallbackName);
    writeFileSync(
      main,
      `${line(firstId, "First fallback failure")}${line(
        secondId,
        "Second fallback failure",
      )}`,
    );
    let crashed = false;
    const crashing = fakeServices(recorded, markers, (message) => {
      if (message === "Second fallback failure" && !crashed) {
        crashed = true;
        throw new Error("Simulated crash after first record");
      }
    });
    expect(() => ingestReportFallback(device, crashing, 4242)).toThrow(
      "Simulated crash",
    );
    expect(recorded).toEqual(["First fallback failure"]);
    expect(
      readdirSync(device).filter((name) => name.includes(".ingesting-")),
    ).toHaveLength(1);
    expect(existsSync(main)).toBe(false);
    ingestReportFallback(device, fakeServices(recorded, markers), 7777);
    expect(recorded).toEqual(["First fallback failure"]);
    const leftover = readdirSync(device).find((name) =>
      name.includes(".ingesting-"),
    );
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(device, leftover ?? ""), old, old);
    ingestReportFallback(device, fakeServices(recorded, markers), 7777);
    expect(recorded).toEqual([
      "First fallback failure",
      "Second fallback failure",
    ]);
    expect(
      markers.has(
        `jsonl/${sha256(firstId + fingerprint("sample.echo", "INTERNAL", "bug", "First fallback failure"))}`,
      ),
    ).toBe(true);
    expect(
      readdirSync(device).filter((name) => name.includes(".ingesting-")),
    ).toEqual([]);
  } finally {
    rmSync(device, { recursive: true, force: true });
  }
});

test("jsonl-ingest-failure-never-blocks-startup", async () => {
  using f = reportFixture();
  f.configure({});
  mkdirSync(f.device, { recursive: true });
  const seeded = line(firstId, "Synthetic fallback failure");
  writeFileSync(join(f.device, fallbackName), seeded);
  mkdirSync(join(f.device, "records.sqlite"), { recursive: true });
  await f.withAssembly(async ({ assembly, options }) => {
    const result = await dispatch(assembly.catalog, "config.show", {}, options);
    expect(result.ok).toBe(true);
  });
  expect(readFileSync(join(f.device, fallbackName), "utf8")).toBe(seeded);
  expect(
    readdirSync(f.device).filter((name) => name.includes(".ingesting-")),
  ).toEqual([]);
});

test("jsonl-ignores-linked-fallback", () => {
  const device = mkdtempSync(join(tmpdir(), "forge-jsonl-"));
  try {
    const recorded: string[] = [];
    const markers = new Set<string>();
    const secret = join(device, "secret.txt");
    writeFileSync(secret, "planted secret value\n");
    const main = join(device, fallbackName);
    linkSync(secret, main);
    const services = fakeServices(recorded, markers);
    ingestReportFallback(device, services, 4242);
    expect(recorded).toEqual([]);
    const bad = join(device, `${fallbackName}.bad`);
    expect(readFileSync(bad, "utf8")).not.toContain("planted secret");
    expect(readFileSync(bad, "utf8")).toContain("ignored");
    expect(
      readdirSync(device).filter((name) => name.includes(".ingesting-")),
    ).toEqual([]);
    let symlinked = false;
    try {
      symlinkSync(secret, main, "file");
      symlinked = true;
    } catch {
      symlinked = false;
    }
    if (symlinked) {
      ingestReportFallback(device, services, 4242);
      expect(recorded).toEqual([]);
      expect(readFileSync(bad, "utf8")).not.toContain("planted secret");
    }
  } finally {
    rmSync(device, { recursive: true, force: true });
  }
});

test("jsonl-oversize-file-is-bounded", () => {
  const device = mkdtempSync(join(tmpdir(), "forge-jsonl-"));
  try {
    const recorded: string[] = [];
    const markers = new Set<string>();
    const main = join(device, fallbackName);
    writeFileSync(main, `${"x".repeat(300 * 1024)}\n`);
    ingestReportFallback(device, fakeServices(recorded, markers), 4242);
    expect(recorded).toEqual([]);
    const bad = readFileSync(join(device, `${fallbackName}.bad`), "utf8");
    expect(bad).not.toContain("xxxx");
    expect(bad.length).toBeLessThan(200);
    expect(bad).toContain("ignored");
    expect(existsSync(main)).toBe(false);
    expect(
      readdirSync(device).filter((name) => name.includes(".ingesting-")),
    ).toEqual([]);
  } finally {
    rmSync(device, { recursive: true, force: true });
  }
});

test("jsonl-crash-between-record-and-mark-no-double-count", () => {
  const device = mkdtempSync(join(tmpdir(), "forge-jsonl-"));
  try {
    const recorded: string[] = [];
    const markers = new Set<string>();
    const main = join(device, fallbackName);
    const content = `${line(firstId, "First fallback failure")}${line(
      secondId,
      "Second fallback failure",
    )}`;
    writeFileSync(main, content);
    let crashed = false;
    const services = fakeServices(recorded, markers, (message) => {
      if (message === "First fallback failure" && !crashed) {
        crashed = true;
        throw new Error("Simulated crash between record and mark");
      }
    });
    expect(() => ingestReportFallback(device, services, 4242)).toThrow(
      "Simulated crash",
    );
    expect(recorded).toEqual([]);
    expect(markers.size).toBe(0);
    ingestReportFallback(device, services, 4242);
    expect(recorded).toEqual([
      "First fallback failure",
      "Second fallback failure",
    ]);
    expect(markers.size).toBe(2);
    writeFileSync(join(device, `${fallbackName}.ingesting-9999`), content);
    ingestReportFallback(device, services, 7777);
    expect(recorded).toEqual([
      "First fallback failure",
      "Second fallback failure",
    ]);
  } finally {
    rmSync(device, { recursive: true, force: true });
  }
});

test("jsonl-partial-then-good-line-both-handled", () => {
  const device = mkdtempSync(join(tmpdir(), "forge-jsonl-"));
  try {
    const recorded: string[] = [];
    const markers = new Set<string>();
    const main = join(device, fallbackName);
    const partial = line(firstId, "Partial fallback failure").trimEnd();
    writeFileSync(main, partial);
    const services = fakeServices(recorded, markers);
    ingestReportFallback(device, services, 4242);
    expect(recorded).toEqual([]);
    expect(readFileSync(main, "utf8")).toBe(`${partial}\n`);
    appendFileSync(main, line(secondId, "Second fallback failure"));
    ingestReportFallback(device, services, 4242);
    expect(recorded).toEqual([
      "Partial fallback failure",
      "Second fallback failure",
    ]);
    expect(existsSync(main)).toBe(false);
  } finally {
    rmSync(device, { recursive: true, force: true });
  }
});

test("jsonl-live-ingesting-file-not-stolen", () => {
  const device = mkdtempSync(join(tmpdir(), "forge-jsonl-"));
  try {
    const recorded: string[] = [];
    const markers = new Set<string>();
    const leftover = join(device, `${fallbackName}.ingesting-9999`);
    writeFileSync(leftover, line(secondId, "Second fallback failure"));
    writeFileSync(
      join(device, fallbackName),
      line(firstId, "First fallback failure"),
    );
    const services = fakeServices(recorded, markers);
    ingestReportFallback(device, services, 4242);
    expect(recorded).toEqual(["First fallback failure"]);
    expect(existsSync(leftover)).toBe(true);
    const old = new Date(Date.now() - 120_000);
    utimesSync(leftover, old, old);
    ingestReportFallback(device, services, 4242);
    expect(recorded).toEqual([
      "First fallback failure",
      "Second fallback failure",
    ]);
    expect(existsSync(leftover)).toBe(false);
  } finally {
    rmSync(device, { recursive: true, force: true });
  }
});

test("jsonl-ingest-never-waits-on-busy-store", async () => {
  const device = mkdtempSync(join(tmpdir(), "forge-jsonl-"));
  try {
    mkdirSync(device, { recursive: true });
    await withDeviceReportState(device, async (state) => {
      await state.open(true);
    });
    writeFileSync(
      join(device, fallbackName),
      line(firstId, "Synthetic fallback failure"),
    );
    const raw =
      "Bun" in globalThis
        ? new (await import("bun:sqlite")).Database(
            join(device, "records.sqlite"),
          )
        : new (await import("node:sqlite")).DatabaseSync(
            join(device, "records.sqlite"),
          );
    raw.exec("BEGIN EXCLUSIVE");
    const capture = createReportCapture({
      deviceRoot: device,
      manifestRoot: device,
      scopeRoot: undefined,
      home: undefined,
    });
    const started = Date.now();
    await capture.ingest();
    await capture.close();
    expect(Date.now() - started).toBeLessThan(4000);
    raw.exec("ROLLBACK");
    raw.close();
    expect(
      existsSync(join(device, fallbackName)) ||
        readdirSync(device).some((name) => name.includes(".ingesting-")),
    ).toBe(true);
    expect(await reportRows(device)).toEqual([]);
  } finally {
    rmSync(device, { recursive: true, force: true });
  }
});

test("jsonl-secret-shaped-op-is-redacted", async () => {
  using f = reportFixture();
  f.configure({});
  mkdirSync(f.device, { recursive: true });
  writeFileSync(
    join(f.device, fallbackName),
    line(firstId, "Synthetic fallback failure", {
      op: "sk-abc123def456ghi789.verify",
    }),
  );
  await f.withAssembly(async ({ assembly, options }) => {
    const result = await dispatch(assembly.catalog, "config.show", {}, options);
    expect(result.ok).toBe(true);
  });
  const rows = await reportRows(f.device);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.value).toMatchObject({
    op: "unknown",
    code: "INTERNAL",
    kind: "bug",
    summary: "Synthetic fallback failure",
    count: 1,
  });
  expect(rows[0]?.key).toBe(
    fingerprint("unknown", "INTERNAL", "bug", "Synthetic fallback failure"),
  );
  expect(JSON.stringify(rows[0])).not.toContain("sk-abc123def456ghi789");
});

test("jsonl-quarantine-stays-bounded-and-validated", () => {
  const device = mkdtempSync(join(tmpdir(), "forge-jsonl-"));
  try {
    const recorded: string[] = [];
    const markers = new Set<string>();
    const main = join(device, fallbackName);
    const bad = join(device, `${fallbackName}.bad`);
    const services = fakeServices(recorded, markers);
    const first = `${"x".repeat(200_000)}\n`;
    writeFileSync(main, first);
    ingestReportFallback(device, services, 4242);
    expect(readFileSync(bad, "utf8")).toBe(first);
    const second = `${"y".repeat(200_000)}\n`;
    writeFileSync(main, second);
    ingestReportFallback(device, services, 4242);
    expect(readFileSync(bad, "utf8")).toBe(second);
    expect(readFileSync(bad, "utf8").length).toBeLessThanOrEqual(256 * 1024);
    rmSync(bad);
    const secret = join(device, "secret.txt");
    writeFileSync(secret, "planted secret value\n");
    let symlinked = false;
    try {
      symlinkSync(secret, bad, "file");
      symlinked = true;
    } catch {
      symlinked = false;
    }
    if (symlinked) {
      writeFileSync(main, "not json\n");
      ingestReportFallback(device, services, 4242);
      expect(readFileSync(secret, "utf8")).toBe("planted secret value\n");
    }
    expect(recorded).toEqual([]);
  } finally {
    rmSync(device, { recursive: true, force: true });
  }
});
