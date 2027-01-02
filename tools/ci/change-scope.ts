import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gitExecutable } from "../git-executable.ts";
import type { DependencyTree } from "./affected-dependencies.ts";
import {
  regressionGroups,
  regressionCommands,
  expandRegressions,
} from "./affected-selection.ts";
import { changeScopeCases } from "./change-scope-cases.ts";
import { packedScope } from "./packed-scope.ts";
import { inactiveSubsystemRoots, subsystemScope } from "./subsystem-scope.ts";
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

const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const DEPENDENCY_BATCH_MAX_BYTES = 12 * 1024 * 1024;
const DEPENDENCY_TREE_MAX_BYTES = 128 * 1024 * 1024;

function git(args: string[], cwd: string, input?: string): Buffer {
  return execFileSync(gitExecutable(), args, {
    shell: false,
    windowsHide: true,
    cwd,
    timeout: 30_000,
    maxBuffer: GIT_MAX_BUFFER,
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
const fullRisks = { windows: true, comment_guard: true };
const nativeDaemon = /^src\/assembly\/daemon-[^/]*\.ts$/;

function isNativePackageInput(path: string): boolean {
  return (
    path === "native" ||
    path.startsWith("native/") ||
    path === "tools/release/native-packages.ts" ||
    path === "tools/release/packed-manifest.ts" ||
    nativeDaemon.test(path) ||
    path === "src/version.ts" ||
    path === "bin/forge.ts" ||
    path === "bin/install-native.ts" ||
    path === "src/adapters/process/probe.ts" ||
    path === "src/adapters/package-manager/install-script.ts" ||
    path === "src/assembly/install-native.ts" ||
    path === "test/tools/release/install-native-proof.ts" ||
    path === "test/tools/release/install-native.integration.test.ts" ||
    path === ".github/workflows/ci.yml"
  );
}

export function nativePackageScope(paths: readonly string[] | null): boolean {
  if (paths === null) return true;
  return paths.some(isNativePackageInput);
}

export function nativeScope(paths: readonly string[] | null): boolean {
  if (paths === null) return true;
  return paths.some(
    (path) => path.startsWith("test/parity/") || isNativePackageInput(path),
  );
}
const diffEvents = new Set(["pull_request", "merge_group"]);
const fullEvents = new Set(["push", "schedule"]);

export const CHANGE_MANIFEST_MAX_BYTES = 1024 * 1024;

export type ChangeManifestInput = {
  event: string;
  testedSha: string;
  baseSha?: string;
  headSha?: string;
  commentGuardPaths?: readonly string[];
  requireSource?: boolean;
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
    const oids = [...requested];
    const check = git(
      ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
      cwd,
      oids.join("\n") + "\n",
    )
      .toString("ascii")
      .trimEnd()
      .split("\n");
    if (check.length !== oids.length)
      throw new Error("Invalid dependency blob metadata response");
    const batches: string[][] = [];
    let batch: string[] = [];
    let batchBytes = 0;
    let totalBytes = 0;
    for (let index = 0; index < oids.length; index++) {
      const oid = oids[index]!;
      const match = /^([a-f0-9]{40}) blob (\d+)$/.exec(check[index] ?? "");
      const size = Number(match?.[2]);
      const entryBytes = size + 64;
      if (match?.[1] !== oid || !Number.isSafeInteger(size) || size < 0)
        throw new Error("Invalid dependency blob metadata entry");
      if (entryBytes > DEPENDENCY_BATCH_MAX_BYTES)
        throw new Error(
          `Dependency blob exceeds batch limit (${size} bytes): ${oid}`,
        );
      totalBytes += entryBytes;
      if (totalBytes > DEPENDENCY_TREE_MAX_BYTES)
        throw new Error(
          `Dependency tree exceeds size limit (${totalBytes} bytes)`,
        );
      if (
        batch.length > 0 &&
        batchBytes + entryBytes > DEPENDENCY_BATCH_MAX_BYTES
      ) {
        batches.push(batch);
        batch = [];
        batchBytes = 0;
      }
      batch.push(oid);
      batchBytes += entryBytes;
    }
    if (batch.length > 0) batches.push(batch);

    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const current of batches) {
      const data = git(["cat-file", "--batch"], cwd, current.join("\n") + "\n");
      let offset = 0;
      for (const oid of current) {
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
  }
  return {
    paths: [...files.keys()],
    readFile: (path) => blobs.get(files.get(path) ?? ""),
  };
}

function allTests(testedSha: string, cwd: string): string[] {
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
        /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) &&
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

export function testedBaseParent(
  base: string,
  head: string,
  tested: string,
  cwd: string,
  allowMovedBase: boolean,
): string {
  const parents = git(["show", "-s", "--format=%P", tested], cwd)
    .toString()
    .trim()
    .split(" ");
  const [first, second] = parents;
  const mismatch = "Tested merge does not match the event base and head";
  if (parents.length !== 2 || !validSha(first) || second !== head)
    throw new Error(mismatch);
  if (first !== base && !allowMovedBase) throw new Error(mismatch);
  try {
    requireCommit(first, cwd);
    requireCommit(second, cwd);
    if (first !== base) git(["merge-base", "--is-ancestor", base, first], cwd);
  } catch (cause) {
    throw new Error(mismatch, { cause });
  }
  return first;
}

function testedChanges(
  base: string,
  head: string,
  tested: string,
  cwd: string,
  event: string | undefined,
) {
  if (
    git(["rev-parse", "--is-shallow-repository"], cwd).toString().trim() !==
    "false"
  )
    throw new Error("Changes requires complete Git history");
  const baseType = git(
    ["cat-file", "--batch-check=%(objecttype)"],
    cwd,
    base + "\n",
  )
    .toString()
    .trim();
  const mergeGroupBaseMissing =
    event === "merge_group" && baseType === `${base} missing`;
  if (!mergeGroupBaseMissing) requireCommit(base, cwd);
  requireCommit(head, cwd);
  if (mergeGroupBaseMissing) return "merge-group-base-missing";
  const mergeBases = git(["merge-base", "--all", base, head], cwd)
    .toString()
    .trim()
    .split("\n");
  if (mergeBases.length > 1 && mergeBases.every(validSha)) {
    if (tested !== head)
      testedBaseParent(base, head, tested, cwd, event === "pull_request");
    return "ambiguous-merge-base";
  }
  const [mergeBaseSha] = mergeBases;
  if (!validSha(mergeBaseSha))
    throw new Error("Changes requires an unambiguous merge base");
  const paths = new Set(gitPaths(diffOutput(mergeBaseSha, head, cwd)));
  const testedBase =
    tested === head
      ? null
      : testedBaseParent(base, head, tested, cwd, event === "pull_request");
  if (testedBase) {
    for (const path of gitPaths(diffOutput(testedBase, tested, cwd)))
      paths.add(path);
    if (testedBase !== base)
      for (const path of gitPaths(diffOutput(base, testedBase, cwd)))
        paths.add(path);
  }
  return { mergeBaseSha, testedBase, paths: [...paths] };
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
  let testedBase: string | null = null;
  let fallback: string | undefined;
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
    const diff = testedChanges(baseSha, headSha, testedSha, cwd, event);
    if (typeof diff === "string") fallback = diff;
    else {
      identity = {
        baseSha,
        headSha,
        testedSha,
        mergeBaseSha: diff.mergeBaseSha,
      };
      paths = diff.paths;
      testedBase = diff.testedBase;
    }
  } else if (headSha !== undefined && headSha !== testedSha) {
    throw new Error("Full CI requires the head and tested SHA to match");
  }

  const selection: PathSelection = fallback
    ? {
        scope: "full",
        linuxMode: "all",
        linuxPacked: "all",
        ...fullRisks,
        reasons: [fallback],
      }
    : pathSelection(event, paths, commentGuardPaths ?? []);
  if (input.requireSource && selection.scope === "docs") {
    selection.scope = "full";
    selection.linuxPacked = "all";
  }
  const files = selection.scope === "full" ? allTests(testedSha, cwd) : [];
  const tests = files.filter(
    (path) =>
      path.endsWith(".test.ts") && !path.endsWith("packed.integration.test.ts"),
  );
  return {
    files,
    paths,
    testedBase,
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

function configuredGroups(
  testedSha: string,
  cwd: string,
  files: readonly string[],
) {
  return regressionGroups(
    regressionCommands(
      git(["show", testedSha + ":.forge/config.yaml"], cwd).toString("utf8"),
    ),
    files,
  );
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
  const { files, paths, testedBase, data } = prepareManifest(input, cwd);
  if (input.selectAffected !== true) return finalizeManifest(data);
  const groups =
    data.scope === "full" ? configuredGroups(data.testedSha, cwd, files) : [];
  if (
    !data.mergeBaseSha ||
    !data.reasons.includes("affected-selection-inactive")
  )
    return Promise.resolve(finalizeManifest(data));
  return affectedManifest(
    data,
    paths,
    data.mergeBaseSha,
    testedBase,
    cwd,
    groups,
  );
}

async function affectedManifest(
  data: Omit<ChangeManifest, "digest">,
  paths: string[],
  mergeBaseSha: string,
  testedBase: string | null,
  cwd: string,
  groups: string[][],
): Promise<ChangeManifest> {
  const reasons = data.reasons.filter(
    (reason) => reason !== "affected-selection-inactive",
  );
  const fallback = (reason: string, detail?: string) => {
    const clean = detail?.replace(/[\r\n]+/g, " ").slice(0, 200);
    console.warn(
      `::warning::Affected test selection fell back to all tests (${clean ? `${reason}: ${clean}` : reason})`,
    );
    return finalizeManifest({
      ...data,
      reasons: [
        ...reasons,
        reason,
        ...(clean ? [`fallback-detail:${clean}`] : []),
      ],
    });
  };
  try {
    const { selectAffectedTests } = await import("./affected-domains.ts");
    const isDocumentation = (path: string) => scopeOf([path]) === "docs";
    if (!selectAffectedTests(paths, data.tests, isDocumentation)) {
      const example =
        paths.find(
          (path) => !selectAffectedTests([path], data.tests, isDocumentation),
        ) ?? paths[0];
      return fallback("unowned-or-shared-change", example);
    }

    const { inventoryDependencies } =
      await import("./affected-dependencies.ts");
    const tested = dependencyTree(data.testedSha, cwd);
    const ancestor = dependencyTree(mergeBaseSha, cwd);
    const inventories = [await inventoryDependencies(ancestor, tested)];
    if (testedBase && testedBase !== mergeBaseSha)
      inventories.push(
        await inventoryDependencies(dependencyTree(testedBase, cwd), tested),
      );
    const firstUncertainty = inventories.flatMap(
      ({ uncertainties }) => uncertainties,
    )[0];
    if (firstUncertainty)
      return fallback(
        "dependency-inventory-uncertain",
        `${firstUncertainty.tree}:${firstUncertainty.reason}@${firstUncertainty.file}`,
      );
    const unknownPaths = inventories.map(
      (inventory) => new Set(inventory.consumersOf(paths).unknownPaths),
    );
    const unknownExample = paths.find((path) =>
      unknownPaths.every((unknown) => unknown.has(path)),
    );
    if (unknownExample)
      return fallback("unknown-dependency-path", unknownExample);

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
        return fallback("unexplained-consumers", changed);
      for (const test of result.tests) selected.add(test);
      if (result.linuxPacked === "all") linuxPacked = "all";
    }
    if (!selected.size) return fallback("unexplained-consumers", paths[0]);
    const regression = expandRegressions(
      groups,
      [...selected, ...paths],
      linuxPacked === "all",
    );
    for (const test of regression.tests) selected.add(test);
    if (regression.packed) linuxPacked = "all";
    return finalizeManifest({
      ...data,
      tests: [...selected].sort(),
      linuxPacked,
      linuxMode: "affected",
      reasons: [...reasons, "affected-consumers"],
    });
  } catch (error) {
    return fallback(
      "dependency-inventory-unavailable",
      error instanceof Error ? error.message : String(error),
    );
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

export function classifyChange(
  env: NodeJS.ProcessEnv,
  readPaths: (base: string, head: string) => readonly string[] | null,
) {
  const result = classifyEvent(env, readPaths);
  if (env.EVENT !== "pull_request" || !env.DEV_POLICY) return result;
  if (env.DEV_POLICY === "clean") return result;
  return { ...result, scope: "full", windows: true, packed: true };
}

function classifyEvent(
  {
    EVENT,
    SCHEDULED_RUN,
    DEV_POLICY,
    VERIFIED_BEFORE,
    BASE_SHA,
    HEAD_SHA,
    COMMENT_GUARD_PATHS,
  }: NodeJS.ProcessEnv,
  readPaths: (base: string, head: string) => readonly string[] | null,
) {
  if (
    EVENT === "schedule" &&
    (SCHEDULED_RUN === "mac" || SCHEDULED_RUN === "packages")
  )
    return {
      scope: "none",
      windows: false,
      comment_guard: false,
      ...subsystemScope(null),
      native: false,
      native_packages: SCHEDULED_RUN === "packages",
      packed: false,
    };
  const guardPaths =
    COMMENT_GUARD_PATHS?.trim().split(/\s+/).filter(Boolean) ?? [];
  if (EVENT === "push" || EVENT === "workflow_dispatch") {
    const paths =
      EVENT === "push" &&
      BASE_SHA &&
      sha.test(BASE_SHA) &&
      !/^0+$/.test(BASE_SHA) &&
      VERIFIED_BEFORE === BASE_SHA &&
      HEAD_SHA &&
      sha.test(HEAD_SHA) &&
      guardPaths.length
        ? readPaths(BASE_SHA, HEAD_SHA)
        : null;
    return {
      scope: "full",
      windows: true,
      comment_guard:
        paths === null || windowsRisk(paths, guardPaths).comment_guard,
      ...subsystemScope(null),
      native: true,
      native_packages: true,
      packed: true,
    };
  }
  if (EVENT !== "pull_request" && EVENT !== "merge_group")
    throw new Error("Changes requires a supported CI event");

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
  const scoped = subsystemScope(paths);
  const subsystems =
    EVENT === "merge_group" && Object.values(scoped).some(Boolean)
      ? subsystemScope(null)
      : scoped;
  if (paths === null)
    return {
      scope: "full",
      ...fullRisks,
      ...(EVENT === "pull_request" && DEV_POLICY === "clean"
        ? { fallback_policy: "owner" }
        : {}),
      ...subsystems,
      native: true,
      native_packages: true,
      packed: true,
    };
  return {
    scope: EVENT === "pull_request" ? scopeOf(paths) : "full",
    ...windowsRisk(paths, guardPaths),
    ...subsystems,
    native: nativeScope(paths),
    native_packages: nativePackageScope(paths),
    packed: packedScope(paths),
  };
}

if (import.meta.main) {
  if (process.argv[2] === "--self-test") {
    selfTest();
  } else if (process.argv[2] === "--precheck") {
    const cwd = process.cwd();
    const tested = process.env.CI_BUILD_SHA;
    try {
      classifyChangeManifest(
        {
          event: process.env.EVENT ?? "",
          testedSha: tested ?? "",
          baseSha: process.env.BASE_SHA ?? "",
          headSha: process.env.HEAD_SHA ?? "",
          commentGuardPaths:
            process.env.COMMENT_GUARD_PATHS?.trim()
              .split(/\s+/)
              .filter(Boolean) ?? [],
        },
        cwd,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        process.env.EVENT === "pull_request" &&
        message === "Tested merge does not match the event base and head" &&
        tested &&
        tested !== process.env.HEAD_SHA
      ) {
        console.error(
          `::error::Stale PR merge ref: tested merge commit ${tested} does not match event base ${process.env.BASE_SHA ?? ""} and head ${process.env.HEAD_SHA ?? ""}. Refresh and re-run CI so the merge ref is recreated for the exact head; do not debug install steps.`,
        );
      } else {
        console.error(`::error::${message}`);
      }
      process.exitCode = 1;
    }
  } else {
    const cwd = process.cwd();
    const tested = process.env.CI_BUILD_SHA;
    const result = classifyChange(process.env, (base, head) => {
      try {
        requireTestedCheckout(tested, cwd);
        if (process.env.EVENT === "push") {
          if (head !== tested) return null;
          git(["merge-base", "--is-ancestor", base, head], cwd);
          return gitPaths(diffOutput(base, head, cwd));
        }
        const diff = testedChanges(base, head, tested, cwd, process.env.EVENT);
        if (typeof diff !== "string") return diff.paths;
        console.warn(`::warning::Changes using full verification (${diff})`);
      } catch {
        return null;
      }
      return null;
    });
    if (
      process.env.EVENT === "pull_request" &&
      result.scope === "full" &&
      tested &&
      git(["ls-tree", tested, "--", ".forge/config.yaml"], cwd).length
    ) {
      const members = configuredGroups(
        tested,
        cwd,
        allTests(tested, cwd),
      ).flat();
      if (process.env.DEV_POLICY !== "clean")
        result.packed ||= members.some((file) =>
          file.endsWith("packed.integration.test.ts"),
        );
      for (const job of ["cloud", "team"] as const) {
        const roots = inactiveSubsystemRoots(
          job === "cloud" ? { CI_CLOUD: "false" } : { CI_TEAM: "false" },
        );
        result[job] ||= members.some((file) =>
          roots.some((root) => file === root || file.startsWith(root + "/")),
        );
      }
    }
    for (const [key, value] of Object.entries(result))
      console.log(`${key}=${value}`);
  }
}
