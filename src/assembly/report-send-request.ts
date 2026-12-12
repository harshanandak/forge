import { createReportSenderLauncher } from "./report-sender-launch.ts";
import { sharingSendable } from "./report-sharing-migration.ts";
import { sharingSnapshot } from "./report-sharing-observations.ts";
import { validClockDay } from "./report-sharing-clock.ts";
import { reportSuppressors } from "./report-suppressors.ts";
import { LocalState } from "./state.ts";

export const REPORT_SEND_THROTTLE_MS = 30_000;

export type ReportSendEnv = Readonly<Record<string, string | undefined>>;

export type ReportSenderLaunch = (
  deviceRoot: string,
  env: ReportSendEnv,
  signal?: AbortSignal,
) => boolean | Promise<boolean>;

export type ReportSendable = (
  signal?: AbortSignal,
) => boolean | Promise<boolean>;

export interface ReportSenderHookOptions {
  readonly launch?: ReportSenderLaunch;
  readonly sendable?: ReportSendable;
  readonly monotonic?: () => number;
  readonly now?: () => number;
  readonly platform?: string;
  readonly env?: ReportSendEnv;
  readonly supported?: boolean | (() => boolean);
}

export interface ReportSendRequestInput {
  readonly ok: boolean;
  readonly committed: boolean;
  readonly excluded: boolean;
  readonly dryRun?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ReportSendRequester {
  request(input: ReportSendRequestInput): Promise<void>;
}

interface SendableDeps {
  readonly deviceRoot: string;
  readonly env: ReportSendEnv;
  readonly platform?: string;
  readonly now?: () => number;
  readonly supported?: boolean | (() => boolean);
}

function supportedRuntime(): boolean {
  if (process.versions.bun !== undefined) return false;
  const match = /^(\d+)\.(\d+)\.\d+$/u.exec(process.versions.node);
  const major = Number(match?.[1]);
  const minor = Number(match?.[2]);
  return major >= 26 || (major === 24 && minor >= 15);
}

function runtimeSupported(
  supported: boolean | (() => boolean) | undefined,
): boolean {
  if (typeof supported === "boolean") return supported;
  if (typeof supported === "function") {
    try {
      return supported();
    } catch {
      return false;
    }
  }
  return supportedRuntime();
}

function suppressed(env: ReportSendEnv, platform: string): boolean {
  const suppressors = reportSuppressors(env, platform);
  return (
    suppressors.DO_NOT_TRACK === "1" ||
    suppressors.FORGE_REPORTS_DEBUG === "1" ||
    suppressors.FORGE_NO_TELEMETRY === "1"
  );
}

async function openSharingSnapshot(
  deps: SendableDeps,
  platform: string,
  signal?: AbortSignal,
) {
  const state = LocalState.deviceRecords(deps.deviceRoot, true);
  try {
    const owner = await state.open(false, signal, true);
    if (!owner || !sharingSendable(owner)) return undefined;
    const suppressors = reportSuppressors(deps.env, platform);
    const now = deps.now ?? Date.now;
    return sharingSnapshot(owner, suppressors, now());
  } finally {
    await state.close().catch(() => undefined);
  }
}

function clockAllows(snapshot: ReturnType<typeof sharingSnapshot>): boolean {
  if (!snapshot.enabled) return false;
  if (snapshot.clock === undefined) return false;
  if (snapshot.clock.bootstrapped) return false;
  if (!validClockDay(snapshot.day)) return false;
  return snapshot.day >= snapshot.clock.value.day;
}

export function createReportSharingSendable(
  deps: SendableDeps,
): ReportSendable {
  const platform = deps.platform ?? process.platform;
  return async (signal?: AbortSignal) => {
    try {
      if (platform === "win32") return false;
      if (suppressed(deps.env, platform)) return false;
      if (!runtimeSupported(deps.supported)) return false;
      const snapshot = await openSharingSnapshot(deps, platform, signal);
      return snapshot !== undefined && clockAllows(snapshot);
    } catch {
      return false;
    }
  };
}

function cleanEnv(env: ReportSendEnv): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) clean[key] = value;
  }
  return clean;
}

interface SendThrottle {
  throttled(): boolean;
  mark(): void;
}

function createSendThrottle(monotonic: () => number): SendThrottle {
  let lastAttempt: number | undefined;
  return {
    throttled: () =>
      lastAttempt !== undefined &&
      monotonic() - lastAttempt < REPORT_SEND_THROTTLE_MS,
    mark: () => {
      lastAttempt = monotonic();
    },
  };
}

async function launchSafely(
  launch: ReportSenderLaunch,
  deviceRoot: string,
  env: ReportSendEnv,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await launch(deviceRoot, env, signal);
  } catch {
    return;
  }
}

export function createReportSendRequester(
  deps: SendableDeps & ReportSenderHookOptions,
): ReportSendRequester {
  const monotonic = deps.monotonic ?? (() => performance.now());
  const sendable =
    deps.sendable ??
    createReportSharingSendable({
      deviceRoot: deps.deviceRoot,
      env: deps.env,
      ...(deps.platform === undefined ? {} : { platform: deps.platform }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.supported === undefined ? {} : { supported: deps.supported }),
    });
  const launcher =
    deps.launch === undefined ? createReportSenderLauncher() : undefined;
  const launch: ReportSenderLaunch =
    deps.launch ??
    ((deviceRoot, env, signal) =>
      launcher!.launch(deviceRoot, cleanEnv(env), signal));
  const throttle = createSendThrottle(monotonic);
  const platform = deps.platform ?? process.platform;
  return {
    async request(input) {
      try {
        if (!input.ok || !input.committed || input.excluded) return;
        if (input.dryRun === true) return;
        if (input.signal?.aborted) return;
        if (platform === "win32") return;
        if (!runtimeSupported(deps.supported)) return;
        if (throttle.throttled()) return;
        if (!(await sendable(input.signal))) return;
        if (input.signal?.aborted) return;
        if (!(await sendable(input.signal))) return;
        if (input.signal?.aborted) return;
        if (throttle.throttled()) return;
        throttle.mark();
        await launchSafely(launch, deps.deviceRoot, deps.env, input.signal);
      } catch {
        return;
      }
    },
  };
}
