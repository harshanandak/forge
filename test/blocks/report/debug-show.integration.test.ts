import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  briefFor,
  bundleKey,
  latest,
  savedReport,
  setLevel,
} from "./debug-fixtures.ts";
import {
  readDeviceReport,
  reportFixture,
  withDeviceReportState,
} from "./fixtures.ts";
import { fingerprint, keyFor, namespace, ok, summary } from "./probes.ts";

test("R8 returns the saved bundle and brief without writing device or project state", async () => {
  using f = reportFixture();
  await f.withAssembly(async ({ cli }) => {
    await setLevel(cli, "debug");
    expect((await cli(["report", "create", summary])).exitCode).toBe(0);
    await setLevel(cli, "local");
    expect((await cli(["report", "create", summary])).exitCode).toBe(0);
  });
  const saved = await savedReport(f);
  const bundle = latest(saved)?.value as {
    fingerprint: string;
    revision: number;
  };
  const postingNamespace = "~builtin/forge-report-posting-v1";
  const read = (ns: string) => readDeviceReport(f.device, ns, fingerprint);
  const before = await Promise.all([
    read(postingNamespace),
    read("~builtin/forge-report-settings-v1"),
  ]);
  await f.withAssembly(async ({ cli }) => {
    const shown = await cli(["report", "show", fingerprint, "--bundle"]);
    expect(shown.exitCode, "R8 show succeeds").toBe(0);
    const result = ok(shown.envelope);
    expect(result.bundle).toEqual(bundle);
    expect(result).toMatchObject({
      report: { fingerprint, summary, count: 2 },
      brief: briefFor(bundle),
      posting: "unlinked",
    });
    expect(shown.envelope.warnings).toEqual([]);
    expect(ok((await cli(["report", "show", fingerprint])).envelope)).toEqual({
      report: result.report,
    });
  });
  expect(await savedReport(f)).toEqual(saved);
  expect(
    await Promise.all([
      read(postingNamespace),
      read("~builtin/forge-report-settings-v1"),
    ]),
  ).toEqual(before);
  expect(existsSync(join(f.root, ".forge/state.sqlite"))).toBe(false);
}, 30_000);

test("R8 unknown, malformed, legacy, missing and corrupt records have fixed outcomes", async () => {
  using f = reportFixture();
  await f.withAssembly(async ({ cli }) => {
    const show = (key: string) => cli(["report", "show", key, "--bundle"]);
    for (const [key, code] of [
      [fingerprint, "NOT_FOUND"],
      ["FixtureInvalidFingerprint", "INPUT_INVALID"],
      [fingerprint + "\n", "INPUT_INVALID"],
    ]) {
      const result = await show(key!);
      expect(
        result.envelope,
        "R8 refusal has a fixed error code",
      ).toMatchObject({ ok: false, error: { code }, warnings: [] });
      expect(JSON.stringify(result.envelope)).not.toContain(
        "FixtureInvalidFingerprint",
      );
    }
    expect(existsSync(join(f.device, "records.sqlite"))).toBe(false);
    const legacy = "Legacy local report";
    const key = keyFor(legacy);
    expect((await cli(["report", "create", legacy])).exitCode).toBe(0);
    expect(ok((await show(key)).envelope)).toMatchObject({
      report: { fingerprint: key, summary: legacy, count: 1 },
      bundle: null,
      unavailable: "no-bundle",
    });
    await setLevel(cli, "debug");
    expect((await cli(["report", "create", summary])).exitCode).toBe(0);
    const saved = await savedReport(f);
    const bundle = latest(saved)?.value as object;
    for (const corrupt of [
      { ...bundle, extra: "FixturePrivateStoredValue" },
      { ...bundle, fingerprint: key },
      { ...bundle, stack: { op: "FixturePrivateStoredValue", frames: [] } },
      { ...bundle, summary: "a".repeat(25 * 1024) },
    ]) {
      await withDeviceReportState(f.device, async (state) => {
        const owner = (await state.open(true))!;
        owner.put(
          namespace,
          bundleKey(fingerprint),
          corrupt,
          {
            kind: "human",
            id: "fixture",
          },
          {
            expectRevision: owner.get(namespace, bundleKey(fingerprint))!
              .revision,
          },
        );
      });
      const result = await show(fingerprint);
      expect(result.envelope).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: "Stored report bundle is invalid.",
        },
        warnings: [],
      });
      expect(JSON.stringify(result.envelope)).not.toContain(
        "FixturePrivateStoredValue",
      );
    }
    await withDeviceReportState(f.device, async (state) => {
      const owner = (await state.open(true))!;
      const key = bundleKey(fingerprint);
      owner.delete(
        namespace,
        key,
        { kind: "human", id: "fixture" },
        {
          expectRevision: owner.get(namespace, key)!.revision,
        },
      );
    });
    expect(ok((await show(fingerprint)).envelope)).toMatchObject({
      report: { fingerprint },
      bundle: null,
      unavailable: "no-bundle",
    });
  });
}, 30_000);
