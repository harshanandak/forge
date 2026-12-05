import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gitExecutable } from "../git-executable.ts";
import type { DependencyTree } from "./affected-dependencies.ts";
import { changeScopeCases } from "./change-scope-cases.ts";
import { needsSubsystemGraph, subsystemScope } from "./subsystem-scope.ts";
import { isSharedCiInput, windowsRisk } from "./windows-risk.ts";

export type Scope = "docs" | "full";

export function scopeOf(paths: readonly string[]): Scope {
  return paths.length > 0 &&
    paths.every(
      (path) =>
        path !== "docs/writing-a-block.md" &&
        !isSharedCiInput(path) &&
        (/^docs\/.+/.test(path) ||
          path === "AGENTS.md" ||
          path === "CODING_STANDARDS.md" ||
          path === "migrations/README.md"),
    )
    ? "docs"
    : "full";
}

export function changedPaths(
  base: string,
  head: string,
  cwd: string,
): string[] {
  const mergeBase = git(["merge-base", base, head], cwd).toString().trim();
  return diffOutput(mergeBase, head, cwd)
    .toString()
    .split("\0")
    .filter((path) => path !== "");
}

function git(args: string[], cwd: string, input?: string): Buffer {
  return execFileSync(gitExecutable(), args, {
    shell: false,
    windowsHide: true,
    cwd,
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
    input,
  });
}

function diffOutput(base: string, head: string, cwd: string): Buffer {
  return git(
    [
      "diff",
      "--no-relative",
      "--no-renames",
      "--name-only",
      "-z",
      base,
      head,
      "--",
    ],
    cwd,
  );
}

const sha = /^[a-f0-9]{40}$/;
const fullRisks = { windows: true, windows_acl: true, comment_guard: true };
const diffEvents = new Set(["pull_request", "merge_group"]);
const fullEvents = new Set(["push", "schedule"]);

export const CHANGE_MANIFEST_MAX_BYTES = 1024 * 1024;

export type ChangeManifestInput = {
  event: string;
  testedSha: string;
  baseSha?: string;
  headSha?: string;
  commentGuardPaths?: readonly string[];
};

type ChangeIdentity = {
  baseSha: string | null;
  headSha: string;
  testedSha: string;
  mergeBaseSha: string | null;
};

type PathSelection = ReturnType<typeof windowsRisk> & {
  scope: Scope;
  linuxMode: "all" | "affected";
  linuxPacked: "all" | "none";
  reasons: readonly string[];
};

export type ChangeManifest = ChangeIdentity &
  PathSelection & {
    version: 1;
    tests: readonly string[];
    digest: string;
  };

function validSha(value: unknown): value is string {
  return typeof value === "string" && value.length === 40 && sha.test(value);
}

function repoPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    !path.includes("\0") &&
    path
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function gitRecords(output: Buffer): string[] {
  if (output.length === 0) return [];
  const paths = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  })
    .decode(output)
    .split("\0");
  if (paths.pop() !== "" || paths.includes(""))
    throw new Error("Git returned malformed NUL-delimited output");
  return paths;
}

function gitPaths(output: Buffer): string[] {
  const paths = gitRecords(output);
  if (!paths.every(repoPath)) throw new Error("Git returned invalid paths");
  return paths;
}

function dependencyTree(ref: string, cwd: string): DependencyTree {
  const entries = gitRecords(git(["ls-tree", "-rz", "--full-tree", ref], cwd));
  const files = new Map<string, string>();
  const requested = new Set<string>();
  const configFile = /(?:^|\/)(?:package|tsconfig[^/]*)\.json$/;
  for (const entry of entries) {
    const match = /^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(entry);
    const oid = match?.[1];
    const path = entry.slice(match?.[0].length);
    if (!oid || !repoPath(path))
      throw new Error("Unsupported dependency tree entry");
    files.set(path, oid);
    if (/\.(?:[cm][jt]s|[jt]sx?)$/.test(path) || configFile.test(path))
      requested.add(oid);
  }

  const blobs = new Map<string, string>();
  if (requested.size) {
    const data = git(
      ["cat-file", "--batch"],
      cwd,
      [...requested].join("\n") + "\n",
    );
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let offset = 0;
    for (const oid of requested) {
      const end = data.indexOf(10, offset);
      const header = data.toString("ascii", offset, end);
      const match = /^([a-f0-9]{40}) blob (\d+)$/.exec(header);
      const size = Number(match?.[2]);
      offset = end + 1;
      if (end < 0 || match?.[1] !== oid || data[offset + size] !== 10)
        throw new Error("Invalid dependency blob response");
      blobs.set(oid, decoder.decode(data.subarray(offset, offset + size)));
      offset += size + 1;
    }
  }
  return {
    paths: [...files.keys()],
    readFile: (path) => blobs.get(files.get(path) ?? ""),
  };
}

function sourceTests(testedSha: string, cwd: string): string[] {
  const entries = gitRecords(
    git(
      [
        "ls-tree",
        "-rz",
        "--full-tree",
        testedSha,
        "--",
        "test",
        "src",
        "hub/test",
        "field-reports/test",
      ],
      cwd,
    ),
  );
  return entries
    .filter((entry) => /^100(?:644|755) blob [a-f0-9]{40}\t/.test(entry))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1))
    .filter(
      (path) =>
        repoPath(path) &&
        path.endsWith(".test.ts") &&
        !path.endsWith("packed.integration.test.ts") &&
        !path.split("/").some((part) => part.startsWith(".")),
    )
    .sort();
}

function pathSelection(
  event: string,
  paths: readonly string[],
  guardPaths: readonly string[],
): PathSelection {
  const scope = event === "pull_request" ? scopeOf(paths) : "full";
  const fullEvent = fullEvents.has(event);
  const reasons = [
    fullEvent
      ? "full-event"
      : paths.length === 0
        ? "empty-diff"
        : scope === "docs"
          ? "documentation-only"
          : "affected-selection-inactive",
  ];
  const risks = fullEvent ? fullRisks : windowsRisk(paths, guardPaths);
  if (risks.windows) reasons.push("windows-risk");
  if (risks.windows_acl) reasons.push("windows-acl-risk");
  if (risks.comment_guard) reasons.push("comment-guard-risk");
  return {
    scope,
    linuxMode: "all",
    linuxPacked: scope === "docs" ? "none" : "all",
    ...risks,
    reasons,
  };
}

function requireCommit(commit: string, cwd: string): void {
  if (git(["cat-file", "-t", commit], cwd).toString().trim() !== "commit")
    throw new Error("Changes requires commit SHAs");
}

function requireTestedCheckout(
  testedSha: unknown,
  cwd: string,
): asserts testedSha is string {
  if (!validSha(testedSha))
    throw new Error("Changes requires a valid tested SHA");
  if (
    git(["rev-parse", "--verify", "HEAD"], cwd).toString().trim() !== testedSha
  )
    throw new Error("Tested SHA does not match the checkout");
  requireCommit(testedSha, cwd);
}

function testedChanges(
  base: string,
  head: string,
  tested: string,
  cwd: string,
) {
  if (
    git(["rev-parse", "--is-shallow-repository"], cwd).toString().trim() !==
    "false"
  )
    throw new Error("Changes requires complete Git history");
  requireCommit(base, cwd);
  requireCommit(head, cwd);
  const mergeBaseSha = git(["merge-base", "--all", base, head], cwd)
    .toString()
    .trim();
  if (!validSha(mergeBaseSha))
    throw new Error("Changes requires an unambiguous merge base");
  const paths = new Set(gitPaths(diffOutput(mergeBaseSha, head, cwd)));
  if (tested !== head) {
    const parents = git(["show", "-s", "--format=%P", tested], cwd)
      .toString()
      .trim();
    if (parents !== `${base} ${head}`)
      throw new Error("Tested merge does not match the event base and head");
    for (const path of gitPaths(diffOutput(base, tested, cwd))) paths.add(path);
  }
  return { mergeBaseSha, paths: [...paths] };
}

function sealManifest(data: Omit<ChangeManifest, "digest">): ChangeManifest {
  const digest = createHash("sha256")
    .update(JSON.stringify(data))
    .digest("hex");
  return { ...data, digest };
}

function prepareManifest(input: ChangeManifestInput, cwd: string) {
  const { event, testedSha, baseSha, headSha, commentGuardPaths } = input;
  const withDiff = diffEvents.has(event);
  if (!withDiff && !fullEvents.has(event))
    throw new Error("Changes requires a supported CI event");
  requireTestedCheckout(testedSha, cwd);

  let identity: ChangeIdentity = {
    baseSha: null,
    headSha: testedSha,
    testedSha,
    mergeBaseSha: null,
  };
  let paths: string[] = [];
  if (withDiff) {
    if (
      !validSha(baseSha) ||
      !validSha(headSha) ||
      !Array.isArray(commentGuardPaths) ||
      commentGuardPaths.length === 0 ||
      !Array.from<unknown>(commentGuardPaths).every(repoPath)
    )
      throw new Error(
        "Changes requires valid base and head SHAs and guard paths",
      );
    const diff = testedChanges(baseSha, headSha, testedSha, cwd);
    identity = { baseSha, headSha, testedSha, mergeBaseSha: diff.mergeBaseSha };
    paths = diff.paths;
  } else if (headSha !== undefined && headSha !== testedSha) {
    throw new Error("Full CI requires the head and tested SHA to match");
  }

  const selection = pathSelection(event, paths, commentGuardPaths ?? []);
  const tests = selection.scope === "full" ? sourceTests(testedSha, cwd) : [];
  return {
    paths,
    data: { version: 1 as const, ...identity, ...selection, tests },
  };
}

function finalizeManifest(
  data: Omit<ChangeManifest, "digest">,
): ChangeManifest {
  const reasons = [...data.reasons];
  if (data.scope === "full" && data.tests.length === 0)
    reasons.push("source-inventory-empty");
  reasons.sort();
  const manifest = sealManifest({ ...data, reasons });
  if (Buffer.byteLength(JSON.stringify(manifest)) <= CHANGE_MANIFEST_MAX_BYTES)
    return manifest;
  return sealManifest({
    ...data,
    linuxMode: "all",
    linuxPacked: data.scope === "docs" ? "none" : "all",
    tests: [],
    reasons: [...reasons, "source-inventory-too-large"].sort(),
  });
}

type SelectionInput = ChangeManifestInput & { selectAffected?: boolean };

export function classifyChangeManifest(
  input: SelectionInput & { selectAffected: true },
  cwd: string,
): Promise<ChangeManifest>;
export function classifyChangeManifest(
  input: SelectionInput & { selectAffected?: false },
  cwd: string,
): ChangeManifest;
export function classifyChangeManifest(
  input: SelectionInput,
  cwd: string,
): ChangeManifest | Promise<ChangeManifest>;
export function classifyChangeManifest(input: SelectionInput, cwd: string) {
  const { paths, data } = prepareManifest(input, cwd);
  if (input.selectAffected !== true) return finalizeManifest(data);
  if (
    !data.mergeBaseSha ||
    !data.reasons.includes("affected-selection-inactive")
  )
    return Promise.resolve(finalizeManifest(data));
  return affectedManifest(data, paths, data.mergeBaseSha, cwd);
}

async function affectedManifest(
  data: Omit<ChangeManifest, "digest">,
  paths: string[],
  mergeBaseSha: string,
  cwd: string,
): Promise<ChangeManifest> {
  const reasons = data.reasons.filter(
    (reason) => reason !== "affected-selection-inactive",
  );
  const fallback = (reason: string) =>
    finalizeManifest({ ...data, reasons: [...reasons, reason] });
  try {
    const { selectAffectedTests } = await import("./affected-domains.ts");
    const isDocumentation = (path: string) => scopeOf([path]) === "docs";
    if (!selectAffectedTests(paths, data.tests, isDocumentation))
      return fallback("unowned-or-shared-change");

    const { inventoryDependencies } =
      await import("./affected-dependencies.ts");
    const tested = dependencyTree(data.testedSha, cwd);
    const ancestor = dependencyTree(mergeBaseSha, cwd);
    const inventories = [await inventoryDependencies(ancestor, tested)];
    if (
      data.testedSha !== data.headSha &&
      data.baseSha &&
      data.baseSha !== mergeBaseSha
    )
      inventories.push(
        await inventoryDependencies(dependencyTree(data.baseSha, cwd), tested),
      );
    if (inventories.some(({ uncertainties }) => uncertainties.length))
      return fallback("dependency-inventory-uncertain");
    const unknownPaths = inventories.map(
      (inventory) => new Set(inventory.consumersOf(paths).unknownPaths),
    );
    if (
      paths.some((path) => unknownPaths.every((unknown) => unknown.has(path)))
    )
      return fallback("unknown-dependency-path");

    const selected = new Set<string>();
    let linuxPacked: "all" | "none" = "none";
    for (const changed of paths) {
      const pending = new Set([changed]);
      for (const path of pending)
        for (const inventory of inventories)
          for (const consumer of inventory.reverseConsumers.get(path) ?? [])
            pending.add(consumer);
      const result = selectAffectedTests(
        [...pending],
        data.tests,
        isDocumentation,
      );
      if (!result || (!result.tests.length && !isDocumentation(changed)))
        return fallback("unexplained-consumers");
      for (const test of result.tests) selected.add(test);
      if (result.linuxPacked === "all") linuxPacked = "all";
    }
    if (!selected.size) return fallback("unexplained-consumers");
    return finalizeManifest({
      ...data,
      tests: [...selected].sort(),
      linuxPacked,
      linuxMode: "affected",
      reasons: [...reasons, "affected-consumers"],
    });
  } catch {
    return fallback("dependency-inventory-unavailable");
  }
}

function selfTest(): void {
  for (const { name, paths, scope, requiredRisks } of changeScopeCases) {
    const result = pathSelection("pull_request", paths, ["tools/checks"]);
    if (
      result.scope !== scope ||
      result.linuxMode !== "all" ||
      result.linuxPacked !== (scope === "docs" ? "none" : "all") ||
      requiredRisks.some((risk) => !result[risk])
    )
      throw new Error(`Change-scope self-test failed: ${name}`);
  }
  console.log("change-scope self-test passed");
}

export async function subsystemGraphs(refs: readonly string[], cwd: string) {
  const { inventoryDependencies } = await import("./affected-dependencies.ts");
  const trees = [...new Set(refs)].map((ref) => dependencyTree(ref, cwd));
  const generated = new Map<string, string>();
  if (trees.some(({ paths }) => paths.includes("tools/gen/types.ts"))) {
    execFileSync(process.execPath, ["run", "gen"], { cwd, timeout: 30_000 });
    const dir = "src/generated";
    for (const file of readdirSync(join(cwd, dir), { withFileTypes: true })) {
      if (!file.isFile()) throw new Error("Unsupported generated input");
      const path = dir + "/" + file.name;
      generated.set(path, readFileSync(join(cwd, path), "utf8"));
    }
  }
  const runtimeLoads = [...generated.keys()].map((consumer) => ({
    consumer,
    dependency: "tools/gen/types.ts",
  }));
  return Promise.all(
    trees.map((tree) =>
      inventoryDependencies(
        {
          paths: [...new Set([...tree.paths, ...generated.keys()])],
          readFile: (path) => tree.readFile(path) ?? generated.get(path),
          runtimeLoads,
        },
        null,
      ),
    ),
  );
}

export function classifyChange(
  { EVENT, BASE_SHA, HEAD_SHA, COMMENT_GUARD_PATHS }: NodeJS.ProcessEnv,
  readPaths: (base: string, head: string) => readonly string[] | null,
) {
  if (EVENT === "push" || EVENT === "schedule")
    return {
      scope: "full",
      windows: true,
      windows_acl: true,
      comment_guard: true,
      ...subsystemScope(null),
    };
  if (EVENT !== "pull_request" && EVENT !== "merge_group")
    throw new Error("Changes requires a supported CI event");

  const guardPaths =
    COMMENT_GUARD_PATHS?.trim().split(/\s+/).filter(Boolean) ?? [];
  if (
    !BASE_SHA ||
    !sha.test(BASE_SHA) ||
    !HEAD_SHA ||
    !sha.test(HEAD_SHA) ||
    guardPaths.length === 0
  )
    throw new Error(
      "PR and merge-group changes require valid BASE_SHA, HEAD_SHA and COMMENT_GUARD_PATHS",
    );
  const paths = readPaths(BASE_SHA, HEAD_SHA);
  const subsystems = subsystemScope(paths);
  if (paths === null) return { scope: "full", ...fullRisks, ...subsystems };
  return {
    scope: EVENT === "pull_request" ? scopeOf(paths) : "full",
    ...windowsRisk(paths, guardPaths),
    ...subsystems,
  };
}

if (import.meta.main) {
  if (process.argv[2] === "--self-test") {
    selfTest();
  } else {
    const cwd = process.cwd();
    const tested = process.env.CI_BUILD_SHA;
    let compare:
      { paths: readonly string[]; refs: readonly string[] } | undefined;
    const result = classifyChange(process.env, (base, head) => {
      try {
        requireTestedCheckout(tested, cwd);
        const { paths, mergeBaseSha } = testedChanges(base, head, tested, cwd);
        compare = { paths, refs: [mergeBaseSha, base, head, tested] };
        return paths;
      } catch {
        return null;
      }
    });
    if (compare && needsSubsystemGraph(compare.paths)) {
      try {
        const graphs = await subsystemGraphs(compare.refs, cwd);
        Object.assign(result, subsystemScope(compare.paths, graphs));
      } catch {
        console.error(
          "Subsystem import inventory unavailable. Running all subsystem checks.",
        );
      }
    }
    for (const [key, value] of Object.entries(result))
      console.log(`${key}=${value}`);
  }
}
