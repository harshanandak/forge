import {
  requireReport,
  type Observations,
  type ObservationValidation,
  type PreparedOccurrence,
} from "../registration.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import errorSchema from "../../schemas/error.json" with { type: "json" };
import { hostRuntimeVersions } from "../adapters/process/index.ts";
import { parseOperationName } from "../contract/naming.ts";
import type { StateOwner } from "../core/state/index.ts";
import { digest } from "../core/trust/index.ts";
import type { ResultEnvelope } from "../generated/types.ts";
import { validateTimestamp } from "../generated/validators.ts";
import { record } from "../surface/dispatch.ts";
import { buildIdentity } from "../version.ts";
import { originalFrame } from "./bundled-frame.ts";
import { firstPartyBlocks } from "./first-party.ts";
import { readDeclaredManifest } from "./report-reservation.ts";
import {
  readReportSettings,
  reportSettingsRecord,
  requireReportSettingsRevision,
} from "./report-settings.ts";
import { REPORT_ACTOR } from "./reports.ts";
import {
  recordedPathsUnchanged,
  SetupFileRecorder,
  type RecordedSetup,
} from "./setup-cache.ts";
import { LocalState } from "./state.ts";

const NAMESPACE = "~builtin/forge-report-observations-v1";
const LEGACY_SNAPSHOT_KEY = "snapshot";
const FRAME_LIMIT = 20;
const RECENT_LIMIT = 50;
const REPORT_OBSERVATION_BYTES = 6 * 1024;
const SNAPSHOT_BYTES = 16 * 1024;
const CODES = new Set<unknown>(errorSchema.$defs.CoreErrorCode.enum);
const STATUSES = new Set<unknown>(["OK", "FAIL", "INCOMPLETE"]);
const MODULES = ["adapters/node-runtime/isolation.js", "core/runtime/index.js"];
const FRAME_FILES = new Map(
  MODULES.flatMap((module) =>
    [
      new URL(`../${module}`, import.meta.url),
      new URL(
        `../../../src/${module.replace(/\.js$/, ".ts")}`,
        import.meta.url,
      ),
    ].flatMap(
      (url) =>
        [
          [url.href, module],
          [fileURLToPath(url), module],
        ] as const,
    ),
  ),
);
const BUNDLE = new URL("./cli-", import.meta.url).href;
const natural = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const positive = (n: unknown): n is number => natural(n) && n > 0;

function captureFrames(error: unknown, observed: Observations, op: string) {
  const stack = error instanceof Error ? error.stack : undefined;
  if (typeof stack !== "string") return;
  const frames = [];
  const lines = stack.slice(0, 32 * 1024).split("\n");
  for (const line of lines.slice(1)) {
    const match = /^\s*at (?:.*? \()?(.+):(\d+):(\d+)\)?\s*$/.exec(line);
    if (!match) continue;
    const at = {
      url: match[1]!,
      line: Number(match[2]),
      column: Number(match[3]),
    };
    const from = at.url.startsWith(BUNDLE)
      ? originalFrame(at.url, at.line, at.column)
      : at;
    if (!from) continue;
    const module = FRAME_FILES.get(from.url);
    const { line: row, column } = from;
    if (!module || !positive(row) || !positive(column)) continue;
    if (frames.length < FRAME_LIMIT)
      frames.push({
        module,
        symbol: requireReport().UNAVAILABLE,
        line: row,
        column,
      });
    else observed.omitted.stack += 1;
  }
  if (frames.length) observed.stack = { op, frames };
}

function validateObservations(value: unknown): Observations | undefined {
  const { recent, stack, omitted } = record(value) ?? {};
  const counts = record(omitted);
  if (
    !counts ||
    Object.keys(counts).length !== 2 ||
    !natural(counts.recent) ||
    !natural(counts.stack) ||
    !Array.isArray(recent) ||
    recent.length > RECENT_LIMIT
  )
    return;
  for (const item of recent as unknown[]) {
    const row = record(item);
    if (
      !row ||
      Object.keys(row).length !== 5 ||
      typeof row.op !== "string" ||
      !parseOperationName(row.op) ||
      !natural(row.durationMs) ||
      !validateTimestamp(row.at).ok ||
      !STATUSES.has(row.status) ||
      (row.code !== null && (row.status === "OK" || !CODES.has(row.code)))
    )
      return;
  }
  if (stack !== requireReport().UNAVAILABLE) {
    const group = record(stack);
    if (
      !group ||
      Object.keys(group).length !== 2 ||
      typeof group.op !== "string" ||
      !parseOperationName(group.op) ||
      !Array.isArray(group.frames) ||
      !group.frames.length ||
      group.frames.length > FRAME_LIMIT
    )
      return;
    for (const item of group.frames as unknown[]) {
      const frame = record(item);
      if (
        !frame ||
        Object.keys(frame).length !== 4 ||
        typeof frame.module !== "string" ||
        !MODULES.includes(frame.module) ||
        frame.symbol !== requireReport().UNAVAILABLE ||
        !positive(frame.line) ||
        !positive(frame.column)
      )
        return;
    }
  }
  return { recent: recent as unknown[], stack, omitted } as Observations;
}

interface Attempt {
  capture(this: void, error: unknown): void;
  finish(result: ResultEnvelope): void;
}

interface ReportObservations {
  validate(this: void, value: unknown): ObservationValidation | undefined;
  start(op: string, signal?: AbortSignal): Promise<Attempt | undefined>;
  forReport(owner: StateOwner, summary: string, setting: number): Observations;
  persist(owner: StateOwner, setting: number): void;
}

export function reportObservations(
  deviceRoot: string,
  root: string,
): ReportObservations {
  const scope = digest(root);
  const snapshotKey = `${LEGACY_SNAPSHOT_KEY}/${scope}`;
  let ops: Set<string> | undefined;
  const loadOperations = () => {
    const manifests = Object.keys(firstPartyBlocks).map((builtin) =>
      readDeclaredManifest(root, { builtin }),
    );
    const declared = new Set(
      manifests.flatMap((manifest) => Object.keys(manifest?.operations ?? {})),
    );
    if (manifests.every((manifest) => manifest !== undefined)) ops = declared;
    return declared;
  };
  const validate = (value: unknown): ObservationValidation | undefined => {
    const observed = validateObservations(value);
    if (!observed) return;
    const used = observed.recent.map(({ op }) => op);
    if (observed.stack !== requireReport().UNAVAILABLE)
      used.push(observed.stack.op);
    if (!used.length) return { observed, manifestUnavailable: false };
    const declared = ops ?? loadOperations();
    const unknownOp = used.some((op) => !declared.has(op));
    if (unknownOp && ops) return;
    return { observed, manifestUnavailable: unknownOp };
  };
  let revision: number | undefined;
  let snapshotRevision: number | undefined;
  let ring = requireReport().emptyObservations();
  let rememberedOff: RecordedSetup | undefined;
  function seed(owner: StateOwner | undefined, next: number | undefined) {
    if (revision === next) return true;
    const [snapshot, legacy] =
      owner && next !== undefined
        ? owner.getBounded(
            [NAMESPACE, snapshotKey, SNAPSHOT_BYTES],
            [NAMESPACE, LEGACY_SNAPSHOT_KEY, SNAPSHOT_BYTES],
          )
        : [];
    const saved = record((snapshot === undefined ? legacy : snapshot)?.value);
    const restored =
      saved?.scope === scope && saved.revision === next
        ? validate(saved.observed)
        : undefined;
    if (restored?.manifestUnavailable) return false;
    ring = restored?.observed ?? requireReport().emptyObservations();
    snapshotRevision =
      snapshot === null ? undefined : (snapshot?.revision ?? 0);
    revision = next;
    return true;
  }
  return {
    validate,
    async start(op, signal) {
      try {
        if (
          rememberedOff &&
          recordedPathsUnchanged(
            rememberedOff.paths,
            rememberedOff.capturedAtNs,
          )
        ) {
          seed(undefined, undefined);
          return;
        }
        rememberedOff = undefined;
        const records = join(deviceRoot, "records.sqlite");
        const recorder = new SetupFileRecorder();
        recorder.record(records);
        recorder.record(`${records}-wal`);
        const reader = LocalState.deviceRecords(deviceRoot, true);
        await using _read = { [Symbol.asyncDispose]: () => reader.close() };
        const owner = await reader.open(false, signal);
        const row = reportSettingsRecord(owner);
        const setting =
          readReportSettings(row?.value).level === "debug"
            ? row?.revision
            : undefined;
        const seeded = seed(owner, setting);
        if (setting === undefined) {
          if (seeded) rememberedOff = recorder.finish();
          return;
        }
        if (!seeded || !op) return;
        const capture = requireReport().emptyObservations();
        const started = performance.now();
        return {
          capture: (error: unknown) => captureFrames(error, capture, op),
          finish(result) {
            try {
              if (revision !== setting) return;
              ring.recent.push({
                op,
                status: result.status,
                code:
                  !result.ok && CODES.has(result.error.code)
                    ? result.error.code
                    : null,
                durationMs: Math.round(performance.now() - started),
                at: new Date().toISOString(),
              });
              if (ring.recent.length > RECENT_LIMIT && ring.recent.shift())
                ring.omitted.recent += 1;
              if (result.ok) return;
              ring.stack = capture.stack;
              ring.omitted.stack = capture.omitted.stack;
            } catch {
              return;
            }
          },
        };
      } catch {
        return undefined;
      }
    },
    persist(owner, setting) {
      try {
        const expectRevision = snapshotRevision;
        if (
          revision !== setting ||
          expectRevision === undefined ||
          !ring.recent.length
        )
          return;
        owner.withoutBusyWait(() => {
          const snapshot = {
            key: snapshotKey,
            value: { scope, revision: setting, observed: ring },
            expectRevision,
          };
          const [saved] = owner.putMany(NAMESPACE, [snapshot], REPORT_ACTOR, {
            admit: () => requireReportSettingsRevision(owner, setting),
          });
          snapshotRevision = saved?.revision;
        });
      } catch {
        return;
      }
    },
    forReport(owner, summary, setting) {
      try {
        if (!seed(owner, setting)) return requireReport().emptyObservations();
        const observed = structuredClone(ring);
        const stackOp =
          observed.stack === requireReport().UNAVAILABLE
            ? undefined
            : observed.stack.op;
        const failure = observed.recent.findLast(
          (entry) => entry.op === stackOp && entry.status !== "OK",
        );
        const clearStack = () => {
          observed.stack = requireReport().UNAVAILABLE;
          observed.omitted.stack = 0;
        };
        if (
          !failure?.code ||
          !summary.startsWith(`[${failure.op} ${failure.code}] `)
        )
          clearStack();
        while (
          Buffer.byteLength(JSON.stringify(observed)) > REPORT_OBSERVATION_BYTES
        ) {
          if (observed.recent.shift() === failure) clearStack();
          observed.omitted.recent += 1;
        }
        return observed;
      } catch {
        return requireReport().emptyObservations();
      }
    },
  };
}

export function saveReportBundle(
  owner: StateOwner,
  namespace: string,
  occurrence: PreparedOccurrence,
  project: string | undefined,
  hasKind: boolean,
  observations: ReportObservations,
): [string, number, number] | "not-attempted" | "unknown" {
  const key = `bundle/${occurrence.key}`;
  let attempted = false;
  try {
    const setting = reportSettingsRecord(owner);
    if (!setting || readReportSettings(setting.value).level !== "debug")
      return "not-attempted";
    const bundle = {
      key,
      value: requireReport().buildReportBundle(
        occurrence,
        observations.forReport(
          owner,
          occurrence.value.summary,
          setting.revision,
        ),
        {
          forge: buildIdentity.version,
          sha: buildIdentity.commit,
          runtime: hostRuntimeVersions(),
        },
        project,
        hasKind,
      ),
      expectRevision: owner.get(namespace, key)?.revision ?? 0,
    };
    attempted = true;
    owner.putMany(namespace, [occurrence, bundle], REPORT_ACTOR, {
      admit: () => requireReportSettingsRevision(owner, setting.revision),
    });
    observations.persist(owner, setting.revision);
    return [occurrence.key, occurrence.expectRevision + 1, setting.revision];
  } catch {
    return attempted ? "unknown" : "not-attempted";
  }
}
