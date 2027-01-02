import assert from "node:assert/strict";
import { test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { fullTierJobNames, macJobNames } from "../../tools/ci/full-tier.ts";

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
      "runs-on"?: string;
      strategy?: {
        matrix: { include?: Record<string, string>[]; os?: string[] };
      };
    }
  >;
};

test("the nightly run calls the reusable CI workflow for macOS only at 20:30 UTC", () => {
  assert.deepEqual(nightly, {
    name: "Nightly Mac run",
    on: { schedule: [{ cron: "30 20 * * *" }] },
    permissions: { contents: "read" },
    jobs: {
      mac: {
        permissions: { contents: "read", actions: "read" },
        uses: "./.github/workflows/ci.yml",
        with: { run: "mac" },
      },
    },
  });
}, 1_000);

test("a full run started by hand offers no options, and a called run must name its kind", () => {
  assert.ok(Object.hasOwn(ci.on, "workflow_dispatch"));
  assert.equal(ci.on.workflow_dispatch, null);
  assert.deepEqual(ci.on.workflow_call, {
    inputs: {
      run: {
        description: "Scheduled run to select, mac or packages",
        required: true,
        type: "string",
      },
    },
  });
}, 1_000);

test("full CI check names match the release proof contract", () => {
  assert.match(
    ci.jobs["verify-windows"]?.name ?? "",
    /^Verify \(windows-latest, Node 24, /,
  );
  const names = Object.entries(ci.jobs).flatMap(([id, job]) => {
    if (id === "changes") return [];
    if (["verify-pr", "verify-packed-pr"].includes(id)) {
      assert.match(job.if ?? "", /^github\.event_name == 'pull_request' && /);
      return [];
    }
    if (id === "ci-gate") {
      assert.equal(
        job.name,
        "CI Gate${{ ((github.event_name == 'pull_request' && github.base_ref == 'dev') || (github.event_name == 'push' && github.ref == 'refs/heads/dev')) && ' (dev)' || '' }}",
      );
      return ["CI Gate"];
    }
    const matrix = job.strategy?.matrix;
    const rows = matrix?.include ?? matrix?.os?.map((os) => ({ os })) ?? [{}];
    return rows.map((row: Record<string, string>) => {
      return job.name
        .replace(
          "${{ needs.changes.outputs.tier == 'quick' && 'Quick' || 'Structure guards' }}",
          "Structure guards",
        )
        .replace(
          /\$\{\{ matrix\.(\w+) \}\}/g,
          (_, key: string) => row[key] ?? "",
        );
    });
  });
  assert.deepEqual(names.sort(), [...fullTierJobNames].sort());
}, 1_000);

test("macJobNames matches every macos-latest job in ci.yml", () => {
  const macNames = Object.entries(ci.jobs).flatMap(([id, job]) => {
    if (["changes", "ci-gate", "verify-pr", "verify-packed-pr"].includes(id))
      return [];
    const matrix = job.strategy?.matrix;
    const rows = matrix?.include ?? matrix?.os?.map((os) => ({ os })) ?? [{}];
    return rows.flatMap((row: Record<string, string>) => {
      const runner =
        job["runs-on"] === "${{ matrix.os }}"
          ? row.os
          : job["runs-on"] === "${{ matrix.runner }}"
            ? row.runner
            : job["runs-on"];
      if (runner !== "macos-latest") return [];
      return [
        job.name.replace(
          /\$\{\{ matrix\.(\w+) \}\}/g,
          (_, key: string) => row[key] ?? "",
        ),
      ];
    });
  });
  assert.deepEqual([...macJobNames].sort(), macNames.sort());
  for (const name of macJobNames) assert.ok(fullTierJobNames.includes(name));
}, 1_000);
