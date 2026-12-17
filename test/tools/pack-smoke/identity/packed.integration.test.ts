import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { packedConsumer } from "../../../integration/packed-consumer.ts";
import {
  assertInstalledBuildIdentity,
  assertReviewedBuild,
  probeInstalledBuildIdentity,
} from "../../../../tools/pack-smoke/identity.ts";

const work = mkdtempSync(join(tmpdir(), "forge-installed-identity-"));
const binTarget = "dist/bin/forge.js";
let consumer: string,
  installed: string,
  node: string,
  runId: string | null,
  build: { version: string; commit: string; dirty: boolean },
  cli: { version: string; commit: string; dirty: boolean };
function runNode(args: string[]): string {
  const out = spawnSync(node, args, {
    cwd: consumer,
    encoding: "utf8",
    timeout: 45_000,
    windowsHide: true,
  });
  expect(out.error).toBeUndefined();
  expect(out.status, out.stderr).toBe(0);
  return out.stdout;
}
beforeAll(() => {
  consumer = packedConsumer();
  installed = join(consumer, "node_modules", "@southbrick", "forge");
  build = JSON.parse(
    readFileSync(join(installed, "dist/build.json"), "utf8"),
  ) as typeof build;
  const runtime = Bun.which("node");
  if (!runtime) throw new Error("packed smoke must provide Bun-free Node");
  node = runtime;
  runId =
    process.env.FORGE_PACK_EXPECTED_RUN_ID ?? process.env.GITHUB_RUN_ID ?? null;
  cli = probeInstalledBuildIdentity(runNode, installed, binTarget, {
    version: build.version,
    commit: build.commit,
    runId,
  }) as typeof cli;
}, 30_000);
afterAll(() => rmSync(work, { recursive: true, force: true }), 30_000);

for (const [field, value] of [
  ["version", "wrong-version"],
  ["commit", "f".repeat(40)],
  ["dirty", true],
  ["runId", "wrong-run"],
  ["missingRunId", null],
  ["missing", null],
] as const) {
  test(`installed identity rejects a substituted ${field}`, async () => {
    const row = mkdtempSync(join(work, `fault-${field}-`));
    try {
      if (field === "commit" || field === "dirty") {
        const { version, commit } = build;
        expect(() => assertReviewedBuild(cli, version, commit)).not.toThrow();
        const faulted = { ...cli, [field]: value };
        expect(() => assertReviewedBuild(faulted, version, commit)).toThrow(
          "installed build identity",
        );
        const source = readFileSync(
          resolve(
            import.meta.dirname,
            "../../../../tools/pack-smoke/identity.ts",
          ),
          "utf8",
        );
        const at = source.indexOf("export function assertReviewedBuild");
        const removed =
          source.slice(0, at) +
          source
            .slice(at)
            .replace(/ {2}assert\.deepEqual\([\s\S]*?\n {2}\);/, "");
        expect(removed).not.toBe(source);
        const mutant = join(row, "identity.ts");
        writeFileSync(mutant, removed);
        const unguarded = (await import(
          pathToFileURL(mutant).href
        )) as typeof import("../../../../tools/pack-smoke/identity.ts");
        expect(() =>
          unguarded.assertReviewedBuild(faulted, version, commit),
        ).not.toThrow();
        return;
      }
      if (
        field === "runId" ||
        field === "missingRunId" ||
        field === "missing"
      ) {
        const { version, commit, dirty } = build;
        const identity = { version, commit, dirty };
        expect(() =>
          assertInstalledBuildIdentity(installed, identity, runId),
        ).not.toThrow();
        mkdirSync(join(row, "dist"));
        if (field !== "missing")
          writeFileSync(
            join(row, "dist/build.json"),
            JSON.stringify(
              field === "missingRunId"
                ? { version, commit, dirty: false }
                : { ...build, runId: value },
            ),
          );
        const expectedRun = field === "missingRunId" ? "12345" : runId;
        expect(() =>
          assertInstalledBuildIdentity(row, identity, expectedRun),
        ).toThrow(field === "missing" ? "ENOENT" : "installed build identity");
        const source = readFileSync(
          resolve(
            import.meta.dirname,
            "../../../../tools/pack-smoke/identity.ts",
          ),
          "utf8",
        );
        const removed = source.replace(
          / {2}assert\.deepEqual\([\s\S]*?\n {2}\);/,
          "",
        );
        expect(removed).not.toBe(source);
        const mutant = join(row, "identity.ts");
        writeFileSync(mutant, removed);
        const unguarded = (await import(
          pathToFileURL(mutant).href
        )) as typeof import("../../../../tools/pack-smoke/identity.ts");
        expect(() =>
          unguarded.assertInstalledBuildIdentity(row, identity, expectedRun),
        ).not.toThrow();
        return;
      }
      const preload = join(row, "identity-fault.mjs");
      writeFileSync(
        preload,
        `
        const write = process.stdout.write;
        process.stdout.write = function (chunk, ...args) {
          if (process.argv.at(-2) === '--version' && process.argv.at(-1) === '--json') {
            const identity = JSON.parse(String(chunk));
            identity[${JSON.stringify(field)}] = ${JSON.stringify(value)};
            chunk = JSON.stringify(identity) + String.fromCharCode(10);
          }
          return write.call(this, chunk, ...args);
        };
      `,
      );
      expect(() =>
        probeInstalledBuildIdentity(
          (args) => runNode(["--import", pathToFileURL(preload).href, ...args]),
          installed,
          binTarget,
          { version: build.version, commit: build.commit, runId },
        ),
      ).toThrow("installed build identity must match the reviewed clean build");
    } finally {
      rmSync(row, { recursive: true, force: true });
    }
  }, 60_000);
}
