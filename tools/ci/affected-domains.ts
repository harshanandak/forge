const blocks = new Map<string, readonly string[]>([
  ["accounts", ["test/blocks/accounts"]],
  ["agent", ["test/blocks/agent"]],
  ["board", ["hub/test", "test/blocks/board"]],
  ["check", ["test/blocks/l9-check"]],
  ["cloud", ["test/blocks/cloud", "test/cloud"]],
  ["memory", ["test/blocks/memory"]],
  ["project", ["test/blocks/project", "test/project"]],
  ["report", ["test/blocks/report", "field-reports/test"]],
  ["store", ["test/blocks/store"]],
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
const sharedInput =
  /(?:^|\/)(?:package\.json|bunfig\.toml|tsconfig[^/]*\.json|[^/]+\.lockb?|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml)$/;
const sharedRoots = [
  "test/fixtures",
  "test/node-fixtures",
  "test/assembly/fixtures",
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
    if (layer === "adapters" && adapters.has(name))
      return ["test/adapters", "hub/test"];
  }
  if (under(path, "templates")) return ["test/templates"];
}

export function selectAffectedTests(
  paths: readonly string[],
  testedTests: readonly string[],
  documentationOnly: (path: string) => boolean,
): { tests: string[]; linuxPacked: "all" | "none" } | undefined {
  const selected = new Set<string>();
  const cohorts = new Set<string>();
  let linuxPacked: "all" | "none" = "none";
  for (const path of paths) {
    if (sharedInput.test(path) || sharedRoots.some((root) => under(path, root)))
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
  const roots = [...cohorts];
  const tests = testedTests.filter(
    (test) => selected.has(test) || roots.some((root) => under(test, root)),
  );
  return { tests, linuxPacked };
}
