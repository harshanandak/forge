import { isAbsolute, join } from "node:path";
import { resolveIn } from "../adapters/fs/index.ts";
import type { StateOwner } from "../core/state/index.ts";
import { digest, refuse, type OwnerApproval } from "../core/trust/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { record } from "../surface/dispatch.ts";
import { consumeOwnerApproval } from "./approval.ts";
import { refuseUnsupportedProjectWrite } from "./cloud-authority.ts";
import { PROJECT_ID_PATTERN, readProjectManifest } from "./project-manifest.ts";
import { REPORT_ACTOR } from "./reports.ts";
import { LocalState } from "./state.ts";

const NAMESPACE = "~builtin/forge-report-settings-v1";
const KEY = "settings";
const STORE_ID = /^[a-f0-9]{16}(?![\s\S])/u;
const FINGERPRINT = /^fp1:[a-f0-9]{64}(?![\s\S])/u;
const ISSUE = /^([a-z0-9]+(?:-[a-z0-9]+)*)-([1-9][0-9]*)(?![\s\S])/u;

export interface ReportConfiguration {
  readonly level: "local" | "debug";
  readonly tracker?: string;
  readonly fingerprint?: string;
  readonly issue?: string;
}
interface TrackerPin {
  readonly root: string;
  readonly storeId: string;
  readonly projectId: string;
}
interface Settings {
  readonly level: ReportConfiguration["level"];
  readonly tracker?: TrackerPin;
  readonly links: Readonly<Record<string, string>>;
}

interface PreparedSettings {
  readonly binding: Readonly<Record<string, unknown>>;
  readonly ask: string;
  apply(approval: OwnerApproval): Promise<{
    level: ReportConfiguration["level"];
    revision: number;
  }>;
}

const isStoreId = (value: unknown): value is string =>
  typeof value === "string" && STORE_ID.test(value);
const isIssueId = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 200 && ISSUE.test(value);

function trackerPin(value: unknown): TrackerPin | undefined {
  const { root, storeId, projectId } = record(value) ?? {};
  if (
    typeof root === "string" &&
    isAbsolute(root) &&
    !root.includes("\0") &&
    isStoreId(storeId) &&
    typeof projectId === "string" &&
    (projectId === storeId || PROJECT_ID_PATTERN.test(projectId))
  )
    return { root, storeId, projectId };
  return undefined;
}

export function readReportSettings(value: unknown): Settings {
  const fields = record(value);
  const tracker = trackerPin(fields?.tracker);
  const links = record(fields?.links);
  const level = fields?.level;
  if (
    (level === "local" || level === "debug") &&
    links &&
    (tracker !== undefined ||
      (fields?.tracker === undefined && Object.keys(links).length === 0)) &&
    Object.entries(links).every(
      ([key, val]) => FINGERPRINT.test(key) && isIssueId(val),
    )
  )
    return {
      level,
      ...(tracker === undefined ? {} : { tracker }),
      links: links as Settings["links"],
    };
  return { level: "local", links: {} };
}

async function resolveTracker(
  device: StateOwner | undefined,
  storeId: string,
  issue: string | undefined,
  home: string | undefined,
  signal?: AbortSignal,
): Promise<TrackerPin> {
  const root = record(
    device?.get("forge/core-projects", `project/${storeId}`)?.value,
  )?.root;
  if (typeof root !== "string" || !isAbsolute(root))
    refuse("NOT_FOUND", "The tracker is not registered on this device.");
  try {
    if (resolveIn(root, ".", "refuse-all") !== root)
      refuse("INPUT_CONFLICT", "The registered tracker root changed.");
    refuseUnsupportedProjectWrite(root, home, root);
    const state = new LocalState(
      join(root, ".forge", "state.sqlite"),
      undefined,
      undefined,
      undefined,
      root,
    );
    try {
      const owner = await state.open(false, signal);
      const identity = record(
        owner?.get("forge/core-project", "identity")?.value,
      );
      const manifest = readProjectManifest(root);
      if (
        identity?.id !== storeId ||
        (identity.projectId !== undefined &&
          identity.projectId !== manifest?.id)
      )
        refuse("INPUT_CONFLICT", "The registered tracker identity changed.");
      if (issue !== undefined) {
        const [, prefix, sequence] = ISSUE.exec(issue)!;
        const id = `work-${sequence}`;
        const item = record(owner?.get("forge/work", `issue:${id}`)?.value);
        if (item?.id !== id || (item.prefix ?? "work") !== prefix)
          refuse(
            "NOT_FOUND",
            "The issue was not found in the registered tracker.",
          );
      }
      return { root, storeId, projectId: manifest?.id ?? storeId };
    } finally {
      await state.close();
    }
  } catch (error) {
    signal?.throwIfAborted();
    refuse(
      error instanceof ForgeFailure ? error.error.code : "UNAVAILABLE",
      "Could not verify the registered local tracker.",
    );
  }
}

function requireSamePin(actual: TrackerPin, expected: TrackerPin): void {
  if (
    actual.root !== expected.root ||
    actual.storeId !== expected.storeId ||
    actual.projectId !== expected.projectId
  )
    refuse("INPUT_CONFLICT", "The pinned tracker identity changed.");
}

function requireReport(
  device: StateOwner | undefined,
  fingerprint: string | undefined,
): void {
  if (
    fingerprint !== undefined &&
    !device?.get("~builtin/forge-report-v1", fingerprint)
  )
    refuse("NOT_FOUND", "The report was not found on this device.");
}

export async function prepareReportSettings(
  deviceRoot: string,
  op: string,
  input: ReportConfiguration,
  home: string | undefined,
  signal?: AbortSignal,
): Promise<PreparedSettings> {
  const { level, fingerprint, issue } = input;
  const requestedTracker = input.tracker;
  if ((fingerprint === undefined) !== (issue === undefined))
    refuse(
      "INPUT_INVALID",
      "Supply both a fingerprint and an issue to link a report.",
    );
  if (
    (level !== "local" && level !== "debug") ||
    (requestedTracker !== undefined && !isStoreId(requestedTracker)) ||
    (fingerprint !== undefined && !FINGERPRINT.test(fingerprint)) ||
    (issue !== undefined && !isIssueId(issue))
  )
    refuse(
      "INPUT_INVALID",
      "Report settings contain an invalid identifier or level.",
    );
  const state = LocalState.deviceRecords(deviceRoot);
  try {
    const device = await state.open(false, signal);
    const row = device?.get(NAMESPACE, KEY);
    const previous = readReportSettings(row?.value);
    requireReport(device, fingerprint);
    const storeId = requestedTracker ?? previous.tracker?.storeId;
    if (issue !== undefined && storeId === undefined)
      refuse(
        "INPUT_INVALID",
        "Choose a registered tracker before linking a report.",
      );
    const shouldResolve =
      storeId !== undefined &&
      (level === "debug" ||
        requestedTracker !== undefined ||
        issue !== undefined);
    const sameTracker = storeId === previous.tracker?.storeId;
    const tracker = shouldResolve
      ? await resolveTracker(device, storeId, issue, home, signal)
      : previous.tracker;
    if (sameTracker && previous.tracker && tracker)
      requireSamePin(tracker, previous.tracker);
    const links = {
      ...(sameTracker ? previous.links : {}),
      ...(fingerprint !== undefined && issue !== undefined
        ? { [fingerprint]: issue }
        : {}),
    };
    const revision = row?.revision ?? 0;
    const value: Settings = {
      level,
      ...(tracker === undefined ? {} : { tracker }),
      links,
    };
    const binding = Object.freeze({
      device: digest(deviceRoot),
      level,
      revision,
      tracker: tracker === undefined ? null : digest(JSON.stringify(tracker)),
      fingerprint: fingerprint ?? null,
      issue: issue ?? null,
    });
    const target =
      tracker === undefined
        ? ""
        : ` with local tracker ${tracker.storeId} (project ${tracker.projectId})`;
    const link =
      issue === undefined
        ? ""
        : ` and link report ${fingerprint} to issue ${issue}`;
    return {
      binding,
      ask: `Set device reports to ${level}${target}${link} at revision ${revision}.`,
      async apply(approval: OwnerApproval) {
        if (!consumeOwnerApproval(approval, op, binding))
          refuse(
            "APPROVAL_REQUIRED",
            "The owner approval does not match these report settings.",
          );
        const writer = LocalState.deviceRecords(deviceRoot);
        try {
          const owner = (await writer.open(true, signal))!;
          requireReport(owner, fingerprint);
          if (shouldResolve && tracker)
            requireSamePin(
              await resolveTracker(owner, tracker.storeId, issue, home, signal),
              tracker,
            );
          signal?.throwIfAborted();
          const saved = owner.put(NAMESPACE, KEY, value, REPORT_ACTOR, {
            expectRevision: revision,
          });
          return { level, revision: saved.revision };
        } finally {
          await writer.close();
        }
      },
    };
  } finally {
    await state.close();
  }
}
