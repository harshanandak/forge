import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { assignShards, SERIAL_WEIGHT } from "../../tools/ci/test-shards.ts";
import { changedTestGroups } from "../../tools/test-changed.ts";

test("whole-file balancing separates expensive serial files and includes unknown timings", () => {
  const files = ["unit", "parallel", "lane-run", "lane", "unknown"];
  const timings = { unit: 1000, parallel: 2000, "lane-run": 5000, lane: 3000 };
  const shards = assignShards(files, timings, 3);
  expect(shards.flat().sort()).toEqual(files.toSorted());
  expect(shards[0]).toEqual(["lane-run"]);
}, 1000);

test("serial files weigh more than parallel files of the same measured time", () => {
  const files = ["serial", "first", "second"];
  const timings = { serial: 1000, first: 2000, second: 2000 };
  expect(SERIAL_WEIGHT).toBeGreaterThan(2);
  expect(assignShards(files, timings, 2)[0]).toEqual(["first", "serial"]);
  expect(assignShards(files, timings, 2, new Set(["serial"]))).toEqual([
    ["serial"],
    ["first", "second"],
  ]);
}, 1000);

test.each(["test:integration", "test:changed"])(
  "%s runs spawn-heavy integration files once, after the parallel group",
  (script) => {
    const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const groups = pkg.scripts[script]!.split(" && ");
    expect(groups[0]).toBe("bun run build");
    const base = "a".repeat(40);
    const commands =
      script === "test:changed"
        ? changedTestGroups(base)
        : groups
            .slice(1)
            .map((group) => group.replaceAll("'", "").split(" ").slice(1));
    expect(commands).toHaveLength(2);
    const [parallel = [], serial = []] = commands;
    if (script === "test:changed") {
      expect(groups).toEqual(["bun run build", "bun tools/test-changed.ts"]);
      expect(parallel).toContain(`--changed=${base}`);
      expect(serial).toContain(`--changed=${base}`);
    } else {
      expect(groups).toHaveLength(3);
      expect(groups[1]).toStartWith("bun test ");
      expect(groups[1]).toContain("--path-ignore-patterns '");
      expect(groups[2]).toStartWith("bun test ");
    }
    expect(parallel.slice(0, 4)).toEqual([
      "test",
      "--parallel",
      "--timeout",
      "30000",
    ]);
    expect(serial.slice(0, 3)).toEqual(["test", "--timeout", "30000"]);
    expect(serial).not.toContain("--parallel");
    expect(parallel).toContain("--path-ignore-patterns");
    const ignore = new Bun.Glob(
      parallel[parallel.indexOf("--path-ignore-patterns") + 1]!,
    );
    const files = [
      ...(script === "test:integration"
        ? [
            ["adapters/l5-state", "private-repair"],
            ["assembly", "state-acl-cli"],
          ]
        : []),
      ["adapters/l5-state", "private-files"],
      ["surface", "help-examples"],
      ["adapters/process", "windows-spawn-speed"],
      ["adapters/vcs-git", "vcs-git"],
      ["assembly/shared-store", "shared-store"],
      ["tools", "lane"],
      ["tools", "cli-speed"],
      ["structure", "team-boundary"],
      ["assembly/agent-config", "orientation-speed"],
    ];
    const paths = files.map(
      ([folder, name]) => `test/${folder}/${name}.integration.test.ts`,
    );
    for (const path of paths) {
      expect(serial.filter((arg) => arg === path)).toHaveLength(1);
      expect(ignore.match(path), `${path} excluded from bulk`).toBe(true);
    }
    expect(
      ignore.match("test/blocks/l7-work/lane-start.integration.test.ts"),
    ).toBe(false);
    const serialPaths = serial.filter((arg) => arg.endsWith(".test.ts"));
    expect(serialPaths).toHaveLength(paths.length);
    const integrationPaths = [
      ...new Bun.Glob("test/**/*.integration.test.ts").scanSync("."),
    ]
      .map((path) => path.replaceAll("\\", "/"))
      .filter((path) => !path.endsWith("packed.integration.test.ts"));
    const parallelPaths = integrationPaths.filter(
      (path) => !ignore.match(path),
    );
    expect([...parallelPaths, ...serialPaths].sort()).toEqual(
      integrationPaths.sort(),
    );
    expect(
      ignore.match("test/integration/custom-block/packed.integration.test.ts"),
    ).toBe(true);
    expect(
      ignore.match("test/blocks/report/debug-packed.integration.test.ts"),
    ).toBe(true);
    expect(
      ignore.match("test/blocks/report/debug-show.integration.test.ts"),
    ).toBe(false);
    expect(ignore.match("test/assembly/sqlite-acl.integration.test.ts")).toBe(
      false,
    );
  },
  30_000,
);

test("structure runs the public compile once after parallel guards", () => {
  const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const path = "test/structure/team-boundary.integration.test.ts";
  const groups = pkg.scripts["test:structure"]!.split(" && ");
  expect(groups).toHaveLength(2);
  expect(groups[0]!.split(" ")).toContain("--parallel=2");
  expect(new Bun.Glob(groups[0]!.split("'")[1]!).match(path)).toBe(true);
  expect(groups[1]).toBe(`bun test --timeout 30000 ${path}`);
}, 1000);
