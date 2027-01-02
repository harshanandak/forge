import { relativeImports } from "./source-selection.ts";
import { isSharedCiInput } from "./windows-risk.ts";

const blocks = new Map<string, readonly string[]>([
  ["accounts", ["test/blocks/accounts"]],
  ["agent", ["test/blocks/agent"]],
  ["board", ["test/blocks/board"]],
  ["check", ["test/blocks/l9-check"]],
  ["cloud", ["test/blocks/cloud", "test/cloud"]],
  ["memory", ["test/blocks/memory"]],
  ["project", ["test/blocks/project", "test/project"]],
  ["report", ["test/blocks/report", "field-reports/test"]],
  ["work", ["test/blocks/l7-work", "test/blocks/work"]],
]);

const assembly = [
  "test/assembly",
  "test/surface",
  "test/integration",
  "test/contract",
  "test/templates",
];

const adapters = new Set([
  "board-http",
  "config-yaml",
  "fs",
  "http",
  "mcp-transport",
  "node-runtime",
  "oidc",
  "package-manager",
  "process",
  "runner-output",
  "store-sqlite",
  "vcs-git",
]);

const under = (path: string, prefix: string) =>
  path === prefix || path.startsWith(prefix + "/");

const ownedBlockTests = [...blocks.values()].flat();
const testRoots = [
  ...assembly,
  ...ownedBlockTests,
  "src",
  "test/adapters",
  "test/ci",
  "test/core",
  "test/sandbox",
  "test/structure",
  "test/team",
  "test/tools",
  "test/version",
];
const fixtureRoots = [
  "test/fixtures",
  "test/node-fixtures",
  "test/assembly/fixtures",
];
const sharedRoots = [
  ...fixtureRoots,
  "src/core",
  "src/ports",
  "src/contract",
  "src/assembly",
  "src/surface",
  "src/generated",
];

function testPath(path: string): boolean {
  return (
    path.endsWith(".test.ts") &&
    (/^test\/[^/]+$/.test(path) ||
      testRoots.some((root) => under(path, root))) &&
    !path.split("/").some((part) => part.startsWith("."))
  );
}

function domain(path: string): readonly string[] | undefined {
  const [root, layer, name, file] = path.split("/");
  if (root === "src" && name && file) {
    if (layer === "blocks") return blocks.get(name);
    if (layer === "adapters" && adapters.has(name)) return ["test/adapters"];
  }
  if (under(path, "templates")) return ["test/templates"];
}

const pairedSiblingTests: readonly (readonly [string, string])[] = [
  [
    "test/assembly/agent-config/orientation.integration.test.ts",
    "test/assembly/agent-config/orientation-speed.integration.test.ts",
  ],
];

export function selectAffectedTests(
  paths: readonly string[],
  testedTests: readonly string[],
  documentationOnly: (path: string) => boolean,
): { tests: string[]; linuxPacked: "all" | "none" } | undefined {
  const selected = new Set<string>();
  const cohorts = new Set<string>();
  let linuxPacked: "all" | "none" = "none";
  for (const path of paths) {
    if (isSharedCiInput(path) || sharedRoots.some((root) => under(path, root)))
      return undefined;
    if (documentationOnly(path)) continue;
    const owners = domain(path);
    if (/^src\/(?:blocks|adapters)\//.test(path) && !owners) return undefined;
    if (testPath(path)) {
      if (path.endsWith("packed.integration.test.ts")) linuxPacked = "all";
      else selected.add(path);
    } else if (owners) {
      for (const cohort of [...owners, ...assembly]) cohorts.add(cohort);
      linuxPacked = "all";
    } else {
      return undefined;
    }
  }
  for (const [first, second] of pairedSiblingTests) {
    if (selected.has(first) || selected.has(second)) {
      selected.add(first);
      selected.add(second);
    }
  }
  const roots = [...cohorts];
  const tests = testedTests.filter(
    (test) => selected.has(test) || roots.some((root) => under(test, root)),
  );
  return { tests, linuxPacked };
}

export function slowFiles(times: Record<string, number>) {
  return Object.keys(times)
    .sort((a, b) => times[b]! - times[a]! || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, 50);
}

export function slowAreas(file: string): string[] {
  for (const [name, roots] of blocks)
    if (roots.some((root) => under(file, root))) return [name];
  if (under(file, "test/assembly/agent-config"))
    return ["agent-config", "agent", "routing", "assembly"];
  if (under(file, "test/assembly")) {
    if (/\/cloud-/.test(file)) return ["assembly", "cloud", "memory", "work"];
    if (/\/report-/.test(file)) return ["assembly", "report"];
    if (/\/(mirror-source|issue-|authority-)/.test(file))
      return ["assembly", "work", "cloud"];
    return ["assembly"];
  }
  if (under(file, "test/templates") || under(file, "test/surface"))
    return ["templates", "surface", "agent-config"];
  if (under(file, "test/parity")) return ["cloud", "surface", "assembly"];
  if (under(file, "test/tear")) return ["core", "assembly", "cloud"];
  if (under(file, "test/e2e")) return ["assembly", "work", "serve"];
  if (under(file, "test/structure")) return ["ci"];
  if (file.startsWith("test/tools/lane-")) return ["work", "check"];
  if (file.startsWith("test/tools/check-")) return ["check"];
  if (under(file, "test/tools")) return ["assembly", "surface"];
  return [];
}

function changedArea(path: string) {
  const [root, layer, name, file] = path.split("/");
  if (
    root === "src" &&
    layer === "blocks" &&
    name &&
    file &&
    (blocks.has(name) || ["agent-config", "routing", "serve"].includes(name))
  )
    return name;
  if (/^src\/(assembly|surface|core)\/.+\.ts$/.test(path)) return layer;
  if (path.startsWith("cloud/src/")) return "cloud";
  if (domain(path)) return root === "templates" ? root : layer;
  if (testPath(path)) return "test";
}

export function omittedSlowTests(
  tests: readonly string[],
  paths: readonly string[],
  times: Record<string, number>,
  read: (file: string) => string,
  docs: (path: string) => boolean,
) {
  const areas = new Set<string>();
  for (const path of paths) {
    if (isSharedCiInput(path) || fixtureRoots.some((root) => under(path, root)))
      return [];
    if (docs(path)) continue;
    const area = changedArea(path);
    if (!area) return [];
    areas.add(area);
  }
  if (!areas.size) return [];
  return slowFiles(times).filter((file) => {
    const owners = slowAreas(file);
    return (
      tests.includes(file) &&
      !paths.includes(file) &&
      owners.length > 0 &&
      !owners.some((area) => areas.has(area)) &&
      !relativeImports(file, read(file)).some((dep) => paths.includes(dep))
    );
  });
}
