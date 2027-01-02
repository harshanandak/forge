import { boardText } from "./board-text.ts";
import {
  deviceRootOverride,
  privateLocation,
} from "../adapters/fs/private-location.ts";
import { openAuthorityLock } from "../adapters/store-sqlite/authority-lock.ts";
import {
  checkMemoryInput,
  checkedRestore,
  memoryProblem,
} from "./memory-secrets.ts";
import { createMemorySearchIndex } from "../adapters/store-sqlite/memory-fts.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { consumeDirectRequest } from "../../bin/forge.ts";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { randomBytes, createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { setTimeout as delay } from "node:timers/promises";
import {
  createConfig,
  createConfigOperations,
  type Enforcer,
  type LawsReport,
  schemaDeclares,
  type RemoveBlockResult,
  type ShowResult,
} from "../core/config/index.ts";
import { isDeepStrictEqual } from "node:util";
import { pathRecord, nodeConfigFiles } from "../adapters/fs/index.ts";
import { lockDirectory } from "../adapters/fs/clone-files.ts";
import {
  inspect as inspectPolicy,
  readPrivateText,
  untrustedFileReason,
  writePrivateTextAtomic,
  writePrivateTextIfAbsent,
} from "../adapters/fs/durable-io.ts";
import { GitCommandError } from "../adapters/vcs-git/index.ts";
import { yamlConfigCodec } from "../adapters/config-yaml/index.ts";
import { compatibleConfig } from "../core/config/compatible.ts";
import { describeConfigFormat } from "./config-format.ts";
import { parsePointer } from "../core/config/pointer.ts";
import {
  createPackageManagerPort as assembleManager,
  type PackageManagerAdapterOptions,
} from "../adapters/package-manager/index.ts";
import {
  Catalog,
  externalNotice,
  type CapturedBlock,
} from "../core/catalog/index.ts";
import {
  DEFAULT_RUNTIME_LIMITS,
  Runtime,
  refuseDryRun,
  type RuntimeOptions,
} from "../core/runtime/index.ts";
import { nodeRunIsolation } from "../adapters/node-runtime/isolation.ts";
import { createExternalProgramHost } from "../adapters/fs/external-program.ts";
import { hostNodeExecutable } from "../adapters/process/resolve.ts";
import type { TrackerGuard } from "./report-tracker.ts";
import { grantCommand } from "./grant-command.ts";
import { localForgeCommand } from "../adapters/node-runtime/catalog.ts";
import { discardTerminalInput } from "../adapters/process/terminal.ts";
import {
  TRUST_NAMESPACE,
  TrustStore,
  refuse,
  type TrustRecord,
} from "../core/trust/index.ts";
import {
  escapeDisplayText,
  quoteDisplayText,
} from "../contract/display-text.ts";
import { boundWarnings } from "../contract/warnings.ts";
import { ForgeFailure, foregroundRequired } from "../contract/failure.ts";
import {
  proveAttendance,
  type Attendance,
} from "../core/runtime/attendance.ts";
import { invocationDeadline } from "../core/runtime/deadline.ts";
import { interfaceSatisfies } from "../contract/version.ts";
import { decideLease } from "../contract/lease.ts";
import { bindContext } from "../contract/context.ts";
import { isIntentRequest, withIntentField } from "../contract/retry-key.ts";
import { validateWithSchema } from "../contract/schema.ts";
import {
  inputError,
  formatProblem as schemaDiagnostic,
} from "../contract/input-error.ts";
import {
  CORE_NOUNS,
  nounCollisions,
  nounRefusal,
  parseOperationName,
  SURFACE_NOUNS,
} from "../contract/naming.ts";
import { checkBlockDocs } from "./block-docs.ts";
import {
  requireCheck,
  requireReport,
  requireRouting,
  reportAvailable,
  type PreparedOccurrence,
  type CheckConfig,
  requireProject,
  requireWorkLanes,
  type DefaultLaneSnapshot,
  type ProjectFiles,
  type DetectionReport,
} from "../registration.ts";
import {
  validateConfigDocument,
  validateInvocationRequest,
  validateLeaseRecord,
} from "../generated/validators.ts";
import {
  cliOperation,
  commandsFor,
  renamedOperation,
  type McpCandidate,
} from "../contract/mcp.ts";
import type {
  Actor,
  BlockSource,
  ConfigDocument,
  DetectionObservation,
  ForgeError,
  BlockInstance,
  BlockManifest,
  BuiltinSource,
  DocsRecords,
  AmbientContext,
  BoundContext,
  McpExposure,
  ResultEnvelope,
  StateRecord,
  TrackerItem,
} from "../generated/types.ts";
import type { InvokeOptions, SurfaceCatalog } from "../surface/catalog.ts";
import { record } from "../surface/dispatch.ts";
import { discoveryOperations } from "../generated/core-discovery.ts";
import { createStateClient } from "./state-client.ts";
import {
  attachReadTrace,
  createReadTraceStore,
  READ_TRACE_MISS,
  showReadTraceKey,
} from "./read-trace.ts";
import {
  deviceProjectNamespace,
  operationWritesNamespace,
  selectStateNamespace,
} from "./state-namespace.ts";
import {
  exposesReport,
  exposesReportSkill,
  isReportConfigure,
  isReportFiling,
  isReportPromote,
  isReportShow,
  isReportTop,
  privateReportResult,
  REPORT_ACTOR,
  belongsToReport,
  REPORT_OP,
  REPORT_SOURCE,
  REPORT_WRITE_BUSY_TIMEOUT_MS,
  reportHost,
  reportSharingOperation,
} from "./reports.ts";
import type {
  ReportSendRequestInput,
  ReportSendRequester,
  ReportSenderHookOptions,
} from "./report-send-request.ts";
import type { DeviceConnection } from "./artifact-transfer/connect.ts";
import type { ShareInput } from "./report-sharing.ts";
import type { ReportCapture } from "./report-capture.ts";
import { reportSuppressors } from "./report-suppressors.ts";
import type { ReportConfiguration } from "./report-settings.ts";
import { version } from "../version.ts";
import { missingOperationHint } from "./stale-build.ts";
import type * as WorkMap from "./work-map.ts";
import {
  createProcessPort,
  immediateProcessAbort,
  ProcessSpawnError,
  canProveAdvisoryGit,
  proveAdvisoryGit,
  hostRuntimeVersions,
  processStartTime,
} from "../adapters/process/index.ts";
import {
  blockCapture,
  blockSourceMissing,
  captureOutsideBlock,
  captureShippedBlock,
  refusedDigest,
  resolveBlock,
  resolveConfiguredBlock,
  sourceFor,
} from "./capture.ts";
import { firstPartyBlocks, foregroundBlocks } from "./first-party.ts";
import {
  declaredCommands,
  readDeclaredManifest,
  reserveConfiguredReports,
  reserveDeclaredReports,
} from "./report-reservation.ts";
import {
  configCandidates,
  configOperationNames,
  coreDocs,
  validateConfigValue,
} from "./declarations.ts";
import type * as CloudAuthority from "./cloud-authority.ts";
import type * as CloudBinding from "./cloud-binding.ts";
import { LocalState, StateUnavailable, storeSecurity } from "./state.ts";
import {
  ApprovalRequired,
  ATTENDED_CODE_LIFETIME_MS,
  agentSession,
  attendedTerminal,
  codeConfirmation,
  consumeOwnerApproval,
  directApproval,
  laneOwnerChannelAsk,
  laneOwnerChannelOp,
  laneRequestOp,
  laneResumeAsk,
  laneResumeClaim,
  laneResumeOp,
  POLICY_OPS,
  admissionAsk,
  admissionGrantAsk,
  approvedAdmissions,
  requestBoundTo,
  requestSpent,
  unattendedOps,
  memoryOwnerAsk,
  memoryOwnerClaim,
  memoryOwnerDisplayAsk,
  memoryOwnerOp,
  ownerApproval,
} from "./approval.ts";
import {
  harnessIdentity,
  localIdentityResolver,
  sessionIdentity,
} from "./identity.ts";
import { lazy } from "./lazy.ts";
import type { TemplateFile, TemplateSkills } from "./skills.ts";
import type { SkillResourceProvider } from "../ports/skill-resources.ts";
import { shippedTemplates, TEMPLATE_FILE } from "./templates.ts";
import {
  ASYNC_PROJECT_STATE,
  createAsyncLevels,
  openLevels,
  projectRulesFile,
  PROJECT_STATE,
  projectName,
  registeredStoreCheck,
  requireRegisteredStore,
  verifyProjectOwner,
} from "./levels.ts";
import { createLocalAsyncStateClient } from "./async-state-client.ts";
import {
  PROJECT_MANIFEST,
  initProjectManifest,
  manifestExists,
  projectManifestExists,
  readProjectManifest,
} from "./project-manifest.ts";
import {
  recordedPathsUnchanged,
  rememberedPathRecords,
  SetupFileRecorder,
  type ReadPathRecord,
  type RecordedSetup,
} from "./setup-cache.ts";
import {
  ASSEMBLY_PROVIDES,
  DEVICE_PROJECT_STATE,
  assemblyProvides,
  createAssemblyProviders,
  advisorySupervision,
  createGitScope,
  gitCapability,
  createReceiptsService,
  processCleanupBudgetMs,
  idPrefixObservation,
  agentAdapterObservation,
  projectStateRoot,
  projectAuthorityRoots,
  checkoutScopeRoot,
  projectManifestRoot,
  type ProviderOptions,
} from "./providers.ts";

// Only skills.sync writes skill files, so no other command loads the writer.
const loadLaneCoordinator = lazy(() => import("./cloud-lane-coordinator.ts"));
const loadIssueOrient = lazy(() => import("./issue-orient.ts"));
const loadRecheck = lazy(() => import("./recheck.ts"));
const loadIssueIds = lazy(() => import("./issue-ids.ts"));
const loadIssueWhy = lazy(() => import("./issue-why.ts"));
const loadProjectPreflight = lazy(() => import("./project-preflight.ts"));
const loadDocCoverage = lazy(() => import("./doc-coverage.ts"));
const loadSkills = lazy(() => import("./skills.ts"));
const loadSkillManifests = lazy(() => import("./skill-manifests.ts"));
const loadCloudAuthority = lazy(() => import("./cloud-authority.ts"));
const loadCloudBinding = lazy(() => import("./cloud-binding.ts"));
const loadArtifactStoreService = lazy(
  () => import("./artifact-store-service.ts"),
);
const loadBlockReconcile = lazy(() => import("./block-reconcile.ts"));
const loadBlockEnroll = lazy(() => import("./block-enroll.ts"));
const loadStatus = lazy(() => import("./status.ts"));
const loadUp = lazy(() => import("./up.ts"));
const loadReportDebug = lazy(() => import("./report-debug.ts"));
const loadReportTracker = lazy(() => import("./report-tracker.ts"));
const loadReportSendRequest = lazy(() => import("./report-send-request.ts"));
const loadReportCapture = lazy(() => import("./report-capture.ts"));
const loadReportSharingMigration = lazy(
  () => import("./report-sharing-migration.ts"),
);
const loadReportSharing = lazy(() => import("./report-sharing.ts"));
const loadReportSharingObservations = lazy(
  () => import("./report-sharing-observations.ts"),
);
const loadReportSharingPreview = lazy(
  () => import("./report-sharing-preview.ts"),
);
const loadReportSettings = lazy(() => import("./report-settings.ts"));
const loadCheckBudget = lazy(() => import("./check-budget.ts"));
const loadCheckResult = lazy(() => import("./check-result.ts"));
const loadMergeOutcome = lazy(() => import("./merge-outcome.ts"));
let appendWorkMapWarningsCache:
  typeof WorkMap.appendWorkMapWarnings | undefined;
const loadWorkMap = lazy(async () => {
  const mod = await import("./work-map.ts");
  appendWorkMapWarningsCache = mod.appendWorkMapWarnings;
  return mod;
});
const loadWorkMapRead = lazy(() => import("./work-map-read.ts"));
function hasCloudProjectFiles(base: string, shared: string): boolean {
  const has = (dir: string) =>
    ["cloud.json", "local.json", "project.json"].some(
      (name) =>
        lstatSync(join(dir, ".forge", name), { throwIfNoEntry: false }) !==
        undefined,
    );
  try {
    if (has(base) || (shared !== base && has(shared))) return true;
    const roots = projectAuthorityRoots(base, shared);
    return (
      has(roots.checkout) ||
      (roots.shared !== roots.checkout && has(roots.shared))
    );
  } catch {
    return true;
  }
}
function isRecordWithPr(input: unknown): boolean {
  return typeof input === "object" && input !== null && "pr" in input;
}
function hasPendingReportFallback(deviceRoot: string): boolean {
  try {
    return readdirSync(deviceRoot).some((name) =>
      name.startsWith("report-fallback.jsonl"),
    );
  } catch {
    return false;
  }
}
const advisoryMs = 5000;
const ADVISORY_GIT_UNPROVED = "advisory Git process cost unavailable";
const isMemoryBlock = ({ source }: Pick<UnavailableBlock, "source">) =>
  "builtin" in source && source.builtin === "forge/memory";
const memoryDecisionLists = (
  candidates: readonly Pick<McpCandidate, "op" | "blockId" | "declaredOp">[],
) =>
  candidates
    .filter(
      (candidate) =>
        candidate.blockId === "forge/memory" &&
        candidate.declaredOp === "decision.list",
    )
    .map((candidate) => candidate.op);
function leaseAdvisorySkip(expiry: unknown, now?: number): string | undefined {
  const expiresAt = Date.parse(typeof expiry === "string" ? expiry : "");
  if (!Number.isFinite(expiresAt)) return "claim expiry unavailable";
  if (now === undefined) return "lease authority clock unavailable";
  if (expiresAt - now <= 2 * advisoryMs) return "claim lease is too short";
}

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
export function memoryUpgrade(
  root: string,
  registration: { known: boolean },
): {
  capture: (
    local: boolean,
    owner: import("../core/state/index.ts").StateOwner | undefined,
    write: boolean,
    id?: string,
  ) => void;
  legacy: (
    local: boolean,
    key: string,
    stamp: string,
  ) => boolean | "baseline" | "damaged";
  seal: (
    local: boolean,
    kept: Record<string, string>,
    check?: () => void,
  ) => void;
  remember: (key: string, stamp: string) => void;
} {
  const confirmed = (stamp: string) => digest("owner-confirmed:" + stamp);
  const paths = [join(root, "memory-rules-device"), ""];
  const cached = new Map<string, Record<string, unknown> | null>();
  function capture(
    local: boolean,
    owner: import("../core/state/index.ts").StateOwner | undefined,
    write: boolean,
    id?: string,
  ) {
    if (id) paths[1] = projectRulesFile(root, id);
    const file = paths[Number(local)]!;
    if (!write || !owner || existsSync(file) || existsSync(file + ".strict"))
      return;
    const rules: Record<string, string> = {};
    for (const { key, value } of local && !registration.known
      ? []
      : owner.list("forge/memory", "note/")) {
      const v = value as Record<string, string> & { tags?: string[] };
      if (
        !v?.tags?.includes("rule") ||
        v.deleted ||
        v.status ||
        (v.validTo && Date.parse(v.validTo) <= Date.now())
      )
        continue;
      const stamp = JSON.stringify([v.text, v.tags, v.scope, v.validTo]);
      rules[key] = digest(stamp);
    }
    writePrivateTextIfAbsent(file, JSON.stringify(rules));
  }
  function legacy(local: boolean, key: string, stamp: string) {
    const file = paths[Number(local)]!;
    if (local && !registration.known) return false;
    const strict = existsSync(file + ".strict");
    if (!local && strict) return false;
    if (!cached.has(file) && !existsSync(file))
      return strict ? false : "baseline";
    const rules = readRules(file);
    if (!rules) return "damaged";
    if (local && rules[key] === confirmed(stamp)) return true;
    if (strict || rules[key] !== digest(stamp)) return false;
    return local ? "baseline" : true;
  }
  function parseRules(text: string) {
    try {
      const rules = record(JSON.parse(text));
      return rules &&
        Object.values(rules).every(
          (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v),
        )
        ? rules
        : null;
    } catch {
      return null;
    }
  }
  function readRules(file: string) {
    if (!cached.has(file)) {
      try {
        cached.set(file, parseRules(readFileSync(file, "utf8")));
      } catch {
        cached.set(file, null);
      }
    }
    return cached.get(file);
  }
  function writeRules(
    file: string,
    entries: Record<string, string>,
    held = "",
    check?: () => void,
  ) {
    const stop = Date.now() + 2000;
    let lock: ReturnType<typeof lockDirectory> | undefined;
    while (!lock)
      try {
        lock = lockDirectory(file + ".lock", processStartTime);
      } catch (e) {
        if (!(e instanceof ForgeFailure) || e.error.code !== "INPUT_CONFLICT")
          throw e;
        if (Date.now() < stop)
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        else if (held)
          refuse("INPUT_CONFLICT", held, { retry: "reconcile_first" });
        else throw e;
      }
    try {
      check?.();
      cached.delete(file);
      let text: string | undefined;
      try {
        text = readFileSync(file, "utf8");
      } catch (e) {
        if (!(e instanceof Error && "code" in e && e.code === "ENOENT"))
          throw e;
      }
      const current = text === undefined ? {} : parseRules(text);
      if (!current && held)
        refuse(
          "INPUT_INVALID",
          "The note was saved, but the project rule list is damaged; the rule waits for confirmation. Run forge memory convert --confirm-rules --level project.",
        );
      const rules = { ...(current ?? {}), ...entries };
      writePrivateTextAtomic(file, JSON.stringify(rules));
      cached.set(file, rules);
    } finally {
      lock.release();
    }
  }
  const remember = (key: string, stamp: string) =>
    writeRules(
      paths[1]!,
      { [key]: confirmed(stamp) },
      "The note was saved, but the rule list is locked; the rule waits for confirmation. Retry.",
    );
  function seal(
    local: boolean,
    kept: Record<string, string>,
    check?: () => void,
  ) {
    const file = paths[Number(local)]!;
    if (local)
      writeRules(
        file,
        Object.fromEntries(
          Object.entries(kept).map(([k, s]) => [k, confirmed(s)]),
        ),
        "",
        check,
      );
    else check?.();
    if (!existsSync(file + ".strict"))
      writePrivateTextIfAbsent(file + ".strict", "");
  }
  return { capture, legacy, seal, remember };
}

const APPROVALS_NAMESPACE = "forge/core-approvals";
const DEVICE_MEMORY: BlockInstance = {
  source: { builtin: "forge/memory" },
  config: { levels: { human: "nearest", agent: "required" } },
};
const DEVICE_MEMORY_OPS = new Set([
  "memory.convert",
  "memory.scope",
  "memory.projects",
  "memory.rules",
  "memory.attach",
  "memory.search",
  "memory.list",
  "memory.show",
  "memory.diff",
  "memory.blame",
  "memory.proposals",
  "memory.add",
]);
function deviceMemoryRequest(op: string, input: unknown): boolean {
  if (!DEVICE_MEMORY_OPS.has(op)) return false;
  const fields = record(input);
  return (
    fields?.level !== "project" &&
    !(typeof fields?.id === "string" && fields.id.startsWith("project/")) &&
    !(Array.isArray(fields?.projects) && fields.projects.length > 0)
  );
}
const withRetryKey = (
  { retryKey }: McpCandidate["declaration"],
  schema: McpCandidate["inputSchema"],
): McpCandidate["inputSchema"] =>
  retryKey === true ? withIntentField(schema) : schema;
function privateInput(entry: McpCandidate, input: unknown): boolean {
  return (
    (entry.builtin === true &&
      entry.blockId === "forge/cloud" &&
      entry.declaredOp === "cloud.login") ||
    (entry.builtin === true &&
      entry.blockId === "forge/report" &&
      entry.declaredOp === "report.configure") ||
    Object.hasOwn(
      record((entry.argumentSchema ?? entry.inputSchema).properties) ?? {},
      "approval",
    ) ||
    Object.hasOwn(record(input) ?? {}, "approval")
  );
}
const grantCandidate: McpCandidate = {
  op: "config.grant",
  admitted: true,
  declaration: {
    args: ["digest"],
    input: "grant.input.json",
    output: "grant.output.json",
    context: "device",
    effects: ["block:write"],
    idempotent: true,
    callers: ["human"],
    stability: "stable",
  },
  docs: coreDocs["config.grant"]!,
  inputSchema: {
    type: "object",
    required: ["digest", "effects"],
    additionalProperties: false,
    properties: {
      digest: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
      effects: {
        type: "array",
        items: { type: "string", minLength: 1 },
        uniqueItems: true,
      },
      approval: {},
    },
  },
  outputSchema: {
    type: "object",
    required: ["digest", "effects"],
    additionalProperties: false,
    properties: {
      digest: { type: "string" },
      effects: { type: "array", items: { type: "string" } },
    },
  },
};

export interface AssemblyOptions {
  readonly root: string;
  readonly deviceRoot: string;
  /**
   * Whether this host serves a project. Left out, it does when its root holds the project's Forge
   * config (.forge/config.yaml), checked on each call; a host with no project says false.
   */
  readonly project?: boolean;
  readonly providers?: ProviderOptions;
  readonly reportSender?: ReportSenderHookOptions;
  readonly connectDevice?: DeviceConnection;
  readonly singleFlight?: boolean;
  readonly signal?: AbortSignal;
  /** The terminal a person types on; left out, the process's own stdin and stderr. */
  readonly terminal?: {
    readonly tty: () => { readonly stdin: boolean; readonly stderr: boolean };
    readonly confirm: (
      op: string,
      ask: string,
      signal?: AbortSignal,
    ) => Promise<boolean>;
    readonly code?: (
      ask: string,
      code: string,
      deadline?: number,
      signal?: AbortSignal,
    ) => Promise<string | undefined>;
  };
}
export interface UnavailableBlock {
  readonly name: string;
  readonly source: BlockSource;
  readonly reason: string;
  readonly error: ForgeError;
  readonly remedy: string;
}
export interface AssemblyMcpMetadata {
  readonly revision: number | undefined;
  readonly candidates: readonly McpCandidate[];
  readonly exposure: McpExposure;
}

export interface Assembly {
  readonly catalog: SurfaceCatalog & {
    unavailable(): readonly UnavailableBlock[];
  };
  readonly mcpCatalog: SurfaceCatalog;
  readonly mcpSkills: SkillResourceProvider;
  readonly root: string;
  readonly deviceRoot: string;
  readonly reportCapture: ReportCapture;
  readonly exposure: McpExposure;
  readonly mcpSetupRevision: () => number | undefined;
  readonly mcpMetadata: () => AssemblyMcpMetadata;
  /** Stateful discovery consumers load admission; plain help stays store-free. */
  prepareTrust(): Promise<void>;
  withTrust<T>(run: () => T | Promise<T>): Promise<T>;
  warmCall<T>(run: () => T): T;
  close(): Promise<void>;
}
function trustRecord(value: unknown): TrustRecord | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.admitted !== "boolean" ||
    !Array.isArray(record.effects) ||
    !record.effects.every((effect: unknown) => typeof effect === "string")
  )
    refuse("INPUT_INVALID", "Invalid persisted trust record");
  return {
    admitted: record.admitted,
    effects: record.effects,
    ...(Array.isArray(record.readScopes) &&
      record.readScopes.every(
        (scope: unknown) => typeof scope === "string",
      ) && { readScopes: record.readScopes }),
  };
}
function failure(op: string, error: unknown): ResultEnvelope {
  return {
    ok: false,
    op,
    status:
      error instanceof ForgeFailure && error.error.code === "ADMISSION_REQUIRED"
        ? "INCOMPLETE"
        : "FAIL",
    error:
      error instanceof ForgeFailure
        ? error.error
        : {
            code: "INTERNAL",
            message: error instanceof Error ? error.message : "Assembly failed",
            retry: "never",
          },
    warnings: [],
    ...(error instanceof ApprovalRequired && error.request
      ? { result: { request: error.request } }
      : {}),
  };
}
function success(op: string, result: unknown): ResultEnvelope {
  return { ok: true, op, status: "OK", result, warnings: [] };
}

function requireSharingTerminal(): never {
  const repair =
    "Only the owner can enable sharing. Ask them to run `forge report share on` in their own terminal.";
  refuse("APPROVAL_REQUIRED", "Sharing requires an attended terminal.", {
    repair,
  });
}

type ServiceScope = Parameters<NonNullable<RuntimeOptions["services"]>>[2];
function requireProjectContext(context: BoundContext, message: string): void {
  if (context.variant !== "project" && context.variant !== "leased")
    refuse("CONTEXT_MISSING", message);
}

function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw new ForgeFailure({
      code: "INVOCATION_CANCELLED",
      message: "Invocation cancelled",
      retry: "reconcile_first",
    });
}

async function retireLegacySharingForReportWrite(
  state: LocalState,
  signal: AbortSignal | undefined,
  busyTimeoutMs?: number,
): Promise<void> {
  try {
    const { LEGACY_SHARING_NAMESPACE, retireLegacySharing } =
      await loadReportSharingMigration();
    const readLease = await state.acquire(false, signal);
    let live = false;
    try {
      live =
        readLease.value?.namespaceRetirement(LEGACY_SHARING_NAMESPACE)
          .status === "live";
    } finally {
      await readLease.close();
    }
    if (!live) return;
    const lease = await state.acquire(true, signal, undefined, busyTimeoutMs);
    try {
      if (lease.value) retireLegacySharing(lease.value);
    } finally {
      await lease.close();
    }
  } catch (error) {
    if (signal?.aborted) throw error;
  }
}

/** First-party detection is registered here; it enables no block and executes no project command. */
export const createAssembly = (options: AssemblyOptions): Promise<Assembly> =>
  assemble(options);

export function assemblyEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): {
  readonly suppressors: ReturnType<typeof reportSuppressors>;
  readonly home: string | undefined;
} {
  return {
    suppressors: reportSuppressors(env, process.platform),
    home: env.HOME ?? env.USERPROFILE,
  };
}

async function assemble(
  options: AssemblyOptions,
  tracker?: TrackerGuard,
  outerNotice?: (warning: ResultEnvelope["warnings"][number]) => void,
): Promise<Assembly> {
  const root = resolve(options.root);
  const routingScope = () =>
    digest(
      JSON.stringify([
        "forge.routing-source@1",
        root,
        realpathSync.native(root),
      ]),
    );
  const deviceRoot = resolve(options.deviceRoot);
  const tty = () =>
    options.terminal?.tty() ?? {
      stdin: process.stdin.isTTY === true,
      stderr: process.stderr.isTTY === true,
    };
  const readCode = (
    ask: string,
    code: string,
    deadline: number,
    signal: AbortSignal,
  ) => {
    const host = options.terminal?.code;
    return host === undefined
      ? readAttendedCode(ask, code, deadline, signal)
      : awaitPrompt(
          () => host.call(options.terminal, ask, code, deadline, signal),
          signal,
          deadline,
        );
  };
  const providers = createAssemblyProviders(root, {
    ...options.providers,
    deviceRoot,
    cloudLogin: {
      get terminal() {
        return tty();
      },
      readCode,
      ...options.providers?.cloudLogin,
    },
  });
  type Notices = { list: ResultEnvelope["warnings"][number][]; open: boolean };
  const outermostCall = new AsyncLocalStorage<Notices>();
  const unclaimedNotices: Notices["list"] = [];
  const noteUpgrade = (warning: ResultEnvelope["warnings"][number]) => {
    if (outerNotice) return outerNotice(warning);
    const call = outermostCall.getStore();
    (call?.open ? call.list : unclaimedNotices).push(warning);
  };
  const trustState = LocalState.deviceTrust(deviceRoot, noteUpgrade);
  type TrustLease = Awaited<ReturnType<LocalState["acquire"]>>;
  interface TrustLeaseScope {
    readonly handles: TrustLease[];
    readonly pending: Map<boolean, Promise<TrustLease>>;
  }
  const trustScope = new AsyncLocalStorage<TrustLeaseScope>();
  async function withTrustScope<T>(run: () => T | Promise<T>): Promise<T> {
    if (trustScope.getStore() !== undefined) return run();
    const scope: TrustLeaseScope = { handles: [], pending: new Map() };
    try {
      return await trustScope.run(scope, run);
    } finally {
      const settled = await Promise.allSettled(scope.pending.values());
      const extra = settled.flatMap((result) =>
        result.status === "fulfilled" && !scope.handles.includes(result.value)
          ? [result.value]
          : [],
      );
      await Promise.allSettled(
        [...scope.handles, ...extra].map((handle) => handle.close()),
      );
    }
  }
  async function ensureTrust(write: boolean): Promise<TrustLease["value"]> {
    const scope = trustScope.getStore();
    if (scope === undefined) return trustState.open(write);
    let lease = scope.pending.get(write);
    if (lease === undefined) {
      lease = trustState.acquire(write);
      scope.pending.set(write, lease);
    }
    try {
      const handle = await lease;
      if (!scope.handles.includes(handle)) scope.handles.push(handle);
      return handle.value;
    } catch (error) {
      if (scope.pending.get(write) === lease) scope.pending.delete(write);
      throw error;
    }
  }
  function withTrust<T>(run: () => T | Promise<T>): Promise<T> {
    return withTrustScope(async () => {
      await ensureTrust(false);
      return run();
    });
  }
  // Every git worktree of one repository shares one store; config and files stay at `root`.
  checkCancellation(options.signal);
  const stateRoot = await projectStateRoot(
    root,
    options.providers,
    options.signal,
  );
  checkCancellation(options.signal);
  const scopeRoot = await checkoutScopeRoot(
    root,
    options.providers,
    options.signal,
  );
  checkCancellation(options.signal);
  const manifestRoot = projectManifestRoot(root);
  const deviceState = LocalState.deviceRecords(deviceRoot, false, noteUpgrade);
  let observationsInitialized = false;
  const getObservations = lazy(async () => {
    const instance = (await loadReportDebug()).reportObservations(
      deviceRoot,
      root,
    );
    observationsInitialized = true;
    return instance;
  });
  const observations = {
    async start(op: string, signal?: AbortSignal) {
      if (
        !observationsInitialized &&
        !existsSync(join(deviceRoot, "records.sqlite"))
      )
        return undefined;
      if (!reportAvailable()) return undefined;
      return (await getObservations()).start(op, signal);
    },
  };
  const env =
    options.providers?.env ?? (process.env as Readonly<Record<string, string>>);
  const senderHook = options.reportSender;
  const internalSender = senderHook && { ...senderHook, disabled: true };
  const { suppressors, home } = assemblyEnvironment(env);
  const location = privateLocation(env);
  const senderDisabled =
    tracker !== undefined ||
    senderHook?.disabled === true ||
    senderHook?.supported === false ||
    (senderHook === undefined &&
      (suppressors.DO_NOT_TRACK === "1" ||
        suppressors.FORGE_REPORTS_DEBUG === "1" ||
        suppressors.FORGE_NO_TELEMETRY === "1"));
  const getSender = lazy(async () =>
    (await loadReportSendRequest()).createReportSendRequester({
      deviceRoot,
      env: senderHook?.env ?? env,
      ...(senderHook?.launch === undefined
        ? {}
        : { launch: senderHook.launch }),
      ...(senderHook?.sendable === undefined
        ? {}
        : { sendable: senderHook.sendable }),
      ...(senderHook?.monotonic === undefined
        ? {}
        : { monotonic: senderHook.monotonic }),
      ...(senderHook?.now === undefined ? {} : { now: senderHook.now }),
      ...(senderHook?.platform === undefined
        ? {}
        : { platform: senderHook.platform }),
      ...(senderHook?.supported === undefined
        ? {}
        : { supported: senderHook.supported }),
      disabled: false,
    }),
  );
  const reportSender: ReportSendRequester = {
    async request(input: ReportSendRequestInput): Promise<void> {
      if (
        senderDisabled ||
        !input.committed ||
        !input.ok ||
        input.excluded ||
        input.dryRun === true
      )
        return;
      return (await getSender()).request(input);
    },
  };
  let loadedCapture: ReportCapture | undefined;
  let captureQueue: Promise<void> = Promise.resolve();
  const pendingIngests = new Set<Promise<unknown>>();
  let captureClosed = false;
  const ensureCapture = lazy(async () => {
    const capture = (await loadReportCapture()).createReportCapture({
      deviceRoot,
      manifestRoot,
      scopeRoot,
      home,
    });
    loadedCapture = capture;
    return capture;
  });
  const reportCapture: ReportCapture = {
    capture(failure, harness) {
      const eligible =
        failure.kind === "friction" ||
        (failure.kind === "bug" && failure.code === "INTERNAL") ||
        (failure.kind === "missing" && failure.code === "UNKNOWN_COMMAND");
      if (!eligible || failure.op.startsWith("report.") || captureClosed)
        return;
      captureQueue = captureQueue
        .then(async () => {
          (await ensureCapture()).capture(failure, harness);
        })
        .catch(() => undefined);
    },
    ingest(harness = "cli") {
      if (captureClosed) return Promise.resolve();
      const run = (async () => {
        await captureQueue;
        if (captureClosed) return;
        if (
          loadedCapture === undefined &&
          !hasPendingReportFallback(deviceRoot)
        )
          return;
        return (await ensureCapture()).ingest(harness);
      })().finally(() => {
        pendingIngests.delete(run);
      });
      pendingIngests.add(run);
      return run;
    },
    async drain() {
      await captureQueue.catch(() => undefined);
      await Promise.allSettled([...pendingIngests]);
      await loadedCapture?.drain().catch(() => undefined);
    },
    async close() {
      captureClosed = true;
      await captureQueue.catch(() => undefined);
      await Promise.allSettled([...pendingIngests]);
      if (loadedCapture !== undefined) await loadedCapture.close();
    },
  };
  let cloudAuthorityMod: typeof CloudAuthority | undefined;
  let cloudBindingMod: typeof CloudBinding | undefined;
  const ensureCloud = async () => {
    const [authority, binding] = await Promise.all([
      loadCloudAuthority(),
      loadCloudBinding(),
    ]);
    cloudAuthorityMod = authority;
    cloudBindingMod = binding;
    return { authority, binding };
  };
  if (hasCloudProjectFiles(root, stateRoot)) await ensureCloud();
  if (tracker && stateRoot !== root)
    refuse("INPUT_CONFLICT", "Report tracker store changed");
  const beforeProjectWrite =
    tracker ??
    (() => {
      if (cloudAuthorityMod !== undefined) {
        cloudAuthorityMod.refuseUnsupportedProjectWrite(
          root,
          location,
          stateRoot,
        );
        return;
      }
      if (hasCloudProjectFiles(root, stateRoot))
        refuse("UNAVAILABLE", "Cloud authority check unavailable");
    });
  const missingStore = (path: string) =>
    cloudAuthorityMod !== undefined
      ? cloudAuthorityMod.boundMissingStoreRemedy(
          root,
          location,
          path,
          stateRoot,
        )
      : undefined;
  const openProjectAuthority = () =>
    openAuthorityLock(projectAuthorityRoots(root, stateRoot).shared);
  const keepStoreOutOfGit = (note: typeof noteUpgrade) => async () => {
    const { excludeStore } = await import("./store-exclude.ts");
    const warning = await excludeStore(stateRoot, providers.processPort, env);
    if (warning) note(warning);
  };
  const createProjectState = (device: LocalState, note = noteUpgrade) =>
    new LocalState(
      join(stateRoot, ".forge", "state.sqlite"),
      undefined,
      undefined,
      (_write, signal) =>
        requireRegisteredStore(device, stateRoot, missingStore, signal),
      stateRoot,
      beforeProjectWrite,
      (owner) => {
        tracker?.(owner);
        verifyProjectOwner(owner, manifestRoot);
      },
      openProjectAuthority,
      note,
      keepStoreOutOfGit(note),
      (signal) => registeredStoreCheck(device, stateRoot, signal),
    );
  const projectState = createProjectState(deviceState);
  const showReads = createReadTraceStore();
  let trustActor: Actor | undefined;
  const readTrust = (digest: string) => {
    const current = trustState.currentReader?.get(TRUST_NAMESPACE, digest);
    const record = trustRecord(current?.value);
    return current && record
      ? { ...record, revision: current.revision }
      : undefined;
  };
  const requiresRouting = (block: CapturedBlock) =>
    !block.shipped &&
    block.manifest.requires?.some((binding) =>
      interfaceSatisfies("forge.routing-source@1.0.0", binding.interface),
    );
  const reportTrust = (blocks: ReadonlyMap<string, CapturedBlock>) => {
    const enabled = new Set([...blocks.values()].map((block) => block.digest));
    const routing = new Set(
      [...blocks.values()].filter(requiresRouting).map((block) => block.digest),
    );
    return (digest: string) => {
      const record = readTrust(digest);
      if (record && !enabled.has(digest))
        return { ...record, deviceOnly: true };
      if (
        record &&
        routing.has(digest) &&
        !record.readScopes?.includes(routingScope())
      )
        return { ...record, routingRequired: true };
      return record;
    };
  };
  const openBlockTrust = async () => {
    if (existsSync(join(deviceRoot, "trust.sqlite"))) await ensureTrust(false);
  };
  const trust = new TrustStore(
    {
      get: readTrust,
      set(digest, record, expectRevision) {
        const owner = trustState.current;
        if (!owner || !trustActor)
          refuse("CONTEXT_MISSING", "Human trust writer is not open");
        owner.put(TRUST_NAMESPACE, digest, record, trustActor, {
          expectRevision,
        });
      },
      delete(digest, expectRevision) {
        const owner = trustState.current;
        if (!owner || !trustActor)
          refuse("CONTEXT_MISSING", "Human trust writer is not open");
        owner.delete(TRUST_NAMESPACE, digest, trustActor, { expectRevision });
      },
    },
    consumeOwnerApproval,
    grantCommand,
  );
  const confirm = (op: string, ask: string, signal?: AbortSignal) => {
    const host = options.terminal?.confirm;
    return host === undefined
      ? typedConfirmation(op, ask, signal)
      : awaitPrompt(
          () => host.call(options.terminal, op, escapeDisplayText(ask), signal),
          signal,
        ).then((confirmed) => confirmed === true);
  };
  async function openApproval(
    request: Parameters<Assembly["catalog"]["invoke"]>[0],
    privateFailure = false,
  ) {
    const owner = (await ensureTrust(true).catch((error: unknown) => {
      if (!privateFailure) throw error;
      refuse(
        error instanceof ForgeFailure ? error.error.code : "INTERNAL",
        "Report sharing approval storage is unavailable.",
      );
    }))!;
    const input = request.input as Record<string, unknown>;
    return {
      input,
      direct: {
        state: owner.client(APPROVALS_NAMESPACE, request.context.actor!),
        op: request.op,
        input,
        deviceRoot,
        projectRoot: root,
        relay: {
          harness: harnessIdentity(process.env),
          id: sessionIdentity(
            process.env,
            request.context.session?.id ?? "local-cli",
          ),
          pid: process.pid,
        },
      },
    };
  }
  /** A person at a terminal types the phrase; any agent session, or piped input, gets nothing here. */
  async function attendedApproval(
    request: Parameters<Assembly["catalog"]["invoke"]>[0],
    ask: string,
    displayAsk: string,
    signal?: AbortSignal,
    beforeDirect?: () => void,
  ) {
    const { stdin, stderr } = tty();
    if (!attendedTerminal(process.env, stdin, stderr)) return undefined;
    const confirmed = await confirm(request.op, displayAsk, signal);
    checkCancellation(signal);
    if (!confirmed) return undefined;
    beforeDirect?.();
    const { direct } = await openApproval(request);
    checkCancellation(signal);
    return directApproval({ ...direct, ask, method: "attended" });
  }
  async function approveWithSignal(
    signal: AbortSignal | undefined,
    request: Parameters<Assembly["catalog"]["invoke"]>[0],
    ask: string,
    displayAsk: string,
    relayedOnly = false,
    expectedQuote?: string,
    privateFailure = false,
    policyOptions?: {
      readonly requiredPolicyOps?: readonly string[];
      readonly agentHint?: string;
      readonly beforeDirect?: () => void;
    },
  ) {
    const { direct, input } = await openApproval(request, privateFailure);
    checkCancellation(signal);
    let warning: string | undefined;
    if (input.approval === undefined && !relayedOnly) {
      // No relayed evidence: a person at a terminal types the phrase; otherwise a script with no
      // agent session may run the operations the owner listed in owner.json.
      const { stdin, stderr } = tty();
      if (attendedTerminal(process.env, stdin, stderr)) {
        const confirmed = await confirm(request.op, displayAsk, signal);
        checkCancellation(signal);
        if (confirmed) {
          policyOptions?.beforeDirect?.();
          return directApproval({ ...direct, ask, method: "attended" });
        }
      } else if (!agentSession(process.env) && POLICY_OPS.has(request.op)) {
        const policy = await ownerPolicy(deviceRoot);
        const needed = policyOptions?.requiredPolicyOps ?? [request.op];
        const missing = needed.filter((op) => !policy.ops.has(op));
        if (missing.length === 0) {
          policyOptions?.beforeDirect?.();
          return directApproval({ ...direct, ask, method: "scripts-policy" });
        }
        warning =
          policy.problem ??
          (needed.length > 1 && missing.length < needed.length
            ? `owner.json is missing ${missing.join(", ")} (both ${needed.join(" and ")} are required).`
            : undefined);
      } else if (policyOptions?.agentHint !== undefined) {
        warning = policyOptions.agentHint;
      }
    }
    return ownerApproval({
      ...direct,
      ask,
      displayAsk,
      ...(expectedQuote === undefined ? {} : { expectedQuote }),
      ...(warning === undefined ? {} : { warning }),
    });
  }
  // Each block is captured once per call: config reads its schema from the same capture the
  // catalog runs. The cache belongs to one call and is passed down it, so overlapping calls
  // never share or clear each other's captures, and nothing is kept once the call ends.
  // `derived` holds what git answers for this call (the id prefix): an invocation asks git each
  // time, so a long-lived server follows a changed origin; listings leave it to its default.
  type CallScope = {
    inProject: boolean;
    readonly derived: readonly DetectionObservation[];
    readonly setupGeneration: number;
    warnings: Array<ResultEnvelope["warnings"][number]>;
    warningTap: ((name: string, paths: readonly string[]) => void) | undefined;
    workMap?: Awaited<ReturnType<typeof WorkMap.readWorkWarnings>>;
    configWarningsCollected: boolean;
    didCommit: boolean;
    senderExcluded: boolean;
    warnUnknownConfig: (name: string, paths: readonly string[]) => void;
    captured(source: BlockSource): CapturedBlock;
    shipped: ReturnType<typeof shippedTemplates>;
    config: ReturnType<typeof createConfig>;
    configOperations: ReturnType<typeof createConfigOperations>;
  };
  const checkedDocs = new WeakMap<CapturedBlock, DocsRecords>();
  const sharedBuiltins = new Map<string, CapturedBlock>();
  let beforeExecution:
    | {
        detected?: DetectionReport["observations"];
        detectedRecorder?: SetupFileRecorder;
        readonly current: () => boolean;
        readonly shows: Map<string, ShowResult>;
      }
    | undefined;
  type SetupWarning = { name: string; paths: readonly string[] };
  type SetupEntry = RecordedSetup & {
    readonly generation: number;
    readonly revision: number;
    readonly pathsKey: string;
    readonly show: ShowResult;
    snapshot?: ReturnType<typeof buildSnapshot>;
    snapshotWarnings: readonly SetupWarning[];
    deviceSnapshot?: ReturnType<typeof buildSnapshot>;
    deviceSnapshotWarnings: readonly SetupWarning[];
  };
  type WarmSetup = {
    pathRecord: ReadPathRecord;
    readonly paths: Map<
      string,
      { readonly generation: number; readonly capturedAtNs: bigint }
    >;
  };
  const setupEntries = new Map<string, SetupEntry>();
  const warmSetup = new AsyncLocalStorage<WarmSetup>();
  let setupGeneration = 0;
  let setupRevision = 0;
  let activeSetupRecorder: SetupFileRecorder | undefined;
  const setupKey = (
    derived: readonly DetectionObservation[],
    inProject: boolean,
  ) => JSON.stringify([inProject, derived]);
  const setupPathRecord = () => warmSetup.getStore()?.pathRecord;
  function setupPathsKey(paths: RecordedSetup["paths"]): string {
    return [...paths]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(
        ([path, record]) =>
          `${JSON.stringify(path)}:${typeof record === "string" ? record : `[${record.map(String).join(",")}]`}`,
      )
      .join("\n");
  }
  function validSetup(key: string) {
    const found = setupEntries.get(key);
    if (found === undefined) return undefined;
    setupEntries.delete(key);
    let valid = found.generation === setupGeneration;
    if (valid) {
      const warm = warmSetup.getStore();
      if (warm === undefined) {
        valid = recordedPathsUnchanged(found.paths, found.capturedAtNs);
      } else {
        const shared = warm.paths.get(found.pathsKey);
        valid =
          shared?.generation === setupGeneration &&
          found.capturedAtNs >= shared.capturedAtNs
            ? true
            : recordedPathsUnchanged(
                found.paths,
                found.capturedAtNs,
                warm.pathRecord,
              );
        if (
          valid &&
          (shared === undefined ||
            shared.generation !== setupGeneration ||
            found.capturedAtNs < shared.capturedAtNs)
        )
          warm.paths.set(found.pathsKey, {
            generation: setupGeneration,
            capturedAtNs: found.capturedAtNs,
          });
      }
    }
    if (!valid) return undefined;
    setupEntries.set(key, found);
    return found;
  }
  function warmCall<T>(run: () => T): T {
    if (warmSetup.getStore() !== undefined) return run();
    return warmSetup.run(
      {
        pathRecord: rememberedPathRecords(),
        paths: new Map(),
      },
      run,
    );
  }
  function storeSetup(key: string, setup: SetupEntry): void {
    if (setup.generation !== setupGeneration) return;
    setupEntries.delete(key);
    setupEntries.set(key, setup);
    while (setupEntries.size > 4)
      setupEntries.delete(setupEntries.keys().next().value!);
  }
  function recordProjectPath(
    path: string,
    recorder: SetupFileRecorder | undefined = activeSetupRecorder,
  ): void {
    if (recorder === undefined) return;
    const full = isAbsolute(path) ? path : join(root, path);
    recorder.record(full);
    const rel = relative(root, full);
    if (rel === "" || /^\.\.(?:[\\/]|$)/.test(rel) || isAbsolute(rel)) return;
    let parent = root;
    for (const part of rel.split(sep).slice(0, -1)) {
      parent = join(parent, part);
      recorder.record(parent, true);
    }
  }
  function recordingConfigFiles(
    files: ReturnType<typeof nodeConfigFiles>,
  ): ReturnType<typeof nodeConfigFiles> {
    return {
      ...files,
      read(path, limits) {
        recordProjectPath(path);
        try {
          return files.read(path, limits);
        } catch (error) {
          if (
            path !== ".forge/config.yaml" ||
            !(error instanceof Error) ||
            !("syscall" in error) ||
            !("code" in error)
          )
            throw error;
          throw new ForgeFailure(
            configError([
              `${path}: cannot read configuration (${String(error.code)})`,
            ]),
          );
        }
      },
      list(directory, limits) {
        recordProjectPath(directory);
        return files.list(directory, limits);
      },
    };
  }
  function detectionFiles(recorder: SetupFileRecorder): ProjectFiles {
    const files = requireProject().createFolderFiles(root);
    const track = <T>(path: string, run: () => T): T => {
      recordProjectPath(path, recorder);
      return run();
    };
    return {
      exists: (path) => track(path, () => files.exists(path)),
      isDirectory: (path) => track(path, () => files.isDirectory(path)),
      read: (path) => track(path, () => files.read(path)),
      list: (directory) => track(directory, () => files.list(directory)),
      refused: () => files.refused?.() ?? [],
    };
  }
  function recordingShippedTemplates(): ReturnType<typeof shippedTemplates> {
    const templates = shippedTemplates();
    const unrecorded = () => activeSetupRecorder?.unrecorded();
    return {
      ...templates,
      list: () => (unrecorded(), templates.list()),
      get: (id) => (unrecorded(), templates.get(id)),
      dirOf: (id) => (unrecorded(), templates.dirOf(id)),
      hint: (op, caller, readOnly, project) => (
        unrecorded(),
        templates.hint(op, caller, readOnly, project)
      ),
    };
  }
  function cachedSetupShow(
    derived: readonly DetectionObservation[],
    inProject: boolean,
    generation: number,
    read: () => ShowResult,
  ): ShowResult {
    if (activeSetupRecorder !== undefined) return read();
    const key = setupKey(derived, inProject);
    const cached = validSetup(key);
    if (cached !== undefined) return structuredClone(cached.show);
    const recorder = new SetupFileRecorder(setupPathRecord());
    recorder.record(root);
    recordProjectPath(join(root, ".forge", "config.yaml"), recorder);
    activeSetupRecorder = recorder;
    try {
      const show = read();
      const recorded = recorder.finish();
      if (recorded !== undefined)
        storeSetup(key, {
          ...recorded,
          generation,
          revision: ++setupRevision,
          pathsKey: setupPathsKey(recorded.paths),
          show: structuredClone(show),
          snapshotWarnings: [],
          deviceSnapshotWarnings: [],
        });
      return show;
    } finally {
      activeSetupRecorder = undefined;
    }
  }
  function clearSetupCache(): void {
    setupGeneration += 1;
    setupEntries.clear();
  }
  let invoking = 0;
  function countedCommands(catalog: Assembly["catalog"]): Assembly["catalog"] {
    return {
      ...catalog,
      async invoke(request, signal, invoked) {
        invoking += 1;
        const nested = outermostCall.getStore()?.open === true;
        const notices: Notices = { list: [], open: true };
        const run = () => catalog.invoke(request, signal, invoked);
        try {
          if (nested) return await run();
          beforeExecution?.current();
          const result = await outermostCall
            .run(notices, run)
            .catch((error: unknown) => {
              if (notices.list.length === 0) throw error;
              return failure(request.op, error);
            });
          const upgraded = [...unclaimedNotices.splice(0), ...notices.list];
          return upgraded.length === 0
            ? result
            : {
                ...result,
                warnings: boundWarnings([...upgraded, ...result.warnings]),
              };
        } finally {
          notices.open = false;
          invoking -= 1;
          if (invoking === 0) beforeExecution = undefined;
        }
      },
    };
  }
  function builtinCaptureFailure(
    source: BuiltinSource,
    error: unknown,
  ): ForgeFailure {
    const failure = error instanceof ForgeFailure ? error.error : undefined;
    const code = failure?.code ?? "PROVIDER_MISSING";
    return new ForgeFailure({
      code,
      message: `built-in block ${source.builtin} could not be captured (${code})`,
      retry: failure?.retry ?? "never",
    });
  }
  function agentObservations(show: ShowResult) {
    return show.instances.flatMap(({ enabled, source, name }) =>
      enabled && "builtin" in source && source.builtin === "forge/agent"
        ? agentAdapterObservation(name)
        : [],
    );
  }
  function callScope(derived: readonly DetectionObservation[] = []): CallScope {
    const warnings: Array<ResultEnvelope["warnings"][number]> = [];
    const ignoredConfig = new Map<
      string,
      { paths: Set<string>; index: number }
    >();
    const captures = new Map<string, CapturedBlock | { failed: unknown }>();
    const shipped = recordingShippedTemplates();
    const inProject =
      options.project ?? existsSync(join(root, ".forge", "config.yaml"));
    function captured(source: BlockSource): CapturedBlock {
      if (!("builtin" in source)) activeSetupRecorder?.unrecorded();
      const key = JSON.stringify(source);
      let found = captures.get(key);
      if (found === undefined) {
        const reusable = "builtin" in source ? sharedBuiltins : undefined;
        found = reusable?.get(key);
        if (found === undefined) {
          try {
            // Only a builtin source reads the installed package's own block folder (resolveBlock).
            found =
              "builtin" in source
                ? captureShippedBlock(
                    resolveConfiguredBlock(root, source),
                    blockCapture,
                  )
                : captureOutsideBlock(root, source);
            reusable?.set(key, found);
          } catch (error) {
            found = {
              failed:
                "builtin" in source
                  ? builtinCaptureFailure(source, error)
                  : error,
            };
          }
        }
        captures.set(key, found);
      }
      if ("failed" in found) throw found.failed;
      return found;
    }
    const environment = {
      describeFormat: describeConfigFormat,
      warnUnknownConfig: (name: string, paths: readonly string[]) => {
        let ignored = ignoredConfig.get(name);
        if (ignored === undefined) {
          ignored = { paths: new Set(), index: warnings.length };
          ignoredConfig.set(name, ignored);
        }
        for (const path of paths) ignored.paths.add(path);
        const all = [...ignored.paths].sort();
        const prefix = ".forge/config.yaml: unknown properties ";
        const suffix =
          " may come from a newer Forge version; upgrade to use them. They are ignored by this version.";
        const listed: string[] = [];
        for (const path of all) {
          if (
            (
              prefix +
              [...listed, path].join(", ") +
              `, and ${all.length} more` +
              suffix
            ).length > 1600
          )
            break;
          listed.push(path);
        }
        const remaining = all.length - listed.length;
        warnings[ignored.index] = {
          code: "CONFIG_KEY_IGNORED",
          message:
            prefix +
            listed.join(", ") +
            (remaining
              ? `${listed.length ? ", " : ""}and ${remaining} more`
              : "") +
            suffix,
        };
        scope.warningTap?.(name, paths);
      },
      warn: (message: string) =>
        warnings.push({ code: "CONFIG_FORMATTING_LOST", message }),
      files: recordingConfigFiles(nodeConfigFiles(root)),
      projectRoot: root,
      codec: yamlConfigCodec,
      clock: { now: () => Date.now() },
      detect: () => [...projectObservations(), ...derived],
      templates: shipped,
      commandsFor: (declaredOp: string) =>
        commandsFor(snapshot(callScope()).candidates, declaredOp),
      // what the enabled, loadable, admitted blocks declare they enforce, for laws.check
      enforcers: (): readonly Enforcer[] =>
        [...snapshot(callScope()).blocks].flatMap(([name, block]) => {
          try {
            if (!block.shipped) trust.check(block.digest, []);
          } catch {
            return [];
          }
          // the block's own config schema, already loaded for this composition
          const path = block.manifest.configSchema;
          const schema =
            path === undefined ? undefined : block.resolvedSchema(path);
          return Object.entries(block.manifest.enforces ?? {}).map(
            ([point, subtree]): Enforcer => ({
              point,
              instance: name,
              root: [
                "blocks",
                name,
                "config",
                ...(parsePointer(subtree) ?? []),
              ],
              // no schema means the block's config is not narrowed, so any setting may be read
              reads: (segments) =>
                schema === undefined ||
                schemaDeclares(schema, segments.slice(3)),
            }),
          );
        }),
      builtinSource: (name: string): BlockSource | undefined =>
        firstPartyBlocks[`forge/${name}`] === undefined
          ? undefined
          : { builtin: `forge/${name}` },
      blockManifest(_name: string, source: BlockSource) {
        return captured(source).manifest;
      },
      blockConfig(_name: string, source: BlockSource) {
        let block: CapturedBlock;
        try {
          block = captured(source);
        } catch {
          return undefined; // reported as an unavailable block
        }
        const path = block.manifest.configSchema;
        const schema =
          path === undefined ? undefined : block.resolvedSchema(path);
        return path === undefined || schema === undefined
          ? undefined
          : { schema, check: (value: unknown) => block.problems(path, value) };
      },
    };
    const scope: CallScope = {
      inProject,
      derived,
      setupGeneration,
      warnings,
      warningTap: undefined,
      configWarningsCollected: false,
      didCommit: false,
      senderExcluded: false,
      warnUnknownConfig: environment.warnUnknownConfig,
      captured,
      shipped,
      config: rememberingShow(
        createConfig({
          ...environment,
          detect: (instances) =>
            instances?.length === 0 ? derived : environment.detect(),
        }),
        derived,
        inProject,
        setupGeneration,
      ),
      configOperations: createConfigOperations(environment),
    };
    return scope;
  }
  function projectObservations() {
    if (beforeExecution?.detected !== undefined) {
      activeSetupRecorder?.merge(beforeExecution.detectedRecorder);
      return beforeExecution.detected;
    }
    const recorder = new SetupFileRecorder(setupPathRecord());
    const observations = requireProject().detectProject(
      detectionFiles(recorder),
    ).observations;
    if (beforeExecution !== undefined) {
      beforeExecution.detected = observations;
      beforeExecution.detectedRecorder = recorder;
    }
    activeSetupRecorder?.merge(recorder);
    return observations;
  }
  function rememberingShow(
    config: ReturnType<typeof createConfig>,
    derived: readonly DetectionObservation[],
    inProject: boolean,
    generation: number,
  ): ReturnType<typeof createConfig> {
    return {
      ...config,
      show(input) {
        const read = () =>
          input === undefined || (input.invocation?.length ?? 0) === 0
            ? cachedSetupShow(derived, inProject, generation, () =>
                config.show(input),
              )
            : config.show(input);
        const shows = beforeExecution?.shows;
        if (shows === undefined) return read();
        const key = JSON.stringify([derived, input ?? null]);
        const found = shows.get(key);
        if (found !== undefined) return structuredClone(found);
        const shown = read();
        shows.set(key, structuredClone(shown));
        return shown;
      },
    };
  }
  function composition(show: ShowResult) {
    const effectiveBlocks = show.effective.blocks as
      Record<string, unknown> | undefined;
    const checked = validateConfigDocument({
      schemaVersion: "forge.config/1",
      blocks: Object.fromEntries(
        show.instances.map((instance) => [
          instance.name,
          effectiveBlocks?.[instance.name],
        ]),
      ),
      ...(show.effective.mcp === undefined ? {} : { mcp: show.effective.mcp }),
      ...(show.effective.runtime === undefined
        ? {}
        : { runtime: show.effective.runtime }),
    });
    if (!checked.ok) {
      const [first] = checked.problems;
      refuse(
        "INPUT_INVALID",
        `Invalid effective composition: ${first?.pointer || "/"} ${first?.message ?? ""}`,
      );
    }
    return checked.value;
  }
  function templateSkillsFor(
    call: CallScope,
    show: ShowResult,
  ): TemplateSkills {
    return {
      sources: show.templates.flatMap((t): TemplateFile[] => {
        if (t.source !== undefined) return [{ root, file: t.source }];
        const dir = call.shipped.dirOf(
          t.template.slice(0, t.template.lastIndexOf("@")),
        );
        return dir === undefined ? [] : [{ root: dir, file: TEMPLATE_FILE }];
      }),
      values: show.effective.values,
    };
  }
  async function removeBlock(
    call: CallScope,
    handler: (input: unknown) => unknown,
    input: Record<string, unknown>,
  ) {
    const { keptAfterRemoval } = await import("./block-remove.ts");
    const removed = handler(input) as RemoveBlockResult;
    const capture = (source: BlockSource) => call.captured(source);
    return { ...removed, kept: keptAfterRemoval(removed.source, capture) };
  }
  function mcpConfig(call: CallScope): ShowResult {
    let show: ShowResult;
    const repair = { repair: "Fix .forge/config.yaml before using MCP." };
    try {
      show = call.config.show();
    } catch (error) {
      if (error instanceof ForgeFailure) throw error;
      refuse(
        "INPUT_INVALID",
        error instanceof Error
          ? error.message
          : "Cannot read .forge/config.yaml",
        repair,
      );
    }
    const excluded = show.excluded.find(
      ({ pointer }) => pointer === "/mcp" || pointer === "",
    );
    if (excluded !== undefined || (!show.valid && show.excluded.length === 0))
      refuse(
        "INPUT_INVALID",
        configError(excluded?.problems ?? show.problems).message,
        repair,
      );
    return show;
  }
  function mcpSnapshot(call: CallScope): ReturnType<typeof snapshot> {
    mcpConfig(call);
    return snapshot(call);
  }
  function mcpListedCandidates(
    current: ReturnType<typeof snapshot>,
  ): readonly McpCandidate[] {
    return [
      ...configCandidates(),
      grantCandidate,
      ...current.candidates.filter(
        (entry) =>
          exposesReport(entry, current.document.mcp) || isReportFiling(entry),
      ),
    ];
  }
  function cachedMcpRevision(call: CallScope): number | undefined {
    const setup = setupEntries.get(setupKey(call.derived, call.inProject));
    return setup?.snapshot === undefined ? undefined : setup.revision;
  }
  function mcpSetupRevision(): number | undefined {
    const call = callScope();
    const key = setupKey(call.derived, call.inProject);
    const cached = validSetup(key);
    if (cached?.snapshot !== undefined) return cached.revision;
    mcpSnapshot(call);
    return cachedMcpRevision(call);
  }
  function mcpMetadata(): AssemblyMcpMetadata {
    const call = callScope();
    const current = mcpSnapshot(call);
    return {
      revision: cachedMcpRevision(call),
      candidates: mcpListedCandidates(current),
      exposure: current.document.mcp ?? {},
    };
  }
  function requireMcpEffects(
    exposure: McpExposure | undefined,
    declaration: McpCandidate["declaration"],
    op: string,
  ): void {
    if (exposure?.readOnly && declaration.effects.length > 0)
      refuse("UNKNOWN_COMMAND", `Unknown operation: ${op}`);
  }
  async function laneGrantAdvisorySkip(
    output: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const admitted = validateLeaseRecord(output?.lease);
    if (!admitted.ok || typeof output?.issueId !== "string")
      return "lane grant unavailable";
    const subject = `issue:${output.issueId}`;
    if (admitted.value.subject !== subject) return "lane grant unavailable";
    const state = await projectState.acquire(false, signal);
    try {
      signal.throwIfAborted();
      const current = validateLeaseRecord(
        state.value?.lease("forge/work", subject),
      );
      if (!current.ok || current.value.subject !== subject)
        return "lane grant unavailable";
      const nowMs = Date.now();
      const held = decideLease(current.value, {
        mode: "held",
        subject,
        holder: admitted.value.holder,
        generation: admitted.value.generation,
        nowMs,
      });
      return held.ok
        ? leaseAdvisorySkip(current.value.expiresAt, nowMs)
        : "lane grant changed or expired";
    } finally {
      await state.close();
    }
  }
  async function workAdvisory(
    candidateId: string,
    workInstance: string,
    command: (
      op: string,
      input: object,
      signal: AbortSignal,
    ) => Promise<{ result: unknown; leaseUnavailable?: true }>,
    {
      signal,
      deadline,
      remainingMs,
      openAdvisoryProviders,
      onCleanupFailure,
      checkGrant,
      defaultRef,
    }: {
      signal: AbortSignal;
      deadline: { expiresAt: number; now(): number };
      remainingMs: () => number;
      openAdvisoryProviders: () => ReturnType<typeof createAssemblyProviders>;
      onCleanupFailure: (error: AggregateError) => void;
      checkGrant?: (signal: AbortSignal) => Promise<string | undefined>;
      defaultRef: string;
    },
  ): Promise<Awaited<ReturnType<typeof WorkMap.readWorkWarnings>>> {
    const [{ readWorkWarnings, unavailableMap }, { WORK_MAP_LIMITS }] =
      await Promise.all([loadWorkMap(), loadWorkMapRead()]);
    if (checkGrant) {
      const skip = await checkGrant(signal);
      signal.throwIfAborted();
      if (remainingMs() <= 0) return unavailableMap("read timed out");
      if (skip) return unavailableMap(skip);
    }
    const advisoryProviders = openAdvisoryProviders();
    const scope = {
      op: "work-file-map",
      effects: ["environment:read", "external:process", "files:read"],
      signal,
      deadline: deadline.expiresAt,
      deadlineNow: () => deadline.now(),
      processContainment: "supervised" as const,
    };
    const process = advisoryProviders.process(scope);
    const environment = advisoryProviders.environment(scope);
    const env = environment.select([
      "PATH",
      "PATHEXT",
      "SystemRoot",
      "WINDIR",
      "ComSpec",
      "TEMP",
      "TMP",
      "TMPDIR",
      "HOME",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
    ]);
    const git = gitCapability(process, env, createGitScope(stateRoot, root));
    const gitExecutable = git.executable();
    const { platform } = environment;
    if (gitExecutable.kind !== "resolved")
      return unavailableMap("advisory Git executable unavailable");
    const gitPin = await proveAdvisoryGit(gitExecutable, platform, signal);
    signal.throwIfAborted();
    if (!gitPin) return unavailableMap(ADVISORY_GIT_UNPROVED);
    const run = { cwd: stateRoot, env, signal, timeoutMs: advisoryMs };
    let bytes: number = WORK_MAP_LIMITS.outputBytes;
    const charge = (size: number) => {
      bytes -= size;
      if (bytes < 0) throw new Error("Work map output limit reached");
    };
    const read = async (op: string, input: object) => {
      signal.throwIfAborted();
      if (remainingMs() <= 0) throw new Error("Work map deadline exceeded");
      if (bytes <= 0) throw new Error("Work map output limit reached");
      const answer = await command(op, input, signal);
      charge(Buffer.byteLength(JSON.stringify(answer.result)));
      return answer;
    };
    const lanes = await advisoryProviders
      .openFiles(scope, gitPin, onCleanupFailure)
      .then(async (files) => {
        try {
          return requireWorkLanes().boundLaneRegistry(files.value).lanes;
        } finally {
          await files.close();
        }
      })
      .catch(() => undefined);
    signal.throwIfAborted();
    return await readWorkWarnings(
      {
        now: Date.now,
        process: {
          ...process,
          resolve() {
            const current = git.executable();
            if (current.kind !== "resolved") return current;
            if (current.path !== gitExecutable.path || !gitPin.unchanged())
              throw new Error("Advisory Git changed");
            return gitPin.executable;
          },
        },
        gitProcessCost: 1,
        async issues({ limit }) {
          const { result, leaseUnavailable } = await read("issue.list", {
            status: "open",
            limit,
          });
          const page = result as {
            items: TrackerItem[];
            truncated?: boolean;
          };
          return {
            items: page.items,
            truncated: page.truncated === true,
            ...(leaseUnavailable ? { leaseUnavailable } : {}),
          };
        },
        async deliveries(id, { limit }) {
          const { result } = await read("issue.links", { id });
          const { records } = result as { records: StateRecord[] };
          const urls = records.flatMap(({ value }) => {
            const link = record(value);
            return link?.relation === "delivers" && typeof link.url === "string"
              ? [link.url]
              : [];
          });
          return {
            items: urls.slice(0, limit),
            truncated: urls.length > limit,
          };
        },
      },
      {
        ...run,
        remainingMs,
        defaultRef,
        workInstance,
        candidateId,
        initialProcesses: 1,
      },
      (id) =>
        lanes?.findLast(
          (lane) =>
            (lane.issueId ?? lane.issue.replace(/^.*-/, "work-")) ===
            id.replace(/^.*-/, "work-"),
        )?.branch,
      lanes ? undefined : "lane registry unavailable",
    );
  }

  function withCallWarnings(
    call: CallScope,
    result: ResultEnvelope,
  ): ResultEnvelope {
    if (!call.configWarningsCollected) {
      try {
        collectCompatibilityWarnings(call, call.config.show());
      } catch {
        // Preserve recovery operations when the project file is unreadable.
      }
    }
    const envelope = {
      ...result,
      warnings: [
        ...call.warnings.filter(
          (warning) =>
            warning.code === "PROJECT_CONFIG_UNAVAILABLE" ||
            warning.code === "CONFIG_KEY_IGNORED",
        ),
        // The call owns these warnings; core results may already reference or copy them.
        ...result.warnings.filter(
          (warning) => warning.code !== "CONFIG_KEY_IGNORED",
        ),
      ],
    };
    if (envelope.ok && call.workMap && appendWorkMapWarningsCache)
      envelope.warnings = appendWorkMapWarningsCache(
        envelope.warnings,
        call.workMap,
      );
    envelope.warnings = boundWarnings(envelope.warnings);
    return envelope;
  }
  function collectCompatibilityWarnings(
    call: CallScope,
    show: ShowResult,
  ): void {
    call.configWarningsCollected = true;
    const blocks = record(show.effective.blocks);
    for (const instance of show.instances) {
      try {
        const block = call.captured(instance.source);
        const schema = block.manifest.configSchema;
        if (schema === undefined) continue;
        const config = record(blocks?.[instance.name])?.config ?? {};
        compatibleConfig(
          instance.name,
          config,
          block.problems(schema, config),
          call.warnUnknownConfig,
          (value) => block.problems(schema, value),
        );
      } catch {
        // Existing handlers own unavailable-source and invalid-schema refusals.
      }
    }
  }
  function availableComposition(
    document: ConfigDocument,
    blocks: ReadonlyMap<string, CapturedBlock>,
  ): ConfigDocument {
    return {
      ...document,
      blocks: Object.fromEntries(
        Object.entries(document.blocks).filter(
          ([name, instance]) => instance.enabled === false || blocks.has(name),
        ),
      ),
    };
  }
  function ready(
    block: CapturedBlock,
    instance: BlockInstance,
    name: string,
    call: CallScope,
  ): { docs: DocsRecords; instance: BlockInstance } {
    let configured = instance;
    let docs = checkedDocs.get(block);
    if (docs === undefined) {
      docs = checkBlockDocs(
        block.text(block.manifest.docs),
        Object.keys(block.manifest.operations),
        block.manifest.docs,
      );
      checkedDocs.set(block, docs);
    }
    if (block.manifest.configSchema) {
      const config = instance.config ?? {};
      const checked = compatibleConfig(
        name,
        config,
        block.problems(block.manifest.configSchema, config),
        call.warnUnknownConfig,
        (value) => block.problems(block.manifest.configSchema!, value),
      );
      const { problems } = checked;
      if (problems.length)
        refuse(
          "INPUT_INVALID",
          problems
            .map((problem) =>
              schemaDiagnostic(
                problem,
                instance.config ?? {},
                `blocks.${name}.config`,
              ),
            )
            .join("\n"),
        );
      configured = { ...instance, config: checked.config };
    }
    if (block.shipped && block.manifest.id === "forge/check")
      requireCheck().validateConfiguration(
        configured.config as unknown as CheckConfig,
        `blocks.${name}.config`,
      );
    for (const required of block.manifest.requires ?? []) {
      const provider = instance.bind?.[required.slot];
      const state = ["forge.state@1.0.0", "forge.state@2.0.0"].some(
        (provided) => interfaceSatisfies(provided, required.interface),
      );
      const deviceProject = interfaceSatisfies(
        DEVICE_PROJECT_STATE,
        required.interface,
      );
      if (
        !assemblyProvides(required.interface) ||
        (provider !== undefined && provider !== "core")
      ) {
        if (required.optional && provider === undefined) continue;
        refuse(
          "PROVIDER_MISSING",
          provider !== undefined && provider !== "core"
            ? `${name}.${required.slot} (${required.interface}) is bound to "${provider}", but connecting blocks to each other is not supported yet`
            : `No assembled provider for ${name}.${required.slot} (${required.interface})`,
        );
      }
      for (const [op, declaration] of Object.entries(
        block.manifest.operations,
      )) {
        if (
          state &&
          declaration.context === "stateless" &&
          declaration.effects.includes(`${op.split(".")[0]}:write`)
        )
          refuse(
            "PROVIDER_MISSING",
            `${op}: state writes require project or device context`,
          );
        if (
          deviceProject &&
          declaration.context !== "project" &&
          declaration.context !== "leased"
        )
          refuse(
            "PROVIDER_MISSING",
            `${op}: ${required.interface} requires project context`,
          );
      }
    }
    return { docs, instance: configured };
  }
  function unavailableBlock(
    name: string,
    instance: BlockInstance,
    error: unknown,
  ): UnavailableBlock {
    const reason =
      error instanceof ForgeFailure
        ? error.error.message
        : error instanceof Error
          ? error.message
          : "Block could not be prepared";
    return {
      name,
      source: instance.source,
      reason,
      error:
        error instanceof ForgeFailure
          ? error.error
          : { code: "PROVIDER_MISSING", message: reason, retry: "never" },
      remedy: `Repair the source or configuration for ${name}, or remove /blocks/${name} with config.apply at the current config revision.`,
    };
  }
  function buildSnapshot(
    call: CallScope,
    deviceMemory = false,
    invalidMemoryConfig = false,
    configuredShow?: ShowResult,
    reportMode: "default" | "configured" = "default",
  ): {
    show: ShowResult;
    document: ConfigDocument;
    catalog: Catalog;
    blocks: ReadonlyMap<string, CapturedBlock>;
    candidates: readonly McpCandidate[];
    unavailable: readonly UnavailableBlock[];
    reportReservations: ReturnType<typeof reserveConfiguredReports>;
    defaultReportError: ForgeError | undefined;
    problems: readonly string[];
    fallback: boolean;
  } {
    let configured: ShowResult;
    let fallback = false;
    try {
      if (invalidMemoryConfig) refuse("INPUT_INVALID", "Invalid memory config");
      configured = configuredShow ?? call.config.show();
      if (deviceMemory && !configured.valid)
        refuse("INPUT_INVALID", "Invalid project config");
    } catch (error) {
      if (!deviceMemory) throw error;
      fallback = true;
      call.inProject = false;
      const kind =
        error instanceof ForgeFailure &&
        ["INPUT_INVALID", "LIMIT_EXCEEDED"].includes(error.error.code)
          ? error.error.code
          : "UNAVAILABLE";
      if (
        !call.warnings.some(
          (warning) => warning.code === "PROJECT_CONFIG_UNAVAILABLE",
        )
      )
        call.warnings.push({
          code: "PROJECT_CONFIG_UNAVAILABLE",
          message: `.forge/config.yaml could not be loaded or validated (${kind}). Device memory is available; the repo override and project-level memory are unavailable until .forge/config.yaml is repaired.`,
        });
      configured = {
        valid: true,
        file: ".forge/config.yaml",
        revision: "",
        configured: false,
        instances: [],
        templates: [],
        values: [],
        ignored: [],
        problems: [],
        excluded: [],
        effective: {},
      };
    }
    // A device-only host needs no project file to select the shipped memory block.
    const show: ShowResult =
      !call.inProject && !configured.configured
        ? {
            ...configured,
            instances: [
              { name: "memory", source: DEVICE_MEMORY.source, enabled: true },
            ],
            effective: {
              ...configured.effective,
              blocks: { memory: DEVICE_MEMORY },
            },
          }
        : configured;
    let document = structuredClone(composition(show));
    const reportReservations = reserveConfiguredReports(document.blocks);
    const blocks = new Map<string, CapturedBlock>();
    const candidates: McpCandidate[] = [];
    const unavailable: UnavailableBlock[] = [];
    const nounOwners = new Map<string, string[]>();
    const cliOwners = new Map<string, string[]>();
    const shippedNouns = new Set(
      Object.keys(firstPartyBlocks)
        .filter((id) => id !== REPORT_SOURCE.builtin)
        .map((id) => id.slice("forge/".length)),
    );
    const projectPaths = (
      operations: BlockManifest["operations"],
      rename: BlockInstance["rename"],
    ) =>
      Object.entries(operations).flatMap(([declaredOp, declaration]) => {
        const op = renamedOperation(declaredOp, rename);
        return [
          cliOperation({ op, declaredOp, declaration }),
          ...(declaration.formerly ?? []).map((old) =>
            renamedOperation(old, rename),
          ),
        ];
      });
    const registerPaths = (paths: readonly string[], owner: string) => {
      for (const path of paths) {
        const owners = cliOwners.get(path) ?? [];
        owners.push(owner);
        cliOwners.set(path, owners);
      }
    };
    let unreadableBlock: string | undefined;
    const refused = new Set<string>();
    for (const [name, instance] of Object.entries(document.blocks)) {
      if (instance.enabled === false) continue;
      try {
        const { manifest, shipped } = call.captured(instance.source);
        const paths = projectPaths(manifest.operations, instance.rename);
        registerPaths(paths, name);
        if (shipped)
          for (const path of paths) shippedNouns.add(path.split(".")[0]!);
        reserveDeclaredReports(
          reportReservations,
          name,
          manifest,
          instance.rename,
        );
        for (const op of Object.keys(manifest.operations)) {
          const noun = parseOperationName(op)?.noun;
          if (noun === undefined) continue;
          const exposed = instance.rename?.[noun] ?? noun;
          const names = nounOwners.get(exposed) ?? [];
          if (!names.includes(name))
            nounOwners.set(exposed, [...names, name].sort());
        }
      } catch (error) {
        if (
          error instanceof ForgeFailure &&
          error.error.code === "NAME_RESERVED"
        ) {
          refused.add(name);
          continue;
        }
        const manifest = readDeclaredManifest(root, instance.source);
        if (manifest) {
          registerPaths(
            projectPaths(manifest.operations, instance.rename),
            name,
          );
          reserveDeclaredReports(
            reportReservations,
            name,
            manifest,
            instance.rename,
          );
        } else unreadableBlock ??= name;
      }
    }
    const defaultReport =
      reportMode !== "configured" &&
      !fallback &&
      show.valid &&
      firstPartyBlocks[REPORT_SOURCE.builtin] !== undefined &&
      reportReservations.size === 0;
    const defaultReportError =
      defaultReport && unreadableBlock !== undefined
        ? configError(
            [
              `Cannot verify report ownership while the manifest for configured block "${unreadableBlock}" is unavailable. Restore its source or disable that block in .forge/config.yaml.`,
            ],
            "PROVIDER_MISSING",
          )
        : undefined;
    if (defaultReport && defaultReportError === undefined)
      document = {
        ...document,
        blocks: { ...document.blocks, report: { source: REPORT_SOURCE } },
      };
    for (const [noun, reserved] of reportReservations) {
      const names = [...reserved].filter(
        (name) =>
          document.blocks[name]?.enabled !== false && !refused.has(name),
      );
      if (names.length)
        nounOwners.set(noun, [
          ...new Set([...(nounOwners.get(noun) ?? []), ...names]),
        ]);
    }
    const collisions = new Map(
      nounCollisions(
        [...nounOwners].flatMap(([noun, names]) => names.map(() => noun)),
      )
        .map(
          (pair) =>
            [
              JSON.stringify(pair),
              [
                ...new Set(pair.flatMap((noun) => nounOwners.get(noun)!)),
              ].sort(),
            ] as const,
        )
        .filter(([, names]) => names.length > 1),
    );
    for (const [name, instance] of Object.entries(document.blocks)) {
      if (instance.enabled === false) continue;
      try {
        const collision = [...collisions]
          .filter(([, names]) => names.includes(name))
          .map(
            ([pair, names]) =>
              `nouns ${pair} collide between blocks ${JSON.stringify(names)}`,
          )
          .join("; ");
        if ("builtin" in instance.source) {
          const builtin = instance.source.builtin;
          const problems = validateWithSchema(
            { type: "string", enum: Object.keys(firstPartyBlocks) },
            builtin,
          );
          if (problems.length)
            refuse(
              "INPUT_INVALID",
              problems
                .map((p) =>
                  schemaDiagnostic(p, builtin, `blocks.${name}.source.builtin`),
                )
                .join("\n"),
            );
        }
        const block = call.captured(instance.source);
        if (collision) refuse("INPUT_INVALID", collision);
        for (const [declaredOp, declaration] of Object.entries(
          block.manifest.operations,
        )) {
          const op = renamedOperation(declaredOp, instance.rename);
          const path = cliOperation({ op, declaredOp, declaration });
          if (!block.shipped && declaration.cli !== undefined) {
            const error = nounRefusal(path.split(".")[0]!, "external", {
              firstPartyNouns: shippedNouns,
            });
            if (error) throw new ForgeFailure(error);
          }
          const owners = projectPaths(
            { [declaredOp]: declaration },
            instance.rename,
          )
            .map((key) => cliOwners.get(key) ?? [])
            .find((group) => group.length > 1);
          if (owners)
            refuse(
              "INPUT_INVALID",
              `CLI path "${path}" collides between blocks ${JSON.stringify([...new Set(owners)].sort())}`,
            );
          const taken =
            !path.includes(".") &&
            ([...CORE_NOUNS, ...SURFACE_NOUNS, ...nounOwners.keys()].includes(
              path,
            ) ||
              [...cliOwners.keys()].some((other) =>
                other.startsWith(`${path}.`),
              ));
          if (taken)
            refuse(
              "INPUT_INVALID",
              `CLI path "${path}" collides with an operation noun`,
            );
        }
        if (
          deviceMemory &&
          !fallback &&
          "builtin" in instance.source &&
          instance.source.builtin === "forge/memory" &&
          block.manifest.configSchema !== undefined &&
          compatibleConfig(
            name,
            instance.config ?? {},
            block.problems(block.manifest.configSchema, instance.config ?? {}),
            call.warnUnknownConfig,
            (value) => block.problems(block.manifest.configSchema!, value),
          ).problems.length > 0
        )
          return snapshot(call, true, true);
        const prepared = ready(block, instance, name, call);
        const { docs } = prepared;
        document = {
          ...document,
          blocks: { ...document.blocks, [name]: prepared.instance },
        };
        const proposed = new Map(blocks);
        proposed.set(name, block);
        const checked = new Catalog(
          availableComposition(document, proposed),
          proposed,
          version,
          ASSEMBLY_PROVIDES,
        );
        let admitted = false;
        try {
          if (!block.shipped) trust.check(block.digest, []);
          admitted = true;
        } catch (error) {
          if (
            !(error instanceof ForgeFailure) ||
            error.error.code !== "ADMISSION_REQUIRED"
          )
            throw error;
        }
        const entries = checked
          .list()
          .filter((op) => checked.resolve(op).operation.instance === name)
          .map((op) => {
            const described = checked.describe(op);
            const { block: captured, operation } = checked.resolve(op);
            return {
              ...described,
              ...(instance.rename && operation.declaration.formerly
                ? { rename: instance.rename }
                : {}),
              builtin: block.shipped,
              pinned: isReportFiling({
                builtin: block.shipped,
                blockId: described.blockId,
                declaredOp: operation.declaredOp,
              }),
              declaredOp: operation.declaredOp,
              admitted,
              docs: docs.operations[operation.declaredOp]!,
              inputSchema: described.inputSchema as McpCandidate["inputSchema"],
              argumentSchema: withRetryKey(
                operation.declaration,
                captured.resolvedSchema(
                  operation.declaration.input,
                ) as McpCandidate["inputSchema"],
              ),
              outputSchema:
                described.outputSchema as McpCandidate["inputSchema"],
              projectSchema: (side: "input" | "output") =>
                side === "input"
                  ? withRetryKey(
                      operation.declaration,
                      captured.mcpSchema(operation.declaration.input),
                    )
                  : captured.mcpSchema(operation.declaration.output),
            };
          });
        blocks.set(name, block);
        candidates.push(...entries);
      } catch (error) {
        unavailable.push(unavailableBlock(name, instance, error));
      }
    }
    const active = new Catalog(
      availableComposition(document, blocks),
      blocks,
      version,
      ASSEMBLY_PROVIDES,
    );
    const executable = new Set(active.list());
    const effectiveBlocks = {
      ...record(show.effective.blocks),
      ...document.blocks,
    };
    if (defaultReport) delete effectiveBlocks.report;
    return {
      show: {
        ...show,
        effective: {
          ...show.effective,
          blocks: effectiveBlocks,
        },
      },
      document,
      catalog: active,
      blocks,
      candidates: candidates.filter(
        (entry) =>
          executable.has(entry.op) &&
          (!fallback || DEVICE_MEMORY_OPS.has(entry.op)),
      ),
      unavailable,
      reportReservations,
      defaultReportError,
      problems: [
        ...show.problems,
        ...unavailable.map((block) =>
          block.error.code === "INPUT_INVALID"
            ? block.reason
            : `.forge/config.yaml: blocks.${block.name}.source: ${block.reason}. ${block.remedy}`,
        ),
      ],
      fallback,
    };
  }
  function snapshot(
    call: CallScope,
    deviceMemory = false,
    invalidMemoryConfig = false,
    configuredShow?: ShowResult,
    reportMode: "default" | "configured" = "default",
  ): ReturnType<typeof buildSnapshot> {
    const cacheable =
      !invalidMemoryConfig &&
      configuredShow === undefined &&
      reportMode === "default";
    const key = cacheable ? setupKey(call.derived, call.inProject) : undefined;
    const cached = key === undefined ? undefined : validSetup(key);
    if (cached !== undefined) {
      const hit = deviceMemory ? cached.deviceSnapshot : cached.snapshot;
      const hitWarnings = deviceMemory
        ? cached.deviceSnapshotWarnings
        : cached.snapshotWarnings;
      if (hit !== undefined) {
        for (const warning of hitWarnings)
          call.warnUnknownConfig(warning.name, warning.paths);
        return snapshotCopy(hit);
      }
    }
    const warnings: SetupWarning[] = [];
    if (key !== undefined)
      call.warningTap = (name, paths) =>
        warnings.push({ name, paths: [...paths] });
    let result: ReturnType<typeof buildSnapshot>;
    try {
      result = buildSnapshot(
        call,
        deviceMemory,
        invalidMemoryConfig,
        configuredShow,
        reportMode,
      );
    } finally {
      if (key !== undefined) call.warningTap = undefined;
    }
    const setup = key === undefined ? undefined : setupEntries.get(key);
    if (
      setup !== undefined &&
      setup.generation === call.setupGeneration &&
      call.setupGeneration === setupGeneration &&
      !result.fallback &&
      !result.show.instances.some(
        (instance) => instance.enabled && !("builtin" in instance.source),
      )
    ) {
      const stored = snapshotCopy(result);
      if (deviceMemory) {
        setup.deviceSnapshot = stored;
        setup.deviceSnapshotWarnings = warnings;
      } else {
        setup.snapshot = stored;
        setup.snapshotWarnings = warnings;
      }
    }
    return result;
  }
  const deviceRemote = new Set([
    "cloud.remote-status",
    "cloud.remote-hold",
    "cloud.remote-dump",
    "cloud.remote-edits",
    "cloud.remote-restore",
    "cloud.remote-provision",
    "cloud.remote-revoke",
  ]);
  const remoteCli = (op: string) => op.replace("cloud.remote-", "remote.");
  const isMesh = (op: string | undefined) =>
    /^(mesh\.|join(?:\.|$))/.test(op ?? "");
  function deviceBlock(call: CallScope, show: ShowResult, name: string) {
    const source = { builtin: `forge/${name}` };
    const isolated = {
      ...show,
      configured: true,
      instances: [{ name, source, enabled: true }],
      effective: { blocks: { [name]: { source } } },
    };
    return buildSnapshot(call, false, false, isolated, "configured");
  }
  function deviceRemotes(call: CallScope, show: ShowResult, required: boolean) {
    const cloud = deviceBlock(call, show, "cloud");
    if (required && !cloud.candidates.some(({ op }) => deviceRemote.has(op)))
      refuse(
        "PROVIDER_MISSING",
        "Remote administration requires the shipped forge/cloud block, which could not be loaded. Reinstall Forge.",
      );
    return cloud;
  }
  function snapshotCopy(
    snap: ReturnType<typeof buildSnapshot>,
  ): ReturnType<typeof buildSnapshot> {
    return {
      ...snap,
      show: structuredClone(snap.show),
      document: structuredClone(snap.document),
      blocks: new Map(snap.blocks),
      candidates: snap.candidates.map((entry) => ({ ...entry })),
      unavailable: structuredClone(snap.unavailable),
      reportReservations: structuredClone(snap.reportReservations),
      defaultReportError:
        snap.defaultReportError && structuredClone(snap.defaultReportError),
      problems: [...snap.problems],
    };
  }
  function configError(
    problems: readonly string[],
    code = "INPUT_INVALID",
  ): ForgeError {
    return {
      code,
      message: problems
        .map((problem) =>
          problem.startsWith(".forge/config.yaml")
            ? `Project ${basename(root)}: ${problem}`
            : problem,
        )
        .join("\n"),
      retry: code === "INPUT_INVALID" ? "never" : "reconcile_first",
      repair:
        "Run forge config show and fix the reported configuration problems.",
      reconcileWith: "config.show",
    };
  }
  function declarationIn(
    sources: readonly BlockSource[],
    rename: BlockInstance["rename"],
    op: string,
    cli: boolean,
  ): { matches: boolean; readable: boolean } {
    let readable = false;
    const matches = sources.some((source) => {
      const manifest = readDeclaredManifest(root, source);
      if (manifest === undefined) return false;
      readable = true;
      return declaredCommands(manifest, rename, cli).includes(op);
    });
    return { matches, readable };
  }
  function* configuredOrExcludedDeclarations(
    current: ReturnType<typeof snapshot>,
    op: string,
    cli: boolean,
  ) {
    const names = new Set([
      ...current.show.instances
        .filter((instance) => instance.enabled)
        .map((instance) => instance.name),
      ...current.show.excluded.flatMap(({ pointer }) => {
        const [, area, name] = pointer.split("/");
        return area === "blocks" && name !== undefined ? [name] : [];
      }),
      ...(!current.show.valid &&
      (current.show.excluded.length === 0 ||
        current.show.excluded.some(
          ({ pointer }) => pointer === "" || pointer === "/blocks",
        ))
        ? Object.keys(firstPartyBlocks).map((id) => id.slice("forge/".length))
        : []),
    ]);
    for (const name of names) {
      const instance = current.document.blocks[name];
      const source = instance?.source;
      const sources: BlockSource[] = source === undefined ? [] : [source];
      if (
        source === undefined ||
        ("builtin" in source && firstPartyBlocks[source.builtin] === undefined)
      )
        for (const noun of new Set([
          name,
          ...Object.keys(instance?.rename ?? {}),
        ]))
          if (firstPartyBlocks[`forge/${noun}`] !== undefined)
            sources.push({ builtin: `forge/${noun}` });
      yield {
        name,
        instance,
        ...declarationIn(sources, instance?.rename, op, cli),
      };
    }
  }
  function settingsCheck() {
    const file = join(root, ".forge", "config.yaml");
    const first = pathRecord(file);
    return () => {
      if (isDeepStrictEqual(first, pathRecord(file))) return true;
      beforeExecution = undefined;
      clearSetupCache();
      const warm = warmSetup.getStore();
      if (warm) {
        warm.paths.clear();
        warm.pathRecord = rememberedPathRecords();
      }
      return false;
    };
  }
  const createCatalog = (
    mcp: boolean,
    diagnostic?: { call: CallScope; current: ReturnType<typeof snapshot> },
  ): Assembly["catalog"] => ({
    settingsCheck,
    admit(blockId, declaredOp, dryRun, input) {
      if (cloudAuthorityMod !== undefined) {
        cloudAuthorityMod.admitCloud(
          { root, stateRoot, env },
          blockId,
          declaredOp,
          dryRun,
          input,
        );
        return;
      }
      if (hasCloudProjectFiles(root, stateRoot)) {
        return ensureCloud().then(({ authority }) =>
          authority.admitCloud(
            { root, stateRoot, env },
            blockId,
            declaredOp,
            dryRun,
            input,
          ),
        );
      }
      if (
        blockId === "forge/work" &&
        declaredOp === "issue.close" &&
        isRecordWithPr(input)
      ) {
        const fields = input as Record<string, unknown>;
        if (fields.receipt !== undefined || fields.withoutReceipt !== undefined)
          refuse(
            "INPUT_INVALID",
            "pr cannot be combined with receipt or withoutReceipt.",
          );
        refuse(
          "INPUT_INVALID",
          "Closing with pr requires a cloud-bound project and its GitHub verifier.",
        );
      }
      if (blockId === "forge/work" && declaredOp === "lane.dispatch")
        refuse("UNAVAILABLE", "Lane dispatch requires a cloud-bound project");
    },
    templateHint(op, caller, readOnly) {
      try {
        const call = callScope();
        const show = call.config.show();
        if (!show.valid) return undefined;
        return call.shipped.hint(op, caller, readOnly, {
          ...show,
          configured: existsSync(join(root, show.file)),
        });
      } catch {
        return undefined;
      }
    },
    textLines: boardText,
    upgradeHint(op) {
      try {
        const parsed = parseOperationName(op);
        if (parsed === undefined) return undefined;
        const call = callScope();
        const current = snapshot(call);
        if (
          current.candidates.some(
            (entry) =>
              entry.builtin === true &&
              (entry.op === op || entry.declaredOp === op),
          )
        )
          return undefined;
        for (const instance of current.show.instances) {
          if (!instance.enabled || !("builtin" in instance.source)) continue;
          const builtin = instance.source.builtin;
          if (
            firstPartyBlocks[builtin] === undefined ||
            !current.blocks.has(instance.name)
          )
            continue;
          if (
            Object.keys(current.document.blocks[instance.name]?.rename ?? {})
              .length > 0
          )
            continue;
          const hint = missingOperationHint(root, op, builtin);
          if (hint) return hint;
        }
        return undefined;
      } catch {
        return undefined;
      }
    },
    disabledBlockHint(noun) {
      try {
        const { show, document } = snapshot(callScope());
        if (!show.valid) return undefined;
        const enabled = new Set(
          Object.values(document.blocks).flatMap(({ enabled, source }) =>
            enabled !== false && "builtin" in source ? [source.builtin] : [],
          ),
        );
        const builtin = Object.keys(firstPartyBlocks).find(
          (id) =>
            !enabled.has(id) &&
            Object.entries(
              readDeclaredManifest(root, { builtin: id })?.operations ?? {},
            ).some(([op, declaration]) =>
              [op, cliOperation({ op, declaration })].some(
                (path) => path.split(".")[0] === noun,
              ),
            ),
        );
        return builtin === undefined
          ? undefined
          : `Enable the ${builtin} block in .forge/config.yaml to use ${noun}.`;
      } catch {
        return undefined;
      }
    },
    declaresOperation(op) {
      if (op === REPORT_OP) return true;
      const call = diagnostic?.call ?? callScope();
      const current =
        diagnostic?.current ?? (mcp ? mcpSnapshot(call) : snapshot(call));
      return (
        Object.keys(firstPartyBlocks).some(
          (builtin) =>
            declarationIn([{ builtin }], undefined, op, !mcp).matches,
        ) ||
        [...configuredOrExcludedDeclarations(current, op, !mcp)].some(
          ({ matches }) => matches,
        )
      );
    },
    unavailable: () => snapshot(callScope()).unavailable,
    diagnose(op) {
      const parsed = parseOperationName(op);
      if (parsed === undefined) return undefined;
      const call = diagnostic?.call ?? callScope();
      const current =
        diagnostic?.current ?? (mcp ? mcpSnapshot(call) : snapshot(call));
      if (
        !mcp &&
        op === "board.serve" &&
        !current.candidates.some((entry) => cliOperation(entry) === op)
      )
        return {
          code: "UNAVAILABLE",
          message:
            "Enable the forge/board block in .forge/config.yaml to use board serve.",
          retry: "never",
        };
      if (op === REPORT_OP && current.defaultReportError)
        return current.defaultReportError;
      if (
        configOperationNames.has(op) ||
        [grantCandidate, ...discoveryOperations, ...current.candidates].some(
          (entry) => entry.op === op || (!mcp && cliOperation(entry) === op),
        ) ||
        current.problems.length === 0
      )
        return undefined;
      if (op === REPORT_OP && !current.show.valid)
        return configError([
          "Fix .forge/config.yaml before using the default report command.",
          ...current.show.problems,
        ]);
      const report = current.unavailable.find(
        ({ name, source }) =>
          "builtin" in source &&
          source.builtin === REPORT_SOURCE.builtin &&
          parsed.verb === "create" &&
          parsed.noun ===
            (current.document.blocks[name]?.rename?.report ?? "report"),
      );
      if (report)
        return configError([report.reason, report.remedy], report.error.code);
      const reserved = current.reportReservations.get(parsed.noun);
      let declared: string | undefined;
      for (const {
        name,
        instance,
        matches,
        readable,
      } of configuredOrExcludedDeclarations(current, op, !mcp)) {
        if (matches) declared ??= name;
        if (reserved?.has(name) && instance && (matches || !readable)) {
          try {
            call.captured(instance.source);
          } catch {
            declared = name;
            break;
          }
        }
        if (declared && !reserved) break;
      }
      if (declared === undefined) return undefined;
      return configError(
        current.problems,
        current.unavailable.find((block) => block.name === declared)?.error
          .code ?? "INPUT_INVALID",
      );
    },
    ...(mcp
      ? {
          isForegroundOnly(op: string) {
            if (
              discoveryOperations.some(
                (entry) => entry.op === op && entry.declaration.foregroundOnly,
              )
            )
              return true;
            const call = callScope();
            return mcpSnapshot(call).candidates.some(
              (entry) => entry.op === op && entry.declaration.foregroundOnly,
            );
          },
        }
      : {}),
    list(requestedOp) {
      if (options.singleFlight && invoking === 0)
        beforeExecution = { current: settingsCheck(), shows: new Map() };
      const call = callScope();
      if (mcp) {
        const current = mcpSnapshot(call);
        return mcpListedCandidates(current);
      }
      const current = snapshot(call, true);
      const candidates = [...current.candidates];
      if (!current.fallback) {
        const missing = [...deviceRemote].filter(
          (op) =>
            !candidates.some(
              (entry) =>
                entry.op === op || cliOperation(entry) === remoteCli(op),
            ),
        );
        if (missing.length) {
          const cloud = deviceRemotes(
            call,
            current.show,
            missing.some((op) => requestedOp === remoteCli(op)),
          );
          candidates.push(
            ...cloud.candidates.filter((entry) => missing.includes(entry.op)),
          );
        }
        if (isMesh(requestedOp) && !candidates.some(({ op }) => isMesh(op)))
          candidates.push(
            ...deviceBlock(call, current.show, "mesh").candidates,
          );
      }
      if (
        call.warnings.some(
          (warning) => warning.code === "PROJECT_CONFIG_UNAVAILABLE",
        )
      ) {
        try {
          const project = snapshot(callScope());
          candidates.unshift(
            ...project.candidates.filter(
              (entry) => !DEVICE_MEMORY_OPS.has(entry.op),
            ),
          );
        } catch {
          // An unreadable config has no healthy project candidates to retain.
        }
      }
      return [
        ...configCandidates(),
        grantCandidate,
        ...candidates.filter(
          (entry) => !isReportConfigure(entry) || entry.op === requestedOp,
        ),
      ];
    },
    async invoke(request, signal, invoked) {
      const foreground = !mcp && consumeDirectRequest(request);
      const advisoryDeadline = foreground
        ? performance.now() + advisoryMs
        : undefined;
      const derived: DetectionObservation[] = [];
      const deviceMemory =
        !mcp && deviceMemoryRequest(request.op, request.input);
      const call = callScope(derived);
      try {
        checkCancellation(signal);
        if (request.op === "doctor.run")
          return await direct.invoke(
            call,
            request,
            mcp,
            false,
            advisoryDeadline,
            signal,
            undefined,
            foreground,
            invoked,
          );
        const preview =
          request.op === "config.show"
            ? configCandidates().find((entry) => entry.op === request.op)
            : undefined;
        if (
          preview &&
          !validateConfigValue(preview.declaration, "input", request.input)
        )
          throw new ForgeFailure(
            inputError(
              request.op,
              validateWithSchema(
                preview.inputSchema,
                request.input,
                privateInput(preview, request.input) ? "redacted" : true,
              ),
              preview.docs,
              preview.inputSchema,
              preview.declaration.args,
            ),
          );
        if (
          request.op.endsWith(".create") ||
          request.op.endsWith(".configure") ||
          request.op === "report.show" ||
          request.op === "report.top" ||
          request.op === "report.promote" ||
          /\.(share|sharing|preview)$/.test(request.op)
        ) {
          const current = mcp ? mcpSnapshot(call) : snapshot(call);
          const target = current.candidates.find(({ op }) => op === request.op);
          const filing = isReportFiling(target);
          const showing = isReportShow(target);
          const topping = isReportTop(target);
          const promoting = isReportPromote(target);
          const sharing = reportSharingOperation(target);
          if (
            filing ||
            showing ||
            topping ||
            promoting ||
            isReportConfigure(target) ||
            sharing
          ) {
            if (mcp && !exposesReport(target, current.document.mcp))
              refuse("UNKNOWN_COMMAND", "Operation is not exposed");
            await reportCapture.ingest(mcp ? "mcp" : "cli");
            const result = await direct.invoke(
              call,
              request,
              mcp,
              false,
              undefined,
              signal,
              current,
            );
            const final = filing
              ? privateReportResult(request.op, withCallWarnings(call, result))
              : result;
            await reportSender.request({
              ok: final.ok,
              committed: call.didCommit,
              excluded: call.senderExcluded,
              dryRun: request.dryRun,
              signal,
            });
            return final;
          }
        }
        const prefix = () =>
          idPrefixObservation(root, stateRoot, options.providers, signal).catch(
            (error: unknown) => {
              checkCancellation(signal);
              if (error instanceof GitCommandError)
                projectAuthorityRoots(root, stateRoot);
              if (core) {
                if (!(error instanceof GitCommandError)) throw error;
                call.warnings.push({
                  code: "ID_PREFIX_UNAVAILABLE",
                  message: `The id prefix could not be derived from the git origin: ${error.message.replace(/\p{Cc}/gu, "").trim()}`,
                });
                return [];
              }
              const { show, catalog } = snapshot(call, deviceMemory);
              if (
                catalog.resolve(request.op).operation.instance !== "work" ||
                show.values.some(
                  ({ pointer, layer }) =>
                    pointer === "/blocks/work/config/idPrefix" &&
                    layer === "project",
                )
              )
                return [];
              if (!(error instanceof GitCommandError)) throw error;
              throw new ForgeFailure({
                code: "UNAVAILABLE",
                message: error.message.replace(/\p{Cc}/gu, "").trim(),
                retry: error.exitCode === null ? "safe" : "never",
              });
            },
          );
        const core =
          configOperationNames.has(request.op) ||
          [grantCandidate, ...discoveryOperations].some(
            (entry) => entry.op === request.op,
          );
        if (core) derived.push(...(await prefix()));
        const loaded = deviceMemory
          ? snapshot(call, true).show
          : preview
            ? (call.configOperations[request.op]!(request.input) as ShowResult)
            : call.config.show();
        collectCompatibilityWarnings(call, loaded);
        const prefixPath = "/blocks/work/config/idPrefix";
        const detectedPrefix = derived.find(({ key }) => key === prefixPath);
        if (
          request.op === "config.show" &&
          typeof detectedPrefix?.value === "string" &&
          detectedPrefix.value !== "forge" &&
          loaded.values.some(
            ({ pointer, layer, value }) =>
              pointer === prefixPath &&
              layer === "project" &&
              value === "forge",
          )
        ) {
          const patch = [{ op: "remove", path: prefixPath }];
          const preview = JSON.stringify({ patch });
          const apply = JSON.stringify({
            expectRevision: loaded.revision,
            patch,
          });
          call.warnings.push({
            code: "ID_PREFIX_MISMATCH",
            message: `The configured issue prefix forge overrides this project's derived prefix ${detectedPrefix.value}. If this pin was copied, preview its removal with config.preview --input '${preview}', then run config.apply --input '${apply}'. Existing numbers and minted-prefix aliases are preserved. To restore the prior prefix, use config.apply to set ${prefixPath} to forge at the latest config revision. No config was changed by this read.`,
          });
        }
        const workEnabled = loaded.instances.some(
          (i) => i.enabled && i.name === "work",
        );
        derived.push(...agentObservations(loaded));
        const blockCatalog =
          core || workEnabled
            ? undefined
            : snapshot(call, deviceMemory).catalog;
        if (
          !core &&
          (workEnabled ||
            !blockCatalog?.list().includes(request.op) ||
            blockCatalog.resolve(request.op).operation.instance === "work")
        ) {
          // git answers in its own process. Read the enabled blocks while it runs, which the
          // call does next anyway (a failed read is cached and reported there), not after it.
          const pending = loaded.values.some(
            ({ pointer, layer }) =>
              pointer === prefixPath && layer === "project",
          )
            ? []
            : prefix();
          for (const instance of loaded.instances) {
            if (!instance.enabled) continue;
            try {
              call.captured(instance.source);
            } catch {
              // cached with its error; the call that needs this block reports it
            }
          }
          derived.push(...(await pending));
        }
      } catch (error) {
        return withCallWarnings(call, failure(request.op, error));
      }
      const result = await direct.invoke(
        call,
        request,
        mcp,
        deviceMemory,
        advisoryDeadline,
        signal,
        undefined,
        foreground,
        invoked,
      );
      if (
        !result.ok &&
        env.T3CODE_CLI_PATH &&
        !env.FORGE_SESSION?.trim() &&
        result.error.lease?.holder?.session.id.startsWith("t3:") &&
        (result.error.code === "LEASE_HELD" ||
          result.error.code === "LEASE_NOT_HELD")
      )
        return withCallWarnings(call, {
          ...result,
          error: {
            ...result.error,
            message: `${result.error.message}\nSame T3 chat after a harness switch? Rerun with FORGE_SESSION=t3:<threadId> from t3_thread_configuration. Separate workers: keep your own session and stop.`,
          },
        });
      const final = withCallWarnings(call, result);
      await reportSender.request({
        ok: final.ok,
        committed: call.didCommit,
        excluded: call.senderExcluded,
        dryRun: request.dryRun,
        signal,
      });
      return final;
    },
  });
  const catalog = countedCommands(createCatalog(false));
  const mcpCatalog = countedCommands(createCatalog(true));
  const direct = {
    async invoke(
      call: CallScope,
      request: Parameters<Assembly["catalog"]["invoke"]>[0],
      mcp: boolean,
      deviceMemory: boolean,
      advisoryDeadline: number | undefined,
      signal?: AbortSignal,
      selected?: ReturnType<typeof snapshot>,
      foreground = false,
      invoked: InvokeOptions = {},
    ): ReturnType<Assembly["catalog"]["invoke"]> {
      try {
        checkCancellation(signal);
        const approve = approveWithSignal.bind(undefined, signal);
        const checked = validateInvocationRequest(request);
        if (!checked.ok) refuse("INPUT_INVALID", "Invalid invocation");
        const ownContext = (context: BoundContext | AmbientContext) => {
          if (
            "project" in context &&
            context.project !== undefined &&
            context.project.id !== root
          )
            refuse(
              "INPUT_CONFLICT",
              "State context belongs to another project",
            );
          if (
            "device" in context &&
            context.device !== undefined &&
            context.device.id !== deviceRoot
          )
            refuse("INPUT_CONFLICT", "State context belongs to another device");
        };
        const entry = [
          ...(configOperationNames.has(request.op) ? configCandidates() : []),
          grantCandidate,
          ...discoveryOperations,
        ].find((candidate) => candidate.op === request.op);
        if (entry) {
          if (entry.declaration.effects.length > 0) clearSetupCache();
          beforeExecution = undefined;
          if (mcp)
            requireMcpEffects(
              composition(mcpConfig(call)).mcp,
              entry.declaration,
              request.op,
            );
          if (entry.declaration.foregroundOnly && !foreground)
            throw new ForgeFailure(foregroundRequired);
          if (!entry.declaration.callers.includes(request.caller))
            refuse(
              "ADMISSION_REQUIRED",
              `Only a human may invoke ${request.op}`,
            );
          // Dispatch admits first; a direct invocation must not skip a bound project's refusal.
          if (entry.blockId !== undefined && entry.declaredOp !== undefined)
            await catalog.admit?.(
              entry.blockId,
              entry.declaredOp,
              request.dryRun,
              request.input,
            );
          const bound = bindContext(entry.declaration, request.context);
          if (!bound.ok) throw new ForgeFailure(bound.error);
          if (
            entry.declaration.effects.some(
              (effect) =>
                effect === "config:write" ||
                effect === "block:write" ||
                effect === "project:write" ||
                effect === "store:write",
            )
          )
            ownContext(request.context);
          const problems = validateWithSchema(
            entry.inputSchema,
            request.input,
            privateInput(entry, request.input) ? "redacted" : true,
          );
          if (problems.length > 0)
            throw new ForgeFailure(
              inputError(
                request.op,
                problems,
                entry.docs,
                entry.argumentSchema ?? entry.inputSchema,
                entry.declaration.args,
              ),
            );
          if (
            request.dryRun &&
            entry.declaration.effects.length &&
            request.op !== "project.up" &&
            request.op !== "block.remove"
          )
            refuse("UNAVAILABLE", "This operation has no dry-run contract");
          const input = request.input as Record<string, unknown>;
          if (request.op === "doctor.run") {
            if (mcp) refuse("UNKNOWN_COMMAND", "Use the foreground CLI.");
            const { doctor, shareDoctor } = await import("./doctor.ts");
            const report = await doctor(
              providers.processPort,
              root,
              deviceRoot,
              process.platform,
              () => performance.now(),
              signal,
              input.host as string[] | undefined,
              () => {
                const show = call.config.show();
                return show.valid
                  ? undefined
                  : {
                      problem: show.problems[0] ?? "",
                      error: configError(show.problems),
                    };
              },
            );
            return typeof input.share === "string"
              ? shareDoctor(
                  report,
                  root,
                  input.share,
                  env,
                  input.host as string[] | undefined,
                )
              : report;
          }
          if (request.op === "store.reinit") {
            if (bound.context.variant !== "project")
              refuse("CONTEXT_MISSING", "Store recovery requires a project");
            const actor = bound.context.actor;
            const recovery = new LocalState(
              join(stateRoot, ".forge", "state.sqlite"),
              undefined,
              undefined,
              undefined,
              stateRoot,
              beforeProjectWrite,
              undefined,
              openProjectAuthority,
              noteUpgrade,
              keepStoreOutOfGit(noteUpgrade),
            );
            recovery.validateCreate();
            const ask = (path: string) =>
              `Start a new empty Forge store for ${path}. Existing records will not be recovered.`;
            await approve(
              request,
              ask(stateRoot),
              ask(quoteDisplayText(stateRoot)),
            );
            const initialize = async (staged: LocalState) => {
              const opened = openLevels({
                root,
                manifestRoot,
                stateRoot,
                projectState: staged,
                deviceState,
                namespace: "forge/core-project",
                actor,
                servesProject: true,
                caller: request.caller,
                write: true,
                requestId: request.requestId,
                replaceRegistration: true,
                beforeRegistration: beforeProjectWrite,
                signal,
              });
              try {
                const project = await opened.levels.project();
                return success(request.op, project!.identity);
              } finally {
                await opened.close();
              }
            };
            return await recovery.create(initialize, signal);
          }
          if (request.op === "store.export") {
            if (bound.context.variant !== "project")
              refuse("CONTEXT_MISSING", "Store export requires a project");
            ownContext(bound.context);
            const lease = await projectState.acquire(false, signal);
            try {
              const { createStoreExport } = await import("./store-export.ts");
              return success(
                request.op,
                createStoreExport(
                  {
                    op: request.op,
                    effects: entry.declaration.effects,
                    signal: signal ?? new AbortController().signal,
                    deadline:
                      Date.now() + (entry.declaration.timeoutMs ?? 120_000),
                    processContainment:
                      entry.declaration.processContainment ?? "supervised",
                  },
                  lease.value,
                ).export(input),
              );
            } finally {
              await lease.close();
            }
          }
          if (request.op === "project.init") {
            if (bound.context.variant !== "project")
              refuse("CONTEXT_MISSING", "Project init requires a project");
            // Refuse before asking the owner anything when the id already exists.
            if (projectManifestExists(manifestRoot)) throw manifestExists();
            const ask = (path: string) =>
              `Create ${PROJECT_MANIFEST} with a new random project id for ${path}. The id is never changed by init.`;
            await approve(
              request,
              ask(manifestRoot),
              ask(quoteDisplayText(manifestRoot)),
            );
            checkCancellation(signal);
            const made = initProjectManifest(
              manifestRoot,
              typeof input.name === "string" ? input.name : undefined,
            );
            return success(request.op, {
              id: made.id,
              ...(made.name === undefined ? {} : { name: made.name }),
              path: PROJECT_MANIFEST,
            });
          }
          if (request.op === "project.up") {
            if (
              !foreground ||
              !entry.declaration.callers.includes(request.caller)
            )
              throw new ForgeFailure(foregroundRequired);
            if (bound.context.variant !== "project")
              refuse("CONTEXT_MISSING", "Project setup requires a project");
            const { executeUp } = await loadUp();
            const binding = cloudBindingMod ?? (await loadCloudBinding());
            const setupScope = () =>
              callScope(agentObservations(callScope().config.show()));
            const result = await executeUp(
              {
                manifestRoot,
                stateRoot,
                runOp: (op, opInput) =>
                  direct.invoke(
                    setupScope(),
                    { ...request, op, input: opInput, dryRun: false },
                    false,
                    false,
                    undefined,
                    signal,
                  ),
                approve: async (ask, displayAsk) => {
                  await approve(request, ask, displayAsk);
                },
                isCloudBound: () =>
                  binding.cloudBinding(root, location, undefined, stateRoot)
                    .kind === "bound",
                checkLocalStore: async () => {
                  const lease = await projectState.acquire(false, signal);
                  await lease.close();
                },
                hasSkillsTargets: () => {
                  const fresh = setupScope();
                  const show = fresh.config.show();
                  if (!show.configured || !show.valid) return false;
                  const cur = snapshot(fresh, false, false, show);
                  return Object.entries(composition(show).blocks).some(
                    ([n, b]) =>
                      b.enabled !== false &&
                      cur.blocks.get(n)?.manifest.id === "forge/agent" &&
                      Array.isArray(record(b.config)?.adapters) &&
                      (record(b.config)!.adapters as unknown[]).some(
                        (a) => typeof record(a)?.skills === "string",
                      ),
                  );
                },
                checkCancelled: () => checkCancellation(signal),
              },
              input,
              request.dryRun,
            );
            if (
              result.steps.some((step) => step.status === "needs_action") ||
              (input.check === true && !result.ready)
            )
              return {
                ok: false,
                op: request.op,
                status: "INCOMPLETE",
                result,
                error: {
                  code: "CHECK_INCOMPLETE",
                  message: "Project setup requires action",
                  retry: "reconcile_first",
                },
                warnings: call.warnings,
              };
            return { ...success(request.op, result), warnings: call.warnings };
          }
          if (request.op === "project.status") {
            const watching = input.watch === true;
            if (watching && (!foreground || request.caller !== "human"))
              throw new ForgeFailure(foregroundRequired);
            if (
              watching &&
              (process.stdin.isTTY !== true ||
                process.stdin.destroyed ||
                process.stdin.readableEnded ||
                agentSession(env))
            )
              throw new ForgeFailure({
                ...foregroundRequired,
                message:
                  "project status --watch requires a human at an interactive terminal. Omit --watch for a single snapshot.",
              });
            const { readStatusSnapshot, watchStatus } = await loadStatus();
            const binding = cloudBindingMod ?? (await loadCloudBinding());
            const read = (s: AbortSignal) =>
              readStatusSnapshot(
                {
                  manifestRoot,
                  stateRoot,
                  readConfig: () => callScope().config.show(),
                  cloudBinding: () =>
                    binding.cloudBinding(root, location, undefined, stateRoot),
                  reconcile: (rs) =>
                    direct.invoke(
                      callScope(),
                      {
                        ...request,
                        caller: "human",
                        op: "block.reconcile",
                        input: {},
                        dryRun: false,
                      },
                      false,
                      false,
                      undefined,
                      rs,
                      undefined,
                      false,
                      {},
                    ),
                  checkLocalStore: async (ws) => {
                    const lease = await projectState.acquire(false, ws);
                    await lease.close();
                  },
                },
                s,
              );
            if (!watching) {
              const snap = await read(signal ?? new AbortController().signal);
              return { ...success(request.op, snap), warnings: call.warnings };
            }
            const { suppressStreamedEnvelope } = await import("./command.ts");
            const snap = await watchStatus(read, {
              ...(typeof input.intervalMs === "number"
                ? { intervalMs: input.intervalMs }
                : {}),
              ...(typeof input.maxTicks === "number"
                ? { maxTicks: input.maxTicks }
                : {}),
              ...(signal ? { signal } : {}),
              emit: (frame) => {
                process.stdout.write(`${JSON.stringify(frame)}\n`);
              },
            });
            suppressStreamedEnvelope();
            return { ...success(request.op, snap), warnings: call.warnings };
          }
          const configHandler = call.configOperations[request.op];
          if (configHandler) {
            if (!validateConfigValue(entry.declaration, "input", request.input))
              refuse("INPUT_INVALID", "Invalid config input");
            if (request.op === "config.show" || request.op === "laws.check")
              await ensureTrust(false);
            checkCancellation(signal);
            const handled =
              request.op === "block.remove"
                ? await removeBlock(call, configHandler, {
                    ...input,
                    dryRun: request.dryRun === true || input.dryRun === true,
                  })
                : configHandler(request.input);
            const deviceOnly = !call.inProject && !record(handled)?.configured;
            const current =
              request.op === "config.show" && !(input.invocation && deviceOnly)
                ? snapshot(call, false, false, handled as ShowResult)
                : undefined;
            const unavailable = new Set(
              current?.unavailable.map((block) => block.name),
            );
            const shown = current?.show ?? (handled as ShowResult);
            const output =
              request.op === "config.show" && current
                ? {
                    ...shown,
                    valid: current.problems.length === 0,
                    problems: current.problems,
                    instances: shown.instances.map((instance) =>
                      unavailable.has(instance.name)
                        ? { ...instance, enabled: false }
                        : instance,
                    ),
                    values: shown.values.map((value) =>
                      unavailable.has(value.pointer.split("/")[2] ?? "")
                        ? { ...value, active: false }
                        : value,
                    ),
                    effective: {
                      ...shown.effective,
                      blocks: Object.fromEntries(
                        Object.entries(
                          (shown.effective.blocks ?? {}) as Record<
                            string,
                            unknown
                          >,
                        ).map(([name, instance]) => {
                          if (!unavailable.has(name)) return [name, instance];
                          const { config: _config, ...rest } =
                            instance as Record<string, unknown>;
                          return [name, { ...rest, enabled: false }];
                        }),
                      ),
                    },
                  }
                : handled;
            if (!validateConfigValue(entry.declaration, "output", output))
              refuse("OUTPUT_INVALID", "Invalid config output");
            if (current && current.problems.length)
              return {
                ...failure(
                  request.op,
                  new ForgeFailure(configError(current.problems)),
                ),
                result: output,
              };
            if (request.op === "laws.check") {
              const report = output as LawsReport;
              if (report.verdict !== "PASS")
                return {
                  ok: false,
                  op: request.op,
                  status: report.verdict,
                  error: {
                    code:
                      report.problems.length > 0
                        ? "LAWS_INVALID"
                        : report.summary.broken > 0
                          ? "LAWS_BROKEN"
                          : "LAWS_UNENFORCED",
                    message:
                      report.problems.length > 0
                        ? report.problems.join("\n")
                        : `${report.summary.broken} broken and ${report.summary.unenforced} unenforced of ${report.laws.length} laws; see result.laws`,
                    retry: "never",
                  },
                  warnings: call.warnings,
                  result: output,
                };
            }
            return { ...success(request.op, output), warnings: call.warnings };
          }
          if (request.op === "mcp.install") {
            const { installMcp } = await import("./mcp-install.ts");
            try {
              return success(request.op, installMcp(input, process.env));
            } catch (error) {
              throw new ForgeFailure({
                code: "MCP_INSTALL_FAILED",
                message:
                  error instanceof Error
                    ? error.message
                    : "Cannot install Forge",
                retry: "never",
              });
            }
          }
          if (request.op === "skills.sync") {
            await ensureTrust(false);
            const show = call.config.show();
            const current = snapshot(call);
            const invalid = current.unavailable.find(
              (block) =>
                "builtin" in block.source &&
                block.source.builtin === "forge/agent",
            );
            if (invalid) refuse("INPUT_INVALID", invalid.reason);
            const document = composition(show);
            const directories = Object.entries(document.blocks).flatMap(
              ([name, block]) => {
                if (
                  block.enabled === false ||
                  current.blocks.get(name)?.manifest.id !== "forge/agent"
                )
                  return [];
                const adapters = record(block.config)?.adapters;
                return Array.isArray(adapters)
                  ? adapters.flatMap((adapter: unknown) => {
                      const path = record(adapter)?.skills;
                      return typeof path === "string" ? [path] : [];
                    })
                  : [];
              },
            );
            const legacyClaimTtl = show.values.find(
              (value) =>
                value.active && value.pointer === "/values/claims/ttlSeconds",
            );
            const configuredClaimTtl = show.values.some(
              (value) =>
                value.active &&
                value.layer !== "default" &&
                value.pointer === "/blocks/work/config/claimTtlSeconds",
            );
            const warnings = [...call.warnings];
            if (legacyClaimTtl && !configuredClaimTtl)
              warnings.push({
                code: "CLAIM_TTL_CONFIG_MOVE",
                message: `Move /values/claims/ttlSeconds to /blocks/work/config/claimTtlSeconds with value ${JSON.stringify(legacyClaimTtl.value)} to preserve the claim lease duration.`,
              });
            const { syncSkills } = await loadSkills();
            checkCancellation(signal);
            const synced = syncSkills(
              root,
              catalog.list(),
              composition(show).mcp?.toolPrefix,
              typeof input.dir === "string"
                ? input.dir
                : directories.length
                  ? directories
                  : undefined,
              templateSkillsFor(call, show),
              input.check === true,
            );
            const bounded = (message: string, limit: number): string =>
              message.length <= limit
                ? message
                : `${message.slice(0, limit - 3)}...`;
            if (synced.skipped.length)
              warnings.push({
                code: "SKILLS_SKIPPED",
                message: bounded(
                  `left alone because Forge did not write them: ${synced.skipped.join(", ")}; delete them to let sync write Forge's copies`,
                  2000,
                ),
              });
            for (const operation of ["read", "write", "remove"] as const) {
              const errors = synced.errors.filter(
                (error) => error.op === operation,
              );
              if (errors.length)
                warnings.push({
                  code: `SKILLS_${operation.toUpperCase()}_FAILED`,
                  message: bounded(
                    `Cannot ${operation} skills: ${errors.map((error) => error.path).join(", ")}; see result.errors for details`,
                    2000,
                  ),
                });
            }
            const applyErrors = synced.errors.filter(
              (error) => error.op !== "read",
            );
            const problems = applyErrors.map(
              (error) => `${error.path}: ${error.message}`,
            );
            if (input.check === true && synced.differences.length)
              problems.push(
                `run forge skills sync; it overwrites edits to generated files; ${synced.differences.join("; ")}`,
              );
            for (const error of synced.errors.filter(
              (error) => error.op === "read",
            ))
              problems.push(`${error.path}: ${error.message}`);
            const applyError = applyErrors[0]
              ? `SKILLS_${applyErrors[0].op.toUpperCase()}_FAILED`
              : undefined;
            if (problems.length)
              return {
                ...failure(
                  request.op,
                  new ForgeFailure({
                    code:
                      applyError ??
                      (synced.errors.length
                        ? "SKILLS_READ_FAILED"
                        : "OUTPUT_INVALID"),
                    message: bounded(problems.join("; "), 4000),
                    retry: "never",
                  }),
                ),
                result: synced,
                warnings,
              };
            return { ...success(request.op, synced), warnings };
          }
          const readProjectRecords = async (namespace: string) => {
            const opened = openLevels({
              root,
              manifestRoot,
              stateRoot,
              projectState,
              deviceState,
              namespace,
              actor: request.context.actor!,
              servesProject: call.inProject,
              caller: request.caller,
              write: false,
              requestId: request.requestId,
              signal,
            });
            try {
              const store = await opened.levels.project();
              return {
                id: store?.projectId ?? readProjectManifest(manifestRoot)?.id,
                records: store?.state.list() ?? [],
              };
            } finally {
              await opened.close();
            }
          };
          if (request.op === "block.reconcile") {
            await openBlockTrust();
            checkCancellation(signal);
            const current = snapshot(
              call,
              false,
              false,
              undefined,
              "configured",
            );
            if (!current.show.valid)
              throw new ForgeFailure(configError(current.show.problems));
            const cloudBound =
              cloudBindingMod?.cloudBinding(
                root,
                location,
                undefined,
                stateRoot,
              ).kind === "bound";
            const { reconcileBlocks } = await loadBlockReconcile();
            const { approvedStorage } = await loadBlockEnroll();
            const storageApproved = await approvedStorage(
              trustState.currentReader,
              async () => (await readProjectRecords("forge/core-project")).id,
            );
            checkCancellation(signal);
            const reconciled = reconcileBlocks({
              root,
              blocks: current.document.blocks,
              captured: current.blocks,
              unavailable: current.unavailable,
              sourceMissing: (source) => blockSourceMissing(root, source),
              readTrust: reportTrust(current.blocks),
              approvedDigests: approvedAdmissions(
                trustState.currentReader?.list(APPROVALS_NAMESPACE) ?? [],
                deviceRoot,
                [root, stateRoot],
              ),
              cloudBound,
              storageApproved,
            });
            if (!reconciled.ready)
              return {
                ok: false,
                op: request.op,
                status: "INCOMPLETE",
                result: reconciled,
                error: {
                  code: "BLOCKS_NOT_READY",
                  message:
                    "Some blocks are not ready. Follow the next steps in result.blocks.",
                  retry: "never",
                },
                warnings: call.warnings,
              };
            return {
              ...success(request.op, reconciled),
              warnings: call.warnings,
            };
          }
          if (request.op === "block.dev") {
            const { runBlockDev } = await import("./block-dev.ts");
            const result = await runBlockDev(
              root,
              {
                path: String(input.path),
                ...(typeof input.op === "string" ? { op: input.op } : {}),
                ...(record(input.input) === undefined
                  ? {}
                  : { input: record(input.input)! }),
                ...(typeof input.watch === "boolean"
                  ? { watch: input.watch }
                  : {}),
                ...(typeof input.debounceMs === "number"
                  ? { debounceMs: input.debounceMs }
                  : {}),
                ...(typeof input.maxReloads === "number"
                  ? { maxReloads: input.maxReloads }
                  : {}),
              },
              {
                ...(signal === undefined ? {} : { signal }),
                catalog,
                approve: async (_folder, ask, displayAsk) => {
                  await approve(request, ask, displayAsk);
                },
                onEvent: (event) => {
                  process.stderr.write(`${JSON.stringify(event)}\n`);
                },
              },
            );
            const last = result.events.at(-1);
            if (input.watch === false && last !== undefined && !last.ok)
              return {
                ...failure(request.op, new ForgeFailure(last.error!)),
                result,
                warnings: call.warnings,
              };
            return { ...success(request.op, result), warnings: call.warnings };
          }
          if (request.op === "block.new") {
            checkCancellation(signal);
            const { createBlockScaffold } = await import("./block-new.ts");
            return {
              ...success(
                request.op,
                createBlockScaffold(root, {
                  path: String(input.path),
                  ...(typeof input.id === "string" ? { id: input.id } : {}),
                  ...(typeof input.operation === "string"
                    ? { operation: input.operation }
                    : {}),
                  ...(typeof input.title === "string"
                    ? { title: input.title }
                    : {}),
                  ...(typeof input.summary === "string"
                    ? { summary: input.summary }
                    : {}),
                }),
              ),
              warnings: call.warnings,
            };
          }
          if (request.op === "block.check" || request.op === "block.add") {
            await ensureTrust(false);
            checkCancellation(signal);
            const spec = String(input.path);
            const source = sourceFor(spec);
            const folder =
              request.op === "block.add"
                ? resolveConfiguredBlock(root, source)
                : resolveBlock(root, source);
            const incoming =
              request.op === "block.add"
                ? call.captured(source)
                : captureOutsideBlock(root, source, folder);
            const show = mcp ? mcpConfig(call) : call.config.show();
            if (mcp)
              requireMcpEffects(
                composition(show).mcp,
                entry.declaration,
                request.op,
              );
            const current = snapshot(
              call,
              false,
              false,
              mcp || request.op === "block.add" ? show : undefined,
              "configured",
            );
            const matching =
              request.op === "block.add"
                ? Object.entries(current.document.blocks).filter(
                    ([, { source: configured }]) => {
                      if ("package" in source && "package" in configured)
                        return source.package === configured.package;
                      if (!("path" in source) || !("path" in configured))
                        return false;
                      try {
                        return (
                          relative(
                            folder,
                            resolveConfiguredBlock(root, configured),
                          ) === ""
                        );
                      } catch {
                        return false;
                      }
                    },
                  )
                : [];
            const registered = matching.find(
              ([name, instance]) =>
                instance.enabled !== false && current.blocks.has(name),
            );
            const shortName = incoming.manifest.id.split("/").at(-1)!;
            const fullName = incoming.manifest.id
              .replaceAll(".", "-")
              .replaceAll("/", "-");
            const shortExisting =
              registered === undefined
                ? current.blocks.get(shortName)
                : undefined;
            const name =
              registered?.[0] ??
              (shortExisting !== undefined &&
              shortExisting.manifest.id !== incoming.manifest.id &&
              fullName.length <= 40 &&
              current.document.blocks[fullName] === undefined &&
              !current.blocks.has(fullName)
                ? fullName
                : shortName);
            if (request.op === "block.add" && registered === undefined) {
              const unavailable = current.unavailable.find((item) =>
                matching.some(([match]) => match === item.name),
              );
              if (unavailable)
                throw new ForgeFailure({
                  ...unavailable.error,
                  repair: unavailable.error.repair ?? unavailable.remedy,
                });
              if (
                matching.length > 0 ||
                current.document.blocks[name]?.enabled === false
              )
                refuse(
                  "UNAVAILABLE",
                  "This source or its default instance name is already configured in a disabled block.",
                  {
                    repair:
                      "Enable an existing instance with config.apply before attaching this source.",
                  },
                );
            }
            const existing = current.blocks.get(name);
            const block = registered === undefined ? incoming : existing!;
            const configuredSource = current.document.blocks[name]?.source;
            const replacesBuiltinReport =
              request.op === "block.add" &&
              registered === undefined &&
              "path" in source &&
              configuredSource !== undefined &&
              "builtin" in configuredSource &&
              configuredSource.builtin === REPORT_SOURCE.builtin &&
              incoming.manifest.id === REPORT_SOURCE.builtin;
            if (
              replacesBuiltinReport ||
              (existing && existing.manifest.id !== block.manifest.id)
            )
              refuse("NOUN_COLLISION", "Block instance name is already in use");
            const instance = registered?.[1] ?? {
              ...composition(show).blocks[name],
              source,
            };
            const prepared = ready(block, instance, name, call);
            const proposed = {
              ...current.document,
              blocks: { ...current.document.blocks, [name]: prepared.instance },
            };
            const blocks = new Map(current.blocks);
            blocks.set(name, block);
            void new Catalog(
              availableComposition(proposed, blocks),
              blocks,
              version,
              ASSEMBLY_PROVIDES,
            );
            if (request.op === "block.add" && registered === undefined)
              call.config.apply({
                patch: [
                  { op: "set", path: `/blocks/${name}`, value: instance },
                ],
                expectRevision: show.revision,
              });
            let admitted = false;
            try {
              trust.check(block.digest, []);
              admitted = true;
            } catch (error) {
              if (
                !(error instanceof ForgeFailure) ||
                error.error.code !== "ADMISSION_REQUIRED"
              )
                throw error;
            }
            const hasEffects = Object.values(block.manifest.operations).some(
              (operation) => operation.effects.length > 0,
            );
            return {
              ...success(request.op, {
                blockId: block.manifest.id,
                digest: block.digest,
                admitted,
                ...(request.op === "block.add" && !admitted
                  ? {
                      next: localForgeCommand([
                        "block",
                        "admit",
                        block.digest,
                        ...(hasEffects ? ["--grant-effects"] : []),
                      ]),
                    }
                  : {}),
              }),
              warnings: call.warnings,
            };
          }
          if (request.op === "owner.policy") {
            const unattended = input.unattended as string[];
            const ask = (format: (text: string) => string) =>
              `Let scripts and CI with no agent session run ${unattended.map(format).join(", ") || "no operations"} without asking, by writing owner.json in the device folder.`;
            await approve(request, ask(String), ask(quoteDisplayText));
            checkCancellation(signal);
            writePrivateTextAtomic(
              join(deviceRoot, "owner.json"),
              `${JSON.stringify({ unattended })}\n`,
            );
            return success(request.op, { unattended });
          }
          if (request.op === "block.revoke") {
            const digest = String(input.digest);
            const effects = input.effects as string[] | undefined;
            const ask = (format: (text: string) => string) =>
              effects === undefined
                ? `Withdraw admission and all grants for ${format(digest)} on this device?`
                : `Withdraw effects ${effects.map(format).join(", ")} for ${format(digest)} on this device and keep admission?`;
            const approval = await approve(
              request,
              ask(String),
              ask(quoteDisplayText),
            );
            checkCancellation(signal);
            trustActor = request.context.actor;
            try {
              const changed = trust.withdraw(approval, digest, effects);
              const remaining = readTrust(digest);
              return success(request.op, {
                digest,
                changed,
                admitted: remaining?.admitted ?? false,
                effects: remaining?.effects ?? [],
                notice:
                  "Calls already running may continue. Shipped blocks retain built-in trust.",
              });
            } finally {
              trustActor = undefined;
            }
          }
          if (request.op === "block.admit" || request.op === "config.grant") {
            await ensureTrust(false);
            const digest = String(input.digest);
            const grantEffects =
              request.op === "block.admit" && input.grantEffects === true;
            const current = snapshot(call);
            const matched = [...current.blocks.entries()].filter(
              ([, block]) => block.digest === digest,
            );
            const candidates = matched.map(([, block]) => block);
            const refused = refusedDigest(root, current.unavailable, digest);
            if (refused) throw new ForgeFailure(refused);
            if (!candidates.length)
              refuse(
                "NOT_FOUND",
                "No current block has this digest; add again before admission",
              );
            const declaredOf = (blocks: readonly CapturedBlock[]) =>
              new Set(
                blocks.flatMap((b) =>
                  Object.values(b.manifest.operations).flatMap(
                    (o) => o.effects,
                  ),
                ),
              );
            const declared = declaredOf(candidates);
            const effects =
              request.op === "config.grant"
                ? (input.effects as string[])
                : grantEffects
                  ? [...declared].sort()
                  : [];
            if (request.op === "config.grant") {
              trust.check(digest, []);
              if (effects.some((effect) => !declared.has(effect)))
                refuse("INPUT_INVALID", "Grant contains an undeclared effect");
            }
            const routingGrant =
              effects.includes("files:read") && candidates.some(requiresRouting)
                ? routingScope()
                : undefined;
            const blockIds = candidates.map((block) => block.manifest.id);
            const externalBlock = candidates.find(
              (b) => b.manifest.external !== undefined,
            );
            const routingNote = (format: (text: string) => string) =>
              routingGrant
                ? ` Its code runs with your account rights and can read routing settings and quota state for project ${format(basename(root))}.`
                : "";
            const admitNotice = (format: (text: string) => string) =>
              (externalBlock
                ? externalNotice(externalBlock, format)
                : " Its code runs with your own user rights, not in a sandbox.") +
              (routingGrant
                ? ` It can read routing settings and quota state for project ${format(basename(root))}.`
                : "");
            const ask = (format: (text: string) => string) =>
              request.op === "block.admit"
                ? (grantEffects ? admissionGrantAsk : admissionAsk)(
                    blockIds.map(format),
                    format(digest),
                    (grantEffects ? effects : [...declared]).map(format),
                  ) + admitNotice(format)
                : `Grant effects ${effects.map(format).join(", ") || "none"} to block ${blockIds.map(format).join(", ")} at ${format(digest)}.${routingNote(format)}`;
            const verifyUnchanged = () => {
              if (!grantEffects) return;
              const stale =
                "Block changed after the approval prompt; run block admit again.";
              const fresh = matched.map(([name]) => {
                const source = current.document.blocks[name]?.source;
                if (!source) refuse("INPUT_CONFLICT", stale);
                try {
                  return captureOutsideBlock(root, source);
                } catch {
                  refuse("INPUT_CONFLICT", stale);
                }
              });
              const freshEffects = [...declaredOf(fresh)].sort();
              if (
                fresh.some((b) => b.digest !== digest) ||
                JSON.stringify(freshEffects) !== JSON.stringify(effects) ||
                fresh.some(requiresRouting) !== Boolean(routingGrant)
              )
                refuse("INPUT_CONFLICT", stale);
            };
            const admitCommand = localForgeCommand([
              "block",
              "admit",
              digest,
              "--grant-effects",
            ]);
            const approvalField =
              input.approval === undefined ? {} : { approval: input.approval };
            const boundRequest =
              request.op === "block.admit"
                ? {
                    ...request,
                    input: {
                      digest,
                      ...(grantEffects ? { grantEffects: true, effects } : {}),
                      ...approvalField,
                    },
                  }
                : request;
            const approval = routingGrant
              ? await attendedApproval(
                  boundRequest,
                  ask(String),
                  ask(quoteDisplayText),
                  signal,
                  verifyUnchanged,
                )
              : await approve(
                  boundRequest,
                  ask(String),
                  ask(quoteDisplayText),
                  false,
                  undefined,
                  false,
                  grantEffects
                    ? {
                        requiredPolicyOps: ["block.admit", "config.grant"],
                        agentHint: `Run ${admitCommand} in an attended terminal to approve directly.`,
                        beforeDirect: verifyUnchanged,
                      }
                    : undefined,
                );
            if (!approval)
              refuse(
                "APPROVAL_REQUIRED",
                "Routing access requires confirmation at an attended terminal.",
                {
                  repair: grantEffects
                    ? admitCommand
                    : grantCommand(digest, effects),
                },
              );
            checkCancellation(signal);
            verifyUnchanged();
            trustActor = request.context.actor;
            try {
              if (request.op === "block.admit")
                trust.admit(
                  approval,
                  digest,
                  grantEffects ? effects : undefined,
                  grantEffects ? routingGrant : undefined,
                );
              else {
                trust.grant(approval, digest, effects, routingGrant);
              }
            } finally {
              trustActor = undefined;
            }
            return success(
              request.op,
              request.op === "block.admit"
                ? {
                    digest,
                    admitted: true,
                    ...(grantEffects
                      ? { effects: readTrust(digest)?.effects ?? [] }
                      : {}),
                  }
                : {
                    digest,
                    effects: readTrust(digest)?.effects ?? [],
                  },
            );
          }
          if (request.op === "block.withdraw") {
            const storage = await loadBlockEnroll();
            const id = String(input.id);
            const { id: project } =
              await readProjectRecords("forge/core-project");
            const reader = await ensureTrust(false);
            const changed = await storage.withdrawEnrollment(
              reader,
              project,
              id,
              request.context.actor!,
              async () => {
                const owner = (await ensureTrust(true))!;
                checkCancellation(signal);
                return owner;
              },
            );
            const outcome = changed
              ? "Storage approval withdrawn."
              : "No storage approval found. Nothing changed.";
            return success(request.op, {
              id,
              changed,
              message:
                outcome + " Block state, admission and grants are unchanged.",
            });
          }
          if (request.op === "block.enroll") {
            await ensureTrust(false);
            const current = snapshot(call);
            if (!current.show.valid)
              throw new ForgeFailure(configError(current.show.problems));
            const id = String(input.id);
            const candidates = [...current.blocks].filter(
              ([, block]) => block.manifest.id === id && !block.shipped,
            );
            const [first] = candidates;
            if (!first) refuse("NOT_FOUND", "No custom block has this id");
            const storage = await loadBlockEnroll();
            for (const [, block] of candidates) {
              trust.check(block.digest, []);
              storage.requireSimpleStateBlock(block);
            }
            const namespace = selectStateNamespace(
              first[1],
              current.document.blocks[first[0]]!.source,
            );
            if (namespace !== id)
              refuse("INPUT_INVALID", "Storage is tied to a code digest");
            const { id: project, records } =
              await readProjectRecords(namespace);
            if (project === undefined)
              refuse("UNAVAILABLE", "This project has no identity yet", {
                repair: "Run forge project init, then retry.",
              });
            const { summary, over } = storage.measureStorage(
              records,
              current.document.runtime?.sharedInlineBytes,
            );
            const message = `Block ${id} stores ${summary}. Nothing was cut.`;
            const warnings = over
              ? [...call.warnings, { code: "LIMIT_EXCEEDED", message }]
              : call.warnings;
            const existing = storage.readEnrollment(
              trustState.currentReader,
              project,
              namespace,
            );
            if (existing) return { ...success(request.op, existing), warnings };
            const ask = (format: (text: string) => string) =>
              `Approve storage of block ${format(id)} in project ${format(projectName(stateRoot))} (${format(project)}) on this device. It holds ${summary}. Nothing syncs yet. This does not replace approval by a hosted project's admin, and it is not tied to the block's exact code.`;
            const bound = { id, project, namespace };
            const approval = await approve(
              { ...request, input: { ...input, ...bound } },
              ask(String),
              ask(quoteDisplayText),
            );
            checkCancellation(signal);
            const owner = (await ensureTrust(true))!;
            if (!consumeOwnerApproval(approval, request.op, bound))
              refuse("APPROVAL_REQUIRED", "Enrolment requires owner approval");
            const saved = storage.saveEnrollment(
              owner,
              { project, namespace, blockId: id },
              request.context.actor!,
            );
            return { ...success(request.op, saved), warnings };
          }
          refuse("UNKNOWN_COMMAND", "Operation is not assembled");
        }
        const load = () =>
          selected ?? (mcp ? mcpSnapshot(call) : snapshot(call, deviceMemory));
        let current = load();
        if (
          !mcp &&
          !call.inProject &&
          !current.show.configured &&
          request.op.startsWith("cloud.")
        ) {
          if (
            !deviceRemote.has(request.op) ||
            (request.op === "cloud.remote-status" &&
              !Object.keys(request.input ?? {}).length)
          )
            refuse("INPUT_INVALID", "This operation requires a Forge project.");
        }
        if (
          !mcp &&
          deviceRemote.has(request.op) &&
          !current.fallback &&
          !current.candidates.some(({ op }) => op === request.op)
        ) {
          current = deviceRemotes(call, current.show, true);
        }
        if (
          !mcp &&
          isMesh(request.op) &&
          !current.fallback &&
          !current.candidates.some(({ op }) => isMesh(op))
        )
          current = deviceBlock(call, current.show, "mesh");
        let target = current.candidates.find(
          (candidate) => candidate.op === request.op,
        );
        if (target !== undefined && target.declaration.effects.length > 0)
          clearSetupCache();
        beforeExecution = undefined;
        let attendance: Attendance | undefined;
        if (target?.declaration.foregroundOnly) {
          if (
            !foreground ||
            !target.declaration.callers.includes(request.caller)
          )
            throw new ForgeFailure(foregroundRequired);
          if (
            target.admitted &&
            target.builtin &&
            target.blockId &&
            target.declaredOp
          ) {
            const handlers = await foregroundBlocks.get(target.blockId)?.();
            const handler = handlers?.get(target.declaredOp);
            if (handler)
              return await handler(
                request,
                target,
                {
                  root,
                  stateRoot,
                  manifestRoot,
                  deviceRoot,
                  candidates: current.candidates,
                  noteUpgrade,
                  openBlockTrust: async () => {
                    await openBlockTrust();
                    return reportTrust(current.blocks);
                  },
                  attendedApproval: (ask, displayAsk = ask) =>
                    attendedApproval(request, ask, displayAsk, signal),
                },
                signal,
              );
          }
          if (
            target.builtin &&
            target.blockId === "forge/board" &&
            target.declaredOp === "board.serve"
          ) {
            const { serveBoard } = await import("./board/serve.ts");
            const { boardStore } = await import("./board/store.ts");
            const { operation } = current.catalog.resolve(request.op);
            const { timeoutMs } = invocationDeadline(
              {
                declared: target.declaration.timeoutMs,
                configured:
                  current.document.blocks[operation.instance]
                    ?.operationTimeouts?.[operation.declaredOp],
                host: current.document.runtime?.timeoutMs,
                embedding: undefined,
              },
              { now: Date.now },
            );
            const note: typeof noteUpgrade = (warning) => {
              if (outermostCall.getStore()?.open) return noteUpgrade(warning);
              process.stderr
                .once("error", () => undefined)
                .write(`Warning: ${warning.message}\n`);
            };
            const device = LocalState.deviceRecords(deviceRoot, false, note);
            const projectState = createProjectState(device, note);
            const readDevice = LocalState.deviceRecords(deviceRoot);
            const readProject = createProjectState(readDevice);
            const projectPath = join(stateRoot, ".forge", "state.sqlite");
            const store = boardStore(
              {
                root,
                stateRoot,
                manifestRoot,
                deviceState: device,
                projectState,
                checking: beforeProjectWrite,
                beforeRegistration: beforeProjectWrite,
                verifyOwner: (owner) => {
                  if (owner !== undefined && !existsSync(projectPath))
                    throw new StateUnavailable({
                      kind: "unavailable",
                      reason: `Project ${basename(stateRoot)}: ${missingStore(".forge/state.sqlite") ?? `Missing Forge store at .forge/state.sqlite. Fix: restore it from a backup, or run forge store reinit to start a new empty store.`}`,
                      remedy:
                        "Restore the project store before serving Board requests",
                    });
                },
                requestId: request.requestId,
              },
              { projectState: readProject, deviceState: readDevice },
              note,
            );
            const schema = target.inputSchema;
            return serveBoard(
              root,
              request,
              schema,
              timeoutMs,
              store,
              async () => {
                await Promise.allSettled([
                  projectState.close(),
                  readProject.close(),
                ]);
                await Promise.allSettled([device.close(), readDevice.close()]);
              },
            );
          }
          if (target.builtin)
            refuse(
              "UNAVAILABLE",
              "Foreground implementation is unavailable in this build.",
            );
          if (
            !process.stdout.isTTY ||
            !attendedTerminal(
              process.env,
              process.stdin.isTTY,
              process.stderr.isTTY,
            )
          )
            throw new ForgeFailure({
              ...foregroundRequired,
              message: `${foregroundRequired.message} Type it yourself in a terminal, outside an agent session, without redirecting input, output or errors.`,
            });
          attendance = proveAttendance(request);
        }
        if (
          !call.inProject &&
          (target?.declaration.context === "project" ||
            target?.declaration.context === "leased")
        )
          refuse(
            "CONTEXT_MISSING",
            `${request.op} requires a Forge project; initialize this folder with config.apply first`,
          );
        if (target && !target.admitted) {
          await ensureTrust(false);
          current = load();
          target = current.candidates.find(
            (candidate) => candidate.op === request.op,
          );
        }
        if (
          !current.catalog.list().includes(request.op) &&
          current.problems.length
        )
          throw new ForgeFailure(
            createCatalog(mcp, { call, current }).diagnose?.(request.op) ??
              configError(
                current.problems,
                current.unavailable[0]?.error.code ?? "INPUT_INVALID",
              ),
          );
        if (
          request.op === "route.get" ||
          (target?.blockId === "forge/agent" &&
            target.declaredOp === "route.get")
        )
          requireRouting();
        if (target?.blockId === "forge/memory")
          checkMemoryInput(target.declaredOp ?? "", request.input);
        const filing = isReportFiling(target);
        const configuring = isReportConfigure(target);
        const showing = isReportShow(target);
        const topping = isReportTop(target);
        const promoting = isReportPromote(target);
        if (showing || topping || promoting) call.warnings.length = 0;
        const sharing = reportSharingOperation(target);
        call.senderExcluded =
          configuring ||
          showing ||
          topping ||
          promoting ||
          sharing !== undefined;
        const sharingWrite = sharing === "report.share";
        if (mcp && !exposesReport(target, current.document.mcp))
          refuse("UNKNOWN_COMMAND", "Operation is not exposed");
        const sharingInput =
          sharingWrite && request.dryRun !== true
            ? record(request.input)
            : undefined;
        const enablingSharing = sharingInput?.mode === "on";
        if (enablingSharing) {
          if (mcp) requireSharingTerminal();
          if (Object.hasOwn(sharingInput, "approval"))
            refuse(
              "INPUT_INVALID",
              "Sharing cannot be enabled with relayed approval.",
            );
          const { stdin, stderr } = tty();
          if (!attendedTerminal(process.env, stdin, stderr))
            requireSharingTerminal();
        }
        if (mcp && current.document.mcp?.readOnly)
          requireMcpEffects(
            current.document.mcp,
            current.catalog.resolve(request.op).operation.declaration,
            request.op,
          );
        if (
          hasCloudProjectFiles(root, stateRoot) &&
          cloudAuthorityMod === undefined
        )
          await ensureCloud();
        const workOperation =
          target?.builtin === true && target.blockId === "forge/work"
            ? target.declaredOp
            : undefined;
        const laneStart =
          workOperation === "lane.start" || workOperation === "lane.attempt";
        const cloudNeeded =
          (target?.blockId === "forge/memory" &&
            record(request.input)?.source === "shared") ||
          cloudAuthorityMod !== undefined ||
          hasCloudProjectFiles(root, stateRoot) ||
          workOperation === "lane.dispatch" ||
          (workOperation === "issue.close" && isRecordWithPr(request.input)) ||
          (target?.blockId === "forge/core" &&
            target.declaredOp === "store.reinit");
        const fromCloud = async (
          runtime: Pick<Runtime, "preflight" | "deadline">,
          cloudRequest = request,
          localFallback = false,
          cloudSignal = signal,
        ) => {
          if (!cloudNeeded) return undefined;
          const { selectCloud } =
            cloudAuthorityMod ?? (await ensureCloud()).authority;
          return selectCloud(
            {
              issuePrefix:
                workOperation === "issue.show" && !invoked.boundLaneRead
                  ? current.show.values.find(
                      ({ pointer, layer }) =>
                        layer === "project" &&
                        pointer ===
                          `/blocks/${current.catalog.resolve(request.op).operation.instance}/config/idPrefix`,
                    )?.value
                  : undefined,
              commandsFor: (op) =>
                commandsFor(
                  current.candidates,
                  op,
                  (entry) => entry.builtin === true,
                ),
              localFallback,
              root,
              stateRoot,
              deviceRoot,
              scope: ownContext,
              env,
              cloud: options.providers?.cloudLogin,
              ...(cloudSignal === undefined ? {} : { signal: cloudSignal }),
              localState: () => projectState.acquire(false, signal),
              coordinate: async (flight, project) =>
                (await loadLaneCoordinator()).coordinateLane(
                  flight,
                  project,
                  deviceState,
                  async (op, input, generation, release) => {
                    const nested = current.candidates.find(
                      (entry) =>
                        entry.builtin === true &&
                        entry.blockId === "forge/work" &&
                        entry.declaredOp === op,
                    );
                    if (!nested)
                      refuse("UNKNOWN_COMMAND", "Issue read is not assembled.");
                    const nestedRequest = {
                      ...request,
                      requestId: release?.requestId ?? request.requestId,
                      op: nested.op,
                      input,
                      context: {
                        ...request.context,
                        ...(release?.holder ?? {}),
                        ...(generation === undefined
                          ? {}
                          : { leaseGeneration: generation }),
                      },
                    };
                    const answer = await (mcp ? mcpCatalog : catalog).invoke(
                      nestedRequest,
                      signal,
                      { boundLaneRead: true },
                    );
                    if (!answer.ok) throw new ForgeFailure(answer.error);
                    return answer.result;
                  },
                  {
                    providers,
                    env,
                    deviceRoot,
                    now: options.providers?.cloudLogin?.now ?? Date.now,
                    ...(signal === undefined ? {} : { signal }),
                  },
                ),
            },
            runtime,
            cloudRequest,
            target?.declaredOp,
            target?.blockId,
            invoked,
          );
        };
        const route =
          cloudNeeded &&
          (target?.blockId === "forge/work" ||
            target?.blockId === "forge/core" ||
            target?.blockId === "forge/memory")
            ? (cloudAuthorityMod ?? (await ensureCloud()).authority).cloudRoute(
                target.blockId,
                target.declaredOp ?? "",
                request.input,
              )
            : "local";
        if (
          tracker &&
          !/^issue\.(comment|create|list)$/u.test(workOperation ?? "")
        )
          refuse("UNKNOWN_COMMAND", "Pinned tracker operation is unavailable");
        const routed = route === "cloud" || route === "coordinator";
        const traceable =
          workOperation === "issue.show" && request.dryRun !== true;
        let orientDeadline: ReturnType<typeof invocationDeadline> | undefined;
        for (
          let pass = 0;
          pass < 2 &&
          target?.admitted === true &&
          target.blockId === "forge/work" &&
          target.declaredOp === "issue.orient";
          pass++
        ) {
          if (!target.declaration.callers.includes(request.caller))
            refuse(
              "ADMISSION_REQUIRED",
              `${request.op} is not callable by ${request.caller}`,
            );
          const bound = bindContext(target.declaration, request.context);
          if (!bound.ok) throw new ForgeFailure(bound.error);
          ownContext(bound.context);
          const { block, operation } = current.catalog.resolve(request.op);
          if (!block.validate(operation.declaration.input, request.input))
            refuse("INPUT_INVALID", `Invalid ${request.op} input`);
          if (record(request.input)?.since !== undefined) {
            if (record(request.input)?.cursor !== undefined)
              refuse("INPUT_INVALID", "since and cursor cannot be combined");
            refuse(
              "UNSUPPORTED",
              "since requires issue_orient on the MCP home",
            );
          }
          const id = record(request.input)?.id;
          if (typeof id !== "string" || id === "")
            refuse("INPUT_INVALID", `Invalid ${request.op} input`);
          if (
            hasCloudProjectFiles(root, stateRoot) &&
            (cloudBindingMod ?? (await loadCloudBinding())).cloudBinding(
              root,
              location,
              undefined,
              stateRoot,
            ).kind === "bound"
          )
            refuse(
              "UNSUPPORTED",
              "issue.orient is a local-only read and is not served on cloud-bound projects",
              {
                repair:
                  "Call the cloud /mcp issue_orient tool for the cloud issue packet, or issue.show and issue.links, and read its linked Context Docs from the local docs/context folder.",
              },
            );
          const deadline = (orientDeadline ??= invocationDeadline(
            {
              declared: target.declaration.timeoutMs,
              configured:
                current.document.blocks[operation.instance]
                  ?.operationTimeouts?.[operation.declaredOp],
              host: current.document.runtime?.timeoutMs,
              embedding: undefined,
            },
            { now: Date.now },
          ));
          deadline.remaining();
          checkCancellation(signal);
          const invokeNested = async (
            opName: string,
            input: unknown,
            budget: Pick<typeof deadline, "remaining"> = deadline,
          ) => {
            const timeout = AbortSignal.timeout(budget.remaining());
            let answer: Awaited<ReturnType<(typeof catalog)["invoke"]>>;
            try {
              answer = await (mcp ? mcpCatalog : catalog).invoke(
                { ...request, op: opName, input },
                signal === undefined
                  ? timeout
                  : AbortSignal.any([signal, timeout]),
              );
            } catch (error) {
              budget.remaining();
              throw error;
            }
            budget.remaining();
            if (!answer.ok) throw new ForgeFailure(answer.error);
            return answer.result;
          };
          const nested = async (
            declaredOp: string,
            target = id,
            budget: Pick<typeof deadline, "remaining"> = deadline,
          ) => {
            const opName = current.catalog.list().find((name) => {
              const resolved = current.catalog.resolve(name);
              return (
                resolved.operation.instance === operation.instance &&
                resolved.operation.declaredOp === declaredOp
              );
            });
            if (!opName)
              refuse("UNKNOWN_COMMAND", "Issue read is not assembled.");
            return invokeNested(opName, { id: target }, budget);
          };
          const {
            formatIssueOrientPack,
            orientItemFromShow,
            orientLinksFromRecords,
            projectOrientPacket,
          } = await loadIssueOrient();
          const generation = async () => {
            const lease = await projectState.acquire(false, signal);
            try {
              const snapshot = lease.value?.readSnapshot(() => undefined);
              return snapshot && snapshot.identity + "/" + snapshot.generation;
            } catch (error) {
              if (
                error instanceof Error &&
                error.message === "no such table: state_store_generation"
              )
                return undefined;
              throw error;
            } finally {
              await lease.close();
            }
          };
          const before = await generation();
          const item = orientItemFromShow(await nested("issue.show"));
          if (item === undefined)
            refuse("INTERNAL", "issue.show returned an unreadable issue");
          const links = orientLinksFromRecords(await nested("issue.links"));
          checkCancellation(signal);
          deadline.remaining();
          const { spellingsOf } = await loadIssueIds();
          const {
            contextIssueIds,
            contextRecheckRecords,
            decisionIssueIds,
            decisionRecheckRecords,
            formatRecheckSection,
            recheckRecords,
          } = await loadRecheck();
          const advisory = invocationDeadline(
            {
              declared: Math.ceil(deadline.remaining() / 2),
              configured: undefined,
              host: undefined,
              embedding: undefined,
            },
            { now: Date.now },
          );
          advisory.remaining();
          const currentIds = new Map<string, Promise<string | undefined>>();
          const currentId = (spelling: string) => {
            const asked =
              currentIds.get(spelling) ??
              nested("issue.show", spelling, advisory).then(
                (shown) => orientItemFromShow(shown)?.id,
              );
            currentIds.set(spelling, asked);
            return asked;
          };
          const inDocs = await spellingsOf(
            [id, item.id],
            contextIssueIds(root),
            currentId,
          );
          const decisionOperations = memoryDecisionLists(current.candidates);
          const pages: unknown[] = [];
          let decisionsUnavailable = current.unavailable.some(isMemoryBlock);
          for (const opName of decisionOperations) {
            try {
              const page = await invokeNested(
                opName,
                { status: "adopted" },
                advisory,
              );
              if (record(page)?.truncated === true)
                throw new Error("truncated");
              pages.push(page);
            } catch {
              decisionsUnavailable = true;
              break;
            }
          }
          const spellings = await spellingsOf(
            inDocs.ids,
            pages.flatMap((page) => [...decisionIssueIds(page)]),
            currentId,
          );
          const recheck = formatRecheckSection(
            !inDocs.complete || !spellings.complete
              ? {
                  kind: "unavailable",
                  reason: "earlier issue ids could not all be checked",
                }
              : decisionsUnavailable
                ? {
                    kind: "unavailable",
                    reason: "project decisions are unavailable",
                  }
                : await recheckRecords({
                    root,
                    records: [
                      ...contextRecheckRecords(root, spellings.ids),
                      ...pages.flatMap((page) =>
                        decisionRecheckRecords(page, spellings.ids),
                      ),
                    ],
                    process: providers.processPort,
                    executable: providers.processPort.resolve("git", env),
                    env,
                    remainingMs: () => advisory.remaining(),
                    ...(signal === undefined ? {} : { signal }),
                  }),
          );
          checkCancellation(signal);
          deadline.remaining();
          const pack = formatIssueOrientPack(
            item,
            links,
            projectOrientPacket(root, id, spellings.ids),
            recheck,
          );
          deadline.remaining();
          const changed =
            before !== undefined && before !== (await generation());
          deadline.remaining();
          checkCancellation(signal);
          if (changed && pass === 0) continue;
          const result = {
            id: item.id,
            pack,
            ...(changed ? { inconsistent: true } : {}),
          };
          if (!block.validate(operation.declaration.output, result))
            refuse("OUTPUT_INVALID", "Invalid issue.orient result.");
          return success(request.op, result);
        }
        if (
          target?.admitted === true &&
          target.blockId === "forge/work" &&
          target.declaredOp === "issue.why"
        ) {
          if (!target.declaration.callers.includes(request.caller))
            refuse(
              "ADMISSION_REQUIRED",
              `${request.op} not callable by ${request.caller}`,
            );
          const bound = bindContext(target.declaration, request.context);
          if (!bound.ok) throw new ForgeFailure(bound.error);
          ownContext(bound.context);
          const { block, operation } = current.catalog.resolve(request.op);
          if (!block.validate(operation.declaration.input, request.input))
            refuse("INPUT_INVALID", `Invalid ${request.op} input`);
          const targetText = record(request.input)?.target as string;
          const configured =
            current.document.blocks[operation.instance]?.operationTimeouts?.[
              operation.declaredOp
            ];
          const budgets = {
            declared: target.declaration.timeoutMs,
            configured,
            host: current.document.runtime?.timeoutMs,
            embedding: undefined,
          };
          const deadline = invocationDeadline(budgets, { now: Date.now });
          const noun = parseOperationName(request.op)?.noun ?? "issue";
          const nested = async (opName: string, input: unknown) => {
            const timeout = AbortSignal.timeout(deadline.remaining());
            const answer = await (mcp ? mcpCatalog : catalog).invoke(
              { ...request, op: opName, input },
              signal === undefined
                ? timeout
                : AbortSignal.any([signal, timeout]),
            );
            deadline.remaining();
            if (!answer.ok) throw new ForgeFailure(answer.error);
            return answer.result;
          };
          const { runIssueWhy } = await loadIssueWhy();
          const { localGitEnv } = await import("./local-git.ts");
          const gitEnv = localGitEnv(env);
          const exe = providers.processPort.resolve("git", gitEnv);
          const runGit = async (args: readonly string[], cwd = root) => {
            const unavailable = {
              exitCode: 1,
              stdout: "",
              stderr: "git unavailable",
              timedOut: false,
              truncated: false,
            };
            if (exe.kind !== "resolved") return unavailable;
            try {
              return await providers.processPort.run(exe, args, {
                cwd,
                env: gitEnv,
                timeoutMs: deadline.remaining(),
                maxOutputBytes: 65536,
                ...(signal === undefined ? {} : { signal }),
              });
            } catch {
              return unavailable;
            }
          };
          const decisionLists = memoryDecisionLists(current.candidates);
          const memoryUnavailable = current.unavailable.some(isMemoryBlock);
          const result = await runIssueWhy(
            { target: targetText },
            {
              cloudBound:
                hasCloudProjectFiles(root, stateRoot) &&
                (cloudBindingMod ?? (await loadCloudBinding())).cloudBinding(
                  root,
                  location,
                  undefined,
                  stateRoot,
                ).kind === "bound",
              realPath: realpathSync.native,
              runGit,
              issueShow: (id: string) => nested(`${noun}.show`, { id }),
              issueLinks: (url: string) => nested(`${noun}.links`, { url }),
              ...(decisionLists.length === 0 && !memoryUnavailable
                ? {}
                : {
                    decisionList: async (input: { status: "adopted" }) => {
                      if (memoryUnavailable)
                        throw new Error("memory block unavailable");
                      const pages: ReturnType<typeof record>[] = [];
                      for (const opName of decisionLists)
                        pages.push(record(await nested(opName, input)));
                      return {
                        decisions: pages.flatMap((page) =>
                          Array.isArray(page?.decisions)
                            ? (page.decisions as unknown[])
                            : [],
                        ),
                        truncated: pages.some(
                          (page) => page?.truncated === true,
                        ),
                      };
                    },
                  }),
            },
          );
          checkCancellation(signal);
          deadline.remaining();
          if (!block.validate(operation.declaration.output, result))
            refuse("OUTPUT_INVALID", "Invalid issue.why result.");
          return success(request.op, result);
        }
        const validationTarget = current.candidates.find(
          ({ op }) => op === request.op,
        );
        const redactInput =
          validationTarget !== undefined &&
          privateInput(validationTarget, request.input);
        const runtimeFor = (catalog: Catalog, options?: RuntimeOptions) =>
          new Runtime(catalog, trust, {
            ...options,
            attendance,
            redactInput: redactInput || options?.redactInput === true,
          });
        if (routed && !tracker) {
          const cloud = await fromCloud(runtimeFor(current.catalog));
          if (cloud) return cloud;
        }
        if (
          target?.admitted === true &&
          target.blockId === "forge/work" &&
          target.declaredOp === "issue.preflight"
        ) {
          if (!target.declaration.callers.includes(request.caller))
            refuse(
              "ADMISSION_REQUIRED",
              `${request.op} is not callable by ${request.caller}`,
            );
          const bound = bindContext(target.declaration, request.context);
          if (!bound.ok) throw new ForgeFailure(bound.error);
          ownContext(bound.context);
          const { block, operation } = current.catalog.resolve(request.op);
          if (!block.validate(operation.declaration.input, request.input))
            refuse("INPUT_INVALID", `Invalid ${request.op} input`);
          const deadline = invocationDeadline(
            {
              declared: target.declaration.timeoutMs,
              configured:
                current.document.blocks[operation.instance]
                  ?.operationTimeouts?.[operation.declaredOp],
              host: current.document.runtime?.timeoutMs,
              embedding: undefined,
            },
            { now: Date.now },
          );
          const findOp = (d: string) =>
            current.candidates.find(
              (c) => c.blockId === "forge/memory" && c.declaredOp === d,
            )?.op;
          const requestedProject = record(request.input)?.project;
          const { runProjectPreflight } = await loadProjectPreflight();
          const result = await runProjectPreflight({
            root,
            manifestRoot,
            requestedProject:
              typeof requestedProject === "string"
                ? requestedProject
                : undefined,
            memoryUnavailable: current.unavailable.some(isMemoryBlock),
            decisionListOp: findOp("decision.list"),
            memoryListOp: findOp("memory.list"),
            issueListOp: current.catalog.list().find((n) => {
              const o = current.catalog.resolve(n).operation;
              return (
                o.instance === operation.instance &&
                o.declaredOp === "issue.list"
              );
            }),
            invoke: async (opName, payload) => {
              const timeout = AbortSignal.timeout(deadline.remaining());
              const answer = await (mcp ? mcpCatalog : catalog).invoke(
                { ...request, op: opName, input: payload },
                signal ? AbortSignal.any([signal, timeout]) : timeout,
              );
              deadline.remaining();
              if (!answer.ok) throw new ForgeFailure(answer.error);
              return answer.result;
            },
          });
          checkCancellation(signal);
          deadline.remaining();
          const bytes = Buffer.byteLength(JSON.stringify(result));
          const maxBytes = DEFAULT_RUNTIME_LIMITS.maxOutputBytes;
          if (bytes > maxBytes)
            refuse(
              "LIMIT_EXCEEDED",
              `output exceeds maxOutputBytes ${maxBytes}`,
            );
          if (!block.validate(operation.declaration.output, result))
            refuse("OUTPUT_INVALID", "Invalid issue.preflight result.");
          return success(request.op, result);
        }
        let restoreWarning: string | undefined;
        if (
          target?.blockId === "forge/memory" &&
          target.declaredOp === "memory.restore"
        ) {
          runtimeFor(current.catalog).preflight(request);
          const checked = checkedRestore(request.input);
          if (checked) {
            request = { ...request, input: checked.input };
            restoreWarning = checked.message;
          }
        }
        // The owner's words for memory forget, restore and adopt are relayed through Forge's own
        // approval: a request for these exact arguments, then the reply and where it was said.
        const owned =
          target && memoryOwnerOp(target)
            ? memoryOwnerClaim(request.input)
            : target &&
                (laneResumeOp(target) ||
                  laneOwnerChannelOp(target, request.input))
              ? laneResumeClaim(request.input)
              : undefined;
        if (target && laneRequestOp(target, request.input)) {
          // A request id may be recorded on an ask only if it is a pending request for exactly
          // `lane resume` with the scope given; otherwise an approval for one step could ride on another.
          const fields = request.input as Record<string, unknown>;
          const approvals = (await openApproval(request)).direct.state;
          if (
            !requestBoundTo({
              state: approvals,
              request: fields.request,
              op: "lane.resume",
              input: fields.scope,
              deviceRoot,
              projectRoot: root,
            })
          )
            refuse(
              "INPUT_CONFLICT",
              "The request is not a pending approval request bound to lane resume with that scope. Call lane resume without approval to get one.",
            );
          // A request may be replaced only when the runtime reports the old one as expired or used.
          if (
            fields.replaces !== undefined &&
            !requestSpent({ state: approvals, request: fields.replaces })
          )
            refuse(
              "INPUT_CONFLICT",
              "The request to replace is not expired or used. Only a spent request is replaced; a pending one is still waiting for the owner.",
            );
        }
        const checkOp =
          target?.blockId === "forge/check" ? target.declaredOp : undefined;
        if (checkOp) requireCheck();
        const runtimeCatalog =
          checkOp === "check.run"
            ? (await loadCheckBudget()).withCheckRunBudget(
                current.catalog,
                current.blocks,
                request,
                options.providers,
              )
            : current.catalog;
        const mergeOutcome =
          checkOp === "pr.merge"
            ? (await loadMergeOutcome()).createMergeOutcome(
                runtimeCatalog,
                request.op,
                request.input,
                processCleanupBudgetMs(options.providers?.supervision),
              )
            : undefined;
        let debug: [string, number, number] | undefined;
        let observed: Awaited<ReturnType<typeof observations.start>>;
        let advisoryIssues:
          { op: string; leaseUnavailable: boolean } | undefined;
        let laneSnapshot: DefaultLaneSnapshot | undefined;
        let reportConfiguration:
          { host: object; cancellation: AbortController } | undefined;
        const providedServices: ReadonlyArray<
          readonly [string, (scope: ServiceScope) => unknown]
        > = [
          [
            "forge.process@1.0.0",
            (scope) =>
              mergeOutcome
                ? mergeOutcome.process(providers.process(scope))
                : providers.process(scope),
          ],
          [
            "forge.device-files@1.0.0",
            (scope) => {
              if (!providers.deviceFiles)
                refuse("PROVIDER_MISSING", "Private device files unavailable");
              return providers.deviceFiles(scope);
            },
          ],
          [
            "forge.cloud-login@1.0.0",
            (scope) => {
              if (!providers.cloudLogin)
                refuse("PROVIDER_MISSING", "Cloud login unavailable");
              return providers.cloudLogin(scope);
            },
          ],
          ["forge.environment@1.0.0", (scope) => providers.environment(scope)],
          ["forge.crypto@1.0.0", (scope) => providers.crypto(scope)],
          [
            "forge.runner-output@1.0.0",
            (scope) => providers.runnerOutput(scope),
          ],
        ];
        const instanceCommands = (instance?: string) => (declaredOp: string) =>
          commandsFor(
            current.candidates,
            declaredOp,
            (entry) =>
              entry.builtin === true &&
              (instance === undefined ||
                current.catalog.resolve(entry.op).operation.instance ===
                  instance),
          );
        let replayedIntent = false;
        const runtime = runtimeFor(runtimeCatalog, {
          isolation: nodeRunIsolation,
          external: createExternalProgramHost({
            process: providers.processPort,
            node: hostNodeExecutable(env),
            env,
            privateRoot: join(deviceRoot, "external-programs"),
          }),
          drainServicePreparation: true,
          observeFailure: (error) => observed?.capture(error),
          redactInput: configuring || showing || topping || promoting,
          async services(instance, context, scope) {
            const clients: Record<string, unknown> = {};
            let strictFilesVerified = false;
            if (current.blocks.get(instance)?.shipped)
              clients.commandsFor = (declaredOp: string) =>
                current.blocks.get(instance)?.manifest.id === "forge/agent" &&
                declaredOp === "memory.rules"
                  ? instanceCommands()(declaredOp)
                  : instanceCommands(instance)(declaredOp);
            let namespace: string | undefined;
            if (
              workOperation === "lane.start" &&
              scope.op === request.op &&
              advisoryDeadline !== undefined &&
              !request.dryRun
            )
              clients.captureDefaultLane = (snapshot: DefaultLaneSnapshot) => {
                laneSnapshot = Object.freeze({
                  trackingRef: snapshot.trackingRef,
                  commit: snapshot.commit,
                });
              };
            const leases: import("../ports/lifetime.ts").OwnedHandle<unknown>[] =
              [];
            const converting = target?.declaredOp === "memory.convert";
            const preview =
              converting && record(request.input)?.preview === true;
            if (converting && record(request.input)?.confirmRules === true) {
              const { stdin, stderr } = tty();
              if (
                mcp ||
                request.caller !== "human" ||
                !attendedTerminal(env, stdin, stderr)
              )
                refuse(
                  "HUMAN_REQUIRED",
                  "Confirm rules at a terminal outside an agent session.",
                );
            }
            const traceSessions: { finish(): void }[] = [];
            const registration = { known: false };
            const upgrade = memoryUpgrade(deviceRoot, registration);
            const storePaths = new Map<string, string>([
              ["device", join(deviceRoot, "records.sqlite")],
            ]);
            try {
              for (const binding of current.catalog.bindings(instance)) {
                if (
                  binding.provider !== "core" ||
                  !assemblyProvides(binding.interface)
                )
                  refuse(
                    "PROVIDER_MISSING",
                    `Missing provider for ${binding.slot}`,
                  );
                ownContext(context);
                if (reportConfiguration && binding.slot === "state") {
                  const { host, cancellation } = reportConfiguration;
                  const cancel = () => cancellation.abort(scope.signal.reason);
                  scope.signal.throwIfAborted();
                  scope.signal.addEventListener("abort", cancel, {
                    once: true,
                  });
                  leases.push({
                    ownership: "owned",
                    value: undefined,
                    close() {
                      scope.signal.removeEventListener("abort", cancel);
                      return Promise.resolve();
                    },
                  });
                  clients[binding.slot] = { host };
                  continue;
                }
                if (sharing && !sharingWrite && binding.slot === "state") {
                  clients[binding.slot] = {
                    host: {
                      sharing: async () => {
                        const state = LocalState.deviceRecords(
                          deviceRoot,
                          true,
                        );
                        try {
                          const { readSharing } =
                            await loadReportSharingPreview();
                          return await readSharing(
                            await state.open(false, scope.signal),
                            suppressors,
                            sharing === "report.preview",
                          );
                        } finally {
                          await state.close();
                        }
                      },
                    },
                  };
                  continue;
                }
                if (
                  interfaceSatisfies(
                    "forge.routing-source@1.0.0",
                    binding.interface,
                  )
                ) {
                  const block = current.blocks.get(instance);
                  if (
                    !block ||
                    (block.shipped && block.manifest.id !== "forge/routing")
                  )
                    refuse("PROVIDER_MISSING", "Routing input unavailable");
                  if (
                    !block.shipped &&
                    !readTrust(block.digest)?.readScopes?.includes(
                      routingScope(),
                    )
                  )
                    refuse(
                      "GRANT_REQUIRED",
                      "Approve routing access for this project.",
                      {
                        repair: grantCommand(block.digest, ["files:read"]),
                      },
                    );
                  if (!providers.routingSource)
                    refuse("PROVIDER_MISSING", "Routing input unavailable");
                  clients[binding.slot] = providers.routingSource(scope);
                  continue;
                }
                const provided = providedServices.find(([id]) =>
                  interfaceSatisfies(id, binding.interface),
                );
                if (provided) {
                  clients[binding.slot] = provided[1](scope);
                  continue;
                }
                if (
                  interfaceSatisfies(
                    "forge.memory-search@1.0.0",
                    binding.interface,
                  )
                ) {
                  const block = current.blocks.get(instance);
                  if (!block?.shipped || block.manifest.id !== "forge/memory")
                    continue;
                  const security = storeSecurity();
                  clients[binding.slot] = createMemorySearchIndex({
                    deviceRoot,
                    storePaths,
                    ...(security ? { security } : {}),
                    warn: noteUpgrade,
                    checkActive: () => {
                      if (scope.signal.aborted)
                        refuse("SERVICE_EXPIRED", "Invocation was cancelled");
                      if (
                        scope.deadline - (scope.deadlineNow ?? Date.now)() <=
                        0
                      )
                        refuse(
                          "INVOCATION_TIMEOUT",
                          "Invocation deadline exceeded",
                        );
                    },
                  });
                  continue;
                }
                if (
                  interfaceSatisfies("forge.receipts@1.0.0", binding.interface)
                ) {
                  requireProjectContext(
                    context,
                    "Receipts require project context",
                  );
                  const configured = [...current.blocks.values()].some(
                    (block) => block.manifest.id === "forge/check",
                  );
                  const lease = await projectState.acquire(false, scope.signal);
                  leases.push(lease);
                  clients[binding.slot] = createReceiptsService(scope, {
                    get: (key) =>
                      configured
                        ? lease.value?.get("forge/check", key)
                        : undefined,
                    list: (prefix) =>
                      configured
                        ? (lease.value?.list("forge/check", prefix) ?? [])
                        : [],
                  });
                  continue;
                }
                if (
                  interfaceSatisfies(
                    "forge.artifact-store@1.0.0",
                    binding.interface,
                  )
                ) {
                  requireProjectContext(
                    context,
                    "The artifact store requires project context",
                  );
                  if (scope.processContainment === "strict") {
                    const found = await providers.processPort.containment?.();
                    strictFilesVerified ||= found?.available === true;
                  }
                  const { createArtifactStoreService } =
                    await loadArtifactStoreService();
                  clients[binding.slot] = createArtifactStoreService(scope, {
                    deviceRoot,
                    namespace: selectStateNamespace(
                      current.blocks.get(instance)!,
                      current.document.blocks[instance]!.source,
                    ),
                    project: readProjectManifest(manifestRoot)?.id,
                    state: deviceState,
                    running: { root, block: current.blocks.get(instance)! },
                    connect: options.connectDevice,
                    openFiles: () => providers.openFiles(scope),
                  });
                  continue;
                }
                if (
                  interfaceSatisfies("forge.files@1.0.0", binding.interface)
                ) {
                  if (
                    !scope.effects.some(
                      (effect) =>
                        effect === "files:read" || effect === "files:write",
                    )
                  ) {
                    clients[binding.slot] = new Proxy(
                      {},
                      {
                        get() {
                          refuse(
                            "EFFECT_UNDECLARED",
                            "Clone file access requires files:read or files:write",
                          );
                        },
                      },
                    );
                    continue;
                  }
                  requireProjectContext(
                    context,
                    "Clone files require project context",
                  );
                  const lease = await providers.openFiles(scope);
                  strictFilesVerified = scope.processContainment === "strict";
                  leases.push(lease);
                  clients[binding.slot] = lease.value;
                  continue;
                }
                namespace ??= selectStateNamespace(
                  current.blocks.get(instance)!,
                  current.document.blocks[instance]!.source,
                );
                // This host's project and, read-only, other projects: a declared capability,
                // bound to the host's project and never to a project named in the request.
                const asyncLevels = interfaceSatisfies(
                  ASYNC_PROJECT_STATE,
                  binding.interface,
                );
                const projectLevels =
                  asyncLevels ||
                  interfaceSatisfies(PROJECT_STATE, binding.interface);
                const operation = current.catalog.resolve(scope.op).operation;
                const write =
                  operationWritesNamespace(
                    operation.declaredOp,
                    scope.effects,
                  ) &&
                  !replayedIntent &&
                  !preview;
                const deviceProject = interfaceSatisfies(
                  DEVICE_PROJECT_STATE,
                  binding.interface,
                );
                const onDevice = deviceProject || context.variant === "device";
                const projectWrite = !onDevice && write;
                const retryInput = operation.declaration.retryKey === true &&
                  isIntentRequest(request.requestId) && {
                    retryInput: request.input,
                  };
                if (projectLevels || projectWrite) {
                  const deviceVerification =
                    projectLevels &&
                    target?.blockId === "forge/memory" &&
                    current.blocks.get(instance)?.shipped &&
                    operation.declaredOp === "memory.add" &&
                    record(request.input)?.verify === true &&
                    cloudNeeded &&
                    (
                      cloudBindingMod ?? (await loadCloudBinding())
                    ).cloudBinding(root, location, undefined, stateRoot)
                      .kind === "bound";
                  if (context.variant === "stateless")
                    refuse(
                      "CONTEXT_MISSING",
                      "Project state needs an actor in the operation's context",
                    );
                  const opened = openLevels({
                    root,
                    manifestRoot,
                    stateRoot,
                    ...(scopeRoot === undefined ? {} : { scopeRoot }),
                    deviceRoot,
                    projectState,
                    deviceState,
                    signal: scope.signal,
                    namespace,
                    actor: context.actor,
                    servesProject: call.inProject,
                    warnings: call.warnings,
                    // The authenticated caller, never the actor kind a caller put in its context.
                    caller: request.caller,
                    write: write && !deviceVerification,
                    ...(scope.checking === true && !deviceVerification
                      ? { checking: beforeProjectWrite }
                      : {}),
                    requestId: request.requestId,
                    ...retryInput,
                    onCommitted: () => {
                      call.didCommit = true;
                    },
                    registrationStatus: (known) => {
                      registration.known = known;
                    },
                    ...(namespace === "forge/memory" && {
                      captureRules: (owner, id) =>
                        upgrade.capture(true, owner, write && !converting, id),
                    }),
                    onStorePath: (storeKey, dbPath) => {
                      storePaths.set(storeKey, dbPath);
                    },
                    ...(tracker && { verifyOwner: tracker }),
                  });
                  leases.push({
                    ownership: "owned",
                    value: undefined,
                    close: () => opened.close(),
                  });
                  if (projectLevels) {
                    if (
                      target?.blockId === "forge/memory" &&
                      current.blocks.get(instance)?.shipped
                    )
                      Object.assign(opened.levels, {
                        memoryProblem,
                        deviceVerification,
                        legacy: upgrade.legacy,
                        ...(converting &&
                          write &&
                          !scope.checking && {
                            seal: upgrade.seal,
                            snapshot: (local: boolean) =>
                              (local
                                ? projectState
                                : deviceState
                              ).memorySnapshot((owner) =>
                                upgrade.capture(local, owner, true),
                              ),
                          }),
                      });
                    if (
                      target?.blockId === "forge/memory" &&
                      current.blocks.get(instance)?.shipped &&
                      request.caller === "human" &&
                      !owned &&
                      !request.dryRun &&
                      write &&
                      !scope.checking
                    ) {
                      Object.assign(opened.levels, {
                        remember: upgrade.remember,
                        confirmRule: async (ask: string) => {
                          const { stdin, stderr } = tty();
                          if (!attendedTerminal(env, stdin, stderr))
                            return false;
                          if (!scope.duringPrompt) return false;
                          const interrupt = new AbortController();
                          const cancel = () => interrupt.abort();
                          const signal = AbortSignal.any([
                            scope.signal,
                            interrupt.signal,
                          ]);
                          process.once("SIGINT", cancel);
                          const answer = await scope
                            .duringPrompt(ATTENDED_CODE_LIFETIME_MS, () =>
                              codeConfirmation(ask, (text, code, deadline) =>
                                readCode(text, code, deadline, signal),
                              ),
                            )
                            .finally(() => process.off("SIGINT", cancel));
                          if (answer !== "confirmed") return false;
                          if (converting) return true;
                          const { direct } = await openApproval(request);
                          checkCancellation(scope.signal);
                          directApproval({
                            ...direct,
                            ask,
                            method: "attended-code",
                          });
                          return true;
                        },
                      });
                    }
                    clients[binding.slot] = asyncLevels
                      ? createAsyncLevels(opened.levels)
                      : opened.levels;
                    continue;
                  }
                  // Register ordinary project writes too, retaining their original lease context.
                  await opened.levels.project();
                }
                const storage = onDevice ? deviceState : projectState;
                const deadlineNow = scope.deadlineNow;
                const lease = await storage.acquire(
                  write,
                  scope.signal,
                  deadlineNow &&
                    (() => {
                      if (deadlineNow() >= scope.deadline)
                        refuse(
                          "INVOCATION_TIMEOUT",
                          "Invocation deadline exceeded",
                        );
                    }),
                  filing ? REPORT_WRITE_BUSY_TIMEOUT_MS : undefined,
                );
                leases.push(lease);
                const owner = lease.value;
                if (namespace === "forge/memory" && onDevice)
                  upgrade.capture(false, owner, write && !converting);
                if (showing || topping || promoting) {
                  if (showing) {
                    const { showReport } = requireReport();
                    const obs = await getObservations();
                    const input = request.input as Parameters<
                      typeof showReport
                    >[2];
                    const keys = Object.keys(hostRuntimeVersions());
                    const show = () =>
                      showReport(owner, namespace!, input, keys, obs.validate);
                    clients[binding.slot] = { host: { show } };
                  } else if (topping) {
                    const { topReport } = requireReport();
                    const input = request.input as Parameters<
                      typeof topReport
                    >[2];
                    const top = () => topReport(owner, namespace!, input);
                    clients[binding.slot] = { host: { top } };
                  } else {
                    const { promoteReport } =
                      await import("./report-promote.ts");
                    const promote = () =>
                      promoteReport(
                        owner,
                        home,
                        scope.signal,
                        (root: string, guard: TrackerGuard) =>
                          assemble(
                            {
                              root,
                              deviceRoot,
                              ...(options.providers && {
                                providers: options.providers,
                              }),
                              ...(internalSender && {
                                reportSender: internalSender,
                              }),
                            },
                            guard,
                            noteUpgrade,
                          ),
                        (request.input as { fingerprint: string }).fingerprint,
                      );
                    clients[binding.slot] = { host: { promote } };
                  }
                  continue;
                }
                const client = createStateClient({
                  owner,
                  namespace: deviceProject
                    ? deviceProjectNamespace(namespace, manifestRoot)
                    : namespace,
                  context:
                    filing && context.variant === "device"
                      ? { ...context, actor: REPORT_ACTOR }
                      : context,
                  write,
                  requestId: filing
                    ? providers.crypto(scope).randomUUID()
                    : request.requestId,
                  ...retryInput,
                  onCommitted: () => {
                    call.didCommit = true;
                  },
                  ...(tracker && { allocated: tracker.allocated }),
                });
                if (filing) {
                  const host = reportHost(manifestRoot, scopeRoot, home, mcp);
                  const [sharingObs, reportDebug, obs] = owner
                    ? await Promise.all([
                        loadReportSharingObservations(),
                        loadReportDebug(),
                        getObservations(),
                      ])
                    : [];
                  clients[binding.slot] = {
                    ...client,
                    host: owner
                      ? {
                          ...host,
                          observe: sharingObs!.sharingObserver(
                            owner,
                            suppressors,
                            host,
                          ),
                          saveDebug: (occurrence: PreparedOccurrence) => {
                            const saved = reportDebug!.saveReportBundle(
                              owner,
                              namespace!,
                              occurrence,
                              host.project,
                              Object.hasOwn(
                                record(request.input) ?? {},
                                "kind",
                              ),
                              obs!,
                            );
                            if (Array.isArray(saved)) {
                              debug = saved;
                              call.didCommit = true;
                              return "saved";
                            }
                            return saved;
                          },
                        }
                      : host,
                  };
                  continue;
                }
                const scan = advisoryIssues;
                const stateClient =
                  namespace === "forge/work" && scope.op === scan?.op
                    ? Object.freeze({
                        ...client,
                        lease: (await loadWorkMapRead()).advisoryLeaseReader(
                          (subject) => client.lease(subject),
                          () => {
                            scan.leaseUnavailable = true;
                          },
                        ),
                        leases: () => undefined,
                      })
                    : client;
                const traced =
                  traceable &&
                  scope.checking !== true &&
                  context.variant === "project" &&
                  namespace === "forge/work" &&
                  operation.declaredOp === "issue.show"
                    ? attachReadTrace(showReads, {
                        owner,
                        client: stateClient,
                        key: showReadTraceKey({
                          store: stateRoot,
                          namespace,
                          op: scope.op,
                          declaredOp: operation.declaredOp,
                          version,
                          visibility: {
                            caller: request.caller,
                            actor: context.actor,
                          },
                          input: request.input,
                        }),
                        wal: existsSync(
                          join(stateRoot, ".forge", "state.sqlite-wal"),
                        ),
                      })
                    : undefined;
                if (traced !== undefined) traceSessions.push(traced);
                const bound = traced?.client ?? stateClient;
                clients[binding.slot] = interfaceSatisfies(
                  "forge.state@2.0.0",
                  binding.interface,
                )
                  ? createLocalAsyncStateClient(bound)
                  : bound;
                if (
                  namespace === "forge/work" &&
                  current.catalog.resolve(scope.op).operation.declaredOp ===
                    "lane.release" &&
                  typeof (request.input as { id?: string }).id === "string"
                ) {
                  const id = (request.input as { id: string }).id;
                  scope.authorizeFinalizer?.(
                    clients[binding.slot] as ReturnType<
                      typeof createStateClient
                    >,
                    `cleanup:work-${id.slice(id.lastIndexOf("-") + 1)}`,
                  );
                }
              }
              return {
                ownership: "owned",
                value: Object.freeze(clients),
                strictFilesVerified,
                async close() {
                  for (const session of traceSessions) session.finish();
                  const closed = await Promise.allSettled(
                    leases.map(async (lease) => {
                      await lease.close();
                    }),
                  );
                  const errors = closed.flatMap((result) =>
                    result.status === "rejected"
                      ? [result.reason as unknown]
                      : [],
                  );
                  if (errors.length)
                    throw new AggregateError(errors, "Service cleanup failed");
                },
              };
            } catch (error) {
              const cleaned = await Promise.allSettled(
                leases.map((lease) => lease.close()),
              );
              const errors = cleaned.flatMap((result) =>
                result.status === "rejected" ? [result.reason as unknown] : [],
              );
              if (errors.length)
                throw new AggregateError(
                  [error, ...errors],
                  "Service open and rollback failed",
                  { cause: error },
                );
              throw error;
            }
          },
        });
        let reportFlight: ReturnType<Runtime["preflight"]> | undefined;
        if (
          (filing || configuring || sharingWrite) &&
          request.dryRun !== true
        ) {
          reportFlight = runtime.preflight(request);
          ownContext(reportFlight.context);
          await retireLegacySharingForReportWrite(
            deviceState,
            signal,
            filing ? REPORT_WRITE_BUSY_TIMEOUT_MS : undefined,
          );
        }
        const decision =
          target !== undefined &&
          memoryOwnerOp(target) &&
          (target.declaredOp === "memory.accept" ||
            target.declaredOp === "memory.reject");
        const checkDecision = async () => {
          if (!decision) return undefined;
          const checked = await runtime.invoke(request, {
            check: true,
            ...(signal === undefined ? {} : { signal }),
          });
          return checked.ok ? undefined : checked;
        };
        const laneOwned =
          target !== undefined &&
          (laneResumeOp(target) || laneOwnerChannelOp(target, request.input));
        if (owned) {
          if (request.dryRun === true) refuseDryRun();
          if (owned.relayed && (owned.quote?.length ?? 0) > 2000)
            throw new ApprovalRequired(
              "The owner's reply must be at most 2000 characters; ask again with a shorter reply.",
            );
          const refused = await checkDecision();
          if (refused) return refused;
          if (
            target?.blockId === "forge/memory" &&
            target.declaredOp === "decision.supersede" &&
            target.declaration.retryKey === true &&
            isIntentRequest(request.requestId) &&
            !laneOwned &&
            (!owned.relayed || typeof owned.quote === "string")
          ) {
            const flight = runtime.preflight(request);
            ownContext(flight.context);
            if (flight.context.variant === "stateless")
              refuse(
                "CONTEXT_MISSING",
                "Project state needs an actor in the operation's context",
              );
            const normalizedInput = owned.relayed
              ? {
                  ...(flight.request.input as Record<string, unknown>),
                  approval: { by: "owner", quote: owned.quote },
                }
              : (flight.request.input as Record<string, unknown>);
            const namespace = selectStateNamespace(
              current.blocks.get(flight.operation.instance)!,
              current.document.blocks[flight.operation.instance]!.source,
            );
            const lease = await projectState.acquire(false, signal);
            try {
              const prior = lease.value?.priorNumbered(
                namespace,
                "decision/",
                flight.context.actor,
                { id: request.requestId, input: normalizedInput },
              );
              if (prior !== undefined) {
                replayedIntent = true;
                if (owned.relayed)
                  request = { ...request, input: normalizedInput };
              }
            } finally {
              await lease.close();
            }
          }
          if (!replayedIntent) {
            const ask = (display: boolean) => {
              const format = display ? quoteDisplayText : String;
              return laneOwnerChannelOp(target!, request.input)
                ? laneOwnerChannelAsk(request.input, format)
                : laneResumeOp(target!)
                  ? laneResumeAsk(request.input, target!.declaredOp, format)
                  : (display ? memoryOwnerDisplayAsk : memoryOwnerAsk)(
                      target!.declaredOp!,
                      request.input,
                    );
            };
            await approve(
              { ...request, input: owned.input },
              ask(false),
              ask(true),
              laneOwned,
            );
            if (owned.relayed && !laneOwned)
              request = {
                ...request,
                input: {
                  ...(request.input as Record<string, unknown>),
                  approval: { by: "owner", quote: owned.quote },
                },
              };
          }
        } else if (
          target &&
          memoryOwnerOp(target) &&
          request.caller === "human" &&
          request.dryRun !== true &&
          record(request.input)?.approval === undefined
        ) {
          const refused = await checkDecision();
          if (refused) return refused;
          if (
            await attendedApproval(
              request,
              memoryOwnerAsk(target.declaredOp!, request.input),
              memoryOwnerDisplayAsk(target.declaredOp!, request.input),
              signal,
            )
          )
            request = {
              ...request,
              input: {
                ...(request.input as Record<string, unknown>),
                approval: {
                  by: "owner",
                  quote: `confirm ${request.op} (typed at the terminal)`,
                },
              },
            };
        }
        if (configuring || (sharingWrite && request.dryRun !== true)) {
          const flight = reportFlight ?? runtime.preflight(request);
          ownContext(flight.context);
          const input = flight.request.input as (
            ReportConfiguration | ShareInput
          ) & {
            approval?: unknown;
          };
          const cancellation = new AbortController();
          const configureSignal =
            signal === undefined
              ? cancellation.signal
              : AbortSignal.any([signal, cancellation.signal]);
          const setting = sharingWrite
            ? await (
                await loadReportSharing()
              ).prepareReportSharing(
                deviceState,
                deviceRoot,
                request.op,
                input as ShareInput,
                configureSignal,
              )
            : await (
                await loadReportSettings()
              ).prepareReportSettings(
                deviceRoot,
                request.op,
                input as ReportConfiguration,
                home,
                configureSignal,
                noteUpgrade,
              );
          const { binding } = setting;
          const affirmative = "yes";
          const ask = `${setting.ask} Reply exactly "${affirmative}" to approve.`;
          const approvalRequest = {
            ...request,
            input: { ...binding, approval: input.approval },
          };
          let proof;
          if (enablingSharing) {
            const confirmation = await codeConfirmation(
              setting.ask,
              (text, code, deadline) =>
                readCode(text, code, deadline, configureSignal),
            );
            checkCancellation(configureSignal);
            if (confirmation === "expired")
              refuse("APPROVAL_REQUIRED", "The sharing challenge expired.", {
                repair: "Run `forge report share on` again to get a new code.",
              });
            if (confirmation === "refused") requireSharingTerminal();
            const { direct } = await openApproval(approvalRequest, true);
            checkCancellation(configureSignal);
            proof = directApproval({
              ...direct,
              ask: setting.ask,
              method: "attended-code",
            });
          } else {
            proof = await approve(
              approvalRequest,
              ask,
              ask,
              true,
              affirmative,
              sharingWrite,
            );
          }
          reportConfiguration = {
            host: {
              [sharingWrite ? "sharing" : "configure"]: () =>
                setting.apply(proof),
            },
            cancellation,
          };
        }
        if (
          !routed &&
          !filing &&
          !configuring &&
          !showing &&
          !topping &&
          !promoting &&
          !sharing
        ) {
          const cloud = await fromCloud(runtime);
          if (cloud) return cloud;
        }
        observed =
          !tracker &&
          target?.builtin &&
          target.blockId !== REPORT_SOURCE.builtin
            ? await observations.start(target.declaredOp ?? "", signal)
            : undefined;
        if (
          !tracker &&
          !request.dryRun &&
          target &&
          target.declaration.effects.some((effect) => effect.endsWith(":write"))
        ) {
          const allowlist = new Set(
            current.candidates.flatMap((candidate) =>
              candidate.builtin === true && candidate.declaredOp
                ? [candidate.declaredOp]
                : [],
            ),
          );
          await (
            await loadReportSharingObservations()
          ).countSharedOpUsage(
            deviceRoot,
            suppressors,
            signal,
            target.builtin === true ? target.declaredOp : undefined,
            allowlist,
          );
        }
        if (target !== undefined && target.declaration.effects.length > 0)
          clearSetupCache();
        const invokeTarget = (head?: string) =>
          runtime.invoke(
            head === undefined
              ? request
              : { ...request, input: { ...record(request.input), head } },
            signal === undefined ? undefined : { signal },
          );
        let result: import("../generated/types.ts").ResultEnvelope;
        if (checkOp === "check.gate" || checkOp === "pr.merge") {
          let preflightOk = true;
          try {
            runtime.preflight(request);
          } catch {
            preflightOk = false;
          }
          if (!preflightOk) result = await invokeTarget();
          else {
            const findWork = (d: string) =>
              current.candidates.find(
                (c) => c.blockId === "forge/work" && c.declaredOp === d,
              )?.op;
            const scope: ServiceScope = {
              op: request.op,
              effects: ["external:process", "environment:read"],
              signal: signal ?? new AbortController().signal,
              deadline: Date.now() + 30_000,
              processContainment: "supervised",
            };
            const { runWithDocCoverage } = await loadDocCoverage();
            result = await runWithDocCoverage({
              checkOp,
              input: record(request.input),
              op: request.op,
              cloudBound:
                hasCloudProjectFiles(root, stateRoot) &&
                (cloudBindingMod ?? (await loadCloudBinding())).cloudBinding(
                  root,
                  location,
                  undefined,
                  stateRoot,
                ).kind === "bound",
              memoryUnavailable: current.unavailable.some(isMemoryBlock),
              decisionListOps: memoryDecisionLists(current.candidates),
              issueLinksOp: findWork("issue.links"),
              issueShowOp: findWork("issue.show"),
              gateOp: current.candidates.find(
                (c) =>
                  c.blockId === "forge/check" && c.declaredOp === "check.gate",
              )?.op,
              runNested: (op, input) =>
                runtime.invoke(
                  { ...request, op, input },
                  signal === undefined ? undefined : { signal },
                ),
              process: {
                cwd: root,
                resolve: (e, ev) => providers.process(scope).resolve(e, ev),
                run: (e, a, o) => providers.process(scope).run(e, a, o),
              },
              environment: providers.environment(scope),
              signal: scope.signal,
              runTarget: invokeTarget,
            });
          }
        } else if (
          target?.builtin &&
          target.blockId === "forge/memory" &&
          target.declaredOp === "memory.search" &&
          record(request.input)?.source === "all" &&
          !request.dryRun &&
          hasCloudProjectFiles(root, stateRoot) &&
          (cloudBindingMod ?? (await loadCloudBinding())).cloudBinding(
            root,
            location,
            undefined,
            stateRoot,
          ).kind === "bound"
        ) {
          const { combinedSearch } =
            cloudAuthorityMod ?? (await ensureCloud()).authority;
          runtime.preflight(request);
          const show = current.candidates.find(
            (c) =>
              c.builtin &&
              c.blockId === "forge/memory" &&
              c.declaredOp === "memory.show",
          )?.op;
          const { block, operation } = current.catalog.resolve(request.op);
          const deadline = invocationDeadline(
            {
              declared: target.declaration.timeoutMs,
              configured:
                current.document.blocks[operation.instance]
                  ?.operationTimeouts?.[operation.declaredOp],
              host: current.document.runtime?.timeoutMs,
              embedding: undefined,
            },
            { now: Date.now },
          );
          const timeout = AbortSignal.timeout(deadline.remaining());
          const searchSignal = signal
            ? AbortSignal.any([signal, timeout])
            : timeout;
          try {
            result = await combinedSearch(
              request.input as Record<string, unknown>,
              (input, readSignal) =>
                fromCloud(runtime, { ...request, input }, true, readSignal),
              (input, read) =>
                runtime.invoke(
                  {
                    ...request,
                    op: read ? (show ?? request.op) : request.op,
                    input,
                  },
                  { signal: searchSignal },
                ),
              searchSignal,
            );
          } finally {
            checkCancellation(signal);
            if (timeout.aborted)
              refuse("INVOCATION_TIMEOUT", "Invocation deadline exceeded");
            deadline.remaining();
          }
          if (result.ok) {
            if (!block.validate(operation.declaration.output, result.result))
              refuse(
                "OUTPUT_INVALID",
                "Invalid combined memory search result.",
              );
          }
        } else result = await invokeTarget();
        if (traceable && !result.ok && result.error.code === READ_TRACE_MISS)
          result = await runtime.invoke(
            request,
            signal === undefined ? undefined : { signal },
          );
        if (
          !result.ok &&
          result.error.code === "INVOCATION_TIMEOUT" &&
          target?.builtin &&
          target.blockId === "forge/cloud" &&
          (target.declaredOp === "cloud.remote-dump" ||
            target.declaredOp === "cloud.remote-restore")
        ) {
          const recovery =
            target.declaredOp === "cloud.remote-dump"
              ? "The server was only read. Do not use a dump marked .incomplete. Retry in a new folder."
              : "Local pages are unchanged. The server may have staged pages or completed restore. Check remote status first. If still uninitialized, rerun restore from page 0.";
          result = {
            ...result,
            error: {
              ...result.error,
              message: result.error.message + " " + recovery,
            },
          };
        }
        if (restoreWarning)
          result = {
            ...result,
            warnings: boundWarnings([
              { code: "MEMORY_REFUSED", message: restoreWarning },
              ...result.warnings,
            ]),
          };
        observed?.finish(result);
        observed = undefined;
        if (
          result.ok &&
          target?.builtin === true &&
          (target.blockId === "forge/memory" ||
            target.blockId === "forge/cloud") &&
          hasCloudProjectFiles(root, stateRoot)
        ) {
          const { deviceNoteWarnings, checkSharedForget } =
            cloudAuthorityMod ?? (await ensureCloud()).authority;
          if (
            !mcp &&
            !request.dryRun &&
            target.blockId === "forge/memory" &&
            target.declaredOp === "memory.forget" &&
            record(request.input)?.undo !== true &&
            record(result.result)?.status === "not_found"
          )
            await checkSharedForget(
              instanceCommands(
                current.catalog.resolve(request.op).operation.instance,
              ),
              record(result.result)?.id,
              async () =>
                (cloudBindingMod ?? (await loadCloudBinding())).cloudBinding(
                  root,
                  home,
                  undefined,
                  stateRoot,
                ),
              async (id) => {
                const show = current.candidates.find(
                  (c) =>
                    c.builtin &&
                    c.blockId === "forge/memory" &&
                    c.declaredOp === "memory.show",
                );
                if (!show)
                  refuse(
                    "UNAVAILABLE",
                    "Cannot check shared notes without memory.show.",
                  );
                return catalog.invoke(
                  { ...request, op: show.op, input: { id, source: "shared" } },
                  signal,
                );
              },
            );
          const noted = await deviceNoteWarnings(
            {
              env,
              root,
              stateRoot,
              localState: () => projectState.acquire(false, signal),
              inProject: call.inProject,
              commandsFor:
                target.blockId === "forge/cloud"
                  ? instanceCommands()
                  : instanceCommands(
                      current.catalog.resolve(request.op).operation.instance,
                    ),
            },
            target.blockId,
            target.declaredOp ?? "",
            request.input,
            result.result,
          );
          if (noted.length > 0)
            result = {
              ...result,
              warnings: boundWarnings([...noted, ...result.warnings]),
            };
        }
        const configured = options.providers;
        const open = (root: string, guard: TrackerGuard) =>
          assemble(
            {
              root,
              deviceRoot,
              ...(configured && { providers: configured }),
              ...(internalSender && { reportSender: internalSender }),
            },
            guard,
            noteUpgrade,
          );
        if (debug)
          await (
            await loadReportTracker()
          ).postReport({ deviceState, deviceRoot, home, signal, open }, debug);
        if (
          result.ok &&
          !request.dryRun &&
          (laneStart || workOperation === "issue.claim")
        ) {
          const { unavailableMap } = await loadWorkMap();
          const output = record(result.result);
          const id = laneStart ? output?.issue : output?.id;
          const snapshot = laneSnapshot;
          const skip =
            advisoryDeadline === undefined
              ? "advisory skipped: shared process runner"
              : laneStart
                ? !snapshot ||
                  snapshot.commit !== output?.base ||
                  !output?.lease
                  ? "trusted default policy unavailable"
                  : undefined
                : leaseAdvisorySkip(output?.expiresAt, Date.now());
          const supervision = advisorySupervision(
            advisoryDeadline ?? 0,
            options.providers?.supervision,
          );
          const scanDeadline =
            (advisoryDeadline ?? 0) - processCleanupBudgetMs(supervision);
          const deadline = {
            expiresAt: scanDeadline,
            now: () => performance.now(),
          };
          const remainingMs = () =>
            Math.floor(deadline.expiresAt - deadline.now());
          const lateReason = canProveAdvisoryGit(process.platform)
            ? "read timed out"
            : ADVISORY_GIT_UNPROVED;
          if (skip) call.workMap = unavailableMap(skip);
          else if (typeof id !== "string")
            call.workMap = unavailableMap("candidate unavailable");
          else if (remainingMs() <= 0)
            call.workMap = unavailableMap(lateReason);
          else if (signal?.aborted)
            call.workMap = unavailableMap("read unavailable");
          else {
            const controller = new AbortController();
            const cancel = () => controller.abort(immediateProcessAbort);
            let cleanup: Promise<void> | undefined;
            let unconfirmed = false;
            const pids = new Set<number>();
            const consume = (error: unknown, cleanupFailure = false) => {
              const pending = [error];
              const seen = new Set<AggregateError>();
              while (pending.length) {
                const leaf = pending.pop();
                if (leaf instanceof AggregateError) {
                  if (seen.has(leaf)) continue;
                  seen.add(leaf);
                  for (const nested of leaf.errors as unknown[])
                    pending.push(nested);
                } else if (
                  leaf instanceof ProcessSpawnError &&
                  leaf.code === "TREE_KILL_FAILED"
                ) {
                  unconfirmed = true;
                  const pid = leaf.termination?.pid;
                  if (
                    pid !== undefined &&
                    Number.isSafeInteger(pid) &&
                    pid > 0 &&
                    pids.size < 16
                  )
                    pids.add(pid);
                } else if (cleanupFailure) unconfirmed = true;
              }
            };
            signal?.addEventListener("abort", cancel, { once: true });
            try {
              const openAdvisoryProviders = () => {
                const port = createProcessPort({ supervision });
                return createAssemblyProviders(
                  root,
                  { ...options.providers, supervision, deviceRoot },
                  {
                    ...port,
                    run(executable, args, spawn) {
                      const left = remainingMs();
                      if (left <= 0)
                        throw new Error("Work map deadline exceeded");
                      const running = port.run(executable, args, {
                        ...spawn,
                        timeoutMs: Math.min(spawn.timeoutMs, left),
                      });
                      cleanup = running.then(
                        () => undefined,
                        (error: unknown) => consume(error),
                      );
                      return running;
                    },
                  },
                );
              };
              const instance = runtimeCatalog.resolve(request.op).operation
                .instance;
              const read: Parameters<typeof workAdvisory>[2] = async (
                op,
                input,
                signal,
              ) => {
                const nested = runtimeCatalog.list().find((name) => {
                  const { operation } = runtimeCatalog.resolve(name);
                  return (
                    operation.declaredOp === op &&
                    operation.instance === instance
                  );
                });
                if (!nested)
                  refuse("UNKNOWN_COMMAND", "Issue read is not assembled.");
                const scan =
                  op === "issue.list"
                    ? { op: nested, leaseUnavailable: false }
                    : undefined;
                advisoryIssues = scan;
                const scanRequest = { ...request, op: nested, input };
                try {
                  const answer = await runtime.invoke(scanRequest, {
                    signal,
                    deadline,
                  });
                  if (!answer.ok) throw new ForgeFailure(answer.error);
                  return {
                    result: answer.result,
                    ...(scan?.leaseUnavailable
                      ? { leaseUnavailable: true }
                      : {}),
                  };
                } finally {
                  advisoryIssues = undefined;
                }
              };
              const timedOut = unavailableMap(lateReason);
              const remaining = remainingMs();
              if (remaining <= 0) throw new Error("Work map deadline exceeded");
              const map = await Promise.race([
                delay(remaining, timedOut, {
                  signal: controller.signal,
                }),
                workAdvisory(id, instance, read, {
                  signal: controller.signal,
                  deadline,
                  remainingMs,
                  openAdvisoryProviders,
                  onCleanupFailure: (error) => consume(error, true),
                  ...(laneStart
                    ? {
                        checkGrant: (signal: AbortSignal) =>
                          laneGrantAdvisorySkip(output, signal),
                      }
                    : {}),
                  defaultRef: snapshot?.commit ?? "refs/remotes/origin/HEAD",
                }),
              ]);
              call.workMap = remainingMs() <= 0 ? timedOut : map;
            } catch {
              call.workMap = unavailableMap(
                remainingMs() <= 0 ? lateReason : "read unavailable",
              );
            } finally {
              cancel();
              signal?.removeEventListener("abort", cancel);
              await cleanup;
              if (unconfirmed && call.workMap) {
                const evidence = pids.size
                  ? ` (PID ${[...pids].join(", ")})`
                  : "";
                call.workMap.warnings.unshift({
                  code: "PROCESS_SUPERVISION",
                  message: `Claim advisory process stop unconfirmed${evidence}.`,
                });
              }
            }
          }
        }
        const reportedOp =
          target?.builtin &&
          target.blockId === "forge/cloud" &&
          target.declaredOp === "cloud.remote-connect"
            ? target.declaredOp
            : workOperation;
        if (
          result.ok &&
          (reportedOp === "lane.close" ||
            reportedOp === "issue.lint" ||
            reportedOp === "cloud.remote-connect")
        )
          return (await loadCheckResult()).operationResult(reportedOp, result);
        return checkOp === "check.run" ||
          checkOp === "check.gate" ||
          checkOp === "pr.merge"
          ? (await loadCheckResult()).checkResult(
              runtimeCatalog,
              request.op,
              result,
              mergeOutcome?.result(),
            )
          : result;
      } catch (error) {
        if (
          request.op === "skills.sync" &&
          error instanceof ForgeFailure &&
          error.error.code === "OUTPUT_INVALID"
        ) {
          const message = error.error.message.replace(
            /unknown operation ([a-z][a-z0-9-]*\.[a-z][a-z0-9-]*)/g,
            (problem: string, op: string) => {
              for (const builtin of Object.keys(firstPartyBlocks)) {
                try {
                  if (op in call.captured({ builtin }).manifest.operations)
                    return `${problem} (requires block ${builtin}; add it to .forge/config.yaml or remove and re-import the template)`;
                } catch {
                  continue;
                }
              }
              return problem;
            },
          );
          const enriched = new ForgeFailure({ ...error.error, message });
          return failure(request.op, enriched);
        }
        return failure(request.op, error);
      }
    },
  };
  return {
    catalog,
    mcpCatalog,
    mcpSkills: {
      async catalog() {
        return withTrust(async () => {
          const call = callScope();
          const { candidates, document, show } = mcpSnapshot(call);
          const { renderSkillCatalog } = await loadSkills();
          const files = renderSkillCatalog(
            candidates,
            document.mcp?.toolPrefix,
            templateSkillsFor(call, show),
            candidates.filter((entry) =>
              exposesReportSkill(entry, document.mcp),
            ),
          );
          return new Map(
            files.map((file) => {
              const path = file.path.split("/").map(encodeURIComponent);
              return [`skill://${path.join("/")}`, file];
            }),
          );
        });
      },
      async manifests(uri) {
        const { skillManifests } = await loadSkillManifests();
        return skillManifests(await this.catalog(), uri);
      },
    },
    root,
    deviceRoot,
    reportCapture,
    get exposure() {
      return mcpSnapshot(callScope()).document.mcp ?? {};
    },
    mcpSetupRevision,
    mcpMetadata,
    async prepareTrust() {
      await trustState.open(false);
    },
    withTrust,
    warmCall,
    async close() {
      await reportCapture.close().catch(() => undefined);
      try {
        await projectState.close();
      } finally {
        try {
          await deviceState.close();
        } finally {
          await trustState.close();
        }
      }
    },
  };
}
export function localContext(
  assembly: Assembly,
  actor: Actor,
  session?: string,
  env: NodeJS.ProcessEnv = process.env,
): AmbientContext {
  return {
    actor,
    project: { id: assembly.root, root: assembly.root },
    device: { id: assembly.deviceRoot },
    ...(session === undefined
      ? {}
      : {
          session: {
            id: session.trim(),
            harness: harnessIdentity(env),
            agent: env.FORGE_AGENT?.trim() || harnessIdentity(env),
          },
        }),
  };
}
/** Each native harness session contributes to one tagged, ordered identity. */
export function localSession(fallback: string): string {
  return sessionIdentity(process.env, fallback);
}
async function verifyWindowsPolicy(root: string, path: string) {
  const { windowsPrivateFiles } =
    await import("../adapters/process/windows-acl.ts");
  const { privateFileGuard } =
    await import("../adapters/store-sqlite/private-files.ts");
  const guard = privateFileGuard(windowsPrivateFiles(), {
    requireOwner: "device",
    verifyOnly: true,
  });
  guard.directory(root);
  guard.file(path);
}
/** owner.json grants authority, so a file anyone else could have written is ignored whole. */
export async function ownerPolicy(
  deviceRoot: string,
  verify:
    | ((root: string, path: string) => void | Promise<void>)
    | undefined = process.platform === "win32"
    ? verifyWindowsPolicy
    : undefined,
): Promise<ReturnType<typeof unattendedOps>> {
  const path = join(deviceRoot, "owner.json");
  let reason = untrustedFileReason(path);
  if (verify) {
    try {
      const held = inspectPolicy(path);
      if (!held) return unattendedOps(undefined);
      await verify(deviceRoot, path);
      return unattendedOps(readPrivateText(deviceRoot, path, 65536, held));
    } catch {
      reason = "could not verify private file access";
    }
  }
  if (reason !== undefined)
    return {
      ops: new Set(),
      problem: `owner.json was ignored: ${reason}. Write it again with forge owner policy.`,
    };
  try {
    return unattendedOps(readFileSync(path, "utf8"));
  } catch {
    return unattendedOps(undefined);
  }
}
let promptBusy = false;
const promptQueue: Array<() => void> = [];
function releasePrompt(): void {
  const next = promptQueue.shift();
  if (next === undefined) promptBusy = false;
  else next();
}
/**
 * The person types the exact phrase on this terminal. Each prompt owns stdin until it ends, so one
 * typed answer approves one operation. Closed input, end of input, a partial line or any other
 * text refuses.
 */
export function typedConfirmation(
  op: string,
  ask?: string,
  signal?: AbortSignal,
): Promise<boolean> {
  return terminalPrompt(async () => {
    const code = randomBytes(8).toString("hex");
    const prompt = escapeDisplayText(
      `${ask === undefined ? "" : `${ask}\n`}Owner confirmation: type "confirm ${escapeDisplayText(op, "fragment")} ${code}" to proceed: `,
    );
    const reply = await terminalReply(prompt, signal);
    return reply?.trim() === `confirm ${op} ${code}`;
  }, signal).then((confirmed) => confirmed === true);
}
function terminalPrompt<T>(
  read: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  const run = () =>
    (signal?.aborted ? Promise.resolve(undefined) : read()).finally(
      releasePrompt,
    );
  if (!promptBusy) {
    promptBusy = true;
    return run();
  }
  return new Promise((resolve) => {
    const start = () => {
      signal?.removeEventListener("abort", cancel);
      resolve(run());
    };
    const cancel = () => {
      const index = promptQueue.indexOf(start);
      if (index === -1) return;
      promptQueue.splice(index, 1);
      resolve(undefined);
    };
    promptQueue.push(start);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}
function awaitPrompt<T>(
  start: () => Promise<T>,
  signal?: AbortSignal,
  deadline?: number,
): Promise<T | undefined> {
  const ended = () =>
    signal?.aborted === true ||
    (deadline !== undefined && !(performance.now() < deadline));
  if (ended()) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      settled = true;
      signal?.removeEventListener("abort", stop);
      if (timer !== undefined) clearTimeout(timer);
    };
    const stop = () => {
      if (settled) return;
      cleanup();
      resolve(undefined);
    };
    const arm = () => {
      if (settled || deadline === undefined) return;
      const remaining = deadline - performance.now();
      if (!(remaining > 0)) stop();
      else timer = setTimeout(arm, Math.ceil(remaining)).unref();
    };
    signal?.addEventListener("abort", stop, { once: true });
    arm();
    const answer = Promise.try(start);
    answer.then(
      (value) => {
        if (settled) return;
        cleanup();
        resolve(ended() ? undefined : value);
      },
      () => {
        if (settled) return;
        cleanup();
        resolve(ended() ? undefined : answer);
      },
    );
  });
}
export function readAttendedCode(
  ask: string,
  code: string,
  deadline: number = performance.now() + ATTENDED_CODE_LIFETIME_MS,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const expiry = new AbortController();
  const promptSignal = signal
    ? AbortSignal.any([signal, expiry.signal])
    : expiry.signal;
  const canRead = () => !promptSignal.aborted && performance.now() < deadline;
  const expire = () => {
    if (performance.now() >= deadline) expiry.abort();
    else timer = scheduleExpiry();
  };
  const scheduleExpiry = () =>
    setTimeout(expire, Math.ceil(deadline - performance.now())).unref();
  let timer = scheduleExpiry();
  return terminalPrompt(async () => {
    if (!canRead()) return;
    const stdin = process.stdin;
    stdin.pause();
    if (
      stdin.isTTY &&
      (await awaitPrompt(() => discardTerminalInput(canRead), promptSignal)) !==
        true
    )
      return;
    if (!canRead()) return;
    if (stdin.readableLength > 0) stdin.read(stdin.readableLength);
    return terminalReply(
      `${ask}\nOwner confirmation: type "${code}" and press Enter: `,
      promptSignal,
    );
  }, promptSignal).finally(() => clearTimeout(timer));
}
function terminalReply(
  prompt: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const stdin = process.stdin;
  if (stdin.destroyed || stdin.readableEnded || stdin.closed || signal?.aborted)
    return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let line = "";
    let settled = false;
    const cleanup = () => {
      settled = true;
      stdin.off("data", answer);
      stdin.off("end", refused);
      stdin.off("close", refused);
      stdin.off("error", refused);
      signal?.removeEventListener("abort", refused);
      stdin.pause();
    };
    const finish = (reply?: string) => {
      if (settled) return;
      cleanup();
      resolve(reply);
    };
    const answer = (chunk: Buffer | string) => {
      line += chunk.toString();
      const end = line.search(/[\r\n]/);
      if (end >= 0) finish(line.slice(0, end));
    };
    const refused = () => finish();
    stdin.on("data", answer);
    stdin.once("end", refused);
    stdin.once("close", refused);
    stdin.once("error", refused);
    signal?.addEventListener("abort", refused, { once: true });
    try {
      process.stderr.write(prompt);
      if (!settled) stdin.resume();
    } catch (error) {
      if (settled) return;
      cleanup();
      throw error;
    }
  });
}
export const localDevices =
  (deviceRoot: string): DeviceConnection =>
  async (...asked) => {
    const { connectTrusted } = await import("./mesh-commands.ts");
    const warn = ({ message }: Error) =>
      void process.stderr.write(
        `Warning: ${message}: a helper program may still be running.\n`,
      );
    return await connectTrusted(deviceRoot, warn)(...asked);
  };
export async function withLocalCommandAssembly<T>(
  singleFlight: boolean,
  run: (assembly: Assembly) => Promise<T>,
): Promise<T> {
  const root = process.cwd();
  const assembly = await createAssembly({
    root,
    deviceRoot: deviceRootOverride(process.env) ?? join(homedir(), ".forge"),
    connectDevice: (...asked) => localDevices(assembly.deviceRoot)(...asked),
    singleFlight,
  });
  try {
    return await run(assembly);
  } finally {
    await assembly.close();
  }
}

export function localCall(
  assembly: Assembly,
  capture = true,
  env: NodeJS.ProcessEnv = process.env,
): import("../surface/dispatch.ts").CallOptions {
  if (capture) void assembly.reportCapture.ingest();
  return {
    // "human" identifies the local CLI process; owner operations require separate evidence.
    caller: "human",
    confirmHuman: (op, _input) => {
      if (
        process.stdin.isTTY !== true ||
        process.stdin.destroyed ||
        process.stdin.readableEnded ||
        agentSession(env)
      )
        return Promise.resolve(false);
      return typedConfirmation(op);
    },
    onReportFailure: (failure) => {
      if (capture && !belongsToReport(assembly.catalog, failure.op))
        assembly.reportCapture.capture(failure, "cli");
    },
    captureSilentNouns: [REPORT_OP.split(".")[0]!],
    context: localContext(
      assembly,
      { kind: "human", id: "local-cli" },
      sessionIdentity(env, "local-cli"),
      env,
    ),
    resolveContext: localIdentityResolver(
      assembly.deviceRoot,
      { ...env },
      process.stdin.isTTY === true,
    ),
  };
}

export function createPackageManagerPort(
  options: Omit<
    PackageManagerAdapterOptions<ProjectFiles>,
    "resolve" | "scriptArguments" | "files"
  > & { readonly files?: (root: string) => ProjectFiles },
): ReturnType<typeof assembleManager> {
  return assembleManager({
    ...options,
    files:
      options.files ?? ((root) => requireProject().createFolderFiles(root)),
    resolve: (files) => requireProject().resolveNodePackageManager(files),
    scriptArguments: (manager, script, args) =>
      requireProject().scriptArguments(manager, script, args),
  });
}
