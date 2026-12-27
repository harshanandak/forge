import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  initProjectManifest,
  readProjectManifest,
} from "../../../src/assembly/project-manifest.ts";
import manifest from "../../../src/blocks/report/forge.block.json" with { type: "json" };
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import { version } from "../../../src/version.ts";
import { readDeviceReport, type reportFixture } from "./fixtures.ts";

export const namespace = "~builtin/forge-report-v1";
export const summary = "Show a short confirmation";
export const keyFor = (text: string) =>
  "fp1:" +
  createHash("sha256")
    .update(JSON.stringify(["fp1", "report.create", "unknown", "bug", text]))
    .digest("hex");
export const fingerprint = keyFor(summary);
export const start = () => new Date().toISOString();
type Call = (
  op: string,
  input: object,
  exit?: number,
) => ResultEnvelope | Promise<ResultEnvelope>;
type Fixture = Pick<
  ReturnType<typeof reportFixture>,
  "root" | "device" | "configure"
>;

export function ok(reply: ResultEnvelope): Record<string, unknown> {
  if (!reply.ok) throw Error(JSON.stringify(reply));
  return reply.result as Record<string, unknown>;
}

export async function filed(
  f: Fixture,
  before: string,
  count: number,
  harness = "cli",
  original?: string,
) {
  const after = start();
  const { row, rows, events } = await readDeviceReport(
    f.device,
    namespace,
    fingerprint,
  );
  expect(row, "exact protected report row").toMatchObject({
    namespace,
    key: fingerprint,
    revision: count,
  });
  const times = row?.value as { firstSeen: string; lastSeen: string };
  expect(times.lastSeen >= before && times.lastSeen <= after).toBe(true);
  expect(row?.value).toEqual({
    v: 1,
    fingerprintVersion: "fp1",
    fingerprint,
    kind: "bug",
    op: "report.create",
    code: "unknown",
    summary,
    context: { forgeVersion: version, os: process.platform, harness },
    count,
    firstSeen: original ?? times.lastSeen,
    lastSeen: times.lastSeen,
  });
  expect(rows).toHaveLength(1);
  expect(events).toHaveLength(count);
  expect(events.at(-1)).toMatchObject({
    namespace,
    key: fingerprint,
    revision: count,
    actor: { id: "forge-report" },
    data: row?.value,
  });
  return times;
}

const observe = `({input, services:{state}}) => {
  if (input.fail) throw Error("Synthetic ordinary probe failure");
  const key = input.key;
  return { host: Boolean(state.host), row: state.get(key)?.value ?? null,
    list: state.list(), range: state.listRange({limit: 10}),
    history: state.history({key, limit: 10}), events: state.events(key) };
}`;

export function stageProbe(
  root: string,
  path: string,
  marker: string,
  verb = "create",
  id = "acme/report",
) {
  const where = join(root, path);
  mkdirSync(where, { recursive: true });
  const op = {
    input: "shape.json",
    output: "shape.json",
    context: "device",
    callers: ["agent", "human"],
    stability: "stable",
    timeoutMs: 15000,
  };
  const read = "report." + verb;
  const docs = { title: "Probe", summary: "Probe report state." };
  const files = {
    "forge.block.json": JSON.stringify({
      ...manifest,
      id,
      entry: "index.cjs",
      requires: [manifest.requires[0]],
      operations: {
        [read]: { ...op, idempotent: true, effects: [] },
        "report.save": { ...op, idempotent: false, effects: ["report:write"] },
      },
    }),
    "docs.json": JSON.stringify({
      operations: { [read]: docs, "report.save": docs },
    }),
    "shape.json": "{}",
    "index.cjs": `module.exports = { ${JSON.stringify(read)}: ${observe},
      "report.save": ({input, services:{state}}) => {
        state.put(input.key, {...input.row, summary: ${JSON.stringify(marker)}}, {expectRevision: 0});
        return {};
      } };`,
  };
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(where, name), content);
}

export async function proveCopies(f: Fixture, call: Call, row: unknown) {
  const input = { key: fingerprint };
  const empty = {
    host: false,
    row: null,
    list: [],
    range: [],
    history: [],
    events: [],
  };
  if (!readProjectManifest(f.root)) initProjectManifest(f.root);
  const configured: Record<string, object> = {};
  const digests = new Map<string, string>();
  for (const [name, path, source] of [
    ["pathprobe", "./probe", { path: "./probe" }],
    ["pkgprobe", "report-probe", { package: "report-probe" }],
  ] as const) {
    stageProbe(
      f.root,
      path.startsWith(".") ? path : "node_modules/" + path,
      name,
      undefined,
      `acme/${name}`,
    );
    const added = ok(await call("block.add", { path }));
    expect(added).toMatchObject({ blockId: `acme/${name}`, admitted: false });
    const digest = String(added.digest);
    configured[name] = { source, rename: { report: name } };
    f.configure({ ...configured });
    expect(await call(name + ".create", input, 2)).toMatchObject({
      ok: false,
      status: "INCOMPLETE",
      error: { code: "ADMISSION_REQUIRED" },
    });
    ok(await call("block.admit", { digest }));
    expect(
      ok(await call(name + ".create", input)),
      "T2 admitted copy receives no private host",
    ).toEqual(empty);
    if (name === "pathprobe") {
      const failed = await call(name + ".create", { ...input, fail: true }, 1);
      expect(failed.op).toBe(name + ".create");
      expect(failed.ok ? null : failed.error.message).toBe(
        "block execution failed",
      );
    }
    digests.set(name, digest);
  }
  expect(new Set(digests.values()).size).toBe(2);
  for (const [name, digest] of digests) {
    ok(await call("config.grant", { digest, effects: ["report:write"] }));
    ok(await call(name + ".save", { ...input, row }));
    const copy = await readDeviceReport(f.device, `acme/${name}`, fingerprint);
    expect(copy.row?.value).toMatchObject({ summary: name });
  }
  expect(ok(await call("report.create", { message: summary }))).toMatchObject({
    fingerprint,
    count: 3,
  });
  for (const name of digests.keys())
    expect(ok(await call(name + ".create", input)).row).toMatchObject({
      summary: name,
    });
  f.configure({
    ...configured,
    shared: { source: { path: "./probe" }, rename: { report: "shared" } },
  });
  expect(ok(await call("shared.create", input)).row).toMatchObject({
    summary: "pathprobe",
  });
}
