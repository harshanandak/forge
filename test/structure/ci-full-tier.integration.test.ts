import assert from "node:assert/strict";
import { test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { fullTierJobNames } from "../../tools/ci/full-tier.ts";
import { nativeTargetMatrix } from "../../tools/release/native-packages.ts";

const workflows = new URL("../../.github/workflows/", import.meta.url);
const nightly: unknown = parse(
  readFileSync(new URL("ci-macos-nightly.yml", workflows), "utf8"),
);
const ci = parse(readFileSync(new URL("ci.yml", workflows), "utf8"), {
  maxAliasCount: 200,
}) as {
  on: Record<string, unknown>;
  jobs: Record<
    string,
    {
      name: string;
      if?: string;
      strategy?: {
        matrix: { include?: Record<string, string>[]; os?: string[] };
      };
    }
  >;
};

test("nightly calls the reusable CI workflow at 03:17 UTC", () => {
  assert.deepEqual(nightly, {
    name: "Nightly full verification",
    on: { schedule: [{ cron: "17 3 * * *" }] },
    permissions: { contents: "read" },
    jobs: { nightly: { uses: "./.github/workflows/ci.yml" } },
  });
  assert.equal(ci.on.workflow_call, null);
}, 1_000);

test("full CI check names match the release proof contract", () => {
  assert.match(
    ci.jobs["verify-windows"]?.name ?? "",
    /^Verify \(windows-latest, Node 24, /,
  );
  const names = Object.entries(ci.jobs).flatMap(([id, job]) => {
    if (id === "changes") return [];
    if (id === "pr-title" || id === "verify-pr") {
      assert.match(job.if ?? "", /^github\.event_name == 'pull_request' && /);
      return [];
    }
    const matrix = job.strategy?.matrix as
      { include?: Record<string, string>[]; os?: string[] } | undefined;
    const rows =
      id === "native-packages"
        ? nativeTargetMatrix
        : (matrix?.include ?? matrix?.os?.map((os) => ({ os })) ?? [{}]);
    return rows.map((row: Record<string, string>) => {
      const suffix = row.suite === "all" ? "" : `, ${row.suite}`;
      const shard = row.shard ? `, shard ${row.shard}` : "";
      return job.name
        .replace(
          "${{ needs.changes.outputs.tier == 'quick' && 'Quick' || 'Structure guards' }}",
          "Structure guards",
        )
        .replace(
          "${{ matrix.suite != 'all' && format(', {0}', matrix.suite) || '' }}",
          suffix,
        )
        .replace(
          "${{ matrix.shard && format(', shard {0}', matrix.shard) || '' }}",
          shard,
        )
        .replace(
          /\$\{\{ matrix\.(\w+) \}\}/g,
          (_, key: string) => row[key] ?? "",
        )
        .trimEnd();
    });
  });
  assert.deepEqual(names.sort(), [...fullTierJobNames].sort());
}, 1_000);
