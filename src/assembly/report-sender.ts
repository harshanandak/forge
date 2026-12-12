import { createReportPost } from "../adapters/http/report-post.ts";
import type { StateOwner } from "../core/state/index.ts";
import { REPORT_POST_TIMEOUT_MS, type HttpPost } from "../ports/http-post.ts";
import {
  recordOutcome,
  releaseSendSession,
  reserveAttempt,
} from "./report-delivery.ts";
import { deliverFrozenReport } from "./report-delivery-http.ts";
import {
  prepareSendSession,
  type SendSession,
} from "./report-delivery-state.ts";
import {
  LEGACY_SHARING_NAMESPACE,
  retireLegacySharing,
  sharingSendable,
} from "./report-sharing-migration.ts";
import { SHARING_NAMESPACE, SHARING_ORIGIN } from "./report-sharing.ts";
import { reportSuppressors } from "./report-suppressors.ts";
import { LocalState, openPrivateDeviceRoot } from "./state.ts";

export const REPORT_SENDER_DEADLINE_MS = 8_000;
export const REPORT_SENDER_REQUEST_TIMEOUT_MS: number = REPORT_POST_TIMEOUT_MS;

function supportedRuntime(): boolean {
  const match = /^(\d+)\.(\d+)\.\d+$/u.exec(process.versions.node);
  const major = Number(match?.[1]);
  const minor = Number(match?.[2]);
  return major >= 26 || (major === 24 && minor >= 15);
}

function retryJitter(digest: string): number {
  const value = Number.parseInt(digest.slice(0, 2), 16);
  return Number.isFinite(value) ? (value / 255) * 0.1 : 0;
}

function releaseSession(owner: StateOwner, session: SendSession): boolean {
  const policy = owner.get(SHARING_NAMESPACE, "policy");
  const sender = owner.get(SHARING_NAMESPACE, "sender");
  if (!policy || !sender) return releaseSendSession(owner, session);
  return releaseSendSession(owner, session, {
    policyRevision: policy.revision,
    senderRevision: sender.revision,
  });
}

async function openSenderWriter(
  deviceRoot: string,
  signal: AbortSignal,
): Promise<{ state: LocalState; owner: StateOwner } | undefined> {
  const state = LocalState.deviceRecords(deviceRoot);
  const owner = await state.open(true, signal, true);
  if (!owner) {
    await state.close().catch(() => undefined);
    return undefined;
  }
  return { state, owner };
}

export function parseReportSenderArgv(
  argv: readonly string[],
): string | undefined {
  return argv.length === 1 ? argv[0] : undefined;
}

export interface ReportSenderOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: string;
  readonly now?: number;
  readonly post?: HttpPost;
  readonly signal?: AbortSignal;
}

export async function runReportSender(
  deviceRoot: string,
  options: ReportSenderOptions = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const suppressors = reportSuppressors(env, platform);
  if (
    suppressors.DO_NOT_TRACK === "1" ||
    suppressors.FORGE_REPORTS_DEBUG === "1" ||
    suppressors.FORGE_NO_TELEMETRY === "1"
  )
    return false;
  if (!supportedRuntime()) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, REPORT_SENDER_DEADLINE_MS);
  timer.unref();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  let device: ReturnType<typeof openPrivateDeviceRoot> | undefined;
  let state: LocalState | undefined;
  let owner: StateOwner | undefined;
  let session: SendSession | undefined;
  try {
    signal.throwIfAborted();
    device = openPrivateDeviceRoot(deviceRoot);
    const readerState = LocalState.deviceRecords(device.root, true);
    let live = false;
    let sendable = false;
    try {
      const readerOwner = await readerState.open(false, signal, true);
      if (!readerOwner) return false;
      live =
        readerOwner.namespaceRetirement(LEGACY_SHARING_NAMESPACE).status ===
        "live";
      sendable = sharingSendable(readerOwner);
    } finally {
      await readerState.close().catch(() => undefined);
    }
    signal.throwIfAborted();
    if (!live && !sendable) return false;
    const opened = await openSenderWriter(device.root, signal);
    if (!opened) return false;
    state = opened.state;
    owner = opened.owner;
    signal.throwIfAborted();
    if (live) retireLegacySharing(owner);
    if (!sharingSendable(owner)) return false;
    const now = options.now ?? Date.now();
    session = await prepareSendSession(owner, { now, dnt: suppressors });
    if (!session) return false;
    signal.throwIfAborted();
    if (!reserveAttempt(owner, session, now)) return false;
    const post =
      options.post ??
      createReportPost({
        origin: SHARING_ORIGIN,
        timeoutMs: REPORT_SENDER_REQUEST_TIMEOUT_MS,
      });
    const outcome = await deliverFrozenReport(owner, session, post, {
      now,
      suppressors,
      signal,
    });
    if (outcome.kind === "stale") {
      session = undefined;
      return false;
    }
    return recordOutcome(owner, session, outcome, {
      now,
      jitter: retryJitter(session.frozen.digest),
    });
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    if (session && owner) {
      try {
        releaseSession(owner, session);
      } catch {
        session = undefined;
      }
    }
    if (state) {
      try {
        await state.close();
      } catch {
        state = undefined;
      }
    }
    device?.close();
  }
}
