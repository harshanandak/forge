import { fileURLToPath } from "node:url";
import errorSchema from "../../schemas/error.json" with { type: "json" };
import { hostRuntimeVersions } from "../adapters/process/index.ts";
import {
  buildReportBundle,
  emptyObservations,
  UNAVAILABLE,
  type Observations,
} from "../blocks/report/bundle.ts";
import type { PreparedOccurrence } from "../blocks/report/store.ts";
import type { StateOwner } from "../core/state/index.ts";
import { digest } from "../core/trust/index.ts";
import type { McpCandidate } from "../contract/mcp.ts";
import type { ResultEnvelope } from "../generated/types.ts";
import { validateTimestamp } from "../generated/validators.ts";
import { record } from "../surface/dispatch.ts";
import { buildIdentity } from "../version.ts";
import { firstPartyBlocks } from "./first-party.ts";
import { readDeclaredManifest } from "./report-reservation.ts";
import {
  readReportSettings,
  reportSettingsRecord,
  requireReportSettingsRevision,
} from "./report-settings.ts";
import { REPORT_ACTOR } from "./reports.ts";
import type { LocalState } from "./state.ts";

const NAMESPACE = "~builtin/forge-report-observations-v1";
const KEY = "snapshot";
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
const natural = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const positive = (n: unknown): n is number => natural(n) && n > 0;

function captureFrames(error: unknown, observed: Observations, op: string) {
  const stack = error instanceof Error ? error.stack : undefined;
  if (typeof stack !== "string") return;
  const frames = [];
  const lines = stack
    .slice(0, 32 * 1024)
    .split("\n")
    .slice(1);
  for (const line of lines) {
    const match = /^\s*at (?:.*? \()?(.+):(\d+):(\d+)\)?\s*$/.exec(line);
    if (!match) continue;
    const module = FRAME_FILES.get(match[1]!);
    const row = Number(match[2]);
    const column = Number(match[3]);
    if (!module || !positive(row) || !positive(column)) continue;
    if (frames.length < FRAME_LIMIT)
      frames.push({ module, symbol: UNAVAILABLE, line: row, column });
    else observed.omitted.stack += 1;
  }
  if (frames.length) observed.stack = { op, frames };
}

function validateObservations(
  value: unknown,
  ops: ReadonlySet<unknown>,
): Observations | undefined {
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
      !ops.has(row.op) ||
      !natural(row.durationMs) ||
      !validateTimestamp(row.at).ok ||
      !STATUSES.has(row.status) ||
      (row.code !== null && (row.status === "OK" || !CODES.has(row.code)))
    )
      return;
  }
  if (stack !== UNAVAILABLE) {
    const group = record(stack);
    if (
      !group ||
      Object.keys(group).length !== 2 ||
      !ops.has(group.op) ||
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
        frame.symbol !== UNAVAILABLE ||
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
  finish(result: ResultEnvelope): Promise<void>;
}

interface ReportObservations {
  validate(this: void, value: unknown): Observations | undefined;
  start(
    target: McpCandidate,
    signal?: AbortSignal,
  ): Promise<Attempt | undefined>;
  forReport(owner: StateOwner, summary: string, setting: number): Observations;
}

export function reportObservations(
  state: LocalState,
  root: string,
): ReportObservations {
  const scope = digest(root);
  let ops: Set<unknown> | undefined;
  const validate = (value: unknown) => {
    ops ??= new Set(
      Object.keys(firstPartyBlocks).flatMap((builtin) =>
        Object.keys(readDeclaredManifest(root, { builtin })?.operations ?? {}),
      ),
    );
    return validateObservations(value, ops);
  };
  let revision: number | undefined;
  let ring = emptyObservations();
  function seed(owner: StateOwner | undefined, next: number | undefined) {
    if (revision === next) return;
    revision = next;
    ring = emptyObservations();
    if (next === undefined) return;
    const saved = record(
      owner?.getBounded([NAMESPACE, KEY, SNAPSHOT_BYTES])[0]?.value,
    );
    if (saved?.scope === scope && saved.revision === next)
      ring = validate(saved.observed) ?? ring;
  }
  return {
    validate,
    async start({ declaredOp: op, declaration }, signal) {
      try {
        const owner = await state.open(false, signal);
        const row = reportSettingsRecord(owner);
        const setting =
          readReportSettings(row?.value).level === "debug"
            ? row?.revision
            : undefined;
        seed(owner, setting);
        if (!op || setting === undefined) return;
        const capture = emptyObservations();
        const started = performance.now();
        return {
          capture: (error: unknown) => captureFrames(error, capture, op),
          async finish(result) {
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
              if (declaration.effects.length) return;
              const observed = structuredClone(ring);
              const owner = await state.open(true, signal);
              owner?.withoutBusyWait(() => {
                const snapshot = {
                  key: KEY,
                  value: { scope, revision: setting, observed },
                  expectRevision: owner.get(NAMESPACE, KEY)?.revision ?? 0,
                };
                owner.putMany(NAMESPACE, [snapshot], REPORT_ACTOR, {
                  admit: () => requireReportSettingsRevision(owner, setting),
                });
              });
            } catch {
              return;
            }
          },
        };
      } catch {
        return undefined;
      }
    },
    forReport(
      owner: StateOwner,
      summary: string,
      setting: number,
    ): Observations {
      try {
        seed(owner, setting);
        const observed = structuredClone(ring);
        const stack = observed.stack;
        if (stack !== UNAVAILABLE) {
          const recent = observed.recent.findLast(
            (entry) => entry.op === stack.op && entry.status !== "OK",
          );
          if (
            !recent?.code ||
            !summary.startsWith(`[${stack.op} ${recent.code}] `)
          ) {
            observed.stack = UNAVAILABLE;
            observed.omitted.stack = 0;
          }
        }
        while (
          Buffer.byteLength(JSON.stringify(observed)) > REPORT_OBSERVATION_BYTES
        ) {
          observed.recent.shift();
          observed.omitted.recent += 1;
        }
        return observed;
      } catch {
        return emptyObservations();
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
): [string, number, number] | undefined {
  const key = `bundle/${occurrence.key}`;
  try {
    const setting = reportSettingsRecord(owner);
    if (!setting || readReportSettings(setting.value).level !== "debug")
      return undefined;
    const bundle = {
      key,
      value: buildReportBundle(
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
    owner.putMany(namespace, [occurrence, bundle], REPORT_ACTOR, {
      admit: () => requireReportSettingsRevision(owner, setting.revision),
    });
    return [occurrence.key, occurrence.expectRevision + 1, setting.revision];
  } catch {
    return undefined;
  }
}
