import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { posix } from "node:path";
import { gitExecutable } from "../git-executable.ts";
import type { ChangeManifest } from "./change-scope.ts";
import { nodeSensitive } from "./node-sensitive.ts";

type SourceManifest = Pick<ChangeManifest, "linuxMode" | "tests">;

function readManifestBytes(path: string, maxBytes: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxBytes)
      throw new Error("Expected a bounded regular source manifest file");
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > maxBytes)
      throw new Error("Source manifest exceeds byte limit");
    return buffer.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

function validSha(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 40 &&
    /^[a-f0-9]{40}$/.test(value)
  );
}

function stringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

export async function readSourceManifest(
  path: string,
  discovered: readonly string[],
): Promise<SourceManifest> {
  const { CHANGE_MANIFEST_MAX_BYTES } = await import("./change-scope.ts");
  let decoded: unknown;
  try {
    decoded = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        readManifestBytes(path, CHANGE_MANIFEST_MAX_BYTES),
      ),
    );
  } catch {
    throw new Error("Cannot read a valid bounded source manifest");
  }
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded))
    throw new Error("Malformed source manifest");
  const { digest, ...payload } = decoded as Record<string, unknown>;
  const {
    version,
    testedSha,
    headSha,
    baseSha,
    mergeBaseSha,
    scope,
    linuxMode,
    linuxPacked,
    windows,
    windows_acl,
    comment_guard,
    reasons,
    tests,
  } = payload;
  if (
    version !== 1 ||
    !validSha(testedSha) ||
    !validSha(headSha) ||
    !(baseSha === null || validSha(baseSha)) ||
    (baseSha === null
      ? mergeBaseSha !== null || headSha !== testedSha
      : !validSha(mergeBaseSha)) ||
    (scope !== "full" && scope !== "docs") ||
    (linuxMode !== "all" && linuxMode !== "affected") ||
    (linuxMode === "affected" && scope !== "full") ||
    (linuxPacked !== "all" && linuxPacked !== "none") ||
    typeof windows !== "boolean" ||
    typeof windows_acl !== "boolean" ||
    typeof comment_guard !== "boolean" ||
    !stringArray(reasons) ||
    !stringArray(tests)
  )
    throw new Error("Malformed or unsupported source manifest");
  const expected = createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex");
  if (digest !== expected)
    throw new Error("Source manifest digest does not match");
  const executable = gitExecutable();
  const git = (args: string[]) =>
    execFileSync(executable, args, {
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    });
  if (git(["rev-parse", "--verify", "HEAD"]).trim() !== testedSha)
    throw new Error("Source manifest tested SHA does not match the checkout");
  if (baseSha !== null && testedSha !== headSha) {
    const parents = git(["cat-file", "commit", testedSha])
      .split("\n\n", 1)[0]!
      .split("\n")
      .filter((line) => line.startsWith("parent "));
    if (parents.join("\n") !== `parent ${baseSha}\nparent ${headSha}`)
      throw new Error(
        "Source manifest base and head do not match the tested merge",
      );
  }
  const inventory = new Set(discovered);
  if (
    new Set(tests).size !== tests.length ||
    tests.some((file) => !inventory.has(file))
  )
    throw new Error("Source manifest contains duplicate or unknown test paths");
  return { linuxMode, tests };
}

export function selectSourceFiles(files: string[], major: string): string[] {
  if (major !== "24" && major !== "26")
    throw new Error("expected Node 24 or 26");
  return files.filter((file) => major === "24" || file in nodeSensitive);
}

// Conservative: include executable literals, shell shims and configured Node paths.
// Follow local test/tool helpers too; Node built-ins executed by Bun alone do not qualify.
export function nodeReferences(
  files: readonly { path: string; text: string }[],
): string[] {
  const byPath = new Map(files.map((file) => [file.path, file.text]));
  const node =
    /["'`]node(?:\.exe)?(?:["'`]|[ \t])|\bNODE_(?:EXE|PATH|BINARY)\b|process\.(?:versions\.node|version)\b|(?:exec|env) node\b/i;
  const npm =
    /\b(?:spawn(?:Sync)?|exec(?:File)?(?:Sync)?)\s*\(\s*\[?\s*["'`](?:npm|npx)(?:\.cmd)?(?:["'`]|[ \t])/i;
  const imports =
    /(?:from\s*|import\s*\(|require\s*\(|import\s*)["'](\.[^"']+)["']/g;
  const references = (path: string, seen: Set<string>): boolean => {
    if (seen.has(path)) return false;
    seen.add(path);
    const text = byPath.get(path);
    if (text === undefined) return false;
    if (node.test(text) || npm.test(text)) return true;
    return [...text.matchAll(imports)].some((match) => {
      const dependency = posix.normalize(
        posix.join(posix.dirname(path), match[1]!),
      );
      return (
        /^(test|tools|hub\/test)\//.test(dependency) &&
        references(dependency, seen)
      );
    });
  };
  return files
    .filter(
      ({ path }) =>
        path.endsWith(".test.ts") &&
        !path.endsWith("packed.integration.test.ts") &&
        references(path, new Set()),
    )
    .map(({ path }) => path);
}
