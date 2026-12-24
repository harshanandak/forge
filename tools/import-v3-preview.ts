import { randomBytes } from "node:crypto";
import ListItemsInput from "../src/blocks/work/schemas/ListItemsInput.json" with { type: "json" };
import { ForgeFailure } from "../src/contract/failure.ts";
import { canonicalJson } from "../src/core/config/pointer.ts";
import type { OwnedHandle } from "../src/ports/lifetime.ts";
import type { SqlDatabase } from "../src/ports/store.ts";
import * as dump from "../cloud/src/dump.ts";
import { MAX_SCAN_BYTES, MAX_SCAN_ROWS } from "../cloud/src/issue-list.ts";
import * as host from "../cloud/src/v3-import.ts";
import { scanV3Records } from "../cloud/src/v3-reads.ts";
import { PORTABLE_MAX_BYTES } from "../cloud/src/v3-restore.ts";
import { sealOf } from "../cloud/src/v3-seal.ts";
import * as store from "../cloud/src/v3-store.ts";
import { timed, timedAsync } from "../cloud/src/phase-timing.ts";
import { opened } from "./import-source.ts";
import * as local from "./import-v3.ts";

type Sizes = Record<string, number>;
type Limits = readonly (readonly [string, number])[];

const LIST_PAGE_ROWS = ListItemsInput.properties.limit.maximum;
const importLimits = (): Limits => [
  ["transcriptFrames", local.MAX_TRANSCRIPT_FRAMES],
  ["frameBytes", store.PAGE_BYTES],
  ...host.V3_IMPORT_TOTALS,
  ["checkpointBuckets", store.DIRECTORY_PAGES],
  ["portableObjectBytes", PORTABLE_MAX_BYTES],
];
const LATER_LIMITS: Limits = [
  ["preflightRows", MAX_SCAN_ROWS],
  ["preflightBytes", MAX_SCAN_BYTES],
  ["issueListPageBytes", MAX_SCAN_BYTES],
];

const compare = (limits: Limits, sizes: Sizes) =>
  limits.map(([name, limit]) => ({
    name,
    limit,
    measured: sizes[name] ?? "unknown",
    fits: sizes[name] === undefined ? "unknown" : sizes[name] <= limit,
  }));
const over = (compared: ReturnType<typeof compare>) =>
  compared
    .filter(({ fits }) => fits === false)
    .map(({ name, limit, measured }) => ({
      name,
      reason: `measured ${measured}, limit ${limit}`,
    }));
const sum = (sizes: number[]) => sizes.reduce((a, b) => a + b, 0);

function carriedBy(projection: local.V3LocalProjection) {
  const issues = projection.issues.length;
  const comments = projection.comments.length;
  const links = projection.links.length;
  const placeholders = projection.issueFloor - issues;
  const closes = projection.issues.filter(
    ({ value }) => value.status === "closed",
  ).length;
  const frames = issues + 2 * placeholders + comments + links + closes;
  return { issues, placeholders, comments, links, closes, frames };
}

function measureHost(
  db: SqlDatabase,
  input: Pick<host.V3ImportBundle, "pages" | "source">,
  sizes: Sizes,
) {
  const { pages } = input;
  const image = timed("recoverPortableTranscript", () =>
    store.recoverPortableTranscript(db, pages, host.refuseAdmit),
  );
  const fit = timed("v3ImportFit", () =>
    host.v3ImportFit(db, image, { pages }),
  );
  const records = timed("scanV3Records", () => scanV3Records(db, image)).map(
    ({ size }) => size,
  );
  Object.assign(sizes, fit.measured, {
    preflightRows: image.entries.record.size + image.entries.memory.size,
    preflightBytes: sum(records),
    issueListPageBytes: sum(
      records.sort((a, b) => b - a).slice(0, LIST_PAGE_ROWS),
    ),
  });
  if (fit.chosen !== undefined) {
    sizes.checkpointBuckets = fit.bucketCount;
    const throwaway = randomBytes(32).toString("base64url");
    const seal = sealOf({ V3_SEAL_KEY: throwaway }, "preview");
    sizes.portableObjectBytes = timed("v3ImportFileBytes", () =>
      host.v3ImportFileBytes(seal, input, image, fit),
    );
  }
  return fit.admitted && fit.chosen === undefined
    ? [{ name: "checkpointBuckets", reason: "no allowed bucket count fits" }]
    : [];
}

export async function measureImport(projection: local.V3LocalProjection) {
  const sizes: Sizes = { transcriptFrames: carriedBy(projection).frames };
  const refusals: { name: string; reason: string }[] = [];
  const handles: OwnedHandle<SqlDatabase>[] = [];
  try {
    if (sizes.transcriptFrames! <= local.MAX_TRANSCRIPT_FRAMES) {
      const { frames } = timed("buildFrames", () =>
        local.buildFrames(projection),
      );
      sizes.frameBytes = timed("frameBytes", () =>
        frames.reduce(
          (most, frame) =>
            Math.max(most, Buffer.byteLength(canonicalJson([frame]))),
          0,
        ),
      );
      if (sizes.frameBytes <= store.PAGE_BYTES) {
        const db = await opened(":memory:", false, handles);
        const pages = timed("importPages", () => local.importPages(frames));
        const input = { pages, source: projection.manifest };
        refusals.push(...measureHost(db, input, sizes));
      }
    }
  } catch (error) {
    if (!(error instanceof ForgeFailure)) throw error;
    refusals.push({ name: "conversion", reason: error.error.message });
  } finally {
    await Promise.all(handles.map(async (handle) => handle.close()));
  }
  const limits = compare(importLimits(), sizes);
  const laterUse = compare(LATER_LIMITS, sizes);
  const blockers = [...over(limits), ...refusals];
  const warnings = over(laterUse).map(({ name }) => name);
  const wouldBeRefused = blockers.length > 0;
  return { wouldBeRefused, blockers, limits, laterUse, warnings };
}

export async function previewImport(options: local.V3LocalOptions) {
  const caps = dump.limitsFrom({});
  const projection = await timedAsync("loadProjection", () =>
    local.loadProjection({
      ...options,
      limits: { ...caps, maxRows: Infinity, maxBytes: Infinity },
      measureOnly: true,
    }),
  );
  const { liveLeases, records } = projection.leftBehind.report;
  const { rows, bytes } = projection.usage;
  const projected = compare(
    [
      ...Object.keys(rows).map((table) => [table, caps.maxRows] as const),
      ["projectionBytes", caps.maxBytes],
    ],
    { ...rows, projectionBytes: bytes },
  );
  const report = await measureImport(projection);
  const blockers = [...over(projected), ...report.blockers];
  if (liveLeases > 0)
    blockers.unshift({ name: "liveLeases", reason: `${liveLeases} live` });
  return {
    ...report,
    wouldBeRefused: blockers.length > 0,
    blockers,
    limits: [...projected, ...report.limits],
    carried: carriedBy(projection),
    leftBehind: records.map((kind) => ({
      reason: "not work data; retained in the pre-cutover snapshot",
      ...kind,
    })),
    liveLeases,
  };
}
