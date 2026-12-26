import { Database } from "bun:sqlite";
import {
  expect,
  setDefaultTimeout,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type * as Capture from "../../../src/assembly/capture.ts";
import type * as Isolation from "../../../src/adapters/node-runtime/isolation.ts";
import type * as ReportDebug from "../../../src/assembly/report-debug.ts";
import type * as AssemblyState from "../../../src/assembly/state.ts";
import type * as State from "../../../src/core/state/index.ts";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import { record } from "../../../src/surface/dispatch.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import {
  briefFor,
  latest,
  replacementId,
  savedReport,
  setLevel,
  tracker,
} from "./debug-fixtures.ts";
import { reportFixture, withDeviceReportState } from "./fixtures.ts";
import { keyFor, ok } from "./probes.ts";

setDefaultTimeout(30_000);

const posix = process.geteuid !== undefined;
const op = "issue.show";
const related = "[issue.show BLOCK_EXECUTION_FAILED] Inspect the confirmation";
const unrelated = "The confirmation needs more detail";
const key = keyFor(related);
const privateMessage = "FixtureObserverPrivateMessage";
const privateFrame = "FixtureObserverPrivateFrame";
const privateSymbol = "FixtureObserverPrivateSymbol";
const privateInput = "FixtureObserverPrivateInput";
const sourceRoot = new URL("../../../dist/src/", import.meta.url);
const module = "core/runtime/index.js";
const snapshots = "~builtin/forge-report-observations-v1";
const stackAt = (line: number) =>
  `Error: fixture\n    at ${new URL(module, sourceRoot).href}:${line}:7`;
const frame = (line: number) => ({
  module,
  symbol: "unavailable",
  line,
  column: 7,
});

async function fail<T>(invoke: () => Promise<T>, stack?: string): Promise<T> {
  const url = new URL("adapters/node-runtime/isolation.js", sourceRoot);
  const { nodeRunIsolation } = (await import(url.href)) as typeof Isolation;
  let ran = false;
  const fault = spyOn(nodeRunIsolation, "open").mockImplementationOnce(() => {
    ran = true;
    const error = new Error(privateMessage);
    if (stack !== undefined) error.stack = stack;
    return Promise.reject(error);
  });
  try {
    const result = await invoke();
    expect(ran, "R5 the public operation reached the isolation provider").toBe(
      true,
    );
    return result;
  } finally {
    fault.mockRestore();
  }
}

function state(path: string) {
  using db = new Database(path, { readonly: true });
  return {
    rows: db.query("SELECT * FROM state_records ORDER BY namespace, key").all(),
    events: db.query("SELECT * FROM state_events ORDER BY sequence").all(),
    ...(posix && {
      modes: [dirname(path), path].map(
        (entry) => statSync(entry).mode & 0o7777,
      ),
    }),
  };
}

for (const [entry, mode] of [
  ["records.sqlite", 0o644],
  [".", 0o755],
] as const)
  test.skipIf(!posix)(
    `R5 observation startup preserves the loose POSIX mode on ${entry === "." ? "the device directory" : entry}`,
    async () => {
      using f = reportFixture();
      const t = await tracker(f);
      await f.withAssembly(
        async ({ cli }) => {
          expect(
            ok((await cli(["report", "create", unrelated])).envelope).count,
          ).toBe(1);
        },
        undefined,
        t.root,
      );
      const path = join(f.device, entry);
      const records = join(f.device, "records.sqlite");
      chmodSync(path, mode);
      expect(statSync(path).mode & 0o7777).toBe(mode);
      const before = state(records);
      await f.withAssembly(
        async ({ cli }) => {
          const shown = await cli(["issue", "show", t.issue]);
          expect(shown.exitCode).toBe(0);
          expect(ok(shown.envelope).title).toBe("Existing issue");
        },
        undefined,
        t.root,
      );
      expect(
        state(records),
        "R5 observation startup preserves records, events, and POSIX modes",
      ).toEqual(before);
    },
  );

test("R5 a related report recovers a sanitized provider stack across assembly reopen", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  const issue = ["issue", "show", t.issue];
  const paths = [
    join(f.device, "records.sqlite"),
    join(t.root, ".forge/state.sqlite"),
  ];
  const failure: ResultEnvelope = {
    ok: false,
    op,
    status: "FAIL",
    error: {
      code: "BLOCK_EXECUTION_FAILED",
      retry: "never",
      disposition: { retry: "unsafe" },
      repair:
        "Run forge catalog describe issue.show to check the input and required context.",
      message: "block execution failed",
      observed: { cause: { name: "Error" } },
    },
    warnings: [],
  };
  await f.withAssembly(
    async ({ cli }) => {
      expect(ok((await cli(issue)).envelope).title).toBe("Existing issue");
      const local = await fail(() => cli(issue));
      expect(local.exitCode, "R5 local provider exit").toBe(1);
      expect(local.envelope, "R5 local provider envelope").toEqual(failure);
      await setLevel(cli, "debug");
      const beforeFailure = paths.map(state);
      const debug = await fail(() => cli(issue));
      expect(debug.exitCode, "R5 debug preserves the provider exit").toBe(
        local.exitCode,
      );
      expect(
        debug.envelope,
        "R5 debug preserves the provider envelope",
      ).toEqual(local.envelope);
      expect(
        (await savedReport(f, key)).rows,
        "R5 observation never files a report",
      ).toEqual([]);
      expect(
        paths.map(state),
        "R5 a failed read makes zero durable writes",
      ).toEqual(beforeFailure);
      for (const summary of [
        unrelated,
        "[issue.show NOT_FOUND] Missing issue",
      ]) {
        expect((await cli(["report", "create", summary])).exitCode).toBe(0);
        const otherKey = keyFor(summary);
        expect(
          latest(await savedReport(f, otherKey), otherKey)?.value,
          `forge-2369 the summary does not select the failure stack: ${summary}`,
        ).toMatchObject({ stack: "unavailable" });
      }
    },
    undefined,
    t.root,
  );
  await withDeviceReportState(f.device, async (device) => {
    const owner = (await device.open(true))!;
    const [snapshot] = owner.list(snapshots);
    expect(snapshot).toBeDefined();
    if (snapshot!.key !== "snapshot") {
      const actor = { kind: "human", id: "fixture" } as const;
      owner.put(snapshots, "snapshot", snapshot!.value, actor, {
        expectRevision: 0,
      });
      owner.delete(snapshots, snapshot!.key, actor, {
        expectRevision: snapshot!.revision,
      });
    }
  });
  await f.withAssembly(
    async ({ cli }) => {
      expect((await cli(["report", "create", related])).exitCode).toBe(0);
    },
    undefined,
    t.root,
  );

  const saved = await savedReport(f, key);
  const bundle = latest(saved, key)?.value;
  expect(
    bundle,
    "R5 related filing saves a first-party provider frame",
  ).toMatchObject({
    v: 1,
    fingerprint: key,
    revision: 1,
    stack: { op },
  });
  const frames = record(record(bundle)?.stack)?.frames as { module: string }[];
  expect(frames.map((frame) => frame.module)).toContain(module);
  const before = paths.map(state);
  await f.withAssembly(
    async ({ cli }) => {
      expect((await cli(issue)).exitCode).toBe(0);
      const shown = await cli(["report", "show", key, "--bundle"]);
      expect(shown.exitCode, "R5 populated bundle is readable").toBe(0);
      expect(ok(shown.envelope).bundle).toEqual(bundle);
    },
    undefined,
    t.root,
  );
  expect(
    paths.map(state),
    "R5 successful read and show make zero durable writes",
  ).toEqual(before);
  expect(JSON.stringify(before)).not.toContain(privateMessage);

  for (const sameScope of [false, true]) {
    const dimension = sameScope ? "revision" : "scope";
    const summary = related + " after changing " + dimension;
    await f.withAssembly(
      async ({ cli }) => {
        if (sameScope) {
          await setLevel(cli, "local");
          await setLevel(cli, "debug");
        }
        expect((await cli(["report", "create", summary])).exitCode).toBe(0);
        const fingerprint = keyFor(summary);
        expect(
          latest(await savedReport(f, fingerprint), fingerprint)?.value,
          `forge-2370 a snapshot from another ${dimension} must not seed observations`,
        ).toMatchObject({ recent: [], stack: "unavailable" });
      },
      undefined,
      sameScope ? t.root : f.root,
    );
  }
});

test("R5 retries a transient snapshot read failure at the same revision", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  const issue = ["issue", "show", t.issue];
  await f.withAssembly(
    async ({ cli }) => {
      await setLevel(cli, "debug");
      expect((await fail(() => cli(issue))).exitCode).toBe(1);
      expect((await cli(["report", "create", unrelated])).exitCode).toBe(0);
    },
    undefined,
    t.root,
  );
  const url = new URL("core/state/index.js", sourceRoot);
  const { StateOwner } = (await import(url.href)) as typeof State;
  const getBounded: typeof StateOwner.prototype.getBounded = Reflect.get(
    StateOwner.prototype,
    "getBounded",
  );
  await f.withAssembly(
    async ({ cli }) => {
      let failed = false;
      const read = spyOn(StateOwner.prototype, "getBounded").mockImplementation(
        function (this: State.StateOwner, ...args) {
          if (
            !failed &&
            args[0]?.[0] === "~builtin/forge-report-observations-v1"
          ) {
            failed = true;
            throw new Error(privateMessage);
          }
          return getBounded.apply(this, args);
        },
      );
      try {
        expect(ok((await cli(issue)).envelope).title).toBe("Existing issue");
        expect(
          failed,
          "R5 the snapshot read reached the injected failure",
        ).toBe(true);
        expect((await cli(["report", "create", related])).exitCode).toBe(0);
      } finally {
        read.mockRestore();
      }
    },
    undefined,
    t.root,
  );
  expect(
    latest(await savedReport(f, key), key)?.value,
    "R5 the next access restores the saved stack at the same revision",
  ).toMatchObject({ stack: { op } });
});

test("R4 populated bounds and private markers survive the bundle and posting journey", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  writeFileSync(
    join(t.root, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        work: {
          source: { builtin: "forge/work" },
          config: { idPrefix: "fixture" },
        },
      },
      mcp: { expose: ["report.show"] },
    }),
  );
  const stack = [
    `Error: ${privateMessage}`,
    `    at ${privateSymbol} (/tmp/${privateFrame}.js:1:2)`,
    ...Array.from(
      { length: 21 },
      (_, i) =>
        `    at ${privateSymbol} (${new URL(module, sourceRoot).href}:${i + 1}:7)`,
    ),
  ].join("\n");
  const raw = `${related} with --token ${privateInput} ${"界".repeat(400)}`;
  const fingerprint = keyFor(`${related} with [redacted] ${"界".repeat(400)}`);
  await f.withAssembly(
    async ({ assembly, cli, options }) => {
      await setLevel(cli, "debug");
      const first = await cli(["report", "create", raw]);
      expect(ok(first.envelope)).toMatchObject({ fingerprint, count: 1 });
      const setting = {
        level: "debug",
        tracker: t.storeId,
        fingerprint,
        issue: t.issue,
      };
      const args = ["report", "configure", "--input"];
      const { approvalReply } =
        await import("../../fixtures/owner-approval.mjs");
      const approval = approvalReply(
        (await cli([...args, JSON.stringify(setting)])).envelope,
      );
      expect(
        (await cli([...args, JSON.stringify({ ...setting, approval })]))
          .exitCode,
      ).toBe(0);
      const issue = ["issue", "show", t.issue];
      const start = Date.now();
      const times = Array.from({ length: 51 }, (_, index) => start + index);
      try {
        for (const at of times) {
          setSystemTime(at);
          expect((await cli(issue)).exitCode).toBe(0);
        }
      } finally {
        setSystemTime();
      }
      expect((await cli(["report", "create", unrelated])).exitCode).toBe(0);
      const control = keyFor(unrelated);
      const controlBundle = record(
        latest(await savedReport(f, control), control)?.value,
      );
      const recent = controlBundle?.recent as {
        op: string;
        status: string;
        at: string;
      }[];
      expect(
        recent.map(({ op, status, at }) => ({ op, status, at })),
        "forge-2368 the ring evicts only the oldest observation",
      ).toEqual(
        times
          .slice(1)
          .map((at) => ({ op, status: "OK", at: new Date(at).toISOString() })),
      );
      expect(controlBundle).toMatchObject({
        omitted: { recent: 1, stack: 0 },
        stack: "unavailable",
      });
      expect((await fail(() => cli(issue), stack)).exitCode).toBe(1);
      const filed = await cli(["report", "create", raw]);
      expect(ok(filed.envelope)).toMatchObject({ fingerprint, count: 2 });
      const saved = await savedReport(f, fingerprint);
      const bundleRow = latest(saved, fingerprint)!;
      const bundle = bundleRow.value as {
        fingerprint: string;
        revision: number;
        recent: { op: string; status: string }[];
        summary: string;
      };
      expect(bundle, "R4 only twenty first-party frames survive").toMatchObject(
        {
          stack: {
            op,
            frames: Array.from({ length: 20 }, (_, i) => frame(i + 1)),
          },
          omitted: { stack: 1 },
          project: "unavailable",
          model: "unavailable",
          thread: "unavailable",
          transcript: "unavailable",
          command: "forge report create [input redacted]",
        },
      );
      expect(
        bundle.recent.length,
        "R4 populated ring is bounded at fifty",
      ).toBeLessThanOrEqual(50);
      expect(
        bundle.recent.length,
        "R4 byte trimming drops old log entries before frames",
      ).toBeLessThan(50);
      expect(bundle.recent.length).toBeGreaterThan(0);
      expect(bundle.recent.at(-1)).toMatchObject({ op, status: "FAIL" });
      expect([...bundle.summary]).toHaveLength(300);
      expect(Buffer.byteLength(JSON.stringify(bundle))).toBeLessThanOrEqual(
        24 * 1024,
      );
      const show = await cli(["report", "show", fingerprint, "--bundle"]);
      expect(show.exitCode).toBe(0);
      const handlers = createMcpHandlers(
        assembly.mcpCatalog,
        assembly.exposure,
        options,
      );
      const reply = await handlers.callTool("report_show", {
        fingerprint,
        bundle: true,
      });
      expect(reply).toEqual(show.envelope);
      const comments = await cli(["issue", "comments", t.issue]);
      const records = ok(comments.envelope).records as {
        value: { body: string };
      }[];
      expect(records.map(({ value }) => value.body)).toEqual([
        briefFor(bundle),
      ]);
      const observed = JSON.stringify([
        saved,
        first,
        filed,
        show,
        reply,
        comments,
      ]);
      for (const marker of [
        privateMessage,
        privateFrame,
        privateSymbol,
        privateInput,
      ])
        expect(
          observed,
          "R4 private marker is absent from every channel",
        ).not.toContain(marker);
      await withDeviceReportState(f.device, async (state) => {
        const owner = (await state.open(true))!;
        owner.put(
          bundleRow.namespace,
          bundleRow.key,
          {
            ...bundle,
            stack: { ...record(record(bundle)?.stack), extra: true },
          },
          { kind: "human", id: "fixture" },
          { expectRevision: bundleRow.revision },
        );
      });
      const refused = await cli(["report", "show", fingerprint, "--bundle"]);
      expect(
        refused.envelope,
        "R8 a populated stack with an extra field is refused",
      ).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: "Stored report bundle is invalid.",
        },
      });

      const trimmedSummary = related + " after more reads";
      const trimmedKey = keyFor(trimmedSummary);
      expect((await fail(() => cli(issue), stack)).exitCode).toBe(1);
      for (let index = 0; index < 49; index += 1)
        expect((await cli(issue)).exitCode).toBe(0);
      expect((await cli(["report", "create", trimmedSummary])).exitCode).toBe(
        0,
      );
      const trimmed = record(
        latest(await savedReport(f, trimmedKey), trimmedKey)?.value,
      );
      const retained = trimmed?.recent as { status: string }[];
      expect(retained.length).toBeGreaterThan(0);
      expect(retained.every((entry) => entry.status === "OK")).toBe(true);
      expect(
        trimmed,
        "R4 a trimmed failure cannot leave its detached stack in the bundle",
      ).toMatchObject({ stack: "unavailable", omitted: { stack: 0 } });
    },
    undefined,
    t.root,
  );
});

test("R5 a diagnostic write failure leaves the explicit filing intact and cannot recurse", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  const url = new URL("core/state/index.js", sourceRoot);
  const { StateOwner } = (await import(url.href)) as typeof State;
  const putMany: typeof StateOwner.prototype.putMany = Reflect.get(
    StateOwner.prototype,
    "putMany",
  );
  await f.withAssembly(
    async ({ cli }) => {
      const issue = ["issue", "show", t.issue];
      const before = await fail(() => cli(issue));
      await setLevel(cli, "debug");
      let attempts = 0;
      const write = spyOn(StateOwner.prototype, "putMany").mockImplementation(
        function (this: State.StateOwner, ...args) {
          if (args[0] === "~builtin/forge-report-observations-v1") {
            attempts += 1;
            throw Error(privateMessage);
          }
          return putMany.apply(this, args);
        },
      );
      try {
        const after = await fail(() => cli(issue));
        expect(
          after,
          "R5 debug observation preserves the public read failure",
        ).toEqual(before);
        expect((await savedReport(f, key)).rows).toEqual([]);
        expect(
          attempts,
          "R5 a failed read never attempts a diagnostic write",
        ).toBe(0);
        const filed = await cli(["report", "create", related]);
        expect(
          filed.exitCode,
          "R5 diagnostic write failure preserves the filing exit",
        ).toBe(0);
        expect(ok(filed.envelope)).toEqual({
          fingerprint: key,
          count: 1,
          promotion: "unpromoted",
        });
        expect(
          attempts,
          "R5 explicit filing attempts one diagnostic write",
        ).toBe(1);
        const saved = await savedReport(f, key);
        expect(saved.rows).toHaveLength(2);
        expect(latest(saved, key)?.value).toMatchObject({ stack: { op } });
      } finally {
        write.mockRestore();
      }
    },
    undefined,
    t.root,
  );
});

test("R5 an uninspectable provider error contributes only the operation status", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  const url = new URL("adapters/node-runtime/isolation.js", sourceRoot);
  const { nodeRunIsolation } = (await import(url.href)) as typeof Isolation;
  const inspectorFailure = "FixtureObserverStackInspectionFailure";
  await f.withAssembly(
    async ({ cli }) => {
      const issue = ["issue", "show", t.issue];
      const before = await fail(() => cli(issue));
      await setLevel(cli, "debug");
      const fault = spyOn(nodeRunIsolation, "open").mockImplementationOnce(
        () => {
          const error = new Error(privateMessage);
          Object.defineProperty(error, "stack", {
            get() {
              Object.assign(error, { code: "E_STACK_INSPECTION" });
              throw new Error(inspectorFailure);
            },
          });
          return Promise.reject(error);
        },
      );
      try {
        expect(
          await cli(issue),
          "R5 stack inspection preserves the public provider failure",
        ).toEqual(before);
      } finally {
        fault.mockRestore();
      }
      expect((await cli(["report", "create", related])).exitCode).toBe(0);
      const saved = await savedReport(f, key);
      const bundle = record(latest(saved, key)?.value);
      expect(bundle?.stack).toBe("unavailable");
      expect(
        bundle?.recent,
        "R5 uninspectable provider error still records the failure status",
      ).toHaveLength(1);
      expect(bundle?.recent).toMatchObject([
        { op, status: "FAIL", code: "BLOCK_EXECUTION_FAILED" },
      ]);
      expect(JSON.stringify(saved)).not.toContain(inspectorFailure);
      expect(JSON.stringify(saved)).not.toContain(privateMessage);
    },
    undefined,
    t.root,
  );
});

test("forge-2362 show accepts both v1 shapes and reports unavailable manifest evidence", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  const emptyKey = keyFor(unrelated);
  await f.withAssembly(
    async ({ cli }) => {
      await setLevel(cli, "debug");
      expect((await cli(["report", "create", unrelated])).exitCode).toBe(0);
      expect((await fail(() => cli(["issue", "show", t.issue]))).exitCode).toBe(
        1,
      );
      expect((await cli(["report", "create", related])).exitCode).toBe(0);
    },
    undefined,
    t.root,
  );
  const empty = latest(await savedReport(f, emptyKey), emptyKey)?.value;
  expect(empty).toMatchObject({ v: 1, recent: [], stack: "unavailable" });
  const populated = latest(await savedReport(f, key), key)?.value;
  expect(populated).toMatchObject({ v: 1, stack: { op } });
  const records = join(f.device, "records.sqlite");
  const before = state(records);
  const captureUrl = new URL("assembly/capture.js", sourceRoot);
  const { blockCapture } = (await import(captureUrl.href)) as typeof Capture;
  const work = resolve(fileURLToPath(new URL("blocks/work/", sourceRoot)));
  const open = blockCapture.open.bind(blockCapture);
  let blocked = true;
  let attempts = 0;
  const manifest = spyOn(blockCapture, "open").mockImplementation((path) => {
    if (blocked && resolve(path) === work) {
      attempts += 1;
      throw new Error("Fixture work manifest unavailable");
    }
    return open(path);
  });
  try {
    await f.withAssembly(async ({ cli }) => {
      const show = (fingerprint: string) =>
        cli(["report", "show", fingerprint, "--bundle"]);
      expect(ok((await show(emptyKey)).envelope).bundle).toEqual(empty);
      const unavailable = await show(key);
      expect(attempts).toBeGreaterThan(0);
      expect(
        unavailable.envelope,
        "forge-2362 an unavailable manifest keeps the saved report readable",
      ).toMatchObject({
        ok: true,
        result: {
          report: { fingerprint: key },
          bundle: null,
          unavailable: "manifest-unavailable",
        },
      });
      blocked = false;
      expect(ok((await show(key)).envelope).bundle).toEqual(populated);
    });
  } finally {
    manifest.mockRestore();
  }
  expect(state(records)).toEqual(before);
});

test("forge-2362 a stale snapshot cannot replace the current snapshot", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  const issue = ["issue", "show", t.issue];
  const snapshot = () =>
    withDeviceReportState(
      f.device,
      async (device) => (await device.open(false))?.list(snapshots)[0],
    );
  await f.withAssembly(
    async ({ cli: older }) => {
      await setLevel(older, "debug");
      expect((await fail(() => older(issue), stackAt(11))).exitCode).toBe(1);
      await f.withAssembly(
        async ({ cli: newer }) => {
          for (const line of [21, 31]) {
            expect(
              (await fail(() => newer(issue), stackAt(line))).exitCode,
            ).toBe(1);
            expect(
              (await newer(["report", "create", unrelated])).exitCode,
            ).toBe(0);
          }
        },
        undefined,
        t.root,
      );
      const current = await snapshot();
      expect(current).toMatchObject({
        revision: 2,
        value: { observed: { stack: { op, frames: [frame(31)] } } },
      });
      expect((await older(["report", "create", related])).exitCode).toBe(0);
      expect(
        await snapshot(),
        "forge-2362 filing from the older ring preserves the current snapshot",
      ).toEqual(current);
    },
    undefined,
    t.root,
  );
  await f.withAssembly(
    async ({ cli }) => {
      const summary = related + " after reopening";
      const reopenedKey = keyFor(summary);
      expect((await cli(["report", "create", summary])).exitCode).toBe(0);
      expect(
        latest(await savedReport(f, reopenedKey), reopenedKey)?.value,
      ).toMatchObject({ stack: { op, frames: [frame(31)] } });
    },
    undefined,
    t.root,
  );
});

test("forge-2366 reports on two projects preserve both snapshots across reopen", async () => {
  using f = reportFixture();
  const projects = [
    [await tracker(f), 11],
    [await tracker(f, replacementId), 21],
  ] as const;
  await f.withAssembly(async ({ cli }) => setLevel(cli, "debug"));
  for (const [project, line] of projects) {
    await f.withAssembly(
      async ({ cli }) => {
        const issue = ["issue", "show", project.issue];
        expect((await fail(() => cli(issue), stackAt(line))).exitCode).toBe(1);
        expect((await cli(["report", "create", unrelated])).exitCode).toBe(0);
      },
      undefined,
      project.root,
    );
  }
  for (const [project, line] of [...projects].reverse()) {
    await f.withAssembly(
      async ({ cli }) => {
        const summary = related + " after reopening " + line;
        const filed = await cli(["report", "create", summary]);
        const fingerprint = String(ok(filed.envelope).fingerprint);
        expect(
          latest(await savedReport(f, fingerprint), fingerprint)?.value,
          `forge-2366 reopening project ${line} recovers its own stack`,
        ).toMatchObject({ stack: { op, frames: [frame(line)] } });
      },
      undefined,
      project.root,
    );
  }
});

const cacheSettingsNamespace = "~builtin/forge-report-settings-v1";
const cacheActor = { kind: "human", id: "report-debug-cache-fixture" } as const;
type CacheLevel = "local" | "debug";

async function writeCacheLevel(device: string, level: CacheLevel) {
  await withDeviceReportState(device, async (state) => {
    const owner = (await state.open(true))!;
    const current = owner.get(cacheSettingsNamespace, "settings");
    owner.put(
      cacheSettingsNamespace,
      "settings",
      { level, links: {} },
      cacheActor,
      { expectRevision: current?.revision ?? 0 },
    );
  });
}

function cacheSignature(path: string) {
  const stat = statSync(path, { bigint: true });
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs];
}

function ageDeviceRecords(device: string) {
  const aged = new Date(Date.now() - 10_000);
  for (const suffix of ["", "-wal"]) {
    const path = join(device, `records.sqlite${suffix}`);
    if (existsSync(path)) utimesSync(path, aged, aged);
  }
}

function writeCacheLevelSql(db: Database, level: CacheLevel) {
  const row = db
    .query(
      "SELECT revision,body FROM state_records WHERE namespace=? AND key=?",
    )
    .get(cacheSettingsNamespace, "settings") as
    { revision: number; body: string } | undefined;
  if (!row) throw new Error("report settings fixture row missing");
  const parsed = record(JSON.parse(row.body));
  if (!parsed) throw new Error("report settings fixture row is not an object");
  const saved = {
    ...parsed,
    revision: row.revision + 1,
    value: { level, links: {} },
    updatedAt: new Date().toISOString(),
    updatedBy: cacheActor,
  };
  db.query(
    "UPDATE state_records SET revision=?,body=? WHERE namespace=? AND key=?",
  ).run(
    saved.revision,
    JSON.stringify(saved),
    cacheSettingsNamespace,
    "settings",
  );
}

function writeCacheLevelExternally(
  root: string,
  device: string,
  level: CacheLevel,
) {
  const script = join(root, "write-report-level.mjs");
  writeFileSync(
    script,
    `import { Database } from "bun:sqlite";
const [path, level] = process.argv.slice(2);
const namespace = "~builtin/forge-report-settings-v1";
const db = new Database(path);
const row = db.query("SELECT revision,body FROM state_records WHERE namespace=? AND key=?").get(namespace, "settings");
if (!row) throw new Error("report settings fixture row missing");
const saved = { ...JSON.parse(row.body), revision: row.revision + 1, value: { level, links: {} }, updatedAt: new Date().toISOString(), updatedBy: { kind: "human", id: "report-debug-cache-fixture" } };
db.query("UPDATE state_records SET revision=?,body=? WHERE namespace=? AND key=?").run(saved.revision, JSON.stringify(saved), namespace, "settings");
db.close();
`,
  );
  const result = spawnSync(
    process.execPath,
    [script, join(device, "records.sqlite"), level],
    { encoding: "utf8" },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
}

async function cacheObservationFactory(device: string, root: string) {
  const reportDebug = (await import(
    new URL("assembly/report-debug.js", sourceRoot).href
  )) as typeof ReportDebug;
  const assemblyState = (await import(
    new URL("assembly/state.js", sourceRoot).href
  )) as typeof AssemblyState;
  return {
    assemblyState,
    observations: reportDebug.reportObservations(device, root),
  };
}

test("forge-2837 a remembered local report setting skips opening the device store", async () => {
  using f = reportFixture();
  await writeCacheLevel(f.device, "local");
  ageDeviceRecords(f.device);
  const { assemblyState, observations } = await cacheObservationFactory(
    f.device,
    f.root,
  );
  const opens = spyOn(assemblyState.LocalState, "deviceRecords");
  try {
    expect(await observations.start(op)).toBeUndefined();
    expect(opens).toHaveBeenCalledTimes(1);
    opens.mockClear();
    expect(await observations.start(op)).toBeUndefined();
    expect(opens).toHaveBeenCalledTimes(0);
  } finally {
    opens.mockRestore();
  }
});

test("forge-2837 debug written outside the process after a remembered local setting captures", async () => {
  using f = reportFixture();
  await writeCacheLevel(f.device, "local");
  ageDeviceRecords(f.device);
  const { observations } = await cacheObservationFactory(f.device, f.root);
  expect(await observations.start(op)).toBeUndefined();
  writeCacheLevelExternally(f.root, f.device, "debug");
  expect(await observations.start(op)).not.toBeUndefined();
});

test("forge-2837 local and debug replacements are each seen", async () => {
  using f = reportFixture();
  await writeCacheLevel(f.device, "local");
  ageDeviceRecords(f.device);
  const { observations } = await cacheObservationFactory(f.device, f.root);
  expect(await observations.start(op)).toBeUndefined();
  writeCacheLevelExternally(f.root, f.device, "debug");
  expect(await observations.start(op)).not.toBeUndefined();
  writeCacheLevelExternally(f.root, f.device, "local");
  expect(await observations.start(op)).toBeUndefined();
  writeCacheLevelExternally(f.root, f.device, "debug");
  expect(await observations.start(op)).not.toBeUndefined();
});

test("forge-2837 a device store created with debug after a remembered miss captures", async () => {
  using f = reportFixture();
  const { observations } = await cacheObservationFactory(f.device, f.root);
  expect(await observations.start(op)).toBeUndefined();
  await writeCacheLevel(f.device, "debug");
  expect(await observations.start(op)).not.toBeUndefined();
});

test("forge-2837 a settings change held only in the write-ahead log captures", async () => {
  using f = reportFixture();
  await writeCacheLevel(f.device, "local");
  const records = join(f.device, "records.sqlite");
  const writer = new Database(records);
  try {
    writer.exec("PRAGMA journal_mode=WAL");
    writeCacheLevelSql(writer, "local");
    expect(existsSync(`${records}-wal`)).toBe(true);
    ageDeviceRecords(f.device);
    const { observations } = await cacheObservationFactory(f.device, f.root);
    expect(await observations.start(op)).toBeUndefined();
    const before = cacheSignature(records);
    writeCacheLevelSql(writer, "debug");
    expect(cacheSignature(records)).toEqual(before);
    expect(await observations.start(op)).not.toBeUndefined();
  } finally {
    writer.close();
  }
});

test("forge-2837 a failed device store read is not remembered", async () => {
  using f = reportFixture();
  await writeCacheLevel(f.device, "local");
  writeFileSync(join(f.device, "records.sqlite"), "not a sqlite store");
  const { assemblyState, observations } = await cacheObservationFactory(
    f.device,
    f.root,
  );
  const opens = spyOn(assemblyState.LocalState, "deviceRecords");
  try {
    expect(await observations.start(op)).toBeUndefined();
    expect(await observations.start(op)).toBeUndefined();
    expect(opens).toHaveBeenCalledTimes(2);
  } finally {
    opens.mockRestore();
  }
});
