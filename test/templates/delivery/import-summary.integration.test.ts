import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runLocalCli } from "../../local-cli.ts";
import { removeQuietly, spawnBudget } from "../../spawn-budget.ts";

// Each scenario makes about 8 built CLI calls. Every call is a cold Node start plus the
// full assembly import: 0.8 to 1.2 s on the loaded Windows runner (scenarios took 6.1 to
// 9.8 s in run 42388835182). A fixed 5 s bound per call is only about 5x that mean, so one
// contention stall failed an unrelated PR. The shared spawn budget gives every call whatever
// is left of the test timeout declared below, minus a reserve.
const TEST_TIMEOUT_MS = 30_000;
const bin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");
const node = Bun.which("node")!;

type CatalogEntry = { op: string; declaredOp?: string };
let catalogEntries: CatalogEntry[] = [];
let catalogSandbox: string | undefined;
const SCENARIO_CONCURRENCY = 3;
let activeScenarios = 0;
const waitingScenarios: (() => void)[] = [];
async function scenarioSlot() {
  if (activeScenarios >= SCENARIO_CONCURRENCY)
    await new Promise<void>((resolve) => waitingScenarios.push(resolve));
  activeScenarios++;
  return () => {
    activeScenarios--;
    waitingScenarios.shift()?.();
  };
}

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-import-catalog-"));
  catalogSandbox = root;
  const env = { ...process.env, FORGE_DEVICE_ROOT: join(root, "device") };
  const budget = spawnBudget(TEST_TIMEOUT_MS);
  const cli = async (args: string[]) => {
    const result = await budget.runAsync(
      `forge ${args.join(" ")}`,
      node,
      [bin, ...args],
      { cwd: root, env },
      0,
    );
    return JSON.parse(result.stdout) as Record<string, unknown>;
  };
  try {
    mkdirSync(join(root, ".forge"));
    writeFileSync(
      join(root, ".forge/config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: {
          check: {
            source: { builtin: "forge/check" },
            rename: { check: "quality" },
            config: { commands: { test: "node --version" } },
          },
        },
      }),
    );
    const shown = await runLocalCli(
      root,
      join(root, "device"),
      ["config", "show"],
      env,
    );
    expect(shown.status, shown.stdout).toBe(0);
    const before = JSON.parse(shown.stdout) as {
      result: { revision: string };
    };
    const imported = await cli([
      "template",
      "import",
      "delivery",
      "--expect-revision",
      before.result.revision,
    ]);
    expect(imported.ok).toBe(true);
    const listed = await cli(["catalog", "list"]);
    expect(listed.ok).toBe(true);
    catalogEntries = listed.result as CatalogEntry[];
  } catch (error) {
    removeQuietly(root);
    catalogSandbox = undefined;
    throw error;
  }
}, TEST_TIMEOUT_MS);

afterAll(() => {
  if (catalogSandbox !== undefined) removeQuietly(catalogSandbox);
});

test.concurrent.each([
  { flags: [], instance: {}, checks: ["forge check run"] },
  { flags: ["--verbose"], instance: {}, checks: ["forge check run"] },
  { flags: ["--verbose=false"], instance: {}, checks: ["forge check run"] },
  { flags: [], instance: {}, checks: ["forge check run"], noCheck: true },
  {
    flags: [],
    instance: { rename: { check: "quality" } },
    checks: ["forge quality run"],
  },
  { flags: [], instance: { enabled: false }, checks: [] },
  {
    flags: [],
    instance: { enabled: false },
    checks: ["forge quality run"],
    other: true,
  },
])(
  "built delivery CLI summary and verbose contract: %j",
  async ({ flags, instance, checks, ...scenario }) => {
    const budget = spawnBudget(TEST_TIMEOUT_MS);
    const release = await scenarioSlot();
    const root = (() => {
      try {
        return mkdtempSync(join(tmpdir(), "forge-import-summary-"));
      } catch (error) {
        release();
        throw error;
      }
    })();
    const env = { ...process.env, FORGE_DEVICE_ROOT: join(root, "device") };
    const cli = async (...args: string[]): Promise<Record<string, unknown>> => {
      const result = await budget.runAsync(
        `forge ${args.join(" ")}`,
        node,
        [bin, ...args],
        { cwd: root, env },
        0,
      );
      return JSON.parse(result.stdout) as Record<string, unknown>;
    };
    const local = async (args: string[]): Promise<Record<string, unknown>> => {
      const result = await runLocalCli(root, join(root, "device"), args, env);
      expect(result.status, result.stdout).toBe(0);
      return JSON.parse(result.stdout) as Record<string, unknown>;
    };
    const resolves = async (commands: string[]) => {
      for (const command of commands) {
        const [executable, noun, verb, ...args] = command.split(" ");
        expect(executable).toBe("forge");
        expect(args).toEqual([]);
        const op = `${noun}.${verb}`;
        expect(
          catalogEntries.some(
            (entry) => entry.op === op || entry.declaredOp === op,
          ),
        ).toBe(true);
        const helped = await cli(noun!, verb!, "--help", "--json");
        expect(helped.ok).toBe(true);
        const operations = (helped.result as { operations?: { op: string }[] })
          .operations;
        expect(operations?.map((entry) => entry.op)).toContain(op);
      }
    };
    try {
      if ("noCheck" in scenario) {
        writeFileSync(
          join(root, "package.json"),
          JSON.stringify({
            name: "fixture",
            scripts: { test: "node --version" },
          }),
        );
        writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}');
      }
      mkdirSync(join(root, ".forge"));
      writeFileSync(
        join(root, ".forge/config.yaml"),
        JSON.stringify({
          schemaVersion: "forge.config/1",
          blocks: {
            ...("noCheck" in scenario
              ? {}
              : {
                  check: {
                    source: { builtin: "forge/check" },
                    config: { commands: { test: "node --version" } },
                    ...instance,
                  },
                }),
            ...("other" in scenario
              ? {
                  alternate: {
                    source: { builtin: "forge/check" },
                    rename: { check: "quality" },
                    config: { commands: { test: "node --version" } },
                  },
                }
              : {}),
          },
        }),
      );
      const before = (await local(["config", "show"])).result as {
        revision: string;
      };
      if ("noCheck" in scenario) {
        const operations = (await local(["catalog", "list"])).result as {
          op: string;
        }[];
        expect(operations.map((entry) => entry.op)).not.toContain("check.run");
      }
      const imported = await cli(
        "template",
        "import",
        "delivery",
        "--expect-revision",
        before.revision,
        ...flags,
      );
      expect(imported.ok).toBe(true);
      const result = imported.result as Record<string, unknown>;
      const verbose = flags.some((flag) => flag === "--verbose");
      expect(Object.hasOwn(result, "changes")).toBe(verbose);
      expect(result.added).toBeArray();
      expect(result.shared).toBeArray();
      expect(result.next).toEqual(["forge skills sync", ...checks]);
      const size = Buffer.byteLength(JSON.stringify(result));
      if (!verbose) expect(size).toBeLessThan(1000);
      console.log(
        `CLI delivery import (${flags.join(" ") || "default"}): result ${size}, envelope ${Buffer.byteLength(JSON.stringify(imported))} bytes`,
      );
      await resolves(result.next as string[]);
      const removed = await cli(
        "template",
        "remove",
        "delivery",
        "--expect-revision",
        String(result.revision),
        ...flags,
      );
      expect(removed.ok).toBe(true);
      const removal = removed.result as Record<string, unknown>;
      expect(Object.hasOwn(removal, "changes")).toBe(verbose);
      expect(removal.removed).toEqual(result.added);
      expect(removal.kept).toEqual([]);
      expect(removal.next).toEqual(["forge skills sync"]);
      console.log(
        `CLI delivery remove (${flags.join(" ") || "default"}): result ${Buffer.byteLength(JSON.stringify(removal))} bytes`,
      );
    } finally {
      removeQuietly(root);
      release();
    }
  },
  TEST_TIMEOUT_MS,
);
