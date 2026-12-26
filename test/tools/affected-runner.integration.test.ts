import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  execFileSync,
  spawnSync,
  type SpawnSyncReturns,
} from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { inventoryDependencies } from "../../tools/ci/affected-dependencies.ts";
import {
  CHANGE_MANIFEST_MAX_BYTES,
  classifyChangeManifest,
  type ChangeManifest,
} from "../../tools/ci/change-scope.ts";
import { NO_BACKGROUND_WORKTREE_PRUNE } from "../support/git-history.ts";

const runner = resolve(import.meta.dir, "../../tools/ci/test-shards.ts");
const scripts = (
  JSON.parse(
    readFileSync(resolve(import.meta.dir, "../../package.json"), "utf8"),
  ) as {
    scripts: Record<string, string>;
  }
).scripts;
const unit = "test/cloud/v3-capacity-admission.test.ts";
const unusual = `test/argv ;$[marker]${process.platform === "win32" ? "" : "\nnext"}.integration.test.ts`;
const serial = "test/adapters/process/windows-spawn-speed.integration.test.ts";
const movedSerial = "test/moved/windows-spawn-speed.integration.test.ts";
const extra = "test/extra.test.ts";
const omitted = "test/omitted.test.ts";
const provider = "src/blocks/provider/value.ts";
const bridge = "src/blocks/consumer/value.ts";

function seal({ digest: _digest, ...payload }: ChangeManifest): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex");
  return JSON.stringify({ ...payload, digest });
}

function checkoutWriter(work: string) {
  return (path: string, content: string | Buffer) => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
  };
}

function createSeed(serialPath: string) {
  const work = mkdtempSync(join(tmpdir(), "forge-affected-runner-seed-"));
  const write = checkoutWriter(work);

  const git = (...args: string[]) => {
    try {
      execFileSync("git", [...NO_BACKGROUND_WORKTREE_PRUNE, ...args], {
        cwd: work,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: join(work, "absent-gitconfig"),
        },
        timeout: 5000,
        windowsHide: true,
      });
    } catch (cause) {
      throw new Error(`git ${args.join(" ")}: ${String(cause)}`, { cause });
    }
  };
  try {
    write(
      "package.json",
      JSON.stringify({
        scripts: {
          "test:unit": scripts["test:unit"],
          "test:integration": scripts["test:integration"],
          build: "bun -e 'console.log(\"BUILD_ONCE\")'",
        },
      }),
    );
    write(
      "test/timings.json",
      JSON.stringify({ files: { [unit]: 8, [unusual]: 2, [serialPath]: 4 } }),
    );
    write(provider, "export const value = 42;\n");
    write(bridge, 'export { value } from "../provider/value.ts";\n');
    for (const file of [unit, unusual, serialPath, extra, omitted]) {
      const imports =
        file === unit
          ? 'import { value } from "../../src/blocks/consumer/value.ts";\n'
          : "const value = 42;\n";
      write(
        file,
        `import { expect, test } from "bun:test";
${imports}test("fixture", () => {
  expect(value).toBe(42);
  console.log("RAN:" + JSON.stringify(${JSON.stringify(file)}));
}, 1000);
`,
      );
    }
    git("init", "--template=", "--initial-branch=main");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "fixture",
    );
    const head = readFileSync(join(work, ".git/refs/heads/main"), "utf8");
    const manifest = classifyChangeManifest(
      { event: "push", testedSha: head.trim() },
      work,
    );
    return { work, manifest };
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    throw error;
  }
}

let normalSeed: ReturnType<typeof createSeed>;
let movedSerialSeed: ReturnType<typeof createSeed>;

beforeAll(() => {
  normalSeed = createSeed(serial);
}, 30_000);

beforeAll(() => {
  movedSerialSeed = createSeed(movedSerial);
}, 30_000);

afterAll(() => {
  for (const seed of [normalSeed, movedSerialSeed]) {
    if (seed) rmSync(seed.work, { recursive: true, force: true });
  }
});

async function withCheckout(
  check: (fixture: {
    work: string;
    manifest: ChangeManifest;
    run: (
      suite?: string,
      shard?: string,
      ...args: string[]
    ) => SpawnSyncReturns<string>;
    write: (path: string, content: string | Buffer) => void;
  }) => void | Promise<void>,
  serialPath: typeof serial | typeof movedSerial = serial,
) {
  const seed = serialPath === serial ? normalSeed : movedSerialSeed;
  const work = mkdtempSync(join(tmpdir(), "forge-affected-runner-"));
  function run(suite = "test:unit", shard = "1/1", ...args: string[]) {
    return spawnSync(process.execPath, [runner, suite, shard, ...args], {
      cwd: work,
      encoding: "utf8",
      env: { ...process.env, CI_TIMINGS: "" },
      timeout: 10_000,
      windowsHide: true,
    });
  }
  try {
    cpSync(seed.work, work, { recursive: true });
    await check({
      work,
      manifest: structuredClone(seed.manifest),
      run,
      write: checkoutWriter(work),
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function paths(output: string, prefix: string): string[] {
  return output
    .split(/\r?\n/)
    .filter((line) => line.startsWith(prefix))
    .map(
      (line) =>
        JSON.parse(line.slice(prefix === "[" ? 0 : prefix.length)) as
          string | string[],
    )
    .flat();
}

test("runs the cross-block consumer and the parallel and serial selections exactly once", async () => {
  await withCheckout(async ({ work, manifest, run, write }) => {
    const tree = {
      paths: [provider, bridge, unit],
      readFile: (path: string) => readFileSync(join(work, path), "utf8"),
    };
    const inventory = await inventoryDependencies(tree, tree);
    expect(inventory.uncertainties).toEqual([]);
    const { consumers, unknownPaths } = inventory.consumersOf([provider]);
    expect(unknownPaths).toEqual([]);
    expect(consumers).toEqual([bridge, unit]);
    write(
      "selection.json",
      seal({
        ...manifest,
        linuxMode: "affected",
        tests: [
          ...consumers.filter((path) => path.endsWith(".test.ts")),
          unusual,
          serial,
        ],
      }),
    );
    const args = ["--manifest", "selection.json"];
    const markers: string[] = [];
    for (const shard of ["1/2", "2/2"]) {
      for (const suite of ["test:unit", "test:integration"]) {
        const result = run(suite, shard, ...args);
        expect(result.status, result.stderr).toBe(0);
        markers.push(...paths(`${result.stdout}\n${result.stderr}`, "RAN:"));
      }
    }
    expect(markers.sort()).toEqual([unit, unusual, serial].sort());
    const parallelPaths: string[] = [];
    const serialPaths: string[] = [];
    for (const shard of ["1/2", "2/2"]) {
      const listed = run("test:integration", shard, ...args, "--list");
      expect(listed.status, listed.stderr).toBe(0);
      const phases = listed.stdout.trim().split(/\r?\n/).slice(-2);
      parallelPaths.push(...(JSON.parse(phases[0]!) as string[]));
      serialPaths.push(...(JSON.parse(phases[1]!) as string[]));
    }
    expect(parallelPaths).toEqual([unusual]);
    expect(serialPaths).toEqual([serial]);
  });
}, 30_000);

test("keeps Node exclusions while admitting a shard with work elsewhere", async () => {
  await withCheckout(({ manifest, run, write }) => {
    write(
      "selection.json",
      seal({
        ...manifest,
        linuxMode: "affected",
        tests: [omitted, serial, extra],
      }),
    );
    const listed = run(
      "test:unit",
      "1/1",
      "--node26",
      "--manifest",
      "selection.json",
      "--list",
    );
    expect(listed.status, listed.stderr).toBe(0);
    expect(paths(listed.stdout, "[")).toEqual([]);

    write(
      "selection.json",
      seal({ ...manifest, linuxMode: "affected", tests: [extra, unit] }),
    );
    const platform = run(
      "test:unit",
      "1/1",
      "--manifest",
      "selection.json",
      "--list",
    );
    expect(platform.status, platform.stderr).toBe(0);
    expect(paths(platform.stdout, "[").sort()).toEqual([extra, unit].sort());

    write(
      "selection.json",
      seal({ ...manifest, linuxMode: "affected", tests: [unit] }),
    );
    const occupied = process.platform === "win32" ? "1/3" : "2/3";
    for (const shard of ["1/3", "2/3", "3/3"]) {
      const result = run(
        "test:unit",
        shard,
        "--manifest",
        "selection.json",
        "--list",
      );
      expect(result.status, result.stderr).toBe(0);
      expect(paths(result.stdout, "[")).toEqual(
        shard === occupied ? [unit] : [],
      );
    }
    const missing = run("test:unit", "20/20", "--list");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("No source tests selected");
  });
}, 30_000);

test("a dependency uncertainty falls back to full test execution", async () => {
  await withCheckout(async ({ manifest, run, write }) => {
    const tree = {
      paths: [bridge],
      readFile: () => "export const load = (path: string) => import(path);",
    };
    const inventory = await inventoryDependencies(tree, tree);
    expect(inventory.uncertainties.map(({ reason }) => reason)).toContain(
      "nonliteral-module",
    );
    write(
      "selection.json",
      seal({ ...manifest, tests: [], reasons: ["nonliteral-module"] }),
    );
    const result = run("test:unit", "1/1", "--manifest", "selection.json");
    expect(result.status, result.stderr).toBe(0);
    expect(paths(`${result.stdout}\n${result.stderr}`, "RAN:").sort()).toEqual(
      [extra, omitted, unit].sort(),
    );
  });
}, 30_000);

test.skipIf(process.platform !== "linux")(
  "affected Linux workflow uses the transferred manifest for capacity and both test phases",
  async () => {
    await withCheckout(({ work, manifest, write }) => {
      const root = resolve(import.meta.dir, "../..");
      const workflow = parse(
        readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"),
        { maxAliasCount: 200 },
      ) as {
        jobs: Record<
          string,
          { steps: { id?: string; name?: string; run?: string }[] }
        >;
      };
      const preview = workflow.jobs["verify-pr"];
      expect(preview).toBeDefined();
      const steps = preview!.steps;
      const file = "artifact space/pr-source-selection/pr-source-manifest.json";
      const temp = join(work, "artifact space");
      const output = join(temp, "output");
      write(
        file,
        seal({ ...manifest, linuxMode: "affected", tests: [unit, unusual] }),
      );
      const runStep = (
        step: (typeof steps)[number] | undefined,
        env: Record<string, string>,
      ) => {
        expect(step?.run).toBeDefined();
        return spawnSync(
          "bash",
          ["--noprofile", "--norc", "-eo", "pipefail", "-c", step!.run!],
          {
            cwd: work,
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              GITHUB_WORKSPACE: root,
              GITHUB_OUTPUT: output,
              GITHUB_JOB: "verify-pr",
              GITHUB_RUN_ATTEMPT: "1",
              RUNNER_TEMP: temp,
              SHARD: "1/1",
              NODE_VERSION: "24",
              JOB_INDEX: "0",
              ...env,
            },
            timeout: 10_000,
            windowsHide: true,
          },
        );
      };
      const prepared = runStep(
        steps.find((step) => step.id === "source-manifest-path"),
        {
          ARTIFACT_ID: "17",
        },
      );
      expect(prepared.status, prepared.stderr).toBe(0);
      const manifestPath = join(work, file);
      expect(readFileSync(output, "utf8")).toBe(`path=${manifestPath}\n`);
      const env = { SOURCE_TEST_MANIFEST: manifestPath };
      const capacity = runStep(
        steps.find((step) => step.id === "capacity-report"),
        env,
      );
      expect(capacity.status, capacity.stderr).toBe(0);
      expect(readFileSync(output, "utf8")).toContain(
        `tested-sha=${manifest.testedSha}\n`,
      );
      for (const [step, suite, expected] of [
        [steps.find((step) => step.id === "unit-tests"), "test:unit", unit],
        [
          steps.find((step) => step.name === "Integration tests"),
          "test:integration",
          unusual,
        ],
      ] as const) {
        const executed = runStep(step, { ...env, SUITE: suite });
        expect(executed.status, executed.stderr).toBe(0);
        expect(paths(`${executed.stdout}\n${executed.stderr}`, "RAN:")).toEqual(
          [expected],
        );
      }
      rmSync(manifestPath);
      const missing = runStep(
        steps.find((step) => step.id === "unit-tests"),
        {
          ...env,
          SUITE: "test:unit",
        },
      );
      expect(missing.status).toBe(1);
      expect(missing.stdout).toContain(
        "Cannot read a valid bounded source manifest",
      );
      expect(paths(missing.stdout, "RAN:")).toEqual([]);
    });
  },
  30_000,
);

test.each(["affected", "all"] as const)(
  "%s manifest rejects a moved serial test with no matching phase",
  async (linuxMode) => {
    const orphan = movedSerial;
    await withCheckout(({ manifest, run, write }) => {
      write(
        "selection.json",
        seal({
          ...manifest,
          linuxMode,
          tests: linuxMode === "affected" ? [unit, orphan] : manifest.tests,
        }),
      );
      const result = run("test:unit", "1/1", "--manifest", "selection.json");
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
      expect(result.stderr).toContain(
        `Source manifest test has no matching phase: ${JSON.stringify(orphan)}`,
      );
      expect(result.stdout).toBe("");
    }, orphan);
  },
  30_000,
);

test("rejects invalid manifests before listing or executing tests", async () => {
  await withCheckout(({ manifest, run, write }) => {
    const selection = {
      ...manifest,
      linuxMode: "affected",
      tests: [unit],
    } satisfies ChangeManifest;
    const invalid = [
      ["invalid JSON", "{"],
      ["invalid UTF-8", Buffer.from([0xff])],
      ["excess bytes", seal(selection) + " ".repeat(CHANGE_MANIFEST_MAX_BYTES)],
      [
        "version",
        seal({ ...selection, version: 2 } as unknown as ChangeManifest),
      ],
      ["digest", seal(selection).replace(selection.tests[0]!, omitted)],
      [
        "stale checkout",
        seal({
          ...selection,
          testedSha: "a".repeat(40),
          headSha: "a".repeat(40),
        }),
      ],
      ["malformed identity", seal({ ...selection, baseSha: "bad" })],
      [
        "malformed tests",
        seal({ ...selection, tests: [42] } as unknown as ChangeManifest),
      ],
      ["duplicates", seal({ ...selection, tests: [unit, unit] })],
      [
        "unknown paths",
        seal({ ...selection, tests: ["test/missing.test.ts"] }),
      ],
      [
        "outside checkout",
        seal({ ...selection, tests: ["../outside.test.ts"] }),
      ],
      ["existing non-test", seal({ ...selection, tests: [provider] })],
      ["empty affected", seal({ ...selection, tests: [] })],
    ] as const;
    for (const [label, bytes] of invalid) {
      write("selection.json", bytes);
      const result = run(
        "test:integration",
        "1/1",
        "--manifest",
        "selection.json",
      );
      expect(result.status, label).toBe(1);
      expect(result.stderr, label).toContain("manifest");
      expect(result.stdout, label).toBe("");
    }
  });
}, 30_000);
