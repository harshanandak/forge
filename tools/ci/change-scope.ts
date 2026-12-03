import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gitExecutable } from "../git-executable.ts";
import { changeScopeCases } from "./change-scope-cases.ts";
import { windowsRisk } from "./windows-risk.ts";

export type Scope = "docs" | "full";

export function scopeOf(paths: readonly string[]): Scope {
  return paths.length > 0 &&
    paths.every(
      (path) =>
        path !== "docs/writing-a-block.md" &&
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

function git(args: string[], cwd: string): Buffer {
  return execFileSync(gitExecutable(), args, {
    shell: false,
    windowsHide: true,
    cwd,
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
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

function sourceTests(testedSha: string, cwd: string): string[] {
  const entries = gitRecords(
    git(
      [
        "ls-tree",
        "-rz",
        "--full-tree",
        "--format=%(objectmode)%x09%(path)",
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
    .filter((entry) => /^(?:100644|100755)\t/.test(entry))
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

function sealManifest(data: Omit<ChangeManifest, "digest">): ChangeManifest {
  const digest = createHash("sha256")
    .update(JSON.stringify(data))
    .digest("hex");
  return { ...data, digest };
}

export function classifyChangeManifest(
  input: ChangeManifestInput,
  cwd: string,
): ChangeManifest {
  const { event, testedSha, baseSha, headSha, commentGuardPaths } = input;
  const withDiff = diffEvents.has(event);
  if (!withDiff && !fullEvents.has(event))
    throw new Error("Changes requires a supported CI event");
  if (!validSha(testedSha))
    throw new Error("Changes requires a valid tested SHA");
  if (
    git(["rev-parse", "--verify", "HEAD"], cwd).toString().trim() !== testedSha
  )
    throw new Error("Tested SHA does not match the checkout");
  requireCommit(testedSha, cwd);

  let identity: ChangeIdentity = {
    baseSha: null,
    headSha: testedSha,
    testedSha,
    mergeBaseSha: null,
  };
  const paths = new Set<string>();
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
    if (
      git(["rev-parse", "--is-shallow-repository"], cwd).toString().trim() !==
      "false"
    )
      throw new Error("Changes requires complete Git history");
    requireCommit(baseSha, cwd);
    requireCommit(headSha, cwd);
    const mergeBaseSha = git(["merge-base", "--all", baseSha, headSha], cwd)
      .toString()
      .trim();
    if (!validSha(mergeBaseSha))
      throw new Error("Changes requires an unambiguous merge base");
    identity = { baseSha, headSha, testedSha, mergeBaseSha };
    for (const path of gitPaths(diffOutput(mergeBaseSha, headSha, cwd)))
      paths.add(path);

    if (testedSha !== headSha) {
      const parents = git(["show", "-s", "--format=%P", testedSha], cwd)
        .toString()
        .trim();
      if (parents !== `${baseSha} ${headSha}`)
        throw new Error("Tested merge does not match the event base and head");
      for (const path of gitPaths(diffOutput(baseSha, testedSha, cwd)))
        paths.add(path);
    }
  } else if (headSha !== undefined && headSha !== testedSha) {
    throw new Error("Full CI requires the head and tested SHA to match");
  }

  const selection = pathSelection(event, [...paths], commentGuardPaths ?? []);
  const tests = selection.scope === "full" ? sourceTests(testedSha, cwd) : [];
  const reasons = [...selection.reasons];
  if (selection.scope === "full" && tests.length === 0)
    reasons.push("source-inventory-empty");
  const data = {
    version: 1,
    ...identity,
    ...selection,
    tests,
    reasons: reasons.sort(),
  } satisfies Omit<ChangeManifest, "digest">;
  const manifest = sealManifest(data);
  if (Buffer.byteLength(JSON.stringify(manifest)) <= CHANGE_MANIFEST_MAX_BYTES)
    return manifest;
  return sealManifest({
    ...data,
    tests: [],
    reasons: [...reasons, "source-inventory-too-large"].sort(),
  });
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
  { EVENT, BASE_SHA, HEAD_SHA, COMMENT_GUARD_PATHS }: NodeJS.ProcessEnv,
  readPaths: (base: string, head: string) => readonly string[],
) {
  if (EVENT === "push" || EVENT === "schedule")
    return {
      scope: "full",
      windows: true,
      windows_acl: true,
      comment_guard: true,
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
  return {
    scope: EVENT === "pull_request" ? scopeOf(paths) : "full",
    ...windowsRisk(paths, guardPaths),
  };
}

if (import.meta.main) {
  if (process.argv[2] === "--self-test") {
    selfTest();
  } else {
    const result = classifyChange(process.env, (base, head) =>
      changedPaths(base, head, process.cwd()),
    );
    for (const [key, value] of Object.entries(result))
      console.log(`${key}=${value}`);
  }
}
