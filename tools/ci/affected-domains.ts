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
  "test/serve",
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

export const SLOW_FILE_LIMIT = 50;

export function slowFiles(
  times: Record<string, number>,
  limit = SLOW_FILE_LIMIT,
) {
  return Object.keys(times)
    .sort((a, b) => times[b]! - times[a]! || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, limit);
}

const runtime = ["core", "surface", "assembly"];
const broadRoots = [
  "src/core",
  "src/contract",
  "src/ports",
  "schemas",
  "src/generated",
];
const extraBlocks = new Set([
  "agent-config",
  "device",
  "mesh",
  "policy",
  "routing",
  "serve",
]);

export function slowAreas(file: string): string[] {
  for (const [name, roots] of blocks)
    if (roots.some((root) => under(file, root)))
      return name === "cloud"
        ? [name, ...runtime, "work", "hosted"]
        : [name, ...runtime];
  if (under(file, "test/assembly/agent-config"))
    return ["agent-config", "agent", "routing", ...runtime, "work"];
  if (under(file, "test/assembly")) {
    if (/\/cloud-/.test(file))
      return [...runtime, "cloud", "memory", "work", "serve"];
    if (/\/report-/.test(file)) return [...runtime, "report"];
    if (/\/(mirror-source|issue-|authority-)/.test(file))
      return [...runtime, "work", "cloud"];
    if (/\/mesh-/.test(file)) return [...runtime, "mesh", "device"];
    if (/\/memory-/.test(file)) return [...runtime, "memory"];
    if (/\/board/.test(file)) return [...runtime, "board", "serve"];
    if (/\/check-/.test(file)) return [...runtime, "check"];
    if (/\/device-/.test(file)) return [...runtime, "device"];
    if (/\/project-/.test(file)) return [...runtime, "project", "routing"];
    if (/\/(serve|daemon)/.test(file)) return [...runtime, "serve"];
    if (/\/first-run\//.test(file)) return [...runtime, "memory"];
    return runtime;
  }
  if (under(file, "test/serve")) return [...runtime, "serve"];
  if (under(file, "test/adapters") || under(file, "test/core"))
    return ["adapters", ...runtime];
  if (under(file, "test/integration/pr-state")) return ["check", ...runtime];
  if (under(file, "test/integration/agent"))
    return ["agent", "agent-config", ...runtime];
  if (under(file, "test/templates") || under(file, "test/surface"))
    return ["templates", "agent-config", ...runtime];
  if (under(file, "test/parity"))
    return ["cloud", "memory", "work", "hosted", ...runtime];
  if (under(file, "test/tear")) return ["core", "assembly", "cloud"];
  if (under(file, "test/e2e")) return [...runtime, "work", "serve", "cloud"];
  if (under(file, "test/structure")) return ["ci"];
  if (file.startsWith("test/tools/lane-")) return ["work", "check", ...runtime];
  if (file.startsWith("test/tools/check-")) return ["check"];
  if (under(file, "test/tools")) return runtime;
  return [];
}

function changedAreas(path: string): string[] {
  const [root, layer, name, file] = path.split("/");
  if (
    root === "src" &&
    layer === "blocks" &&
    name &&
    file &&
    (blocks.has(name) || extraBlocks.has(name))
  )
    return [name];
  if (under(path, "src/serve")) return ["serve"];
  if (/^src\/(assembly|surface)\/.+\.ts$/.test(path)) return [layer!];
  if (path === "src/hosted/refusal-reasons.ts")
    return ["cloud", "work", "serve"];
  if (path.startsWith("cloud/src/")) return ["cloud"];
  if (/^test\/assembly\/help-fingerprints\/[^/]+\.txt$/.test(path))
    return ["assembly"];
  if (/^test\/.+\.fixture\.[cm]?[jt]s$/.test(path)) {
    if (under(path, "test/assembly")) return ["assembly"];
    if (under(path, "test/cloud")) return ["cloud"];
    for (const [block, roots] of blocks)
      if (roots.some((prefix) => under(path, prefix))) return [block];
  }
  if (domain(path)) return [root === "templates" ? root : layer!];
  if (testPath(path)) return ["test"];
  return [];
}

export function omittedSlowTests(
  tests: readonly string[],
  paths: readonly string[],
  times: Record<string, number>,
  read: (file: string) => string,
  docs: (path: string) => boolean,
  limit = SLOW_FILE_LIMIT,
) {
  const areas = new Set<string>();
  for (const path of paths) {
    if (
      isSharedCiInput(path) ||
      fixtureRoots.some((root) => under(path, root)) ||
      broadRoots.some((root) => under(path, root))
    )
      return [];
    if (docs(path)) continue;
    const matched = changedAreas(path);
    if (!matched.length) return [];
    for (const area of matched) areas.add(area);
  }
  if (!areas.size) return [];
  return slowFiles(times, limit).filter((file) => {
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
