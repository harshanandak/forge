import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { gitExecutable } from "../git-executable.ts";
import { selectAffectedTests } from "./affected-domains.ts";
import { devHeavyPaths, scopeOf, testedChanges } from "./change-scope.ts";
import { packedScope } from "./packed-scope.ts";

const config = Bun.YAML.parse(
  readFileSync(new URL("../../.forge/config.yaml", import.meta.url), "utf8"),
) as { values: { lanes: { tiers: { security: string[] } } } };
const security = config.values.lanes.tiers.security.map(
  (pattern) => new Bun.Glob(pattern),
);
const privileged =
  /(?:^|[/. _-])(?:release|publish|signing|sign|sign-in|signin|login|logout|oauth|credentials?|cloud-profile|cloud-refresher|device-renewal|rights?|auth|authentication|authorization|access|permissions?|acl|grants?|oidc|identity-mint|clerk|passkeys?|guards?)(?:[/. _-]|$)/i;
const sensitive =
  /(?:^|[/. _-])(?:mesh|certificates?|enroll(?:ment)?|pair(?:ing)?|join(?:ing)?|identity|approv(?:e|als?)|merge-policy|wal|db|database|install(?:er)?|postinstall|build-assets|shipped|bundl(?:e|ed|ing)|pack(?:ed|ages?|aging|ing)?|prepack|tarball|e2ee|secrets?|trust|sqlite|state|storage|migrations?|migrate|tokens?|stores?|outbox|durable|private|kms|seal|reseal|backup|restore|export|import|journals?|keys?|lease|authority|audit|redact(?:or|ion)?|publishers?|registration|invites?|invitations?|command-write|blocks\/check|vault|envelope|snapshot|deks?|buckets?)(?:[/. _-]|$)/i;
const lock =
  /(?:\.lockb?|(?:package-lock|npm-shrinkwrap)\.json|pnpm-lock\.yaml)$/;
const platform =
  /\b(?:win32|windows|linux|darwin|macos|PATHEXT|child_process|spawnSync|spawn|execFileSync|execFile)\b|process\.platform|adapters\/(?:process|windows)|forge\.process@|external:process/i;
const rootFiles = new Set([
  ".editorconfig",
  ".gitattributes",
  ".gitignore",
  "AGENTS.md",
  "CODE_OF_CONDUCT.md",
  "CODING_STANDARDS.md",
  "CONTRIBUTING.md",
  "CREDITS",
  "LICENSE",
  "README.md",
  "SECURITY.md",
  "bun.lock",
  "bunfig.toml",
  "package.json",
  "tsconfig.build.json",
  "tsconfig.json",
  "tsconfig.serve-bridge.json",
  "tsconfig.team.json",
]);
const srcFiles = new Set([
  "index.ts",
  "mirror-digest.ts",
  "registration.ts",
  "version.ts",
]);
const areas = new Set([
  "bin",
  "blocks",
  "cloud",
  "examples",
  "field-reports",
  "migrations",
  "native",
  "sandbox",
  "schemas",
  "team",
  "templates",
  "tools",
]);
const hiddenRoots = new Set([".forge", ".github"]);

function decreases(before: unknown, after: unknown): boolean {
  if (typeof before === "number")
    return (
      Number.isSafeInteger(before) &&
      typeof after === "number" &&
      Number.isSafeInteger(after) &&
      after >= 0 &&
      after <= before
    );
  if (
    !before ||
    !after ||
    typeof before !== "object" ||
    typeof after !== "object" ||
    Array.isArray(before) ||
    Array.isArray(after)
  )
    return false;
  return Object.entries(after).every(
    ([key, value]) =>
      Object.hasOwn(before, key) && decreases(Reflect.get(before, key), value),
  );
}

function countReduction(path: string, old: string, current: string) {
  if (path !== "test/structure/block-imports.json" || !old || !current)
    return false;
  try {
    const before: unknown = JSON.parse(old),
      after: unknown = JSON.parse(current);
    return decreases(before, after) && !decreases(after, before);
  } catch {
    return false;
  }
}

export function prPolicy(
  base: string,
  head: string,
  cwd = process.cwd(),
  tested = head,
) {
  if (![base, head].every((ref) => /^[0-9a-f]{7,64}$/i.test(ref)))
    throw new Error("Expected base and head commit IDs");
  const executable = gitExecutable();
  const git = (...args: string[]) =>
    execFileSync(executable, args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: "pipe",
    });
  const start = git("merge-base", base, head).trim();
  const records = git(
    "-c",
    "core.quotePath=false",
    "-c",
    "diff.noprefix=false",
    "-c",
    "diff.relative=false",
    "-c",
    "diff.renames=false",
    "-c",
    "diff.mnemonicPrefix=false",
    "diff",
    "--no-relative",
    "--no-ext-diff",
    "--no-renames",
    "--raw",
    "--no-abbrev",
    "--numstat",
    "-z",
    start,
    head,
    "--",
  ).split("\0");
  const blobs = new Map<string, string[]>();
  let index = 0;
  while (records[index]?.startsWith(":")) {
    const [, , old, current] = records[index++]!.split(" ");
    const path = records[index++];
    if (!path || !old || !current) throw new Error("Invalid raw diff");
    blobs.set(path, [old, current]);
  }
  const diff = testedChanges(base, head, tested, cwd, "pull_request");
  if (typeof diff === "string") throw new Error("Uncertain PR paths");
  const owners = new Set<string>(),
    flags = new Set<string>(),
    notes = new Set<string>(),
    systems = new Set<string>();
  const pathsByReason = new Map<string, Set<string>>();
  const recordPath = (reason: string, path: string) => {
    const paths = pathsByReason.get(reason) ?? new Set<string>();
    paths.add(path);
    pathsByReason.set(reason, paths);
  };
  const owner = (reason: string, path: string) => {
    owners.add(reason);
    recordPath(reason, path);
  };
  const flag = (reason: string, path: string) => {
    flags.add(reason);
    recordPath(reason, path);
  };
  const note = (reason: string, path: string) => {
    notes.add(reason);
    recordPath(reason, path);
  };
  let nonTestLines = 0;
  for (const record of records.slice(index, -1)) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
    const path = match?.[3];
    const ids = path && blobs.get(path);
    if (!match || !path || !ids) throw new Error("Invalid numstat");
    blobs.delete(path);
    const binary = match[1] === "-" || match[2] === "-";
    const code = /\.(?:[cm]?[jt]sx?|rs|sh|ps1|py|go|cmd|bat)$/.test(path);
    const [old = "", current = ""] =
      binary || (!code && path !== "test/structure/block-imports.json")
        ? []
        : ids.map((id) => (/^0+$/.test(id) ? "" : git("cat-file", "blob", id)));
    const docs =
      scopeOf([path]) === "docs" ||
      /\.mdx?$/i.test(path) ||
      path.startsWith("docs/");
    const test = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\./.test(path);
    if (
      /^(?:\.github|\.forge|tools\/(?:checks|lint|gen))\//.test(path) ||
      (/^tools\/ci\//.test(path) &&
        !/^tools\/ci\/(?:node-sensitive\.ts|timings\.json)$/.test(path))
    )
      owner("protected", path);
    if (/^tools\/(ci-|workflows\/(?:pr-preflight|ci-))/.test(path))
      owner("protected", path);
    if (
      /^(?:bunfig\.toml|tools\/(?:bun-builtin\.ts|bun-lint-version\.json|check-admit\.ts|git-executable\.ts)|test\/(?:structure\/(?:fixtures\/no-comments-break\.patch|no-comments\.integration\.test\.ts)|support\/project-temp\.ts))$/.test(
        path,
      )
    )
      owner("protected", path);
    if (
      path.startsWith("test/structure/") &&
      !countReduction(path, old, current)
    )
      owner("structure", path);
    if (!docs && privileged.test(path)) owner("privileged", path);
    if (binary) flag("binary", path);
    if (packedScope([path])) note("packed", path);
    const dependencies =
      lock.test(path) ||
      /(^|\/)(package\.json|Cargo\.toml|pyproject\.toml|go\.mod)$/.test(path);
    if (dependencies) flag("dependencies", path);
    if (docs) continue;
    if (security.some((glob) => glob.match(path)) || sensitive.test(path))
      flag("security", path);
    if (code && [old, current].some((text) => platform.test(text)))
      note("platform", path);
    if (test) continue;
    if (
      !binary &&
      !lock.test(path) &&
      !/(^|\/)generated\/|\.generated\./.test(path)
    )
      nonTestLines += Number(match[1]) + Number(match[2]);
    if (!path.includes("/")) {
      if (!rootFiles.has(path) && !dependencies) flag("unknown", path);
      continue;
    }
    const [root, layer, name] = path.split("/");
    if (root === "src" && layer && name) {
      const grouped = layer === "blocks" || layer === "adapters";
      systems.add(grouped ? "src/" + layer + "/" + name : "src/" + layer);
      if (
        grouped
          ? !selectAffectedTests([path], [], () => false)
          : !/^(assembly|contract|core|generated|hosted|ports|serve|surface)$/.test(
              layer,
            )
      )
        flag("unknown", path);
    } else if (root === "src" && layer) {
      if (!srcFiles.has(layer)) flag("unknown", path);
    } else if (root && areas.has(root)) systems.add(root);
    else if (!hiddenRoots.has(root ?? "")) flag("unknown", path);
  }
  if (blobs.size || records.at(-1) !== "") throw new Error("Incomplete diff");
  if (nonTestLines > 300) flags.add("lines");
  if (systems.size > 2) flags.add("breadth");
  const classification = owners.size
    ? "owner"
    : flags.size
      ? "flagged"
      : "clean";
  const reasons = [...(owners.size ? owners : flags)].sort();
  const files = Object.fromEntries(
    reasons
      .filter((reason) => pathsByReason.has(reason))
      .map((reason) => [reason, [...pathsByReason.get(reason)!].sort()]),
  );
  return {
    class: classification,
    scope: scopeOf(diff.paths),
    heavy: devHeavyPaths(diff.paths),
    reasons,
    ...(classification === "clean" ? {} : { files }),
    notes: [...notes].sort(),
    base,
    head,
    nonTestLines,
    subsystems: [...systems].sort(),
  };
}
if (import.meta.main)
  console.log(
    JSON.stringify(
      prPolicy(
        process.argv[2] ?? "",
        process.argv[3] ?? "",
        process.cwd(),
        process.argv[4],
      ),
    ),
  );
