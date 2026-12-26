import { isAbsolute } from "node:path";
import { nodeConfigFiles, resolveIn } from "../adapters/fs/index.ts";
import type { StateOwner } from "../core/state/index.ts";
import { digest, refuse, type OwnerApproval } from "../core/trust/index.ts";
import { getIn } from "../core/config/pointer.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { jsonEqual } from "../contract/schema.ts";
import { record } from "../surface/dispatch.ts";
import { consumeOwnerApproval } from "./approval.ts";
import { createConfig, yamlConfigCodec } from "./config.ts";
import { PROJECT_ID_PATTERN, readProjectManifest } from "./project-manifest.ts";
import { idPrefixObservation } from "./providers.ts";
import { REPORT_ACTOR } from "./reports.ts";
import { LocalState, type UpgradeHandling } from "./state.ts";

const NAMESPACE = "~builtin/forge-report-settings-v1";
const KEY = "settings";
const STORE_ID = /^[a-f0-9]{16}(?![\s\S])/u;
export const FINGERPRINT: RegExp = /^fp1:[a-f0-9]{64}(?![\s\S])/u;
const ISSUE = /^([a-z0-9]+(?:-[a-z0-9]+)*)-([1-9][0-9]*)(?![\s\S])/u;

export function reportSettingsRecord(
  owner: StateOwner | undefined,
): ReturnType<StateOwner["get"]> {
  return owner?.get(NAMESPACE, KEY);
}

export function requireReportSettingsRevision(
  owner: StateOwner,
  revision: number,
): void {
  if (reportSettingsRecord(owner)?.revision !== revision)
    refuse("REVISION_CONFLICT", "Report settings changed during capture");
}

export interface ReportConfiguration {
  readonly level: "local" | "debug";
  readonly tracker?: string;
  readonly fingerprint?: string;
  readonly issue?: string;
}
export interface TrackerPin {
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
export const isIssueId = (value: unknown): value is string =>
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
  const { level, tracker: rawTracker, links: rawLinks } = record(value) ?? {};
  const tracker = trackerPin(rawTracker);
  const links = record(rawLinks);
  if (
    (level === "local" || level === "debug") &&
    links &&
    (tracker !== undefined ||
      (rawTracker === undefined && Object.keys(links).length === 0)) &&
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

async function acceptsCurrentPrefix(
  root: string,
  prefix: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const shown = createConfig({
    files: nodeConfigFiles(root),
    codec: yamlConfigCodec,
    clock: { now: Date.now },
    detect: () => [],
    builtinSource: (name) =>
      name === "work" ? { builtin: "forge/work" } : undefined,
  }).show();
  for (const { name, source, enabled } of shown.instances) {
    if (!enabled || !("builtin" in source) || source.builtin !== "forge/work")
      continue;
    const config = getIn(shown.effective, ["blocks", name, "config"]);
    const configured = record(config)?.idPrefix;
    const observed =
      configured === undefined && name === "work"
        ? (await idPrefixObservation(root, root, undefined, signal))[0]?.value
        : undefined;
    if (prefix === (configured ?? observed ?? "work")) return true;
  }
  return false;
}

export async function resolveTracker(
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
    const { refuseUnsupportedProjectWrite } =
      await import("./cloud-authority.ts");
    refuseUnsupportedProjectWrite(root, home, root);
    const state = new LocalState(
      resolveIn(root, ".forge/state.sqlite", "refuse"),
    );
    try {
      const owner = await state.open(false, signal);
      const identity = record(
        owner?.get("forge/core-project", "identity")?.value,
      );
      const manifest = readProjectManifest(root);
      if (
        !owner ||
        identity?.id !== storeId ||
        (identity.projectId !== undefined &&
          identity.projectId !== manifest?.id)
      )
        refuse("INPUT_CONFLICT", "The registered tracker identity changed.");
      if (issue !== undefined) {
        const [, prefix, sequence] = ISSUE.exec(issue)!;
        const id = `work-${sequence}`;
        const item = record(owner.get("forge/work", `issue:${id}`)?.value);
        const history =
          item?.id === id ? owner.list("forge/work", "issue:") : [];
        const minted = history.some(
          ({ value }) => (record(value)?.prefix ?? "work") === prefix,
        );
        if (
          item?.id !== id ||
          (!minted && !(await acceptsCurrentPrefix(root, prefix!, signal)))
        )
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

export function requireSamePin(actual: TrackerPin, expected: TrackerPin): void {
  if (!jsonEqual(actual, expected))
    refuse("INPUT_CONFLICT", "The pinned tracker identity changed.");
}

export function linkPromotedReport(
  owner: StateOwner,
  fingerprint: string,
  issue: string,
  pin: TrackerPin,
  revision: number,
): void {
  if (!isIssueId(issue)) refuse("INPUT_INVALID", "Invalid issue id.");
  const currentRow = reportSettingsRecord(owner);
  if (currentRow?.revision !== revision)
    refuse("REVISION_CONFLICT", "Report settings changed during promote.");
  const current = readReportSettings(currentRow?.value);
  if (!current.tracker)
    refuse("INPUT_CONFLICT", "The pinned tracker identity changed.");
  requireSamePin(current.tracker, pin);
  const value = {
    level: current.level,
    tracker: current.tracker,
    links: { ...current.links, [fingerprint]: issue },
  };
  owner.put(NAMESPACE, KEY, value, REPORT_ACTOR, { expectRevision: revision });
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
  upgrade?: UpgradeHandling,
): Promise<PreparedSettings> {
  const { level, fingerprint, issue, tracker: requestedTracker } = input;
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
    const row = reportSettingsRecord(device);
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
    const disclosure =
      sameTracker || previous.tracker === undefined
        ? ""
        : " Changing the tracker clears existing report links.";
    return {
      binding,
      ask: `Set device reports to ${level}${target}${link} at revision ${revision}.${disclosure}`,
      async apply(approval: OwnerApproval) {
        if (!consumeOwnerApproval(approval, op, binding))
          refuse(
            "APPROVAL_REQUIRED",
            "The owner approval does not match these report settings.",
          );
        const writer = LocalState.deviceRecords(deviceRoot, false, upgrade);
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
