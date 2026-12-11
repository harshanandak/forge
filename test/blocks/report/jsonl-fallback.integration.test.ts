import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    record: (report) => {
      onRecord?.(report.message);
      recorded.push(report.message);
      return fingerprint(report.op, report.code, report.kind, report.message);
    },
    seen: (key) => markers.has(key),
    mark: (key) => {
      markers.add(key);
    },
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
    expect(readFileSync(main, "utf8")).toBe(partial);
    expect(existsSync(join(device, `${fallbackName}.bad`))).toBe(false);
    appendFileSync(main, "\n");
    ingestReportFallback(device, services, 4242);
    expect(recorded).toEqual([
      "First fallback failure",
      "Partial fallback failure",
    ]);
    expect(existsSync(main)).toBe(false);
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
