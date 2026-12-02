import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as State from "../../../src/core/state/index.ts";
import { record } from "../../../src/surface/dispatch.ts";
import { version } from "../../../src/version.ts";
import { bundleKey, latest, savedReport, setLevel } from "./debug-fixtures.ts";
import { reportFixture, withDeviceReportState } from "./fixtures.ts";
import {
  fingerprint,
  keyFor,
  namespace,
  ok,
  stageProbe,
  summary,
} from "./probes.ts";

setDefaultTimeout(30_000);

test("R3 approved debug saves a versioned bundle beside each revision", async () => {
  using f = reportFixture();
  using local = reportFixture();
  await local.withAssembly(async ({ call }) => {
    expect(ok(await call("report.create", { message: summary }))).toStrictEqual(
      {
        fingerprint,
        count: 1,
        promotion: "unpromoted",
      },
    );
  });
  const control = await savedReport(local);
  expect(control.rows.map(({ key }) => key)).toEqual([fingerprint]);
  expect(control.events).toHaveLength(1);
  for (const count of [1, 2]) {
    await f.withAssembly(async ({ cli }) => {
      if (count === 1) await setLevel(cli, "debug");
      const result = await cli(["report", "create", summary]);
      expect(ok(result.envelope)).toStrictEqual({
        fingerprint,
        count,
        promotion: "unpromoted",
      });
    });
    const saved = await savedReport(f);
    const occurrence = record(saved.row?.value);
    expect(saved.row).toMatchObject({
      revision: count,
      value: { count, fingerprint, summary },
    });
    expect(
      latest(saved),
      "R3 latest bundle exists at the occurrence revision",
    ).toMatchObject({
      revision: count,
      value: {
        v: 1,
        fingerprint,
        revision: count,
        count,
        capturedAt: occurrence?.lastSeen,
        summary,
      },
    });
    expect(saved.rows).toHaveLength(2);
    expect(saved.events).toHaveLength(2 * count);
    const recent = saved.events.slice(-2);
    expect(recent.find(({ key }) => key === fingerprint)).toMatchObject({
      revision: count,
      data: saved.row?.value,
    });
    expect(
      recent.find(({ key }) => key === bundleKey(fingerprint)),
    ).toMatchObject({
      revision: count,
      data: latest(saved)?.value,
    });
    if (count === 2) {
      const first = record(
        saved.events.find(({ key }) => key === fingerprint)?.data,
      );
      expect(occurrence?.firstSeen).toBe(first?.firstSeen);
      expect(String(occurrence?.lastSeen) >= String(first?.lastSeen)).toBe(
        true,
      );
    }
  }
  const beforeOff = latest(await savedReport(f));
  await f.withAssembly(async ({ cli }) => {
    await setLevel(cli, "local");
    expect(ok((await cli(["report", "create", summary])).envelope).count).toBe(
      3,
    );
  });
  const off = await savedReport(f);
  expect(off.row?.revision).toBe(3);
  expect(latest(off)).toEqual(beforeOff);
  expect(off.events).toHaveLength(5);
});

test("R4 stores only the allowlisted, redacted bundle fields and clips the summary by code points", async () => {
  using f = reportFixture();
  const project = "FixturePrivateProject";
  const credential = "FixturePrivateCredential";
  const metadata = "FixtureRawMetadata";
  const raw = `Open ${project} with --token ${credential} ${"界".repeat(400)}`;
  const redacted = `Open [redacted] with [redacted] ${"界".repeat(400)}`;
  const key = keyFor(redacted);
  writeFileSync(
    join(f.root, ".forge/project.json"),
    JSON.stringify({
      schema: 1,
      id: "ce007900-cb3c-49ac-876e-6aedc4c8bfd6",
      name: project,
    }),
  );
  await f.withAssembly(
    async ({ cli }) => {
      await setLevel(cli, "debug");
      const refused = await cli([
        "report",
        "create",
        "--input",
        JSON.stringify({
          message: raw,
          model: metadata,
          transcript: `/tmp/${metadata}`,
          stack: metadata,
          thread: metadata,
        }),
      ]);
      expect(refused.envelope).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID" },
      });
      const reply = await cli(["report", "create", raw, "--kind", "bug"]);
      expect(ok(reply.envelope)).toEqual({
        fingerprint: key,
        count: 1,
        promotion: "unpromoted",
      });
      const saved = await savedReport(f, key);
      const value = latest(saved, key)?.value;
      const { commit } = JSON.parse(
        readFileSync(
          new URL("../../../dist/build.json", import.meta.url),
          "utf8",
        ),
      ) as { commit: unknown };
      expect(commit).toMatch(/^[a-f0-9]{40}$/u);
      expect(
        value,
        "R4 stored bundle contains only allowed fields",
      ).toStrictEqual({
        v: 1,
        fingerprint: key,
        revision: 1,
        count: 1,
        capturedAt: record(saved.row?.value)?.lastSeen,
        summary: Array.from(redacted).slice(0, 300).join(""),
        command: "forge report create [input redacted] --kind [input redacted]",
        stack: "unavailable",
        recent: [],
        omitted: { stack: 0, recent: 0 },
        build: {
          forge: version,
          sha: commit,
          node: process.versions.node,
          bun: process.versions.bun ?? "unavailable",
        },
        project: "[redacted]",
        timings: [],
        model: "unavailable",
        thread: "unavailable",
        transcript: "unavailable",
      });
      const outbound = JSON.stringify([refused, reply, saved]);
      for (const marker of [
        project,
        credential,
        metadata,
        basename(f.home),
        f.root,
      ])
        expect(outbound).not.toContain(marker);
      expect(
        Buffer.byteLength(JSON.stringify(value), "utf8"),
      ).toBeLessThanOrEqual(24 * 1024);
    },
    {
      env: {
        HOME: f.home,
        USERPROFILE: f.home,
        T3CODE_THREAD_ID: metadata,
        FORGE_MODEL: metadata,
      },
    },
  );
});

test("R2 an admitted report copy cannot read or overwrite a renamed built-in's latest bundle", async () => {
  using f = reportFixture();
  stageProbe(f.root, "probe", "Separate report copy");
  f.configure({
    report: {
      source: { builtin: "forge/report" },
      rename: { report: "feedback" },
    },
    probe: { source: { path: "./probe" }, rename: { report: "probe" } },
  });
  await f.withAssembly(async ({ call, cli }) => {
    const { digest, blockId } = ok(
      await call("block.add", { path: "./probe" }),
    );
    expect(blockId).toBe("forge/report");
    ok(await call("block.admit", { digest }));
    ok(await call("config.grant", { digest, effects: ["report:write"] }));
    await setLevel(cli, "debug", "feedback");
    expect(
      ok((await cli(["feedback", "create", summary])).envelope).fingerprint,
    ).toBe(fingerprint);
    const key = bundleKey(fingerprint);
    const before = await savedReport(f);
    expect(
      latest(before),
      "renamed shipped filing saves the protected bundle",
    ).toBeDefined();
    expect(ok(await call("probe.create", { key }))).toMatchObject({
      host: false,
      row: null,
      list: [],
      range: [],
      history: [],
      events: [],
    });
    ok(await call("probe.save", { key, row: { v: 999 } }));
    expect(ok(await call("probe.create", { key }))).toMatchObject({
      host: false,
      row: { v: 999, summary: "Separate report copy" },
    });
    expect(await savedReport(f)).toEqual(before);
  });
});

test("R3 corrupt prior occurrence leaves the occurrence and latest bundle untouched", async () => {
  using f = reportFixture();
  await f.withAssembly(async ({ cli }) => {
    await setLevel(cli, "debug");
    expect(ok((await cli(["report", "create", summary])).envelope).count).toBe(
      1,
    );
  });
  await withDeviceReportState(f.device, async (state) => {
    const owner = (await state.open(true))!;
    owner.put(
      namespace,
      fingerprint,
      { count: -1 },
      { kind: "human", id: "report-fixture" },
      { expectRevision: 1 },
    );
  });
  const before = await savedReport(f);
  expect(
    latest(before),
    "existing debug bundle survives occurrence rejection",
  ).toBeDefined();
  await f.withAssembly(async ({ cli }) => {
    const failure = await cli(["report", "create", summary]);
    expect(failure.envelope).toMatchObject({
      ok: false,
      error: { message: "Could not file a device report." },
      warnings: [],
    });
  });
  expect(await savedReport(f)).toEqual(before);
});

test("R3 a stale bundle revision rolls back its occurrence update before core fallback", async () => {
  using f = reportFixture();
  await f.withAssembly(async ({ cli }) => {
    await setLevel(cli, "debug");
    expect(ok((await cli(["report", "create", summary])).envelope).count).toBe(
      1,
    );
  });
  const before = await savedReport(f);
  expect(
    latest(before),
    "a real bundle precedes the induced CAS conflict",
  ).toBeDefined();
  const module = pathToFileURL(
    resolve(import.meta.dirname, "../../../dist/src/core/state/index.js"),
  );
  const { StateOwner } = (await import(module.href)) as typeof State;
  const putMany = Reflect.get(StateOwner.prototype, "putMany");
  let occurrenceAtRollback: unknown;
  StateOwner.prototype.putMany = function (ns, entries, actor, options) {
    if (
      ns !== namespace ||
      !entries.some(({ key }) => key === bundleKey(fingerprint))
    )
      return putMany.call(this, ns, entries, actor, options);
    try {
      return putMany.call(
        this,
        ns,
        entries.map((entry) =>
          entry.key === bundleKey(fingerprint)
            ? { ...entry, expectRevision: 0 }
            : entry,
        ),
        actor,
        options,
      );
    } catch (error) {
      occurrenceAtRollback = this.get(namespace, fingerprint);
      throw error;
    }
  };
  try {
    await f.withAssembly(async ({ cli }) => {
      const result = await cli(["report", "create", summary]);
      expect(ok(result.envelope)).toStrictEqual({
        fingerprint,
        count: 2,
        promotion: "unpromoted",
      });
    });
  } finally {
    StateOwner.prototype.putMany = putMany;
  }
  const after = await savedReport(f);
  expect(
    occurrenceAtRollback,
    "bundle CAS refusal rolls back the batch",
  ).toEqual(before.row);
  expect(after.row?.revision).toBe(2);
  expect(latest(after)).toEqual(latest(before));
  expect(after.events).toHaveLength(3);
});
