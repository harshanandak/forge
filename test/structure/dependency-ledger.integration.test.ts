import { expect, test } from "bun:test";
import { scanAdapters } from "./lib/adapters.ts";
import {
  cargoLedgerPackage,
  findLedgerViolations,
  LEDGER_PATH,
  type LedgerPackageJson,
} from "./lib/ledger.ts";
import {
  format,
  listRepoFiles,
  readJson,
  readTextFile,
  repoRoot,
} from "./lib/repo.ts";

function ledgerSection(name: "root" | "Cloud" | "Native"): string | undefined {
  const sections = readTextFile(LEDGER_PATH)?.split(
    /^## (Cloud|Native) dependencies[ \t]*\r?$/m,
  );
  if (name === "root") return sections?.[0];
  const heading = sections?.indexOf(name) ?? -1;
  if (heading < 0) return undefined;
  return sections?.[heading + 1]?.split(/^## /m, 1)[0];
}

test("every dependency and override has a complete entry in docs/dependencies.md", () => {
  const paths = listRepoFiles();
  const pkg = readJson("package.json") as LedgerPackageJson;
  const ledger = paths.includes(LEDGER_PATH)
    ? ledgerSection("root")
    : undefined;
  const { manifests } = scanAdapters(paths);
  expect(
    format(findLedgerViolations(ledger, pkg, manifests, new Date())),
  ).toEqual([]);
}, 30_000);

test("every native crate dependency has a complete entry in its ledger section", () => {
  const paths = listRepoFiles();
  const manifests = paths
    .filter((path) => /^native\/[^/]+\/Cargo\.toml$/.test(path))
    .map((path) => {
      const text = readTextFile(path);
      if (text === undefined) throw new Error(`${path} is not readable text`);
      return text;
    });
  const ledger = paths.includes(LEDGER_PATH)
    ? ledgerSection("Native")
    : undefined;
  expect(
    format(
      findLedgerViolations(
        ledger,
        cargoLedgerPackage(manifests),
        [],
        new Date(),
      ),
    ),
  ).toEqual([]);
}, 30_000);

const full = (adapter?: string): string =>
  [
    "- **Saves:** a parser we would otherwise maintain",
    "- **Maintenance:** releases monthly",
    "- **Transitive packages:** 0",
    "- **Fit:** Node 24 and 26, Bun",
    "- **Licence:** MIT",
    "- **Trust:** npm provenance",
    "- **Swap proof:** contract suite",
    ...(adapter === undefined ? [] : [`- **Adapter:** ${adapter}`]),
  ].join("\n");

const today = new Date("2026-10-16T00:00:00Z");
const adapters = [{ name: "config-yaml", packages: ["yaml"], executables: [] }];

const cloudFixture = (
  readJson("test/structure/fixtures/package-dependencies.json") as {
    cloud: LedgerPackageJson;
  }
).cloud;

test("cloud declarations in every dependency group and overrides need ledger entries", () => {
  const found = findLedgerViolations("", cloudFixture, [], today);
  expect(found.map((violation) => violation.message)).toEqual([
    'dependency "cloud-lib" has no ledger entry (### cloud-lib)',
    'dependency "cloud-tool" has no ledger entry (### cloud-tool)',
    'dependency "cloud-optional" has no ledger entry (### cloud-optional)',
    'dependency "cloud-peer" has no ledger entry (### cloud-peer)',
    'override "cloud-transitive" needs an entry (### override: cloud-transitive) with Issue and Expires',
  ]);
}, 30_000);

test("the real cloud package has its own complete ledger section", () => {
  const ledger = ledgerSection("Cloud");
  expect(
    format(
      findLedgerViolations(
        ledger,
        readJson("cloud/package.json") as LedgerPackageJson,
        [],
        new Date(),
      ),
    ),
  ).toEqual([]);
}, 30_000);

test("cloud ledger adapters match their recorded owners", () => {
  const cloudPaths = listRepoFiles()
    .filter((path) => path.startsWith("cloud/"))
    .map((path) => path.slice(6));
  const cloud = scanAdapters(cloudPaths, `${repoRoot}/cloud`);
  expect(
    format(
      findLedgerViolations(
        ledgerSection("Cloud"),
        readJson("cloud/package.json") as LedgerPackageJson,
        cloud.manifests,
        new Date(),
      ),
    ),
  ).toEqual([]);
}, 30_000);

const nativeMessages = (toml: string, ledger: string | undefined): string[] =>
  findLedgerViolations(ledger, cargoLedgerPackage([toml]), [], today).map(
    (violation) => violation.message,
  );

const ordinaryCrate = `[dependencies]\nserde = "1"\n`;

test("a crate dependency without a native ledger entry fails", () => {
  expect(nativeMessages(ordinaryCrate, "")).toEqual([
    'dependency "serde" has no ledger entry (### serde)',
  ]);
}, 30_000);

test("a complete native ledger entry satisfies a crate dependency", () => {
  expect(nativeMessages(ordinaryCrate, `### serde\n${full()}\n`)).toEqual([]);
}, 30_000);

test("a native ledger entry with no matching crate fails", () => {
  expect(nativeMessages("[dependencies]\n", `### gone\n${full()}\n`)).toEqual([
    'ledger entry "gone" has no dependency in its dependency manifest; retirement is total',
  ]);
}, 30_000);

test("target-specific crate dependency tables need native ledger entries", () => {
  const toml = `[target.'cfg(unix)'.dependencies]\ntarget-lib = "1"\n[target.'cfg(unix)'.dev-dependencies]\ntarget-dev = "1"\n[target.'cfg(unix)'.build-dependencies]\ntarget-build = "1"\n`;
  expect(nativeMessages(toml, "")).toEqual([
    'dependency "target-build" has no ledger entry (### target-build)',
    'dependency "target-dev" has no ledger entry (### target-dev)',
    'dependency "target-lib" has no ledger entry (### target-lib)',
  ]);
}, 30_000);

test("dev crate dependencies need native ledger entries", () => {
  expect(nativeMessages(`[dev-dependencies]\ndev-lib = "1"\n`, "")).toEqual([
    'dependency "dev-lib" has no ledger entry (### dev-lib)',
  ]);
}, 30_000);

test("build crate dependencies need native ledger entries", () => {
  expect(nativeMessages(`[build-dependencies]\nbuild-lib = "1"\n`, "")).toEqual(
    ['dependency "build-lib" has no ledger entry (### build-lib)'],
  );
}, 30_000);

test("a renamed crate dependency is ledgered under its real crate name", () => {
  const toml = `[dependencies]\nrenamed-key = { version = "1", package = "real-crate" }\n`;
  expect(nativeMessages(toml, "")).toEqual([
    'dependency "real-crate" has no ledger entry (### real-crate)',
  ]);
}, 30_000);

test("the guard rejects a dependency with no entry or an incomplete entry", () => {
  const pkg = {
    dependencies: { yaml: "2.0.0" },
    devDependencies: { typescript: "7.0.2" },
  };
  expect(findLedgerViolations(undefined, pkg, adapters, today)).toHaveLength(1);
  const missing = `### yaml\n${full("config-yaml")}\n`;
  expect(
    findLedgerViolations(missing, pkg, adapters, today).map((v) => v.message),
  ).toEqual(['dependency "typescript" has no ledger entry (### typescript)']);
  const noLicence = full("config-yaml").replace(/- \*\*Licence:\*\*.*\n/, "");
  const incomplete = `### yaml\n${noLicence}\n### typescript\n${full()}\n`;
  expect(findLedgerViolations(incomplete, pkg, adapters, today)).toHaveLength(
    1,
  );
  const complete = `### yaml\n${full("config-yaml")}\n### typescript\n${full()}\n`;
  expect(findLedgerViolations(complete, pkg, adapters, today)).toEqual([]);
}, 30_000);

test("the guard rejects a stale entry and an expired or unexplained override", () => {
  const stale = `### gone\n${full()}\n`;
  expect(findLedgerViolations(stale, {}, [], today)).toHaveLength(1);
  const pkg = { overrides: { foo: "1.0.0" } };
  expect(findLedgerViolations("", pkg, [], today)).toHaveLength(1);
  const expired =
    "### override: foo\n- **Issue:** #12\n- **Expires:** 2026-01-01\n";
  expect(findLedgerViolations(expired, pkg, [], today)).toHaveLength(1);
  const live =
    "### override: foo\n- **Issue:** #12\n- **Expires:** 2026-12-31\n";
  expect(findLedgerViolations(live, pkg, [], today)).toEqual([]);
}, 30_000);
