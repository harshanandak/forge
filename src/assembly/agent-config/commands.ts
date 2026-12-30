import {
  sessionStart,
  preToolUse,
  postToolUse,
  stopHook,
} from "./orientation.ts";
import { secretShape } from "../../blocks/agent-config/secrets.ts";
import { homedir, tmpdir } from "node:os";
import { basename, join, posix } from "node:path";
import { yamlConfigCodec } from "../../adapters/config-yaml/index.ts";
import {
  createPrivateRunDirectory,
  removePrivateTreeNow,
  attempt,
  errorCode,
  nodeFallbackFiles,
} from "../../adapters/fs/durable-io.ts";
import {
  entryKind,
  listBoundedEntries,
  nodeConfigFiles,
  pointsToSamePath,
  resolveIn,
  writeDurableIfExpected,
} from "../../adapters/fs/index.ts";
import { readNamedFiles } from "../../adapters/fs/named-files.ts";
import { nodeProjectFiles } from "../../adapters/fs/project-files.ts";
import { MANIFEST_SCHEMA } from "../../blocks/agent-config/schemas.ts";
import {
  compileBundle,
  MANIFEST_PATH,
  type AgentConfigManifest,
} from "../../blocks/agent-config/index.ts";
import {
  BLOCK_END,
  BLOCK_START,
  renderInstructions,
  type RenderedFile,
} from "../../blocks/agent-config/instructions.ts";
import {
  renderedHttpVariables,
  renderMcp,
} from "../../blocks/agent-config/mcp.ts";
import {
  APPLIED_SCHEMA_VERSION,
  buildApplyJournal,
  FORMER_ROUTING_POLICY_PATH,
  isRemovableStandalonePath,
  parseAppliedState,
  parseApplyJournal,
  planApply,
  planKeyStates,
  planTargetPaths,
  ROUTING_POLICY_PATH,
  type AppliedStateRecord,
  type LinkedClaudeSkills,
} from "../../blocks/agent-config/plan.ts";
import {
  poolKeyFor,
  parseQuotaSnapshot,
  type SnapshotParse,
} from "../../blocks/routing/quota-pace.ts";
import type { ConfigProblem } from "../../blocks/agent-config/secrets.ts";
import { selectRoutingScope } from "../../blocks/routing/routing-scope.ts";
import type { RoutingPolicy } from "../../blocks/routing/routing-policy.ts";
import {
  eligibleChain,
  matches,
  resolveRouteChain,
  type VerifiedScope,
} from "../../blocks/routing/resolve-route.ts";
import { PIN_PATH, parseSource } from "../../blocks/agent-config/source.ts";
import {
  normalizePublicKeyPem,
  TRUST_SCHEMA_VERSION,
  verifyBundleTrust,
  type DeviceTrustRecord,
  type TrustFailureCode,
} from "../../blocks/agent-config/trust.ts";
import { bindContext } from "../../contract/context.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { validateWithSchema } from "../../contract/schema.ts";
import { digestBytes } from "../../core/config/pointer.ts";
import { refuse } from "../../core/trust/index.ts";
import type { ForegroundHandler } from "../first-party.ts";
import { fetchFromDevice, type DeviceUpstream } from "./settings-carrier.ts";
import {
  refuseFilteredPaths,
  assertNoConfigFilters,
  assertNoUnrelatedStagedPaths,
  fetchUpstream,
  syncStatus,
  gitRunner,
  readGit,
  commitSha,
  completedHead,
  headUnavailable,
  interruptedHead,
  mustSucceed,
  probeGit,
  probeHead,
  runMutation,
  stagePaths,
  stepFailure,
  treeOf,
  unstagePaths,
  wasInterrupted,
  worktreeMatchesIndex,
  type Expected,
  type Settle,
} from "./git-sync.ts";
import type { OpenBlockTrust } from "./listed-blocks.ts";
import { auditHarnessMemory } from "./migrate.ts";
import {
  createApplyBackup,
  deleteApplyBackup,
  restoreApplyJournal,
} from "./rollback.ts";
import {
  assertPrivateRecordValid,
  readAppliedState,
  readApplyJournal,
  readDeviceTrust,
  withAgentConfigLock,
  writeAppliedState,
  writeApplyJournal,
  deleteAppliedState,
  writeDeviceTrust,
} from "./trust-store.ts";

const CONFIGURATION = {
  folders: [
    "hooks",
    "instructions",
    "mcp",
    "routing",
    "secrets",
    "skills",
    "workflows",
  ],
  files: [MANIFEST_PATH, PIN_PATH],
};
const configurationFor = (...manifests: readonly AgentConfigManifest[]) => ({
  folders: CONFIGURATION.folders,
  files: [
    ...CONFIGURATION.files,
    ...new Set(manifests.flatMap(({ profile }) => profile.blocks ?? [])),
  ],
});
const INSTALLED_BYTES = 1_048_576;
const SHOWN_PROBLEMS = 50;
const MAX_TRUST_REVISION = 1_000_000_000;
const QUOTA_SNAPSHOT_PATH = ".agent-state/quota-snapshot.json";
const QUOTA_SNAPSHOT_BYTES = 262_144;

type AttendedApproval = NonNullable<
  Parameters<ForegroundHandler>[2]["attendedApproval"]
>;

function invalid(problems: readonly ConfigProblem[]): never {
  throw new ForgeFailure({
    code: "INPUT_INVALID",
    message: `Problems found in the agent configuration: ${problems.length}.`,
    observed: { problems: problems.slice(0, SHOWN_PROBLEMS) },
    retry: "never",
  });
}

function installedState({ path, owns, content }: RenderedFile): string {
  let text: string;
  try {
    const bytes = nodeProjectFiles(homedir()).read(path, INSTALLED_BYTES);
    text = new TextDecoder().decode(bytes);
  } catch (error) {
    return errorCode(error) === "ENOENT" ? "missing" : "unreadable";
  }
  if (owns === "file") return text === content ? "same" : "different";
  const from = text.indexOf(BLOCK_START);
  if (from < 0) return "missing";
  const to = text.indexOf(BLOCK_END, from) + BLOCK_END.length;
  return text.slice(from, to) === content.trimEnd() ? "same" : "different";
}

function loadAndRender(root: string) {
  const named = readNamedFiles(root, { folders: [], files: [MANIFEST_PATH] });
  const manifest = parseSource(
    MANIFEST_PATH,
    new TextDecoder().decode(named.get(MANIFEST_PATH)),
    MANIFEST_SCHEMA,
    yamlConfigCodec,
  );
  const parsed = manifest.ok ? [manifest.value as AgentConfigManifest] : [];
  const files = readNamedFiles(root, configurationFor(...parsed));
  const compiled = compileBundle(files, yamlConfigCodec);
  if (!compiled.ok) return invalid(compiled.problems);
  const { bundle } = compiled;
  const instructions = renderInstructions(bundle);
  const mcp = renderMcp(bundle, process.platform);
  if (!instructions.ok || !mcp.ok)
    return invalid(
      [instructions, mcp].flatMap((each) => (each.ok ? [] : each.problems)),
    );
  return { files, bundle, instructions, mcp };
}

async function requireApproval(
  approve: AttendedApproval,
  ask: string,
  command: string,
): Promise<void> {
  if (!(await approve(ask)))
    refuse(
      "APPROVAL_REQUIRED",
      `Attended owner approval is required for ${command}.`,
      {
        repair: `Run \`${command}\` in an attended terminal to approve.`,
      },
    );
}

async function check(
  root: string,
  deviceRoot: string,
  _args: object,
  _approve: AttendedApproval,
  _signal: AbortSignal | undefined,
  openBlockTrust: OpenBlockTrust | undefined,
) {
  const { files, bundle, instructions, mcp } = loadAndRender(root);
  const { listedBlocks } = await import("./listed-blocks.ts");
  const listed = await listedBlocks(bundle.listedBlocks, openBlockTrust);
  const trust = readDeviceTrust(deviceRoot);
  const applied = readAppliedState(deviceRoot);
  const pinBytes = files.get(PIN_PATH);
  const state = verifyBundleTrust({
    trust,
    profile: bundle.manifest.profile.name,
    bundleDigest: bundle.bundleDigest,
    pinBytes,
    appliedRevision: applied?.revision,
  });
  return {
    report: {
      sync: await syncStatus(
        root,
        applied?.bundleDigest === bundle.bundleDigest,
        _signal,
      ),
      profile: bundle.manifest.profile.name,
      digest: bundle.bundleDigest,
      files: instructions.files.map((file) => ({
        agent: file.harness,
        path: file.path,
        owns: file.owns,
        state: installedState(file),
      })),
      servers: mcp.rendered.map(({ harness, path, servers }) => ({
        agent: harness,
        path,
        names: Object.keys(servers),
      })),
      skills: bundle.skills.map(({ name }) => name),
      variables: mcp.variables,
      unsupported: mcp.unsupported,
      ...(mcp.excluded ? { excluded: mcp.excluded } : {}),
      blocks: listed.states,
      trust: state.ok
        ? { state: "trusted", source: state.source, revision: state.revision }
        : { state: state.code.toLowerCase(), message: state.message },
    },
    configured:
      trust !== undefined || applied !== undefined || pinBytes !== undefined,
  };
}

function quotaSnapshot(
  home: string,
  override: string | undefined,
): SnapshotParse {
  const path =
    override === undefined ? join(home, QUOTA_SNAPSHOT_PATH) : override;
  const read = attempt(() =>
    nodeFallbackFiles.read(path, QUOTA_SNAPSHOT_BYTES),
  );
  if (read === undefined) return { warning: "quota snapshot unreadable" };
  if (read.kind === "missing")
    return override === undefined
      ? {}
      : { warning: "quota snapshot ignored: file not found" };
  if (read.kind !== "ok")
    return { warning: `quota snapshot ignored: ${read.kind}` };
  try {
    return parseQuotaSnapshot(JSON.parse(read.text));
  } catch {
    return { warning: "quota snapshot ignored: not JSON" };
  }
}

type CheckedRouting = {
  policy: Extract<RoutingPolicy, { available: true }>;
  scope: VerifiedScope;
};

export function routingSource(
  root: string,
  deviceRoot: string,
  env: Readonly<Record<string, string>>,
): ReturnType<typeof readSource> {
  return readSource(root, deviceRoot, basename(root), env);
}

function readSource(
  root: string,
  deviceRoot: string,
  project: unknown,
  env?: Readonly<Record<string, string>>,
):
  | "untrusted"
  | "invalid-project"
  | (CheckedRouting & {
      quota: SnapshotParse["snapshot"];
      warning: SnapshotParse["warning"];
    }) {
  try {
    return trustedSource(root, deviceRoot, project, env) ?? "untrusted";
  } catch {
    refuse("INPUT_CONFLICT", "Cannot verify the applied routing policy.");
  }
}

function trustedSource(
  root: string,
  deviceRoot: string,
  project: unknown,
  env?: Readonly<Record<string, string>>,
) {
  const applied = readAppliedState(deviceRoot);
  const path = applied?.files[ROUTING_POLICY_PATH]
    ? ROUTING_POLICY_PATH
    : FORMER_ROUTING_POLICY_PATH;
  const environment = env ?? process.env;
  const home =
    process.platform === "win32" ? environment.USERPROFILE : environment.HOME;
  if (!home || !applied?.files[path]) return;
  const { files, bundle } = loadAndRender(root);
  const { profile } = bundle.manifest;
  const scope = profile.routingScope;
  if (
    !scope ||
    applied.profile !== profile.name ||
    applied.bundleDigest !== bundle.bundleDigest
  )
    return;
  const verified = verifyBundleTrust({
    trust: readDeviceTrust(deviceRoot),
    profile: profile.name,
    bundleDigest: bundle.bundleDigest,
    pinBytes: files.get(PIN_PATH),
    appliedRevision: applied.revision,
  });
  if (!verified.ok || verified.revision !== applied.revision) return;
  const digest = digestBytes(
    nodeProjectFiles(home, { strict: true }).read(path, INSTALLED_BYTES),
  );
  if (
    digest !== applied.files[path] ||
    digest !==
      bundle.routing.find((file) => file.path === profile.routing)?.digest
  )
    return;
  const journal = readApplyJournal(deviceRoot);
  if (
    journal?.status !== "committed" ||
    journal.profile !== profile.name ||
    journal.revision !== applied.revision ||
    journal.bundleDigest !== bundle.bundleDigest
  )
    return;
  const denied = new Set(
    profile.deniedProviders?.map((name) => name.toLowerCase()),
  );
  const policy = bundle.routingPolicy;
  if (!policy.available) return;
  const selected = selectRoutingScope(scope, project);
  if (!selected) return "invalid-project" as const;
  const source = restrictRouting(policy, selected, denied);
  if (!source) return;
  const { snapshot: quota, warning } = quotaSnapshot(
    home,
    environment.FORGE_QUOTA_SNAPSHOT,
  );
  if (!env) return { ...source, policy, quota, warning };
  const keys = new Set(
    quota &&
      Object.values(source.policy.targets).map((target) =>
        poolKeyFor(target, quota),
      ),
  );
  return {
    ...source,
    quota: quota && {
      ...quota,
      pools: Object.fromEntries(
        Object.entries(quota.pools).filter(([id]) => keys.has(id)),
      ),
    },
    warning: warning && "quota snapshot ignored",
  };
}

export function restrictRouting(
  policy: Extract<RoutingPolicy, { available: true }>,
  selected: NonNullable<ReturnType<typeof selectRoutingScope>>,
  denied: ReadonlySet<string>,
): CheckedRouting | undefined {
  if (
    Object.values(policy.targets).some((target) =>
      denied.has(target.provider.toLowerCase()),
    )
  )
    return;
  const scope = {
    ...selected,
    placements: Object.fromEntries(
      Object.entries(selected.placements).filter(
        ([, placement]) =>
          placement.zoneOrOrg === selected.zoneOrOrg &&
          !denied.has(placement.provider.toLowerCase()),
      ),
    ),
    restrictions: { user: {}, zoneOrOrg: {}, project: {} },
  };
  const targets: Record<string, (typeof policy.targets)[string]> = {};
  function projectRoute(first: string) {
    const ids = eligibleChain(policy, scope, first);
    for (const id of ids) {
      const { fallbacks: _fallbacks, ...target } = policy.targets[id]!;
      targets[id] = target;
    }
    return { target: ids[0] ?? "", ...(ids.length > 1 ? { chain: ids } : {}) };
  }
  const roles = Object.fromEntries(
    Object.entries(policy.roles)
      .filter(([, role]) => matches(scope, role.scope))
      .map(([name, role]) => [name, { ...role, ...projectRoute(role.target) }]),
  );
  const temporary = policy.temporary
    .filter(
      (entry) =>
        Object.hasOwn(roles, entry.role) && matches(scope, entry.scope),
    )
    .map(({ reason: _reason, ...entry }) => ({
      ...entry,
      ...projectRoute(entry.target),
    }));
  return { policy: { available: true, roles, temporary, targets }, scope };
}

function route(
  root: string,
  deviceRoot: string,
  args: Record<string, unknown>,
): object {
  const size =
    args.size === "small" || args.size === "normal" || args.size === "hard"
      ? args.size
      : undefined;
  const explicit = Array.isArray(args.explicit)
    ? args.explicit.filter((id): id is string => typeof id === "string")
    : undefined;
  const found = readSource(
    root,
    deviceRoot,
    Object.hasOwn(args, "project") ? args.project : undefined,
  );
  if (found === "invalid-project")
    refuse(
      "INPUT_INVALID",
      "Pass --project with the exact name of a project in the trusted routing scope.",
    );
  const result =
    found === "untrusted"
      ? undefined
      : resolveRouteChain(
          found.policy,
          found.scope,
          String(args.role),
          Date.now(),
          {
            ...(found.quota === undefined ? {} : { quota: found.quota }),
            ...(size === undefined ? {} : { size }),
            ...(explicit === undefined ? {} : { explicit }),
          },
        );
  if (result?.ok) {
    const warning = found === "untrusted" ? undefined : found.warning;
    return {
      primary: result.primary,
      fallbacks: result.fallbacks,
      quota: {
        ...(result.quota ?? { size: "normal" as const, candidates: [] }),
        ...(warning === undefined ? {} : { warning }),
      },
    };
  }
  if (result?.ok === false && result.code === "UNKNOWN_ROLE")
    refuse("INPUT_INVALID", "Unknown routing role.");
  if (result?.ok === false && result.code === "QUOTA_EXHAUSTED")
    refuse(
      "INPUT_CONFLICT",
      `Every eligible route is quota-exhausted${
        result.retryAt === undefined ? "" : `; retry at ${result.retryAt}`
      }.`,
    );
  refuse(
    "INPUT_CONFLICT",
    "A trusted, applied policy with an eligible route is required.",
  );
}

async function init(
  root: string,
  deviceRoot: string,
  args: Record<string, unknown>,
  approve: AttendedApproval,
): Promise<object> {
  const rawKey =
    typeof args.publicKey === "string" ? args.publicKey : undefined;
  const publicKey =
    rawKey === undefined ? undefined : normalizePublicKeyPem(rawKey);
  if (rawKey !== undefined && publicKey === undefined)
    refuse(
      "INPUT_INVALID",
      "publicKey must be an Ed25519 SPKI PEM public key.",
    );
  const profile = loadAndRender(root).bundle.manifest.profile.name;
  const existing = readDeviceTrust(deviceRoot);
  if (existing && existing.profile !== profile)
    refuse("INPUT_CONFLICT", "This device is bound to a different profile.");
  const suffix = publicKey
    ? " and pin the supplied Ed25519 owner public key"
    : "";
  await requireApproval(
    approve,
    `Bind this device to agent-config profile "${profile}"${suffix}.`,
    "forge setup init",
  );
  return withAgentConfigLock(deviceRoot, () => {
    const current = readDeviceTrust(deviceRoot);
    if (current && current.profile !== profile)
      refuse("INPUT_CONFLICT", "This device is bound to a different profile.");
    if (loadAndRender(root).bundle.manifest.profile.name !== profile)
      refuse(
        "INPUT_CONFLICT",
        "The configuration profile changed during approval.",
      );
    const key = publicKey ?? current?.publicKey;
    const record: DeviceTrustRecord = {
      schemaVersion: TRUST_SCHEMA_VERSION,
      profile,
      revision: current?.revision ?? 0,
      ...(current?.pinnedDigest ? { pinnedDigest: current.pinnedDigest } : {}),
      ...(key ? { publicKey: key } : {}),
      updatedAt: new Date().toISOString(),
    };
    writeDeviceTrust(deviceRoot, record);
    return {
      profile,
      revision: record.revision,
      hasPublicKey: record.publicKey !== undefined,
      ...(record.pinnedDigest ? { pinnedDigest: record.pinnedDigest } : {}),
    };
  });
}

async function trust(
  root: string,
  deviceRoot: string,
  args: Record<string, unknown>,
  approve: AttendedApproval,
): Promise<object> {
  const { bundle, files } = loadAndRender(root);
  const profile = bundle.manifest.profile.name;
  const digest = bundle.bundleDigest;
  const existing = readDeviceTrust(deviceRoot);
  if (!existing)
    refuse(
      "CONTEXT_MISSING",
      "Run `forge setup init` before trusting a bundle.",
    );
  if (existing.profile !== profile)
    refuse("INPUT_CONFLICT", "This device is bound to a different profile.");
  const applied = readAppliedState(deviceRoot);
  if (applied && applied.profile !== profile)
    refuse(
      "INPUT_CONFLICT",
      "Device applied state belongs to a different profile.",
    );
  const floorRevision = Math.max(existing.revision, applied?.revision ?? 0);
  function signedRevision(
    record: NonNullable<typeof existing>,
    pinBytes: Uint8Array | undefined,
    floor: number,
  ) {
    if (!record.publicKey) return undefined;
    const verified = verifyBundleTrust({
      trust: record,
      profile,
      bundleDigest: digest,
      pinBytes,
      appliedRevision: floor,
    });
    if (!verified.ok) refuse(trustErrorCode(verified.code), verified.message);
    if (args.revision !== undefined && args.revision !== verified.revision)
      refuse("INPUT_CONFLICT", "Use the revision signed in bundle.pin.json.");
    return verified.revision;
  }
  const signed = signedRevision(existing, files.get(PIN_PATH), floorRevision);
  const revision =
    signed ??
    (typeof args.revision === "number" ? args.revision : floorRevision + 1);
  if (signed === undefined && revision <= floorRevision)
    refuse(
      "INPUT_CONFLICT",
      "Trust revision must exceed the current trusted and applied revision.",
    );
  if (revision > MAX_TRUST_REVISION)
    refuse(
      "INPUT_CONFLICT",
      "Trust revision exceeds the maximum allowed revision.",
    );
  await requireApproval(
    approve,
    `Trust agent-config profile "${profile}" at revision ${revision} with digest ${digest}.`,
    "forge setup trust",
  );
  return withAgentConfigLock(deviceRoot, () => {
    const current = readDeviceTrust(deviceRoot);
    const currentApplied = readAppliedState(deviceRoot);
    const currentFloor = Math.max(
      current?.revision ?? 0,
      currentApplied?.revision ?? 0,
    );
    if (
      !current ||
      current.profile !== profile ||
      (currentApplied && currentApplied.profile !== profile) ||
      current.publicKey !== existing.publicKey ||
      (signed === undefined && revision <= currentFloor) ||
      revision > MAX_TRUST_REVISION
    )
      refuse("INPUT_CONFLICT", "Device trust changed during approval.");
    const { bundle: latest, files: latestFiles } = loadAndRender(root);
    if (
      latest.manifest.profile.name !== profile ||
      latest.bundleDigest !== digest ||
      signedRevision(current, latestFiles.get(PIN_PATH), currentFloor) !==
        signed
    )
      refuse(
        "INPUT_CONFLICT",
        "The configuration folder changed during approval.",
      );
    writeDeviceTrust(deviceRoot, {
      schemaVersion: TRUST_SCHEMA_VERSION,
      profile,
      revision,
      pinnedDigest: digest,
      ...(current.publicKey ? { publicKey: current.publicKey } : {}),
      updatedAt: new Date().toISOString(),
    });
    return { profile, revision, digest };
  });
}

function trustErrorCode(code: TrustFailureCode): string {
  if (code === "UNINITIALIZED") return "CONTEXT_MISSING";
  if (code === "SCOPE_MISMATCH" || code === "REVISION_ROLLBACK")
    return "INPUT_CONFLICT";
  return "APPROVAL_REQUIRED";
}

function environmentPresent(): Set<string> {
  return new Set(
    Object.entries(process.env).flatMap(([name, value]) =>
      value !== undefined && value.length > 0 ? [name] : [],
    ),
  );
}

function missingHttpVariables(
  rendered: Parameters<typeof renderedHttpVariables>[0],
  declared: readonly string[],
  envPresent: ReadonlySet<string>,
): string[] {
  return [...new Set([...declared, ...renderedHttpVariables(rendered)])]
    .filter((name) => !envPresent.has(name))
    .sort();
}

function refuseMissingHttpVariables(missing: readonly string[]): never {
  throw new ForgeFailure({
    code: "INPUT_CONFLICT",
    message: `Refused to apply agent configuration: ${missing.length} required HTTP MCP environment variable(s) are not set.`,
    observed: { missing: [...missing] },
    retry: "never",
  });
}

function refuseNonInteractiveTrust(): never {
  refuse(
    "INPUT_CONFLICT",
    "Non-interactive apply requires this exact bundle digest to be trusted on this device; run `forge setup trust` in an attended terminal first.",
  );
}

function restorePreviousAppliedState(
  deviceRoot: string,
  journal: NonNullable<ReturnType<typeof readApplyJournal>>,
): void {
  if (journal.previousApplied === undefined) deleteAppliedState(deviceRoot);
  else writeAppliedState(deviceRoot, journal.previousApplied);
}

export function assertDeleted(home: string, path: string): void {
  let missing: boolean;
  try {
    missing = entryKind(home, path, true) === "missing";
  } catch {
    missing = false;
  }
  if (!missing)
    refuse(
      "ACCOUNT_INTEGRITY",
      "Post-delete verification failed; inspect agent-config-journal.json.",
    );
}

function claudeSkillNamesFromPaths(paths: Iterable<string>): Set<string> {
  const names = new Set<string>();
  for (const path of paths) {
    if (!path.startsWith(".claude/skills/")) continue;
    const name = path.slice(".claude/skills/".length).split("/", 1)[0];
    if (name) names.add(name);
  }
  return names;
}

function pathKind(home: string, path: string): string | undefined {
  try {
    return entryKind(home, path);
  } catch {
    return undefined;
  }
}

function sameOwnership(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const paths = Object.keys(a);
  return (
    paths.length === Object.keys(b).length &&
    paths.every((path) => a[path] === b[path])
  );
}

function detectLinkedClaudeSkills(
  home: string,
  skillNames: ReadonlySet<string>,
): LinkedClaudeSkills {
  const names = new Set<string>();
  const linked = (suffix: string): boolean =>
    pathKind(home, `.claude/skills${suffix}`) === "link" &&
    pointsToSamePath(
      join(home, `.claude/skills${suffix}`),
      join(home, `.agents/skills${suffix}`),
    );
  if (pathKind(home, ".claude/skills") !== "directory")
    return { allLinked: linked(""), names };
  for (const name of skillNames) if (linked(`/${name}`)) names.add(name);
  return { allLinked: false, names };
}

function recoverPendingApply(
  deviceRoot: string,
  journal: NonNullable<ReturnType<typeof readApplyJournal>>,
  force = false,
): void {
  const home = homedir();
  const linkedClaudeSkills = detectLinkedClaudeSkills(
    home,
    claudeSkillNamesFromPaths(journal.entries.map((entry) => entry.path)),
  );
  const recovered = restoreApplyJournal({
    deviceRoot,
    home,
    journal,
    force,
    linkedClaudeSkills,
  });
  if (recovered.length > 0)
    refuse("INPUT_CONFLICT", "Previous apply could not be unwound cleanly.", {
      observed: { backupId: journal.backupId, refused: recovered },
    });
  restorePreviousAppliedState(deviceRoot, journal);
  writeApplyJournal(deviceRoot, { ...journal, status: "committed" });
}

async function apply(
  root: string,
  deviceRoot: string,
  args: Record<string, unknown>,
  approve: AttendedApproval,
  signal: AbortSignal | undefined,
  openBlockTrust: OpenBlockTrust | undefined,
  approvedUnderLock?: string,
) {
  const execute = async () => {
    const nonInteractive = args.nonInteractive === true;
    const prepare = (recoverPending: boolean) => {
      const { files, bundle, instructions, mcp } = loadAndRender(root);
      if (approvedUnderLock && bundle.bundleDigest !== approvedUnderLock)
        refuse("INPUT_CONFLICT", "Configuration changed before apply. Retry.");
      const profile = bundle.manifest.profile.name;
      if (typeof args.profile === "string" && args.profile !== profile)
        refuse(
          "INPUT_CONFLICT",
          "Requested profile does not match the configuration folder.",
        );
      const pendingJournal = readApplyJournal(deviceRoot);
      let applied = readAppliedState(deviceRoot);
      if (pendingJournal?.status === "pending")
        applied = pendingJournal.previousApplied;
      if (applied && applied.profile !== profile)
        refuse(
          "INPUT_CONFLICT",
          "Device applied state belongs to a different profile.",
        );
      const trust = readDeviceTrust(deviceRoot);
      if (
        nonInteractive &&
        (!trust ||
          trust.profile !== profile ||
          trust.pinnedDigest !== bundle.bundleDigest ||
          trust.revision < Math.max(1, applied?.revision ?? 0))
      )
        refuseNonInteractiveTrust();
      const verified = verifyBundleTrust({
        trust,
        profile,
        bundleDigest: bundle.bundleDigest,
        pinBytes:
          nonInteractive && !trust?.publicKey ? undefined : files.get(PIN_PATH),
        appliedRevision: applied?.revision,
      });
      if (!verified.ok) {
        if (nonInteractive) refuseNonInteractiveTrust();
        refuse(trustErrorCode(verified.code), verified.message);
      }
      const envPresent = environmentPresent();
      const missing = missingHttpVariables(
        mcp.rendered,
        mcp.variables,
        envPresent,
      );
      if (missing.length > 0) refuseMissingHttpVariables(missing);
      if (recoverPending && pendingJournal?.status === "pending")
        recoverPendingApply(deviceRoot, pendingJournal);
      return {
        bundle,
        instructions,
        mcp,
        applied,
        verified,
        envPresent,
        profile,
      };
    };

    let prepared = prepare(nonInteractive);
    if (!nonInteractive) {
      await requireApproval(
        approve,
        `Apply agent-config profile "${prepared.profile}" at revision ${prepared.verified.revision} with digest ${prepared.verified.digest}.`,
        "forge setup apply",
      );
      signal?.throwIfAborted();
      const approved = prepared.verified;
      prepared = prepare(true);
      if (
        prepared.verified.digest !== approved.digest ||
        prepared.verified.revision !== approved.revision ||
        prepared.verified.source !== approved.source
      )
        refuse(
          "INPUT_CONFLICT",
          "The configuration folder changed during approval.",
        );
    }

    const {
      bundle,
      instructions,
      mcp,
      applied,
      verified,
      envPresent,
      profile,
    } = prepared;
    const { listedBlocks } = await import("./listed-blocks.ts");
    const listed = await listedBlocks(bundle.listedBlocks, openBlockTrust);
    const home = homedir();
    const skillNames = claudeSkillNamesFromPaths([
      ...bundle.skills.map(({ name }) => `.claude/skills/${name}/`),
      ...Object.keys(applied?.files ?? {}),
    ]);
    const linkedClaudeSkills = detectLinkedClaudeSkills(home, skillNames);
    const homeFiles = nodeConfigFiles(home, { strict: true });
    const existing = new Map<string, Uint8Array | "unreadable">();
    for (const path of planTargetPaths(
      bundle,
      instructions.files,
      mcp.rendered,
      applied,
      linkedClaudeSkills,
    )) {
      try {
        const bytes = homeFiles.read(path, INSTALLED_BYTES);
        if (bytes !== undefined) existing.set(path, bytes);
      } catch {
        existing.set(path, "unreadable");
      }
    }
    const plan = planApply({
      bundle,
      instructions: instructions.files,
      mcp: mcp.rendered,
      requiredVariables: mcp.variables,
      envPresent,
      existing,
      previous: applied,
      codec: yamlConfigCodec,
      linkedClaudeSkills,
    });
    if (!plan.ok)
      throw new ForgeFailure({
        code: "INPUT_CONFLICT",
        message: `Refused to apply agent configuration: ${plan.refusals.length} issue(s).`,
        observed: { refusals: plan.refusals.slice(0, SHOWN_PROBLEMS) },
        retry: "never",
      });

    const oversized = plan.writes.filter(
      (write) => write.content.byteLength > INSTALLED_BYTES,
    );
    if (oversized.length > 0)
      throw new ForgeFailure({
        code: "LIMIT_EXCEEDED",
        message: `Projected agent configuration exceeds ${INSTALLED_BYTES} bytes.`,
        observed: {
          paths: oversized.slice(0, SHOWN_PROBLEMS).map(({ path }) => path),
        },
        retry: "never",
      });

    const changedWrites = plan.writes.filter((write) => write.changed);
    let writtenBackupId: string | undefined;
    const unchangedState =
      changedWrites.length === 0 &&
      applied?.bundleDigest === bundle.bundleDigest &&
      applied.revision === verified.revision &&
      sameOwnership(applied.files, plan.ownership);
    if (!unchangedState) {
      const now = new Date().toISOString();
      const backup = createApplyBackup(deviceRoot, changedWrites, existing);
      writtenBackupId = backup.backupId;
      const journal = buildApplyJournal({
        profile,
        revision: verified.revision,
        bundleDigest: bundle.bundleDigest,
        backupId: backup.backupId,
        backupFiles: backup.files,
        previousApplied: applied,
        keyStates: planKeyStates({
          bundle,
          mcp: mcp.rendered,
          previous: applied,
          writes: plan.writes,
          codec: yamlConfigCodec,
        }),
        writes: plan.writes,
        startedAt: now,
      });
      const nextApplied: AppliedStateRecord = {
        schemaVersion: APPLIED_SCHEMA_VERSION,
        profile,
        revision: verified.revision,
        bundleDigest: bundle.bundleDigest,
        sections: plan.sections,
        files: plan.ownership,
        updatedAt: now,
      };
      assertPrivateRecordValid(
        journal,
        parseApplyJournal,
        "Device agent-config apply journal",
      );
      assertPrivateRecordValid(
        nextApplied,
        parseAppliedState,
        "Device agent-config applied state",
      );
      writeApplyJournal(deviceRoot, journal);

      for (const write of changedWrites) {
        const before = existing.get(write.path);
        if (write.action === "delete") {
          if (before instanceof Uint8Array) {
            if (!isRemovableStandalonePath(write.path))
              refuse(
                "ACCOUNT_INTEGRITY",
                "Refused to delete outside removable standalone roots.",
              );
            resolveIn(homedir(), write.path, "refuse-all");
            homeFiles.remove(write.path, before);
          }
          continue;
        }
        writeDurableIfExpected(
          homedir(),
          write.path,
          write.content,
          before instanceof Uint8Array ? before : undefined,
          { strict: true },
        );
      }
      for (const write of changedWrites) {
        if (write.action === "delete") {
          assertDeleted(home, write.path);
          continue;
        }
        let actual: Uint8Array | undefined;
        try {
          actual = homeFiles.read(write.path, INSTALLED_BYTES);
        } catch {
          actual = undefined;
        }
        if (actual === undefined || digestBytes(actual) !== write.afterSha256)
          refuse(
            "ACCOUNT_INTEGRITY",
            "Post-write digest verification failed; inspect agent-config-journal.json.",
          );
      }

      writeAppliedState(deviceRoot, {
        ...nextApplied,
        updatedAt: new Date().toISOString(),
      });
      writeApplyJournal(deviceRoot, { ...journal, status: "committed" });
    }

    return {
      kind: "agent-config.changed",
      profile,
      revision: verified.revision,
      digest: bundle.bundleDigest,
      source: verified.source,
      changedSections: plan.changedSections,
      written: changedWrites.map(({ path }) => path),
      ...(writtenBackupId !== undefined ? { backupId: writtenBackupId } : {}),
      notices: [...plan.notices, ...listed.notices],
    };
  };
  return approvedUnderLock
    ? execute()
    : withAgentConfigLock(deviceRoot, execute);
}

async function rollback(
  _root: string,
  deviceRoot: string,
  args: Record<string, unknown>,
  approve: AttendedApproval,
  signal?: AbortSignal,
): Promise<object> {
  return withAgentConfigLock(deviceRoot, async () => {
    const selected = readApplyJournal(deviceRoot);
    if (!selected || selected.backupId === undefined)
      refuse("CONTEXT_MISSING", "No rollback backup exists on this device.");
    await requireApproval(
      approve,
      `Roll back agent-config backup ${selected.backupId} on this device. The folder commit and trust approval remain in place.`,
      "forge setup rollback",
    );
    signal?.throwIfAborted();
    if (selected.status === "pending")
      recoverPendingApply(deviceRoot, selected, args.force === true);
    const journal = readApplyJournal(deviceRoot);
    if (!journal || journal.backupId !== selected.backupId)
      refuse("ACCOUNT_INTEGRITY", "Apply journal changed during approval.");
    const home = homedir();
    const linkedClaudeSkills = detectLinkedClaudeSkills(
      home,
      claudeSkillNamesFromPaths(journal.entries.map((entry) => entry.path)),
    );
    const refused = restoreApplyJournal({
      deviceRoot,
      home,
      journal,
      force: args.force === true,
      linkedClaudeSkills,
    });
    if (refused.length > 0)
      refuse("INPUT_CONFLICT", "Rollback refused changed entries.", {
        observed: { backupId: journal.backupId, refused },
      });
    restorePreviousAppliedState(deviceRoot, journal);
    return { kind: "agent-config.rolled-back", backupId: journal.backupId };
  });
}

function migrate(
  _root: string,
  _deviceRoot: string,
  args: Record<string, unknown>,
) {
  if (args.dryRun !== false) {
    const harnesses = Array.isArray(args.harnesses)
      ? args.harnesses.filter(
          (harness): harness is string => typeof harness === "string",
        )
      : undefined;
    return auditHarnessMemory(homedir(), harnesses);
  }
  refuse(
    "UNAVAILABLE",
    "Device-memory import is unavailable because foreground setup operations cannot reach the device memory service.",
  );
}

async function backupDelete(
  _root: string,
  deviceRoot: string,
  args: Record<string, unknown>,
  approve: AttendedApproval,
): Promise<object> {
  const backupId = typeof args.backupId === "string" ? args.backupId : "";
  await requireApproval(
    approve,
    `Delete private agent-config backup ${backupId} from this device.`,
    "forge setup backup-delete",
  );
  return withAgentConfigLock(deviceRoot, () => {
    const journal = readApplyJournal(deviceRoot);
    if (journal?.status === "pending" && journal.backupId === backupId)
      refuse(
        "INPUT_CONFLICT",
        "This backup is required to unwind the pending apply.",
      );
    deleteApplyBackup(deviceRoot, backupId);
    return { backupId, deleted: true };
  });
}

function requireBoundProfile(profile: string, deviceRoot: string): void {
  const trust = readDeviceTrust(deviceRoot);
  if (!trust)
    refuse(
      "CONTEXT_MISSING",
      "Run `forge setup init` to bind this device to a profile.",
    );
  if (trust.profile !== profile)
    refuse("INPUT_CONFLICT", "This device is bound to a different profile.");
}

async function completeSync(
  operation: "pull" | "push",
  result: object,
  accept: (commit: string) => Promise<void>,
  commit: string,
) {
  try {
    await accept(commit);
    return { result, warnings: [] };
  } catch {
    return {
      result,
      warnings: [
        {
          code: "UNAVAILABLE",
          message: `Setup ${operation} succeeded, but Forge could not save the accepted upstream commit ${commit} locally. Run ${operation === "push" ? "forge setup push --message retry" : "forge setup pull"} again to update the record.`,
        },
      ],
    };
  }
}

function visible(value: unknown) {
  return JSON.stringify(value, (_key, item: unknown) =>
    item instanceof Uint8Array
      ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(item)
      : item,
  ).replace(
    /[^ -~]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

type PullHold = { cleanup?: () => Promise<void> };
const withPullHold = async <T>(fn: (h: PullHold) => Promise<T>) => {
  const h: PullHold = {};
  try {
    return await fn(h);
  } finally {
    await h.cleanup?.();
  }
};
async function previewTree(
  root: string,
  device: string,
  signal?: AbortSignal,
  from?: string,
  hold?: PullHold,
) {
  const options = ["--no-replace-objects", "-c", "core.hooksPath=/dev/null"];
  const git = await readGit(
    root,
    55000,
    options,
    signal,
    from ? "device" : true,
  );
  const read = async (...args: string[]) => {
    const result = await git.run(args[0]!, args);
    mustSucceed(args[0]!, result);
    if (result.truncated || result.stdout.includes("\uFFFD"))
      refuse(
        "LIMIT_EXCEEDED",
        from
          ? "Cannot display safely. Inspect the settings on the sending device."
          : "Cannot display safely. Inspect git diff HEAD @{upstream}.",
      );
    return result.stdout;
  };
  const conflict = (message: string) => refuse("INPUT_CONFLICT", message);
  const before = await commitSha(git);
  const localBranch = (await read("branch", "--show-current")).trim();
  if (!localBranch)
    conflict("Detached HEAD. Switch to a tracking branch with git switch.");
  const location = async (flag: string) =>
    (await read("rev-parse", flag)).replace(/\r?\n$/, "");
  const prefix = await location("--show-prefix");
  const top = await location("--show-toplevel");
  options.push("-C", top);
  const tree = async (sha: string) => {
    const rows = (await read("ls-tree", "-rzl", sha))
      .split("\0")
      .filter(Boolean);
    return new Map(
      rows.map((row) => {
        const tab = row.indexOf("\t"),
          path = row.slice(tab + 1);
        if (secretShape(path))
          conflict("Remove secret from file name [redacted].");
        if (
          !/^[\w./ -]+$/.test(path) ||
          path.split("/").some((p) => /[. ]$/.test(p) || /^\.git$/i.test(p))
        )
          refuse(
            "INPUT_INVALID",
            from
              ? `Rename unsafe Git path ${visible(path)} before preview.`
              : "Rename unsafe Git paths before preview.",
          );
        const [mode, , id, size] = row.slice(0, tab).split(/ +/);
        if (!/^100(644|755)$/.test(mode!))
          conflict(`Remove link or submodule ${visible(path)}.`);
        return [path, { mode, id: id!, size: Number(size) }];
      }),
    );
  };
  const local = await tree(before);
  await assertNoConfigFilters(git, ["."], "pulling");
  const clean = async (...args: string[]) => {
    const r = await git.run(args[0]!, args);
    return r.exitCode === 0 && !r.timedOut;
  };
  const exact = ["--no-ext-diff", "--no-textconv"];
  const untracked = await read(
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  );
  const staged = !(await clean("diff", "--quiet", ...exact, "--cached"));
  const unstaged = !(await clean("diff", "--quiet", ...exact));
  if (staged || unstaged || untracked) {
    if (
      !staged &&
      !untracked &&
      (await clean("diff", "--quiet", ...exact, "--ignore-cr-at-eol"))
    )
      conflict(
        "Checkout differs only in line endings. Make sure git status shows no changes, then in the top folder of the settings repository run:\ngit config core.autocrlf false\ngit rm -r -q --cached .\ngit reset -q --hard",
      );
    conflict("Commit or stash local changes before preview.");
  }
  const upstream: DeviceUpstream = from
    ? await fetchFromDevice(
        git,
        root,
        device,
        before,
        localBranch,
        from,
        signal,
      )
    : await fetchUpstream(git, root, device, "preview");
  if (hold && upstream.cleanup) hold.cleanup = upstream.cleanup;
  const { target } = upstream;
  if (!target) refuse("UNAVAILABLE", "Missing upstream commit.");
  if (!(await clean("merge-base", "--is-ancestor", before, target)))
    conflict(
      "Split or rewound history. Inspect git log --all and reconcile with the owner.",
    );
  const incoming = await tree(target);
  if (from) {
    const entries = new Map<string, string>();
    for (const [path, file] of incoming) {
      for (
        let end = path.length;
        end > 0;
        end = path.lastIndexOf("/", end - 1)
      ) {
        const name = path.slice(0, end);
        const key = name.toLowerCase();
        const entry = end === path.length ? name : name + "/";
        const previous = entries.get(key);
        if (previous && previous !== entry)
          conflict(
            `Conflicting file or folder ${visible(path)} and ${visible(previous)}.`,
          );
        if (previous === entry) break;
        entries.set(key, entry);
      }
      if (
        local.get(path)?.id === file.id &&
        local.get(path)?.mode === file.mode
      )
        continue;
      if (
        path
          .split("/")
          .some((part) => /^\.git(attributes|ignore|modules)$/i.test(part))
      )
        refuse(
          "INPUT_INVALID",
          `Remove Git control file ${visible(path)} before preview.`,
        );
      if (
        path
          .split("/")
          .some(
            (part) =>
              part.length > 255 ||
              /^(con|prn|aux|nul|com[1-9]|lpt[1-9]) *(\.|$)/i.test(part),
          )
      )
        refuse(
          "INPUT_INVALID",
          `Rename Windows-incompatible path ${visible(path)} before preview.`,
        );
    }
  }
  const removed = new Map<string, string[]>();
  for (const path of local.keys()) {
    if (incoming.has(path)) continue;
    const key = path.toLowerCase();
    const list = removed.get(key) ?? [];
    list.push(path);
    removed.set(key, list);
  }
  const shown = (path: string) =>
    secretShape(path) ? "[redacted]" : visible(posix.relative(prefix, path));
  const regular = (path: string) =>
    attempt(() => entryKind(top, path, true)) === "file";
  const sameRemoved = (path: string) =>
    regular(path) &&
    (removed.get(path.toLowerCase()) ?? []).some(
      (old) =>
        regular(old) && pointsToSamePath(join(top, path), join(top, old)),
    );
  const ownEntry = (start: string): string | undefined => {
    const stack = [start];
    let seen = 0;
    while (stack.length) {
      const current = stack.pop()!;
      const kind = entryKind(top, current);
      if (kind === "missing") continue;
      if (kind !== "directory") {
        if (local.has(current) || sameRemoved(current)) continue;
        return current;
      }
      const listed = listBoundedEntries(top, current, 1024 - seen);
      seen += listed.names.length;
      if (listed.truncated)
        conflict(
          `Folder ${shown(start)} is too large to check (more than 1024 entries). Check it for ignored files with git status --ignored, move any you want to keep, then run forge setup pull without --apply, or reduce it to 1024 entries or fewer.`,
        );
      if (listed.error) return current;
      for (const name of listed.names) stack.push(`${current}/${name}`);
    }
    return undefined;
  };
  for (const path of incoming.keys()) {
    if (local.has(path)) continue;
    const parts = path.split("/");
    let blocked = false;
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      const kind = entryKind(top, parent);
      if (kind === "missing" || kind === "directory") continue;
      if (!local.has(parent) && !sameRemoved(parent))
        conflict(`Move or remove local ${shown(parent)} before preview.`);
      blocked = true;
      break;
    }
    const own = blocked ? undefined : ownEntry(path);
    if (own) conflict(`Move or remove local ${shown(own)} before preview.`);
  }
  const paths = [...new Set([...local.keys(), ...incoming.keys()])];
  await refuseFilteredPaths(git, paths, "pulling", target);
  await refuseFilteredPaths(git, paths, "pulling");
  const files = new Map<string, string>();
  for (const [path, { id, size }] of incoming) {
    if (!path.startsWith(prefix) && (!from || local.get(path)?.id === id))
      continue;
    if (size > 65536)
      refuse(
        "LIMIT_EXCEEDED",
        `Oversized ${visible(path)}. Inspect git diff ${before} ${target}.`,
      );
    const text = await read("cat-file", "blob", id);
    if (
      Buffer.byteLength(text) !== size ||
      text.includes("\0") ||
      text
        .split("\n")
        .some((line) => secretShape(line, !path.endsWith("bundle.pin.json")))
    )
      refuse(
        "INPUT_INVALID",
        `Remove secret or invalid content in ${visible(path)}.`,
      );
    if (path.startsWith(prefix)) files.set(path.slice(prefix.length), text);
  }
  const temp = createPrivateRunDirectory(tmpdir());
  try {
    const output = nodeConfigFiles(temp, { strict: true });
    for (const [path, text] of files)
      output.write(path, Buffer.from(text), undefined);
    const rendered = loadAndRender(temp);
    return {
      before,
      target,
      rendered,
      top,
      prefix,
      paths,
      local,
      incoming,
      git,
      read,
      upstream,
      localBranch,
    };
  } finally {
    removePrivateTreeNow(temp);
  }
}

async function previewPull(
  root: string,
  device: string,
  signal?: AbortSignal,
  applying = false,
  from?: string,
  hold?: PullHold,
) {
  const tree = await previewTree(root, device, signal, from, hold);
  const { before, target, rendered, prefix, paths } = tree;
  const { bundle: local, files: checkout } = loadAndRender(root);
  const sources = (bundle: typeof local) => {
    const selected = new Set([MANIFEST_PATH]);
    if (bundle.manifest.profile.blocks)
      selected.add(bundle.manifest.profile.blocks);
    for (const file of [
      ...bundle.routing,
      ...bundle.instructions,
      ...bundle.skills.flatMap((skill) => skill.files),
      ...bundle.externalSkills,
      ...bundle.mcp,
      ...bundle.workflows,
      ...bundle.hooks,
      ...bundle.secrets,
    ])
      selected.add(file.path);
    return selected;
  };
  const ignored = [...sources(local)]
    .filter((path) => checkout.has(path) && !tree.local.has(prefix + path))
    .slice(0, 5);
  if (ignored.length) {
    const names = ignored.map((path) =>
      secretShape(path) ? "[redacted]" : prefix + path,
    );
    refuse(
      "INPUT_CONFLICT",
      `Track ignored sources or move them out of the checkout: ${visible(names)}`,
    );
  }
  const { bundle, instructions, mcp, files } = rendered;
  const profile = bundle.manifest.profile.name;
  requireBoundProfile(profile, device);
  const journal = applying ? readApplyJournal(device) : undefined;
  const pending = journal?.status === "pending" ? journal : undefined;
  const previous = pending ? pending.previousApplied : readAppliedState(device);
  if (
    local.manifest.profile.name !== profile ||
    (previous && previous.profile !== profile)
  )
    refuse(
      "INPUT_CONFLICT",
      "Restore the original profile or initialize a separate device.",
    );
  const trust = readDeviceTrust(device);
  const digest = bundle.bundleDigest;
  if (trust?.publicKey) {
    const verified = verifyBundleTrust({
      trust,
      profile,
      bundleDigest: digest,
      pinBytes: files.get(PIN_PATH),
      appliedRevision: previous?.revision,
    });
    if (!verified.ok) refuse(trustErrorCode(verified.code), verified.message);
  }
  const envPresent = environmentPresent();
  const missing = missingHttpVariables(mcp.rendered, mcp.variables, envPresent);
  if (missing.length) refuseMissingHttpVariables(missing);
  const home = homedir();
  const linkedClaudeSkills = detectLinkedClaudeSkills(
    home,
    claudeSkillNamesFromPaths([
      ...bundle.skills.map(({ name }) => `.claude/skills/${name}/`),
      ...Object.keys(previous?.files ?? {}),
    ]),
  );
  const existing = new Map<string, Uint8Array | "unreadable">();
  const projected = new Map<string, Uint8Array | undefined>();
  if (
    pending &&
    restoreApplyJournal({
      deviceRoot: device,
      home,
      journal: pending,
      linkedClaudeSkills,
      projected,
    }).length
  )
    refuse(
      "INPUT_CONFLICT",
      "Resolve unfinished apply with forge setup rollback.",
    );
  const targets = nodeConfigFiles(home, { strict: true });
  for (const path of planTargetPaths(
    bundle,
    instructions.files,
    mcp.rendered,
    previous,
    linkedClaudeSkills,
  )) {
    try {
      const bytes = projected.has(path)
        ? projected.get(path)
        : targets.read(path, INSTALLED_BYTES);
      if (bytes) existing.set(path, bytes);
    } catch {
      existing.set(path, "unreadable");
    }
  }
  const plan = planApply({
    bundle,
    instructions: instructions.files,
    mcp: mcp.rendered,
    requiredVariables: mcp.variables,
    envPresent,
    existing,
    previous,
    codec: yamlConfigCodec,
    linkedClaudeSkills,
  });
  if (!plan.ok)
    refuse(
      "INPUT_CONFLICT",
      "Resolve local target edits and configuration conflicts before retrying.",
      { observed: { refusals: plan.refusals } },
    );
  if (plan.writes.some((write) => write.content.byteLength > INSTALLED_BYTES))
    refuse(
      "LIMIT_EXCEEDED",
      `Target too large. Inspect git diff ${before} ${target}.`,
    );
  const preview: string[] = [];
  if (previous?.bundleDigest !== local.bundleDigest)
    preview.push(
      `Device digest ${previous?.bundleDigest ?? "none"}. Comparing checkout with upstream in full.`,
    );
  for (const path of projected.keys())
    preview.push("recover target " + visible(path));
  const covered = sources(bundle);
  const snapshot = (value: typeof bundle) =>
    Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, visible(item)]),
    );
  const old = snapshot(local),
    next = snapshot(bundle);
  for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) {
    if (old[key] !== next[key] || previous?.bundleDigest !== local.bundleDigest)
      preview.push(
        `${key} checkout ${old[key] ?? "absent"} upstream ${next[key] ?? "absent"}`,
      );
  }
  for (const path of paths) {
    const from = tree.local.get(path),
      to = tree.incoming.get(path);
    if (from?.id === to?.id && from?.mode === to?.mode) continue;
    if (from && to && from.mode !== to.mode)
      preview.push(`mode ${visible(path)} ${from.mode} -> ${to.mode}`);
    if (!path.startsWith(prefix) || !covered.has(path.slice(prefix.length)))
      preview.push("not covered by trust: " + visible(path));
  }
  for (const write of plan.writes)
    if (write.changed) preview.push("target " + visible(write.path));
  if (Buffer.byteLength(JSON.stringify(preview)) > 48000)
    refuse(
      "LIMIT_EXCEEDED",
      `Preview too large. Inspect git diff ${before} ${target}.`,
    );
  const result = {
    before,
    after: before,
    changed: false,
    commit: target,
    digest,
    preview,
  };
  const warnings =
    from && tree.upstream.same
      ? [{ code: "UP_TO_DATE", message: `Nothing new from ${from}.` }]
      : [];
  return { result, warnings, tree, trust, previous };
}

async function pullApply(
  root: string,
  device: string,
  approve: AttendedApproval,
  signal: AbortSignal | undefined,
  blocks: OpenBlockTrust | undefined,
  from?: string,
  hold?: PullHold,
) {
  const shown = await withPullHold((h) =>
    previewPull(root, device, signal, true, from, h),
  );
  const { before, commit, digest, preview } = shown.result;
  const ask = `Pull and apply ${before} -> ${commit} with digest ${digest}.`;
  await requireApproval(
    (binding) => approve(binding, [binding, ...preview].join("\n")),
    ask,
    "forge setup pull --apply",
  );
  signal?.throwIfAborted();
  return withAgentConfigLock(device, async () => {
    const current = await previewPull(root, device, signal, true, from, hold);
    const { tree, trust, previous } = current;
    if (
      !trust ||
      JSON.stringify(current.result) !== JSON.stringify(shown.result) ||
      JSON.stringify(trust) !== JSON.stringify(shown.trust) ||
      tree.localBranch !== shown.tree.localBranch ||
      tree.upstream.remote !== shown.tree.upstream.remote ||
      tree.upstream.branch !== shown.tree.upstream.branch
    )
      refuse(
        "INPUT_CONFLICT",
        "Settings or upstream changed during approval. Retry.",
      );
    signal?.throwIfAborted();
    if (
      (await commitSha(tree.git)) !== before ||
      (!tree.upstream.same &&
        (await commitSha(tree.git, tree.upstream.ref ?? "@{upstream}")) !==
          commit)
    )
      refuse("INPUT_CONFLICT", "Branch moved during pull. Retry.");
    if (before !== commit)
      await fastForward(root, tree.git, before, commit, signal, true);
    let step = "checking the pulled checkout";
    try {
      if ((await commitSha(tree.git)) !== commit)
        refuse("INPUT_CONFLICT", "Checkout changed during pull. Retry.");
      signal?.throwIfAborted();
      const { bundle, files } = loadAndRender(root);
      const profile = bundle.manifest.profile.name;
      if (bundle.bundleDigest !== digest || profile !== trust.profile)
        refuse(
          "INPUT_CONFLICT",
          "Checkout does not match the approved digest. Retry.",
        );
      const floor = Math.max(trust.revision, previous?.revision ?? 0);
      let revision =
        trust.pinnedDigest === digest && trust.revision >= floor
          ? trust.revision
          : floor + 1;
      if (trust.publicKey) {
        const verified = verifyBundleTrust({
          trust,
          profile,
          bundleDigest: digest,
          pinBytes: files.get(PIN_PATH),
          appliedRevision: floor,
        });
        if (!verified.ok)
          refuse(trustErrorCode(verified.code), verified.message);
        revision = verified.revision;
      }
      if (revision > MAX_TRUST_REVISION)
        refuse(
          "INPUT_CONFLICT",
          "Trust revision exceeds the maximum allowed revision.",
        );
      step = "saving trust";
      if (trust.pinnedDigest !== digest || revision !== trust.revision)
        writeDeviceTrust(device, {
          ...trust,
          revision,
          pinnedDigest: digest,
          updatedAt: new Date().toISOString(),
        });
      step = "saving the accepted commit";
      signal?.throwIfAborted();
      tree.upstream.acceptLocked(commit);
      step = "applying settings";
      signal?.throwIfAborted();
      const { notices } = await apply(
        root,
        device,
        { nonInteractive: true },
        approve,
        signal,
        blocks,
        digest,
      );
      return {
        result: {
          ...shown.result,
          notices,
          after: commit,
          changed: before !== commit,
        },
        warnings: [],
      };
    } catch (error) {
      if (before === commit) throw error;
      const cause =
        error instanceof ForgeFailure ? " " + error.error.message : "";
      refuse(
        error instanceof ForgeFailure ? error.error.code : "UNAVAILABLE",
        `Setup pull moved the folder from ${before} to ${commit}, but ${step} failed.${cause} Run forge setup pull${from ? ` --from ${from}` : ""} --apply again to finish.`,
      );
    }
  });
}

async function pull(root: string, deviceRoot: string, signal?: AbortSignal) {
  const { manifest: local } = loadAndRender(root).bundle;
  const profile = local.profile.name;
  requireBoundProfile(profile, deviceRoot);
  const git = gitRunner(root, 55_000, signal);
  const before = await commitSha(git);
  const statusStep = "status --porcelain";
  const status = await git.run(statusStep, ["status", "--porcelain"]);
  mustSucceed(statusStep, status);
  if (status.truncated) stepFailure(statusStep, status);
  if (status.stdout.trim().length > 0)
    refuse(
      "INPUT_CONFLICT",
      "Configuration repository has uncommitted changes; commit or stash them before pulling.",
    );
  const { target, accept } = await fetchUpstream(git, root, deviceRoot);
  if (!target) refuse("UNAVAILABLE", "Missing upstream commit.");
  const show = "show upstream manifest";
  const manifest = await git.run(show, [
    "show",
    `${target}:./agent-config.yaml`,
  ]);
  mustSucceed(show, manifest);
  if (manifest.truncated) stepFailure(show, manifest);
  const parsed = parseSource(
    "agent-config.yaml",
    manifest.stdout,
    MANIFEST_SCHEMA,
    yamlConfigCodec,
  );
  if (!parsed.ok) return invalid(parsed.problems);
  const incoming = parsed.value as AgentConfigManifest;
  if (incoming.profile.name !== profile)
    refuse(
      "INPUT_CONFLICT",
      "Upstream configuration belongs to a different profile.",
    );
  await assertNoConfigFilters(
    git,
    Object.values(configurationFor(local, incoming)).flat(),
    "pulling",
    target,
  );
  const after = await fastForward(root, git, before, target, signal);
  return completeSync(
    "pull",
    { before, after, changed: before !== after },
    accept,
    target,
  );
}

const UNTRACKED = /^error:.*untracked/i;
function mergeBlockers(stderr: string, truncated: boolean) {
  const lines = stderr.split(/\r?\n/);
  if (!lines.some((line) => UNTRACKED.test(line))) return undefined;
  const found: string[] = [];
  for (let i = 0; !truncated && i < lines.length; i++) {
    if (!UNTRACKED.test(lines[i]!)) continue;
    const one = /working tree file '([^']+)'/.exec(lines[i]!)?.[1];
    if (one) found.push(one);
    while (lines[i + 1]?.startsWith("\t")) found.push(lines[++i]!.slice(1));
  }
  return found.slice(0, 5).map((p) => (secretShape(p) ? "[redacted]" : p));
}

async function prepareMergeInspection(
  root: string,
  before: string,
  target: string,
) {
  const options = [
    "--no-replace-objects",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "advice.graftFileDeprecated=false",
  ];
  const reader = await readGit(root, 55_000, options, undefined, "device");
  const read = async (...args: string[]) => {
    const result = await reader.run(args[0]!, args);
    mustSucceed(args[0]!, result);
    if (
      result.truncated ||
      result.stdout.includes("\uFFFD") ||
      (args[0] === "diff" && result.stderr.trim())
    )
      stepFailure(args[0]!, result);
    return result.stdout;
  };
  const top = (await read("rev-parse", "--show-toplevel")).replace(
    /\r?\n$/,
    "",
  );
  options.push("-C", top);
  const fields = (
    await read(
      "diff-tree",
      "-r",
      "-z",
      "--no-renames",
      "--name-status",
      before,
      target,
    )
  ).split("\0");
  const paths = fields.filter((_, i) => i % 2 === 1);
  const names = (files: string[]) =>
    visible(
      files
        .slice(0, 5)
        .map((path) => (secretShape(path) ? "[redacted]" : path)),
    ) + (files.length > 5 ? ` and ${files.length - 5} more` : "");
  if (process.platform === "win32") {
    const long = paths.filter(
      (path, i) => fields[i * 2] !== "D" && join(top, path).length >= 260,
    );
    if (
      long.length &&
      (
        await read("config", "--bool", "--default=false", "core.longpaths")
      ).trim() !== "true"
    )
      refuse(
        "INPUT_CONFLICT",
        `Paths too long for Git on Windows: ${names(long)}. Shorten them or enable core.longpaths before pulling.`,
      );
  }
  const missing = (path: string) => {
    try {
      return entryKind(top, path) === "missing";
    } catch (error) {
      if (errorCode(error) === "ENOTDIR") return true;
      throw error;
    }
  };
  const added = new Set(
    paths.filter((path, i) => fields[i * 2] === "A" && missing(path)),
  );
  const inspect = async () => {
    const head = await commitSha(reader);
    if (head === target && head !== before) return undefined;
    if (head !== before) return "HEAD moved. Check git status before retrying.";
    const dirty = new Set<string>();
    for (const args of [["--cached", before], []]) {
      const diff = await read(
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--name-only",
        "-z",
        ...args,
      );
      for (const path of diff.split("\0")) dirty.add(path);
    }
    const changed = paths.filter(
      (path) => dirty.has(path) || (added.has(path) && !missing(path)),
    );
    if (!changed.length) return "Nothing changed.";
    return `The pull stopped part way. HEAD did not move. Check ${names(changed)} with git status. git restore --source=HEAD --staged --worktree -- <path> puts back a changed tracked file and drops edits in it. Move away or remove any new file the pull wrote before the next pull.`;
  };
  return () =>
    inspect().catch(
      () => "The checkout state is unknown. Check git status before retrying.",
    );
}

async function fastForward(
  root: string,
  git: ReturnType<typeof gitRunner>,
  before: string,
  target: string,
  signal?: AbortSignal,
  noOverwriteIgnore = false,
) {
  const probe = probeGit(root);
  const settle: Settle = {
    step: "merge --ff-only",
    before,
    moved: "changed",
    expected: { sha: target },
  };
  const outcomeOf = await prepareMergeInspection(root, before, target);
  const merge = await runMutation(git, probe, {
    ...settle,
    args: ["merge", "--ff-only", "--no-overwrite-ignore", target],
    signal,
    returnInterrupted: true,
  });
  if (merge.exitCode !== 0 || merge.timedOut) {
    const outcome = await outcomeOf();
    if (outcome === undefined) return target;
    if (wasInterrupted(merge)) {
      const reason = merge.timedOut
        ? "timed out"
        : signal?.aborted
          ? "was cancelled"
          : "was interrupted";
      refuse("INPUT_CONFLICT", `Fast-forward merge ${reason}. ${outcome}`);
    }
    const files = noOverwriteIgnore
      ? mergeBlockers(merge.stderr, merge.truncated)
      : undefined;
    refuse(
      "INPUT_CONFLICT",
      files
        ? `A local file is in the way${files.length ? `: ${visible(files)}` : " of the pull"}. Move or remove it before pulling. ${outcome}`
        : `Fast-forward merge failed. ${outcome}`,
    );
  }
  const after = await completedHead(probe, settle);
  if (signal?.aborted) throw await interruptedHead(probe, settle);
  return after;
}

async function push(
  root: string,
  deviceRoot: string,
  args: Record<string, unknown>,
  approve: AttendedApproval,
  signal?: AbortSignal,
) {
  const { manifest } = loadAndRender(root).bundle;
  const profile = manifest.profile.name;
  requireBoundProfile(profile, deviceRoot);
  const message = typeof args.message === "string" ? args.message.trim() : "";
  if (message.length === 0 || [...message].length > 200)
    refuse(
      "INPUT_INVALID",
      "message is required and must be at most 200 characters.",
    );
  const git = gitRunner(root, 110_000, signal);
  const candidates = Object.values(configurationFor(manifest)).flat();
  await assertNoUnrelatedStagedPaths(git, candidates);
  await requireApproval(
    approve,
    `Push agent-config profile "${profile}" to its git upstream with commit message "${message}".`,
    "forge setup push",
  );
  const upstream = await fetchUpstream(git, root, deviceRoot, "push");
  const paths = await stagePaths(git, root, candidates);
  if (paths.length === 0)
    refuse("INPUT_INVALID", "No configuration paths exist to stage.");
  await assertNoConfigFilters(git, paths, "pushing");
  mustSucceed("add", await git.run("add", ["add", "-A", "--", ...paths]));
  try {
    if (!(await worktreeMatchesIndex(git, paths)))
      refuse("INPUT_CONFLICT", "configuration changed during push; retry");
    const snapshot = loadAndRender(root).bundle.manifest.profile;
    if (
      snapshot.name !== profile ||
      snapshot.blocks !== manifest.profile.blocks
    )
      refuse("INPUT_CONFLICT", "configuration changed during push; retry");
    if (!(await worktreeMatchesIndex(git, paths)))
      refuse("INPUT_CONFLICT", "configuration changed during push; retry");
    await assertNoConfigFilters(git, paths, "pushing");
    await assertNoUnrelatedStagedPaths(git, candidates);
  } catch (error) {
    await unstagePaths(git, paths);
    throw error;
  }
  const diffStep = "diff --cached --quiet";
  const staged = await git.run(diffStep, ["diff", "--cached", "--quiet"]);
  if (staged.timedOut || (staged.exitCode !== 0 && staged.exitCode !== 1))
    stepFailure(diffStep, staged);
  const committed = staged.exitCode === 1;
  const head = await probeHead(git);
  if (!head.known || (head.sha === null && !committed))
    throw headUnavailable("rev-parse HEAD");
  const before = head.sha;
  const probe = probeGit(root);
  const expected: Expected = committed
    ? {
        parent: before,
        tree: await treeOf(git),
        subject: (message.split(/\r?\n/, 1)[0] ?? "").trim(),
      }
    : { sha: null };
  const settle: Omit<Settle, "step"> = {
    before,
    moved: "committed",
    expected,
  };
  if (committed)
    mustSucceed(
      "commit",
      await runMutation(git, probe, {
        ...settle,
        step: "commit",
        args: ["commit", "-m", message],
        signal,
      }),
    );
  const commit = await completedHead(probe, { ...settle, step: "commit" });
  const pushed = await runMutation(git, probe, {
    ...settle,
    step: "push",
    args: ["push", "--", upstream.remote, commit + ":" + upstream.branch],
    signal,
    delivery: {
      unstarted: { pushed: false },
      started: { pushed: "unknown" },
    },
  });
  if (pushed.exitCode !== 0)
    throw new ForgeFailure({
      code: "UNAVAILABLE",
      message: committed
        ? "git push failed after the local commit was created; run `forge setup push --message retry` again to upload it."
        : "git push failed.",
      observed: { commit, committed, pushed: false },
      retry: "never",
    });
  return completeSync(
    "push",
    { commit, committed, pushed: true },
    upstream.accept,
    commit,
  );
}

type Execute<T extends object> = (
  root: string,
  deviceRoot: string,
  args: Record<string, unknown>,
  approve: AttendedApproval,
  signal: AbortSignal | undefined,
  openBlockTrust: OpenBlockTrust | undefined,
) => Promise<T> | T;

const handler =
  <T extends object>(
    execute: Execute<T>,
    outcome?: (value: T) =>
      | {
          status: "FAIL" | "INCOMPLETE";
          code: string;
          message: string;
        }
      | undefined,
    unwrap?: (value: T) => {
      result: object;
      warnings: { code: string; message: string }[];
    },
  ): ForegroundHandler =>
  async ({ op, input, context, dryRun, caller }, target, paths, signal) => {
    const bound = bindContext(target.declaration, context);
    if (!bound.ok) throw new ForgeFailure(bound.error);
    if (
      bound.context.variant === "device" &&
      bound.context.device.id !== paths.deviceRoot
    )
      refuse("INPUT_CONFLICT", "Setup context belongs to another device.");
    if (dryRun && target.declaration.effects.length > 0)
      refuse("UNAVAILABLE", "This operation has no dry-run contract.");
    if (validateWithSchema(target.inputSchema, input, "redacted").length)
      refuse("INPUT_INVALID", "Invalid agent-config arguments.");
    signal?.throwIfAborted();
    if (
      op === "setup.pull" &&
      caller !== "human" &&
      (input as Record<string, unknown>).apply
    )
      refuse(
        "APPROVAL_REQUIRED",
        "Only the owner can run forge setup pull --apply.",
      );
    const approve =
      paths.attendedApproval ?? (() => Promise.resolve(undefined));
    const value = await execute(
      paths.root,
      paths.deviceRoot,
      input as Record<string, unknown>,
      approve,
      signal,
      paths.openBlockTrust,
    );
    const { result, warnings } = unwrap
      ? unwrap(value)
      : { result: value, warnings: [] };
    const problem = outcome?.(value);
    if (problem)
      return {
        ok: false,
        op,
        status: problem.status,
        result,
        warnings: [],
        error: { code: problem.code, message: problem.message, retry: "never" },
      };
    return { ok: true, op, status: "OK", result, warnings };
  };

export const foreground: ReadonlyMap<string, ForegroundHandler> = new Map([
  ["hook.post-tool-use", handler(postToolUse)],
  ["hook.stop", handler(stopHook)],
  ["hook.session-start", handler(sessionStart)],
  [
    "hook.pre-tool-use",
    handler((root, device, input) => preToolUse(root, device, input)),
  ],
  [
    "setup.check",
    handler(
      check,
      ({ report, configured }) =>
        report.files.some((file) => file.state === "unreadable") ||
        (configured &&
          (report.trust.state !== "trusted" ||
            report.files.some((file) => file.state === "missing")))
          ? {
              status: "FAIL",
              code: "SETUP_CHECK_FAILED",
              message:
                "Inspect result.trust and result.files. Verify the bundle and restore missing or unreadable files.",
            }
          : undefined,
      ({ report }) => ({ result: report, warnings: [] }),
    ),
  ],
  ["setup.route", handler(route)],
  ["setup.init", handler(init)],
  ["setup.trust", handler(trust)],
  ["setup.apply", handler(apply)],
  [
    "setup.pull",
    handler(
      async (root, deviceRoot, args, approve, signal, blocks) => {
        if (args.apply && args.preview)
          refuse("INPUT_INVALID", "Choose --preview or --apply.");
        const from = typeof args.from === "string" ? args.from : undefined;
        if (args.apply)
          return withPullHold((h) =>
            pullApply(root, deviceRoot, approve, signal, blocks, from, h),
          );
        if (!args.preview && !from) return pull(root, deviceRoot, signal);
        const { result, warnings } = await withPullHold((h) =>
          previewPull(root, deviceRoot, signal, false, from, h),
        );
        return { result, warnings };
      },
      undefined,
      (value) => value,
    ),
  ],
  ["setup.push", handler(push, undefined, (value) => value)],
  ["setup.rollback", handler(rollback)],
  [
    "setup.migrate",
    handler(migrate, (audit) =>
      audit.truncated ||
      audit.sources.some((source) => source.state === "incomplete")
        ? {
            status: "INCOMPLETE",
            code: "MIGRATION_SCAN_INCOMPLETE",
            message:
              "The memory scan was incomplete. Inspect result.sources and result.truncated before importing.",
          }
        : undefined,
    ),
  ],
  ["setup.backup-delete", handler(backupDelete)],
]);
