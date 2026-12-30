import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { ForgeFailure } from "./contract/failure.ts";
import type * as Check from "./blocks/check/host.ts";

const load = createRequire(import.meta.url);
class MissingRegistration extends ForgeFailure {}

function registration<T>(id: string, entry: URL): () => T {
  let registered: T | undefined;
  return () => {
    if (registered !== undefined) return registered;
    const path = fileURLToPath(entry);
    let resolved: string;
    try {
      resolved = load.resolve(
        import.meta.url.endsWith(".ts") ? path : path.replace(/\.ts$/, ".js"),
      );
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        (error.code !== "MODULE_NOT_FOUND" &&
          error.code !== "ERR_MODULE_NOT_FOUND")
      )
        throw error;
      throw new MissingRegistration({
        code: "UNAVAILABLE",
        message: `The ${id} block is unavailable.`,
        retry: "never",
      });
    }
    registered = load(resolved) as T;
    return registered;
  };
}

export const requireCheck: () => typeof Check = registration(
  "forge/check",
  new URL("./blocks/check/host.ts", import.meta.url),
);
export type MergeResult = Check.MergeResult;
export type CheckConfig = Check.CheckConfig;
export type RunInput = Check.RunInput;
export type CatalogServices = Check.CatalogServices;
export type ReceiptSummary = Check.ReceiptSummary;

import type * as Project from "./blocks/project/index.ts";
import type * as Policy from "./blocks/policy/host.ts";
import type * as Memory from "./blocks/memory/host.ts";
import type { JsonSchema } from "./contract/schema.ts";

export type ProjectFiles = Project.ProjectFiles;
export type DetectionReport = Project.DetectionReport;
export type DocSyncEnvironment = Memory.DocSyncEnvironment;
export type DocSyncProcess = Memory.DocSyncProcess;

export const requireProject: () => typeof Project = registration(
  "forge/project",
  new URL("./blocks/project/index.ts", import.meta.url),
);
export const requirePolicy: () => typeof Policy = registration(
  "forge/policy",
  new URL("./blocks/policy/host.ts", import.meta.url),
);
export const requireMemory: () => typeof Memory = registration(
  "forge/memory",
  new URL("./blocks/memory/host.ts", import.meta.url),
);
const cloud = registration<{ loginSchema: JsonSchema }>(
  "forge/cloud",
  new URL("./blocks/cloud/host.ts", import.meta.url),
);

export function requireLoginSchema(): JsonSchema {
  return cloud().loginSchema;
}

import type * as Report from "./blocks/report/host.ts";

export type ReportKind = Report.ReportKind;
export type ReportHost = Report.ReportHost;
export type PreparedOccurrence = Report.PreparedOccurrence;
export type Observations = Report.Observations;
export type ObservationValidation = Report.ObservationValidation;
export const requireReport: () => typeof Report = registration(
  "forge/report",
  new URL("./blocks/report/host.ts", import.meta.url),
);

export function reportAvailable(): boolean {
  try {
    requireReport();
    return true;
  } catch (error) {
    if (error instanceof MissingRegistration) return false;
    throw error;
  }
}

import type * as WorkCloud from "./blocks/work/cloud-host.ts";
export const requireWorkCloud: () => typeof WorkCloud = registration(
  "forge/work",
  new URL("./blocks/work/cloud-host.ts", import.meta.url),
);
export type CommandRefusalCode = WorkCloud.CommandRefusalCode;
export type CommandWire = WorkCloud.CommandWire;
export type CloudRefusalReasonId = WorkCloud.CloudRefusalReasonId;
export type DefaultLaneSnapshot = WorkCloud.DefaultLaneSnapshot;

import type * as WorkLanes from "./blocks/work/bound-lane.ts";
export const requireWorkLanes: () => typeof WorkLanes = registration(
  "forge/work",
  new URL("./blocks/work/bound-lane.ts", import.meta.url),
);
export type BoundCommand = WorkLanes.BoundCommand;
export type BoundProgressInput = WorkLanes.BoundProgressInput;

import type * as LaneState from "./blocks/work/bound-lane-state.ts";
export const requireLaneState: () => typeof LaneState = registration(
  "forge/work",
  new URL("./blocks/work/bound-lane-state.ts", import.meta.url),
);
export type BoundProject = LaneState.BoundProject;
export type BoundLaneRecord = LaneState.BoundLaneRecord;

import type * as WorkReads from "./blocks/work/read-host.ts";
export const requireWorkReads: () => typeof WorkReads = registration(
  "forge/work",
  new URL("./blocks/work/read-host.ts", import.meta.url),
);
export type GeneratedFileRule = WorkReads.GeneratedFileRule;
export type ContextDocReader = WorkReads.context.ContextDocReader;
export type ContextFrontmatter = WorkReads.context.ContextFrontmatter;
export type ContextIndex = WorkReads.context.ContextIndex;
export type PreflightPacket = WorkReads.PreflightPacket;
export type OrientPacket = WorkReads.context.OrientPacket;

import type * as WorkHome from "./blocks/work/home-host.ts";
export const requireWorkHome: () => typeof WorkHome = registration(
  "forge/work",
  new URL("./blocks/work/home-host.ts", import.meta.url),
);

import type * as WorkState from "./blocks/work/state-host.ts";
export const requireWorkState: () => typeof WorkState = registration(
  "forge/work",
  new URL("./blocks/work/state-host.ts", import.meta.url),
);

export type LaneControlGlobal = WorkState.LaneControlGlobal;

import type * as WorkConfig from "./blocks/work/config-host.ts";
export const requireWorkConfig: () => typeof WorkConfig = registration(
  "forge/work",
  new URL("./blocks/work/config-host.ts", import.meta.url),
);

import type * as Routing from "./contract/routing.ts";
const optional: { routing?: () => Routing.RoutingHost } = {
  routing: registration(
    "forge/routing",
    new URL("./blocks/routing/host.ts", import.meta.url),
  ),
};
export function requireRouting(): Routing.RoutingHost {
  if (!optional.routing)
    throw new MissingRegistration({
      code: "UNAVAILABLE",
      message: "The forge/routing block is unavailable.",
      retry: "never",
    });
  return optional.routing();
}
export type CheckedRouting = Routing.CheckedRouting;
export type SnapshotParse = Routing.SnapshotParse;

import type * as AgentConfig from "./blocks/agent-config/host.ts";
export const requireAgentConfig: () => typeof AgentConfig = registration(
  "forge/agent-config",
  new URL("./blocks/agent-config/host.ts", import.meta.url),
);
export type AppliedStateRecord = AgentConfig.AppliedStateRecord;
export type ApplyJournalRecord = AgentConfig.ApplyJournalRecord;
export type ApplyNotice = AgentConfig.ApplyNotice;
export type Claims = AgentConfig.Claims;
export type DeviceTrustRecord = AgentConfig.DeviceTrustRecord;
export type HookInput = AgentConfig.HookInput;
export type JournalEntry = AgentConfig.JournalEntry;
export type JournalKeyValue = AgentConfig.JournalKeyValue;
export type LinkedClaudeSkills = AgentConfig.LinkedClaudeSkills;
export type PlannedWrite = AgentConfig.PlannedWrite;
export type RenderedFile = AgentConfig.RenderedFile;
export type RenderedServers = AgentConfig.RenderedServers;
export type TrustFailureCode = AgentConfig.TrustFailureCode;

import type * as Bundle from "./blocks/agent-config/bundle-host.ts";
const bundle = registration<typeof Bundle>(
  "forge/agent-config",
  new URL("./blocks/agent-config/bundle-host.ts", import.meta.url),
);
export function requireBundle(): typeof Bundle {
  return bundle();
}
export type AgentConfigManifest = Bundle.AgentConfigManifest;
export type ListedBlock = Bundle.ListedBlock;
