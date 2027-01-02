import { restore, commandsPending, reserveWake } from "./command-wake.ts";
import {
  validateListItemsOutput,
  validateTrackerItem,
} from "../generated/validators.ts";
import type { ListItemsOutput, TrackerItem } from "../generated/types.ts";
import {
  type PrivateLocation,
  homeOrDeviceRoot,
  privateLocation,
} from "../adapters/fs/private-location.ts";
// Cloud-served work operations run after request checks and before local state or approval handling.
// A bound project writes only through the cloud; no local store or device is created.
import { nodeDeviceIdentity } from "../adapters/fs/device-identity.ts";
import { confirmWrite } from "./write-delivery.ts";
import { pendingWrite } from "./cloud-pending-writes.ts";
import { onAbort } from "../contract/abort.ts";
import { isIntentRequest } from "../contract/retry-key.ts";
import { ForgeFailure } from "../contract/failure.ts";
import {
  homeUnreachable,
  liveClaimUnavailable,
} from "../contract/home-errors.ts";
import { requireWorkCloud } from "../registration.ts";
import type { BoundProject } from "../registration.ts";
import { canonicalJson } from "../core/config/pointer.ts";
import {
  DEFAULT_RUNTIME_LIMITS,
  encodeOutput,
  failureEnvelope,
  refuseDryRun,
  type Runtime,
  type Preflight,
} from "../core/runtime/index.ts";
import type { BoundContext } from "../generated/types.ts";
import type {
  InvocationRequest,
  ResultEnvelope,
  Warning,
} from "../generated/types.ts";
import { cloudBinding } from "./cloud-binding.ts";
import { CloudCommandFailure, resolveCredential } from "./cloud-credential.ts";
import { cloudCredentialStore } from "./cloud-credential-store.ts";
import type { CloudLoginDeps } from "./cloud-login.ts";
import {
  localNoteWarnings,
  localReadWarning,
  MEMORY_BLOCK,
  memoryCall,
  memoryRoute,
  readsProjectNotes,
  type OpenLocalState,
} from "./cloud-memory.ts";
import type { ReplyCacheKey } from "../ports/reply-cache.ts";
import type { ReplyCacheSession } from "./cloud-replica.ts";
import type { InvokeOptions } from "../surface/catalog.ts";
import { offlineViews, openCloudFiles } from "./cloud-profile.ts";
import { checkingAuthority } from "../adapters/store-sqlite/authority-lock.ts";
import { lazy } from "./lazy.ts";
import { wireDeviceId } from "./wire-device.ts";
import {
  CLOUD_REPLY_CACHED_READS,
  CLOUD_REPLY_FRESH_MS,
} from "./cloud-reply-reads.ts";
import {
  CLOUD_REPLY_REFRESH_DISABLE_ENV,
  launchRefresher,
  startCloudReplyRefresher,
  type CloudReplyRefresherLaunchOptions,
} from "./cloud-refresher-launch.ts";

export { checkSharedForget, combinedSearch } from "./cloud-memory.ts";
export { CLOUD_REPLY_FRESH_MS } from "./cloud-reply-reads.ts";

// Only a routed call to a cloud-bound project reaches the network, so a local call never loads these.
const loadHttp = lazy(() => import("../adapters/http/index.ts"));
const loadLeaseClient = lazy(() => import("./cloud-state-client.ts"));
const loadProjectPreflight = lazy(() => import("./project-preflight.ts"));
const loadReplyCache = lazy(() => import("./cloud-replica.ts"));

const CACHED_READS: ReadonlySet<string> = new Set(CLOUD_REPLY_CACHED_READS);
const INVALIDATING_WRITES: ReadonlySet<string> = new Set([
  "issue.create",
  "issue.comment",
  "issue.checkpoint",
  "issue.update",
  "issue.dep",
  "issue.link",
  "issue.close",
  "issue.claim",
  "issue.renew",
  "issue.release",
  "lane.stop",
  "lane.control",
  "lane.resume",
  "lane.dispatch",
]);

export interface CloudAuthorityDeps {
  readonly issuePrefix?: unknown;
  readonly commandsFor?: (op: string) => readonly string[];
  readonly localFallback?: boolean;
  readonly coordinate?: (
    flight: Preflight,
    project: BoundProject,
  ) => Promise<unknown>;
  readonly localState?: OpenLocalState;
  readonly root: string;
  readonly stateRoot?: string;
  readonly deviceRoot: string;
  readonly signal?: AbortSignal;
  /** The runtime's own check that a context is this project's; it throws the refusal. */
  readonly scope: (context: BoundContext) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Network, clock and private-file seams, the same ones cloud login takes. */
  readonly cloud?:
    | Partial<
        Pick<
          CloudLoginDeps,
          "fetch" | "now" | "security" | "process" | "platform" | "handles"
        >
      >
    | undefined;
  readonly refresher?: false | CloudReplyRefresherLaunchOptions;
}
const fail = (code: string, message: string) =>
  new ForgeFailure({ code, message, retry: "never" });
const notServed = (declared: string) =>
  fail(
    "INPUT_INVALID",
    `${declared} is not served by the cloud authority of a cloud-bound project yet.`,
  );

function refresherOptions(
  deps: CloudAuthorityDeps,
): CloudReplyRefresherLaunchOptions | undefined {
  if (deps.refresher === false) return undefined;
  if (deps.refresher !== undefined) return deps.refresher;
  return deps.cloud?.fetch === undefined ? {} : undefined;
}

/** Recheck authority for every writable owner, including an already cached owner. */
export function refuseUnsupportedProjectWrite(
  root: string,
  home: PrivateLocation | undefined,
  stateRoot?: string,
): void {
  if (cloudBinding(root, home, undefined, stateRoot).kind === "bound")
    throw new ForgeFailure({
      code: "UNAVAILABLE",
      message:
        "This project is connected to Forge cloud. Local project-state writes are unavailable because this block has no cloud version.",
      retry: checkingAuthority() ? "reconcile_first" : "never",
      repair:
        "Use cloud-served forge issue commands for issue work. For device-only notes, use memory.add with level=device; block authors must declare context=device and use device state. Other project-state writes must wait until their blocks have cloud versions (forge-1345). Do not run forge store reinit or remove the cloud binding to bypass this refusal.",
    });
}

/** Selected lazily, only after device registration proves a store was lost. */
export function boundMissingStoreRemedy(
  root: string,
  home: PrivateLocation | undefined,
  path: string,
  stateRoot?: string,
): string | undefined {
  return cloudBinding(root, home, undefined, stateRoot).kind === "bound"
    ? `Missing local Forge store at ${path}. This project is cloud-bound; forge store reinit is disabled. Use cloud-served forge issue commands for shared issue state. To inspect historical local-only records, restore a backup; unsupported project-state writes remain disabled.`
    : undefined;
}

/** The work operations a cloud-bound project serves from the cloud: the one list of them. */
const CLOUD_SERVED: ReadonlySet<string> = new Set([
  "issue.show",
  "issue.comments",
  "issue.links",
  "issue.list",
  "issue.tree",
  "issue.resume",
  "issue.lint",
  "issue.preflight",
  "issue.ready",
  "issue.blocked",
  "issue.stale",
  "issue.create",
  "issue.comment",
  "issue.checkpoint",
  "issue.update",
  "issue.dep",
  "issue.link",
  "issue.close",
  "issue.claim",
  "issue.renew",
  "issue.release",
  "lane.stop",
  "lane.control",
  "lane.resume",
  "lane.dispatch",
]);

const isDispatch = (blockId: string | undefined, op: string | undefined) =>
  blockId === "forge/work" && op === "lane.dispatch";
const noDispatchBinding = () =>
  fail("UNAVAILABLE", "Lane dispatch requires a cloud-bound project");

type ProjectAuthority = Pick<CloudAuthorityDeps, "root" | "stateRoot" | "env">;

const projectBinding = ({ root, stateRoot, env }: ProjectAuthority) =>
  cloudBinding(root, privateLocation(env), undefined, stateRoot);

export function cloudRoute(
  blockId: string,
  declared: string,
  input?: unknown,
  binding?: () => import("./cloud-binding.ts").CloudBindingState,
): "local" | "cloud" | "coordinator" | ForgeFailure {
  if (blockId === MEMORY_BLOCK) return memoryRoute(declared, input, binding);
  if (blockId === "forge/core")
    return declared === "store.reinit" ? notServed(declared) : "local";
  if (blockId !== "forge/work") return "local";
  if (declared === "issue.orient" || declared === "issue.why") return "local";
  if (requireWorkCloud().isBoundLane(declared)) return "coordinator";
  return CLOUD_SERVED.has(declared) ? "cloud" : notServed(declared);
}

/** The input the cloud cannot serve for an operation it routes yet, refused in one shape before any request. */
function unserved(declared: string, input: unknown): ForgeFailure | undefined {
  if (
    requireWorkCloud().isBoundLane(declared) &&
    (![
      "lane.show",
      "lane.status",
      "lane.start",
      "lane.release",
      "lane.next",
      "lane.record",
    ].includes(declared) ||
      (declared === "lane.next" && !(input as { head?: string })?.head) ||
      (declared === "lane.record" && !(input as { id?: string })?.id) ||
      (typeof input === "object" && input !== null && "attempt" in input))
  )
    return notServed(declared);
  // Fail closed: an input that was not forwarded cannot be checked, so it is never taken as empty.
  if (input === undefined)
    return fail(
      "INPUT_INVALID",
      `${declared} was not given its input to check before a cloud request.`,
    );
  const { reason, receipt } = (input ?? {}) as Record<string, unknown>;
  const claim = declared === "issue.claim" && reason !== undefined;
  const close = declared === "issue.close" && receipt !== undefined;
  if (
    close &&
    typeof receipt === "string" &&
    receipt.startsWith("github-actions:")
  )
    return fail(
      "INPUT_INVALID",
      "Use forge issue close <id> --pr <n> with the cloud GitHub verifier or --without-receipt <reason> for an explicit exemption.",
    );
  return claim || close
    ? fail(
        "INPUT_INVALID",
        `${declared} with ${close ? "a receipt" : "reason"} is not supported in cloud yet.`,
      )
    : undefined;
}

/** PR proof belongs to the cloud verifier; reject local or mixed proof before lease lookup. */
function admitPrClose(
  deps: ProjectAuthority,
  declared: string | undefined,
  input: unknown,
): void {
  if (
    declared !== "issue.close" ||
    typeof input !== "object" ||
    input === null ||
    !("pr" in input)
  )
    return;
  const binding = projectBinding(deps);
  if (
    ("receipt" in input && input.receipt !== undefined) ||
    ("withoutReceipt" in input && input.withoutReceipt !== undefined)
  )
    throw fail(
      "INPUT_INVALID",
      "pr cannot be combined with receipt or withoutReceipt.",
    );
  if (binding.kind === "unbound")
    throw fail(
      "INPUT_INVALID",
      "Closing with pr requires a cloud-bound project and its GitHub verifier.",
    );
}

/** Bound requests refuse unsupported operations, input and dry runs except stop; unbound requests stay local. */
export function admitCloud(
  deps: ProjectAuthority,
  blockId: string,
  declared: string,
  dryRun: boolean | undefined,
  input: unknown,
): void {
  if (blockId === "forge/work") admitPrClose(deps, declared, input);
  if (isDispatch(blockId, declared) && projectBinding(deps).kind === "unbound")
    throw noDispatchBinding();
  const route = cloudRoute(blockId, declared, input, () =>
    projectBinding(deps),
  );
  const dryRefused = dryRun === true && declared !== "lane.stop";
  const remote = route === "cloud" || route === "coordinator";
  const refusal = remote && !dryRefused ? unserved(declared, input) : undefined;
  if (route === "local" || (remote && !dryRefused && !refusal)) return;
  if (projectBinding(deps).kind !== "bound") return;
  if (route instanceof ForgeFailure) throw route;
  if (refusal) throw refusal;
  refuseDryRun();
}

const CONNECTS: ReadonlySet<string> = new Set([
  "cloud.login",
  "cloud.remote-connect",
]);

export async function deviceNoteWarnings(
  {
    root,
    stateRoot,
    localState,
    commandsFor,
    inProject,
    env,
  }: Pick<CloudAuthorityDeps, "root" | "stateRoot" | "localState" | "env"> & {
    readonly inProject: boolean;
    readonly commandsFor?: (op: string) => readonly string[];
  },
  blockId: string,
  declared: string,
  input: unknown,
  result: unknown,
): Promise<Warning[]> {
  if (blockId === "forge/cloud")
    return CONNECTS.has(declared)
      ? localNoteWarnings(localState, "connect", commandsFor)
      : [];
  if (
    blockId !== MEMORY_BLOCK ||
    !readsProjectNotes(declared, input, result, inProject)
  )
    return [];
  let connected: boolean;
  try {
    connected =
      cloudBinding(root, privateLocation(env), undefined, stateRoot).kind ===
      "bound";
  } catch {
    connected = true;
  }
  return connected ? [localReadWarning(declared, commandsFor)] : [];
}

/** The cloud's envelope for a bound project's served operation; undefined when the local runtime should run. */
export async function selectCloud(
  deps: CloudAuthorityDeps,
  runtime: Pick<Runtime, "preflight" | "deadline">,
  request: InvocationRequest,
  declaredOp?: string,
  blockId?: string,
  invoked: InvokeOptions = {},
): Promise<ResultEnvelope | undefined> {
  deps.signal?.throwIfAborted();
  if (blockId === "forge/work") admitPrClose(deps, declaredOp, request.input);
  const location = privateLocation(deps.env);
  const home = homeOrDeviceRoot(deps.env);
  const binding = () => projectBinding(deps);
  if (isDispatch(blockId, declaredOp) && binding().kind === "unbound")
    throw noDispatchBinding();
  let flight: ReturnType<Runtime["preflight"]>;
  let accepted: InvocationRequest | undefined;
  try {
    // Stop has a cloud dry-run contract; the local runtime has none. All other checks still run.
    const dryStop =
      request.dryRun === true &&
      declaredOp === "lane.stop" &&
      binding().kind === "bound";
    flight = runtime.preflight(
      dryStop ? { ...request, dryRun: false } : request,
      (valid) => (accepted = valid),
    );
  } catch (refused) {
    // An unbound project lets the runtime refuse it. A bound one never reaches the local runtime, even
    // if a later preflight there would pass, so it gets the envelope the runtime gives that refusal.
    if (binding().kind === "unbound") return undefined;
    return failureEnvelope(accepted, refused);
  }
  const { block, operation } = flight;
  const declared = operation.declaredOp;
  const route = cloudRoute(block.manifest.id, declared, request.input, binding);
  if (route === "local") return undefined;
  const bound = binding();
  if (bound.kind === "unbound") {
    if (
      blockId === MEMORY_BLOCK &&
      (declared === "memory.show" || declared === "memory.propose-forget")
    )
      throw fail(
        "UNAVAILABLE",
        "Connect this project before using source=shared.",
      );
    return undefined;
  }
  deps.scope(flight.context);
  if (route === "coordinator") {
    if (!block.shipped) throw notServed(declared);
    const refusal = unserved(declared, request.input);
    if (refusal) throw refusal;
    if (!deps.coordinate)
      throw fail("UNAVAILABLE", "Device lane coordinator is not assembled.");
    const result = await deps.coordinate(flight, bound);
    if (!block.validate(operation.declaration.output, result))
      throw fail("OUTPUT_INVALID", "Invalid lane coordinator result.");
    return { ok: true, op: request.op, status: "OK", result, warnings: [] };
  }
  if (route !== "cloud") throw route;
  // Only stop may forward a dry run, and its original flag must reach the cloud.
  if (request.dryRun === true && declared !== "lane.stop") refuseDryRun();
  const refusal = unserved(declared, request.input);
  if (refusal) throw refusal;
  const references = request.input as
    | { id?: unknown; parent?: unknown; dependsOn?: unknown; target?: unknown }
    | undefined;
  const localId = [
    references?.id,
    references?.parent,
    references?.dependsOn,
    declared === "issue.dep" ? references?.target : undefined,
  ]
    .flat()
    .find(
      (value): value is string =>
        typeof value === "string" && /^Q[1-9]\d*$/.test(value),
    );
  if (
    declared.startsWith("issue.") &&
    localId !== undefined &&
    offlineViews(openCloudFiles(location, deps.cloud?.security, {}))
  )
    throw fail(
      "INPUT_INVALID",
      localId + " is not at Home yet. Run `forge remote edits`.",
    );
  let prefixHint: string | undefined;
  if (declared === "issue.show") {
    const { checkConnectedIssueId } = await import("./issue-ids.ts");
    prefixHint = checkConnectedIssueId(
      (request.input as { id: string }).id,
      deps.issuePrefix,
    );
  }
  const checkpoint = declared === "issue.checkpoint";
  const resume = declared === "issue.resume";
  if ((checkpoint || resume) && !block.shipped) throw notServed(declared);
  if (resume && !(request.input as { id?: string }).id)
    throw fail("INPUT_INVALID", "Use forge issue resume <id> on the home.");
  const comment = checkpoint
    ? (await import("./home-checkpoint.ts")).checkpointComment(request.input)
    : undefined;
  const isPreflight = declared === "issue.preflight";
  if (isPreflight)
    (await loadProjectPreflight()).requirePreflightProject(
      (request.input as { project?: string }).project,
      bound.project,
      bound.identity,
    );
  const isMemory = block.manifest.id === MEMORY_BLOCK;
  if (isMemory && !block.shipped) throw notServed(declared);
  const memory = isMemory
    ? memoryCall(declared, request.input, flight.config, bound)
    : undefined;
  if (memory?.emptyDecisionPage)
    return {
      ok: true,
      op: request.op,
      status: "OK",
      result: { decisions: [], truncated: false },
      warnings: [],
    };
  let device: string | undefined;
  try {
    device =
      deps.env.FORGE_DEVICE_ID?.trim() ||
      nodeDeviceIdentity(deps.deviceRoot).read();
  } catch {
    device = undefined;
  }
  if (device === undefined)
    throw fail(
      "CONTEXT_MISSING",
      "A cloud-bound project needs this machine's device identity. Check FORGE_DEVICE_ROOT, run forge auth login or set FORGE_DEVICE_ID.",
    );
  const { origin, project, identity } = bound;
  const named = request.context.device?.id;
  // A supplied device must be this machine: its device root, or an id in the same wire form.
  if (
    named !== undefined &&
    named !== deps.deviceRoot &&
    wireDeviceId(named) !== wireDeviceId(device)
  )
    throw fail("AUTH_DEVICE_MISMATCH", "This session is not on this machine.");
  const {
    fetch,
    now,
    security,
    process: cloudProcess,
    platform,
    handles,
  } = deps.cloud ?? {};
  const clockNow = now ?? Date.now;
  const labelOrder =
    declared === "issue.ready"
      ? (flight.config as { labelOrder?: readonly string[] } | undefined)
          ?.labelOrder
      : undefined;
  const ranked = !!labelOrder?.length;
  const cacheInput = ranked ? [request.input, labelOrder] : request.input;
  const orderWarnings =
    ranked && !(await loadHttp()).readyOrderHeader(labelOrder)
      ? [
          {
            code: "LABEL_ORDER_TOO_LONG",
            message:
              "The configured label order is too long, so the server uses its stored order.",
          },
        ]
      : [];
  const continuation =
    declared === "issue.list" &&
    (request.input as { after?: unknown })?.after !== undefined;
  const cacheWarnings: Warning[] = [];
  const views = invoked.cacheReplies
    ? offlineViews(openCloudFiles(location, security, {}))
    : undefined;
  let viewer: { id: string; device: string } | undefined;
  const present = async (answer: ResultEnvelope) =>
    viewer && !isIntentRequest(request.requestId)
      ? (await import("./comment-views.ts")).present(
          deps.deviceRoot,
          { ...bound, tokenId: viewer.id, device: viewer.device },
          declared,
          request.input,
          answer,
        )
      : answer;
  const fallback =
    views &&
    (declared === "issue.list" ||
      declared === "issue.show" ||
      declared === "issue.comments");
  const cacheable =
    !continuation &&
    (fallback || CACHED_READS.has(declared)) &&
    invoked.cacheReplies === true;
  const legacyCut = (value: unknown) =>
    declared === "issue.list" &&
    (value as { truncated?: boolean })?.truncated === true &&
    !(value as { next?: string }).next;
  const invalidates = INVALIDATING_WRITES.has(declared);
  const cacheUnavailable = () => {
    if (!cacheWarnings.some((w) => w.code === "CLOUD_REPLY_CACHE_UNAVAILABLE"))
      cacheWarnings.push({
        code: "CLOUD_REPLY_CACHE_UNAVAILABLE",
        message:
          "The local reply cache is unavailable, so this answer comes straight from the cloud.",
      });
  };
  deps.signal?.throwIfAborted();
  let session: ReplyCacheSession | undefined;
  const openSession = async (create: boolean) =>
    (await loadReplyCache()).replyCacheSession(
      location,
      { origin, identity, project },
      security,
      create,
      cacheUnavailable,
    );
  let wakeSaved: (() => Promise<boolean>) | undefined;
  try {
    if (cacheable || invalidates) session = await openSession(cacheable);
    const valid = (value: unknown) =>
      block.validate(
        operation.declaration.output,
        memory ? memory.answer(value) : value,
      );
    const flags = request.input as { check?: boolean; dryRun?: boolean };
    const credentials = cloudCredentialStore(
      openCloudFiles(location, security, {}),
      {
        root: deps.root,
        home: home!,
        env: deps.env,
        ...(cloudProcess === undefined ? {} : { process: cloudProcess }),
        ...(platform === undefined ? {} : { platform }),
        ...(handles === undefined ? {} : { handles }),
      },
      {
        renewal: {
          root: deps.deviceRoot,
          mayWrite:
            !request.dryRun &&
            !flags?.check &&
            !flags?.dryRun &&
            (isMemory || invalidates) &&
            operation.declaration.effects.some((e) => e.endsWith(":write")),
          ...(fetch ? { fetch } : {}),
          warn: (message) => {
            if (
              !orderWarnings.some(
                (warning) =>
                  warning.code === "DEVICE_RENEWAL_FAILED" &&
                  warning.message === message,
              )
            )
              orderWarnings.push({ code: "DEVICE_RENEWAL_FAILED", message });
          },
        },
      },
    );
    const startRefresher = (pending = false) => {
      const launch = refresherOptions(deps);
      if (
        deps.env[CLOUD_REPLY_REFRESH_DISABLE_ENV] === "1" ||
        (!pending && (!cacheable || session === undefined)) ||
        home === undefined ||
        launch === undefined
      )
        return;
      let bound: readonly ReplyCacheKey[] = [{ origin, identity, project }];
      try {
        const forOrigin = credentials.boundForOrigin(origin);
        if (forOrigin.length > 0) bound = forOrigin;
      } catch {
        bound = [{ origin, identity, project }];
      }
      if (
        !bound.some(
          (candidate) =>
            candidate.identity === identity && candidate.project === project,
        )
      )
        bound = [...bound, { origin, identity, project }];
      const options = {
        key: { origin, identity, project },
        projects: bound,
        home,
        device,
        cwd: deps.root,
        env: deps.env,
        ...(!pending && session ? { session } : {}),
        ...launch,
      };
      if (!pending) {
        startCloudReplyRefresher(options);
        return;
      }
      if (!reserveWake(deps.deviceRoot, options.key, clockNow())) return;
      return launchRefresher(options);
    };
    wakeSaved = () => startRefresher(true) ?? Promise.resolve(false);
    if (views) await restore(deps.deviceRoot).catch(() => undefined);
    const waking =
      views && commandsPending(deps.deviceRoot, { origin, project });
    if (waking) void startRefresher(true);
    const key = { origin, identity, project };
    if (views && (cacheable || continuation)) {
      try {
        viewer = await resolveCredential(credentials, key, clockNow());
      } catch (error) {
        if (!(
          error instanceof ForgeFailure && error.error.code === "AUTH_EXPIRED"
        ))
          throw error;
        const saved = credentials.lookup(key, -Infinity);
        if (!saved || !(saved.renewal?.pending ?? credentials.pending?.(key)))
          throw error;
        viewer = saved;
      }
    }
    const checkViewer = (entry = credentials.lookup(key, -Infinity)) => {
      if (viewer && (entry?.id !== viewer.id || entry.device !== viewer.device))
        throw fail("AUTH_REQUIRED", "The sign-in changed. Retry the read.");
      return entry;
    };
    const copyKey =
      fallback && viewer
        ? canonicalJson([viewer.id, viewer.device, declared, cacheInput])
        : undefined;
    if (cacheable && !fallback && session !== undefined) {
      const readAt = clockNow();
      const hit = session.hit(
        declared,
        canonicalJson(cacheInput),
        valid,
        readAt,
      );
      const age = hit === undefined ? -1 : readAt - hit.fetchedAt;
      if (
        hit !== undefined &&
        !legacyCut(hit.result) &&
        age >= 0 &&
        age < CLOUD_REPLY_FRESH_MS
      ) {
        if (!viewer) await resolveCredential(credentials, key, clockNow());
        if (!waking) void startRefresher();
        return present({
          ok: true,
          op: request.op,
          status: "OK",
          result: hit.result,
          warnings: [
            {
              code: "CLOUD_REPLY_CACHED",
              message: `Served from the local reply cache with no cloud request; the cloud answer is ${age} ms old.`,
            },
            ...orderWarnings,
            ...cacheWarnings.map((warning) => ({
              ...warning,
              message:
                "The local reply cache is unavailable for background refresh, so this answer came from the local cache.",
            })),
          ],
        });
      }
    }
    deps.signal?.throwIfAborted();
    const [
      { createCloudHttp, cloudConnectionFailure },
      { createCloudLeaseClient, cloudCommandPolicy, invalidCloudInput },
    ] = await Promise.all([loadHttp(), loadLeaseClient()]);
    const budget = runtime.deadline(operation);
    const deadline = AbortSignal.timeout(budget.remaining());
    const signal = deps.signal
      ? AbortSignal.any([deps.signal, deadline])
      : deadline;
    const http = createCloudHttp({
      commandPolicy: cloudCommandPolicy,
      offlineEdits: !!views,
      origin,
      project,
      ...(fetch ? { fetch } : {}),
      ...(deps.localFallback ? { timeoutMs: CLOUD_REPLY_FRESH_MS } : {}),
    });
    const issueWrite =
      checkpoint || declared === "issue.create" || declared === "issue.comment";
    const { leaseGeneration: _generation, ...withoutGeneration } =
      request.context;
    const invalidations = session === undefined ? -1 : session.invalidations();
    const startedAt = clockNow();
    let result: Record<string, unknown> | undefined;
    let sent = false;
    let connection: ReturnType<typeof cloudConnectionFailure>;
    let edit:
      | Awaited<ReturnType<typeof import("./comment-admission.ts").admitEdit>>
      | undefined;
    let refused = false;
    const cursor: { last?: number; matched?: boolean } = {};
    let pending: Awaited<ReturnType<typeof pendingWrite>>;
    let offDeadline = () => {};
    const expired = new Promise<never>((_resolve, reject) => {
      deadline.throwIfAborted();
      offDeadline = onAbort(deadline, () => reject(deadline.reason as Error));
    });
    try {
      const credential =
        (issueWrite ||
          (memory &&
            (declared === "memory.add" || declared === "decision.propose"))) &&
        !request.dryRun &&
        !isIntentRequest(request.requestId)
          ? await Promise.race([
              resolveCredential(credentials, key, clockNow()),
              expired,
            ])
          : undefined;
      signal.throwIfAborted();
      const saving =
        declared === "issue.comment" || declared === "issue.create"
          ? await import("./comment-admission.ts")
          : undefined;
      const admission =
        credential &&
        saving &&
        wireDeviceId(device) === credential.device &&
        request.context.session &&
        (!request.context.session.device ||
          wireDeviceId(request.context.session.device) === credential.device)
          ? saving
          : undefined;
      const files = credential ? openCloudFiles(location, security) : undefined;
      const command = { ...request, op: declared };
      const enabled =
        admission && (views || admission.enabled(files!, cacheWarnings));
      const seen = await saving?.unresolved(
        deps.deviceRoot,
        http,
        command,
        enabled ? null : undefined,
        undefined,
        enabled ? undefined : cursor,
      );
      const target = enabled
        ? await admission.destination(files!, http, credential!, signal)
        : undefined;
      const reserve = async (enqueue?: () => void) => {
        pending = credential
          ? await pendingWrite(
              files!,
              issueWrite
                ? [key, declared, request.input, request.context.session?.id]
                : [key, declared, request.input],
              request.context,
              credential,
              request.requestId,
              clockNow(),
              cacheWarnings,
              signal,
              issueWrite,
              target ? enqueue : undefined,
              !!enabled,
            )
          : undefined;
        if (pending && saving && !enabled) {
          cursor.last ??= 0;
          await saving.unresolved(
            deps.deviceRoot,
            http,
            command,
            undefined,
            undefined,
            cursor,
          );
        }
        return pending !== null;
      };
      if (enabled && admission && credential) {
        edit = await admission.reserveEdit(
          deps.deviceRoot,
          target,
          http,
          credential,
          command,
          clockNow(),
          signal,
          (input) => block.validate(operation.declaration.input, input),
          seen,
          reserve,
        );
      } else await Promise.race([reserve(), expired]);
      if (issueWrite && credential && !pending && !edit) {
        signal.throwIfAborted();
        budget.remaining();
        throw new ForgeFailure({
          code: "UNAVAILABLE",
          retry: "never",
          message: `Forge couldn't read or update its recovery record, or the record is full. Nothing was sent. If an earlier attempt may have succeeded, check ${deps.commandsFor?.("issue.list")[0] ?? "forge issue list"} or ${deps.commandsFor?.("issue.comments")[0] ?? "forge issue comments"} --id <id>. A new intent_id in --input runs the command without the recovery record.`,
        });
      }
      if (views && credential) viewer = credential;
      const readStore: typeof credentials =
        viewer && !credential
          ? {
              ...credentials,
              lookup: (key, now) => {
                const entry = credentials.lookup(key, now);
                return entry && checkViewer(entry);
              },
              async renew(key, now) {
                const entry = await credentials.renew?.(key, now);
                return entry && checkViewer(entry);
              },
              pending: () =>
                checkViewer()?.renewal?.pending ?? credentials.pending?.(key),
            }
          : credentials;
      const client = createCloudLeaseClient({
        key,
        credentials: credential ? { lookup: () => credential } : readStore,
        now: clockNow,
        http: {
          ...http,
          command: (...args) => {
            signal.throwIfAborted();
            budget.remaining();
            const wasSent = sent;
            if (!checkpoint || args[1].op === "issue.comment") sent = true;
            const response = edit
              ? http
                  .command(args[0], { ...args[1], guard: edit.guard }, args[2])
                  .then((answer) => {
                    refused =
                      answer.kind === "refused" &&
                      !["UNAVAILABLE", "INTERNAL"].includes(answer.code);
                    return answer;
                  })
              : http.command(...args);
            return response.catch((error: unknown) => {
              connection = cloudConnectionFailure(error);
              if (connection === "refused") sent = wasSent;
              throw error;
            });
          },
        },
        signal,
      });
      const validate = (schema: string, value: unknown) =>
        block.validate("schemas/" + schema, value);
      const read = (
        op: string,
        input: Record<string, unknown>,
        schema: string,
      ) =>
        client.command(
          {
            op,
            input,
            requestId: request.requestId,
            context: { ...withoutGeneration, device: { id: device } },
          },
          (value) => validate(schema, value),
        );
      if (checkpoint && !pending?.recovered) {
        const { requireClaim } = await import("./home-checkpoint.ts");
        await Promise.race([
          requireClaim(read, request, device, clockNow),
          expired,
        ]);
      }
      if (resume) {
        const { homeResume } = await import("./home-checkpoint.ts");
        result = await Promise.race([
          homeResume(
            read,
            (request.input as { id: string }).id,
            validate,
            clockNow,
            cacheWarnings,
          ),
          expired,
        ]);
        if (!valid(result))
          throw fail("OUTPUT_INVALID", "Invalid issue resume result.");
      } else if (declared === "issue.tree" || declared === "issue.lint") {
        if (!block.shipped) throw notServed(declared);
        const { homeIssues } = await import("./home-issues.ts");
        result = await Promise.race([
          homeIssues(
            declared,
            request.input,
            flight.config,
            async (input) =>
              (await client.command(
                {
                  requestId: request.requestId,
                  op: "issue.list",
                  input,
                  context: { ...request.context, device: { id: device } },
                },
                (value) => validateListItemsOutput(value).ok,
              )) as unknown as ListItemsOutput,
            async (id) =>
              (await client.command(
                {
                  requestId: request.requestId,
                  op: "issue.show",
                  input: { id },
                  context: { ...request.context, device: { id: device } },
                },
                (value) => validateTrackerItem(value).ok,
              )) as unknown as TrackerItem,
          ),
          expired,
        ]);
        if (!valid(result))
          throw fail("OUTPUT_INVALID", "Invalid issue analysis result.");
        encodeOutput(result, DEFAULT_RUNTIME_LIMITS);
      } else
        result = await Promise.race([
          client.command(
            {
              ...(issueWrite && pending?.recovered
                ? { replayOnly: true as const }
                : {}),
              requestId:
                pending?.requestId ?? edit?.requestId ?? request.requestId,
              op: checkpoint ? "issue.comment" : declared,
              ...(ranked ? { labelOrder } : {}),
              input:
                comment ??
                (memory ? memory.input : isPreflight ? {} : request.input),
              ...(request.dryRun === true ? { dryRun: true } : {}),
              context: {
                ...(edit
                  ? edit.context
                  : checkpoint || isMemory || isDispatch(blockId, declared)
                    ? withoutGeneration
                    : request.context),
                ...(edit ? {} : { device: { id: device } }),
              },
            },
            valid,
          ),
          expired,
        ]);
      budget.remaining();
    } catch (error) {
      if (!result)
        edit?.finish((sent || connection === "refused") && !refused, error);
      if (
        fallback &&
        !deps.signal?.aborted &&
        (connection || (sent && deadline.aborted))
      ) {
        const { unavailableCopy } = await import("./comment-views.ts");
        checkViewer();
        const now = clockNow();
        const copy = copyKey && session?.hit("offline", copyKey, valid, now);
        return present(
          unavailableCopy(
            request.op,
            copy && copy.fetchedAt <= now ? copy : undefined,
            now,
            cacheWarnings,
          ),
        );
      }
      if (
        prefixHint &&
        error instanceof ForgeFailure &&
        error.error.code === "INPUT_INVALID" &&
        error.error.message === invalidCloudInput
      )
        throw new ForgeFailure(
          { ...error.error, message: prefixHint },
          error.reasonId,
        );
      if (
        issueWrite &&
        pending?.recovered &&
        error instanceof ForgeFailure &&
        ["INPUT_CONFLICT", "INPUT_INVALID"].includes(error.error.code)
      )
        throw new ForgeFailure({
          code: "INPUT_CONFLICT",
          retry: "reconcile_first",
          message: `The earlier write outcome is unknown. Check ${deps.commandsFor?.("issue.list")[0] ?? "forge issue list"} or ${deps.commandsFor?.("issue.comments")[0] ?? "forge issue comments"} --id <id> before using a new intent_id.`,
        });
      if (
        pending &&
        !pending.recovered &&
        (!sent ||
          (error instanceof ForgeFailure &&
            [
              ...(issueWrite
                ? [
                    "INPUT_CONFLICT",
                    "NOT_FOUND",
                    "QUOTA_EXHAUSTED",
                    "STORAGE_LIMIT_EXCEEDED",
                  ]
                : []),
              "RATE_LIMITED",
              "AUTH_REQUIRED",
              "AUTH_INVALID",
              "AUTH_EXPIRED",
              "AUTH_FORBIDDEN",
              "INPUT_INVALID",
            ].includes(error.error.code)))
      )
        await pending.clear(
          (issueWrite && sent) || cursor.matched ? undefined : "unconfirmed",
        );
      if (
        connection &&
        error instanceof ForgeFailure &&
        error.error.code === "UNAVAILABLE"
      ) {
        if (declared.endsWith(".show")) throw new ForgeFailure(homeUnreachable);
        if (!pending?.recovered && !sent) {
          if (checkpoint || operation.declaration.context === "leased")
            throw new ForgeFailure(liveClaimUnavailable);
          if (declared === "issue.comment")
            throw new ForgeFailure(homeUnreachable);
        }
      }
      if (
        !(deadline.aborted && signal.reason === deadline.reason) &&
        !(
          error instanceof ForgeFailure &&
          error.error.code === "INVOCATION_TIMEOUT"
        )
      )
        throw error;
      const retry = sent ? cloudCommandPolicy(declared).retry : "never";
      const timeout = new ForgeFailure({
        code: "INVOCATION_TIMEOUT",
        retry,
        message:
          budget.message() +
          (retry === "reconcile_first"
            ? " The outcome is unknown. Reconcile before retrying."
            : ""),
      });
      if (memory && (!sent || cacheWarnings.length))
        return {
          ...failureEnvelope(
            request,
            sent ? memory.failed(timeout) : timeout,
            retry === "reconcile_first",
          ),
          warnings: cacheWarnings,
        };
      throw timeout;
    } finally {
      offDeadline();
      if (edit) {
        try {
          await edit.close();
        } catch {
          cacheWarnings.push({
            code: "WRITE_RECOVERY_OFF",
            message:
              "Forge could not update the local recovery record. Review waiting edits with forge remote edits.",
          });
        }
      }
    }
    if (legacyCut(result))
      cacheWarnings.push({
        code: "ISSUE_LIST_CURSOR_UNAVAILABLE",
        message:
          "This home returned a partial issue list without a cursor. Upgrade the home to continue.",
      });
    cacheWarnings.push(...orderWarnings);
    const saved = pending;
    if (saved) await confirmWrite((outcome) => saved.clear(outcome));
    if (edit) {
      const delivered = edit;
      await confirmWrite(async () => {
        try {
          await delivered.clear();
        } catch {
          process.stderr.write(
            "WRITE_RECOVERY_OFF: The write succeeded, but Forge couldn't clear its recovery record. Review waiting edits with forge remote edits.\n",
          );
        }
      });
    }
    if (saved?.recovered || edit?.recovered)
      cacheWarnings.push({
        code: "WRITE_RECOVERED",
        message: edit?.recovered
          ? declared === "issue.comment"
            ? "Delivered the saved comment."
            : "Delivered the saved issue."
          : !issueWrite
            ? "Recovered an earlier unconfirmed write."
            : "Returned the earlier unconfirmed write. No new write was made. For a deliberate second copy, include a new intent_id with the original fields in --input JSON.",
      });
    if (viewer && (cacheable || continuation)) checkViewer();
    if (cacheable && session !== undefined) {
      session.store(
        declared,
        canonicalJson(cacheInput),
        result,
        startedAt,
        clockNow(),
        invalidations,
      );
      if (copyKey)
        session.store(
          "offline",
          copyKey,
          result,
          startedAt,
          clockNow(),
          invalidations,
        );
      if (!waking) void startRefresher();
    }
    return present({
      ok: true,
      op: request.op,
      status: "OK",
      result: memory ? memory.answer(result) : result,
      warnings:
        memory && !declared.startsWith("decision.")
          ? declared === "memory.show"
            ? [
                {
                  code: "MEMORY_SHARED",
                  message:
                    "This is the shared note. Omit --source shared to read the copy on this device.",
                },
                ...(await localNoteWarnings(
                  deps.localState,
                  "answer",
                  deps.commandsFor,
                )),
              ]
            : [
                ...cacheWarnings,
                ...(await localNoteWarnings(
                  deps.localState,
                  "answer",
                  deps.commandsFor,
                )),
              ]
          : cacheWarnings,
    });
  } catch (error) {
    if (error instanceof ForgeFailure && error.error.code.startsWith("AUTH_")) {
      if (views) session ??= await openSession(false);
      session?.revoke();
    }
    if (
      error instanceof ForgeFailure &&
      error.error.observed &&
      error instanceof (await import("./comment-admission.ts")).SavedEdit
    )
      return {
        ok: false,
        status: "INCOMPLETE",
        op: request.op,
        error:
          !error.paused && (await wakeSaved?.())
            ? error.automatic()
            : error.error,
        warnings: cacheWarnings,
      };
    if (memory && cacheWarnings.length)
      return {
        ...failureEnvelope(request, memory.failed(error)),
        warnings: cacheWarnings,
      };
    if (
      error instanceof ForgeFailure &&
      !(error instanceof CloudCommandFailure) &&
      cacheWarnings.some((w) => w.code === "UNAVAILABLE")
    )
      return { ...failureEnvelope(request, error), warnings: cacheWarnings };
    if (!(error instanceof CloudCommandFailure))
      throw memory ? memory.failed(error) : error;
    return {
      ...failureEnvelope(request, error),
      result: error.result,
      warnings: cacheWarnings,
    };
  } finally {
    if (session !== undefined) {
      if (invalidates) session.invalidate();
      session.close();
    }
  }
}
