import { canonicalJson } from "../../src/core/config/pointer.ts";
import { policyGuard, type MergePolicy } from "./merge-evidence.ts";
import { isPlainJson } from "./plain-json.ts";
import { admittedProjects } from "./v3-selector.ts";

export type Repository = Readonly<{
  host: "github.com";
  owner: string;
  repo: string;
}>;

export type MergePolicyBindings = Readonly<{
  GITHUB_MERGE_POLICY?: unknown;
  GITHUB_REPOSITORY?: unknown;
  GITHUB_REPOSITORY_ID?: unknown;
  FORGE_CLOUD_PROJECT?: unknown;
  FORGE_MERGE_POLICIES?: unknown;
  FORGE_V3_PROJECTS?: unknown;
}>;

const MAX_POLICY_BYTES = 16_384;
const MAX_POLICIES_BYTES = 16_384 * 8;
const REPO_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}$/;
type PolicyResult =
  | Readonly<{ ok: true; policy: MergePolicy }>
  | Readonly<{ ok: false; code: "UNAVAILABLE"; reason: string }>;
type PolicyEntryResult =
  | Readonly<{
      ok: true;
      policy: MergePolicy;
      repository: Repository | undefined;
    }>
  | Readonly<{ ok: false; code: "UNAVAILABLE"; reason: string }>;

export function parseRepositorySlug(value: unknown): Repository | undefined {
  if (typeof value !== "string") return undefined;
  const parts = value.split("/");
  if (parts.length !== 2) return undefined;
  const [owner, repo] = parts as [string, string];
  if (
    !REPO_OWNER.test(owner) ||
    !REPO_NAME.test(repo) ||
    /^\.{1,2}$/.test(repo)
  )
    return undefined;
  return { host: "github.com", owner, repo };
}

/** Raw server values used by the parser, captured without an asynchronous boundary. */
export function mergePolicyBinding(env: MergePolicyBindings, project?: string) {
  return [
    env.GITHUB_MERGE_POLICY,
    env.GITHUB_REPOSITORY_ID,
    env.FORGE_CLOUD_PROJECT,
    env.FORGE_MERGE_POLICIES,
    project ?? env.FORGE_CLOUD_PROJECT,
    env.GITHUB_REPOSITORY,
    env.FORGE_V3_PROJECTS,
  ] as const;
}

function parseMergePolicies(
  raw: unknown,
): Readonly<Record<string, unknown>> | undefined {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    new TextEncoder().encode(raw).byteLength > MAX_POLICIES_BYTES ||
    !uniqueKeys(raw)
  )
    return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      !isPlainJson(value) ||
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    )
      return undefined;
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function policyFromValue(
  value: unknown,
  project: string,
  repository: unknown,
  slug: unknown,
  options: Readonly<{
    allowEntrySlug: boolean;
    requireSlug: boolean;
  }>,
):
  | Readonly<{ policy: MergePolicy; repository: Repository | undefined }>
  | undefined {
  if (
    !isPlainJson(value) ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.hasOwn(value, "digest") ||
    new TextEncoder().encode(JSON.stringify(value)).byteLength >
      MAX_POLICY_BYTES
  )
    return undefined;
  const record = value as Record<string, unknown>;
  let entryRepo: Repository | undefined;
  let policyInput = record;
  if (Object.hasOwn(record, "repository")) {
    if (!options.allowEntrySlug) return undefined;
    entryRepo = parseRepositorySlug(record.repository);
    if (entryRepo === undefined) return undefined;
    const { repository: _repository, ...rest } = record;
    policyInput = rest;
  }
  let envRepo: Repository | undefined;
  if (slug !== undefined) {
    envRepo = parseRepositorySlug(slug);
    if (envRepo === undefined) return undefined;
  }
  if (
    entryRepo !== undefined &&
    envRepo !== undefined &&
    (entryRepo.owner !== envRepo.owner || entryRepo.repo !== envRepo.repo)
  )
    return undefined;
  const resolvedRepo = entryRepo ?? envRepo;
  if (options.requireSlug && resolvedRepo === undefined) return undefined;
  const policy = { ...policyInput, digest: "0".repeat(64) };
  if (!policyGuard(policy) || policy.project !== project) return undefined;
  if (repository !== undefined) {
    if (
      typeof repository !== "string" ||
      !/^[1-9]\d{0,15}$/.test(repository) ||
      !Number.isSafeInteger(Number(repository)) ||
      policy.repositoryId !== Number(repository) ||
      policy.producer.repositoryId !== Number(repository)
    )
      return undefined;
  } else if (policy.producer.repositoryId !== policy.repositoryId)
    return undefined;
  if (
    !policy.requiredChecks.length ||
    new Set(policy.requiredChecks).size !== policy.requiredChecks.length
  )
    return undefined;
  return { policy, repository: resolvedRepo };
}

export function validateMergePolicies(env: MergePolicyBindings): boolean {
  const admitted = admittedProjects(env);
  if (
    admitted.length === 0 ||
    typeof env.FORGE_CLOUD_PROJECT !== "string" ||
    !admitted.includes(env.FORGE_CLOUD_PROJECT)
  )
    return false;
  const map = parseMergePolicies(env.FORGE_MERGE_POLICIES);
  if (map === undefined) return false;
  return (
    admitted.every((name) => Object.hasOwn(map, name)) &&
    Object.keys(map).every(
      (name) =>
        admitted.includes(name) && readMergePolicyPreimage(env, name).ok,
    )
  );
}

/** Only Worker configuration supplies expectations; no request data or I/O. */
export function readMergePolicyEntry(
  env: MergePolicyBindings,
  project?: string,
): PolicyEntryResult {
  const unavailable = {
    ok: false,
    code: "UNAVAILABLE",
    reason: "Server merge policy is missing or invalid",
  } as const;
  try {
    const target = project ?? env.FORGE_CLOUD_PROJECT;
    if (typeof target !== "string" || target === "") return unavailable;
    if (env.FORGE_MERGE_POLICIES !== undefined) {
      const admitted = admittedProjects(env);
      if (admitted.length === 0 || !admitted.includes(target))
        return unavailable;
      const map = parseMergePolicies(env.FORGE_MERGE_POLICIES);
      if (
        map === undefined ||
        Object.keys(map).some((name) => !admitted.includes(name)) ||
        !Object.hasOwn(map, target)
      )
        return unavailable;
      const bootstrap = target === env.FORGE_CLOUD_PROJECT;
      const entry = policyFromValue(
        map[target],
        target,
        bootstrap ? env.GITHUB_REPOSITORY_ID : undefined,
        bootstrap ? env.GITHUB_REPOSITORY : undefined,
        { allowEntrySlug: true, requireSlug: true },
      );
      return entry === undefined ? unavailable : { ok: true, ...entry };
    }
    if (target !== env.FORGE_CLOUD_PROJECT) return unavailable;
    const [raw, repository] = mergePolicyBinding(env, project);
    if (
      typeof raw !== "string" ||
      raw.length > MAX_POLICY_BYTES ||
      new TextEncoder().encode(raw).byteLength > MAX_POLICY_BYTES ||
      typeof repository !== "string" ||
      !/^[1-9]\d{0,15}$/.test(repository) ||
      !Number.isSafeInteger(Number(repository))
    )
      return unavailable;
    const value: unknown = JSON.parse(raw);
    if (!uniqueKeys(raw)) return unavailable;
    const entry = policyFromValue(
      value,
      target,
      repository,
      env.GITHUB_REPOSITORY,
      { allowEntrySlug: false, requireSlug: false },
    );
    return entry === undefined ? unavailable : { ok: true, ...entry };
  } catch {
    return unavailable;
  }
}

export function readMergePolicyPreimage(
  env: MergePolicyBindings,
  project?: string,
): PolicyResult {
  const entry = readMergePolicyEntry(env, project);
  return entry.ok ? { ok: true, policy: entry.policy } : entry;
}

export async function readMergePolicy(
  env: MergePolicyBindings,
  project?: string,
): Promise<PolicyResult> {
  const parsed = readMergePolicyPreimage(env, project);
  if (!parsed.ok) return parsed;
  try {
    const { digest: _digest, ...value } = parsed.policy;
    const hash = new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(canonicalJson(value)),
      ),
    );
    return {
      ok: true,
      policy: {
        ...parsed.policy,
        digest: Array.from(hash, (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join(""),
      },
    };
  } catch {
    return {
      ok: false,
      code: "UNAVAILABLE",
      reason: "Server merge policy is missing or invalid",
    };
  }
}

// JSON.parse checks grammar; this scan retains keys that parsing overwrites.
function uniqueKeys(raw: string): boolean {
  const stack: (Set<string> | undefined)[] = [];
  for (const match of raw.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}]|\[|\]/g)) {
    const token = match[0];
    if (token === "{" || token === "[")
      stack.push(token === "{" ? new Set<string>() : undefined);
    else if (token === "}" || token === "]") stack.pop();
    else if (/^\s*:/.test(raw.slice(match.index + token.length))) {
      const key = JSON.parse(token) as string,
        seen = stack.at(-1);
      if (!seen || seen.has(key)) return false;
      seen.add(key);
    }
  }
  return true;
}
