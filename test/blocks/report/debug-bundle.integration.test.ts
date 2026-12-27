import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { initProjectManifest } from "../../../src/assembly/project-manifest.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { recordOccurrence } from "../../../src/blocks/report/store.ts";
import { jsonEqual } from "../../../src/contract/schema.ts";
import type * as State from "../../../src/core/state/index.ts";
import { record } from "../../../src/surface/dispatch.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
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

for (const [kind, surrogate] of [
  ["high", 0xd800],
  ["low", 0xdc00],
] as const) {
  for (const [position, prefix] of [
    ["before", "Open "],
    ["after", "Open " + "a".repeat(300)],
  ] as const) {
    test(`refuses an isolated ${kind} surrogate ${position} the summary boundary`, async () => {
      using f = reportFixture();
      await f.withAssembly(async ({ cli }) => {
        await setLevel(cli, "debug");
        const before = await savedReport(f);
        const message = prefix + String.fromCharCode(surrogate) + " now";
        const { envelope } = await cli([
          "report",
          "create",
          "--input",
          JSON.stringify({ message }),
        ]);
        expect({ envelope, state: await savedReport(f) }).toEqual({
          envelope: {
            ok: false,
            op: "report.create",
            status: "FAIL",
            error: {
              code: "INPUT_INVALID",
              message: "Could not file a device report.",
              retry: "never",
              disposition: { retry: "unsafe" },
            },
            warnings: [],
          },
          state: before,
        });
      });
    }, 30_000);
  }
}

test("files an astral character at the summary boundary", async () => {
  using f = reportFixture();
  const summary = "Open " + "a".repeat(294) + "🚀";
  const message = summary + " now";
  const key = keyFor(message);
  await f.withAssembly(async ({ cli }) => {
    await setLevel(cli, "debug");
    const { envelope } = await cli([
      "report",
      "create",
      "--input",
      JSON.stringify({ message }),
    ]);
    expect(ok(envelope)).toMatchObject({ fingerprint: key, count: 1 });
    const saved = await savedReport(f, key);
    expect(saved.row?.value).toMatchObject({ summary });
    expect(latest(saved, key)?.value).toMatchObject({ summary });
  });
}, 30_000);

test("R4 redacts underscore-leading paths from the occurrence, bundle, events and replies", async () => {
  using f = reportFixture();
  const path = "_privateFixture/log.txt";
  const message = `Cannot open ${path}`;
  const redacted = "Cannot open [redacted]";
  const key = keyFor(redacted);
  writeFileSync(
    f.config,
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {},
      mcp: { expose: ["report.create"] },
    }),
  );
  await f.withAssembly(async ({ assembly, cli, options }) => {
    await setLevel(cli, "debug");
    const cliReply = await cli(["report", "create", message]);
    const handlers = createMcpHandlers(
      assembly.mcpCatalog,
      assembly.exposure,
      options,
    );
    const mcpReply = await handlers.callTool("report_create", { message });
    const first = ok(cliReply.envelope);
    expect(mcpReply).toMatchObject({
      ok: true,
      result: { fingerprint: first.fingerprint, count: 2 },
    });
    const saved = await savedReport(f, String(first.fingerprint));
    expect(saved.rows).toHaveLength(2);
    expect(saved.events).toHaveLength(4);
    expect(
      JSON.stringify([saved.rows, saved.events]),
      "R4 persisted report records redact the underscore-leading path",
    ).not.toContain(path);
    expect(first.fingerprint).toBe(key);
    expect(saved.row).toMatchObject({
      revision: 2,
      value: { fingerprint: key, summary: redacted },
    });
    expect(latest(saved, key)).toMatchObject({
      revision: 2,
      value: { fingerprint: key, summary: redacted },
    });
    for (const event of saved.events)
      expect(event.data).toMatchObject({ fingerprint: key, summary: redacted });
    expect(JSON.stringify([cliReply, mcpReply])).not.toContain(path);
  });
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
  initProjectManifest(f.root);
  await f.withAssembly(async ({ call, cli }) => {
    const { digest, blockId } = ok(
      await call("block.add", { path: "./probe" }),
    );
    expect(blockId).toBe("acme/report");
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

test.each([
  "lookup",
  "transaction",
  "acknowledgement",
  "competing rollback",
] as const)(
  "R3 preserves filing through a bundle %s failure",
  async (fault) => {
    using f = reportFixture();
    await f.withAssembly(async ({ cli }) => {
      await setLevel(cli, "debug");
      expect(
        ok((await cli(["report", "create", summary])).envelope).count,
      ).toBe(1);
    });
    const before = await savedReport(f);
    expect(latest(before)).toMatchObject({ revision: 1 });
    const module = pathToFileURL(
      resolve(import.meta.dirname, "../../../dist/src/core/state/index.js"),
    );
    const { StateOwner } = (await import(module.href)) as typeof State;
    const get = Reflect.get(StateOwner.prototype, "get");
    const putMany = Reflect.get(StateOwner.prototype, "putMany");
    const failure = new Error("Injected bundle-only failure");
    const key = bundleKey(fingerprint);
    let injections = 0;
    let rolledBack: unknown;
    const competing = fault === "competing rollback";
    const rivalState = competing
      ? LocalState.deviceRecords(f.device)
      : undefined;
    const rival = await rivalState?.open(true);
    const now = Date.now;
    const at = now();
    let successes = 1;
    let identical = false;
    StateOwner.prototype.get = function (ns, requested) {
      if (fault === "lookup" && ns === namespace && requested === key) {
        injections++;
        throw failure;
      }
      return get.call(this, ns, requested);
    };
    StateOwner.prototype.putMany = function (ns, entries, actor, options) {
      if (ns !== namespace || !entries.some((entry) => entry.key === key))
        return putMany.call(this, ns, entries, actor, options);
      if (fault === "transaction" || competing) {
        try {
          return putMany.call(this, ns, entries, actor, {
            ...options,
            admit: (records, events) => {
              options?.admit?.(records, events);
              injections++;
              throw failure;
            },
          });
        } catch (error) {
          rolledBack = get.call(this, ns, fingerprint);
          if (rival && error === failure) {
            recordOccurrence(
              { message: summary, op: "report.create" },
              {
                crypto: {
                  sha256: (text) =>
                    createHash("sha256").update(text).digest("hex"),
                },
                state: {
                  ...rival.client(ns, actor),
                  host: {
                    labels: [],
                    context: {
                      forgeVersion: version,
                      os: process.platform,
                      harness: "cli",
                    },
                    now: () => at,
                  },
                },
              },
            );
            successes++;
            const prepared = entries.find(
              ({ key }) => key === fingerprint,
            )?.value;
            identical = jsonEqual(rival.get(ns, fingerprint)?.value, prepared);
          }
          throw error;
        }
      }
      const written = putMany.call(this, ns, entries, actor, options);
      if (fault === "acknowledgement") {
        injections++;
        throw failure;
      }
      return written;
    };
    try {
      if (competing) Date.now = () => at;
      await f.withAssembly(async ({ cli }) => {
        const result = await cli(["report", "create", summary]);
        expect(injections).toBe(1);
        if (fault === "transaction") expect(rolledBack).toEqual(before.row);
        if (competing) {
          expect(rolledBack).toEqual(before.row);
          expect(
            identical,
            "both owners prepared the same occurrence value",
          ).toBe(true);
          if (result.envelope.ok) successes++;
        } else if (fault === "acknowledgement") {
          expect(
            result.envelope,
            "R3 filing reports failure after a lost acknowledgement",
          ).toMatchObject({
            ok: false,
            error: { message: "Could not file a device report." },
          });
        } else {
          expect(
            result.envelope,
            "R3 filing succeeds despite bundle-only failure",
          ).toMatchObject({
            ok: true,
            result: { fingerprint, count: 2, promotion: "unpromoted" },
          });
        }
      });
    } finally {
      StateOwner.prototype.get = get;
      StateOwner.prototype.putMany = putMany;
      Date.now = now;
      await rivalState?.close();
    }
    const after = await savedReport(f);
    expect(after.row).toMatchObject({ revision: 2, value: { count: 2 } });
    const occurrenceEvents = after.events.filter(
      (event) => event.key === fingerprint,
    );
    expect(occurrenceEvents.map((event) => event.revision)).toEqual([1, 2]);
    if (competing) {
      expect(successes, "R3 successful filings match occurrence events").toBe(
        occurrenceEvents.length,
      );
      expect(after.row?.value).toMatchObject({ count: successes });
    }
    if (fault === "acknowledgement") {
      expect(latest(after)).toMatchObject({ revision: 2 });
      expect(after.events).toHaveLength(4);
    } else {
      expect(latest(after)).toEqual(latest(before));
      expect(after.events.slice(0, -1)).toEqual([...before.events]);
      expect(after.events.at(-1)).toMatchObject({
        key: fingerprint,
        revision: 2,
      });
    }
  },
);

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
