import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ForgeFailure } from "../src/contract/failure.ts";
import { canonicalJson, digestValue } from "../src/core/config/pointer.ts";
import type { SqlDatabase } from "../src/ports/store.ts";
import type { OwnedHandle } from "../src/ports/lifetime.ts";
import { archivedCheck } from "../cloud/src/v3-checkpoint.ts";
import { sealOf } from "../cloud/src/v3-seal.ts";
import { readV3Value, recoverV3, unavailable } from "../cloud/src/v3-store.ts";
import { opened } from "./import-current.ts";
import { loadProjection, type V3LocalProjection } from "./import-v3.ts";

type Compared = "record" | "comment" | "link";

export interface V3ParityTarget {
  readonly recordFloor: number;
  readonly read: (collection: Compared, key: string) => unknown;
  readonly keys: (collection: Compared) => readonly string[];
  readonly counts: {
    readonly lease: number;
    readonly witness: number;
    readonly evidence: number;
    readonly outcome: number;
  };
}

export interface V3ParityDiff {
  readonly key: string;
  readonly reason: "missing" | "different" | "extra" | "floor" | "collection";
}

const invalid = (): never => {
  throw new ForgeFailure({
    code: "INPUT_INVALID",
    message: "Invalid v3 parity input",
    retry: "never",
  });
};

const EXCLUDED_FROM_EXPECTED_RECORD = new Set([
  "receipt",
  "withoutReceipt",
  "closeReason",
  "prefix",
]);

const expectedWithoutReceipt = (value: Record<string, unknown>): string =>
  typeof value.withoutReceipt === "string" && value.withoutReceipt !== ""
    ? value.withoutReceipt
    : typeof value.receipt === "string" && value.receipt !== ""
      ? `Imported: closed with receipt ${String(value.receipt)}`
      : "Imported: closed before Forge required close evidence";

export function expectedValues(projection: V3LocalProjection) {
  const records = new Map<string, unknown>();
  for (const issue of projection.issues) {
    const rest: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(issue.value))
      if (!EXCLUDED_FROM_EXPECTED_RECORD.has(key)) rest[key] = entry;
    const closed = issue.value.status === "closed";
    const value = {
      ...rest,
      prefix: projection.prefix,
      ...(closed
        ? {
            withoutReceipt: expectedWithoutReceipt(issue.value),
            ...(typeof issue.value.closeReason === "string" &&
            issue.value.closeReason !== ""
              ? { closeReason: issue.value.closeReason }
              : {}),
          }
        : {}),
    };
    records.set(`r${issue.number}`, value);
  }
  const comments = new Map<string, unknown>();
  const commentMax = new Map<number, number>();
  for (const comment of projection.comments) {
    comments.set(`c${comment.number}.${comment.ordinal}`, {
      id: `work-${comment.number}`,
      body: comment.body,
      updatedAt: comment.updatedAt,
      updatedBy: comment.updatedBy,
    });
    commentMax.set(
      comment.number,
      Math.max(commentMax.get(comment.number) ?? 0, comment.ordinal),
    );
  }
  for (const [number, floor] of commentMax)
    comments.set(`c${number}`, { floor });
  const links = new Map<string, unknown>();
  const linkMax = new Map<number, number>();
  for (const link of projection.links) {
    links.set(`l${link.number}.${link.ordinal}`, {
      id: `work-${link.number}`,
      relation: link.relation,
      url: link.url,
      updatedAt: link.updatedAt,
      updatedBy: link.updatedBy,
    });
    linkMax.set(
      link.number,
      Math.max(linkMax.get(link.number) ?? 0, link.ordinal),
    );
  }
  for (const [number, floor] of linkMax) links.set(`l${number}`, { floor });
  return { record: records, comment: comments, link: links } as const;
}

const digestOf = (entries: ReadonlyMap<string, unknown>) =>
  digestValue(
    [...entries.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => [key, canonicalJson(value)]),
  );

export function parityReport(
  projection: V3LocalProjection,
  target: V3ParityTarget,
) {
  const expected = expectedValues(projection);
  const diffs: V3ParityDiff[] = [];
  const digests: Record<Compared, { expected: string; actual: string }> = {
    record: { expected: "", actual: "" },
    comment: { expected: "", actual: "" },
    link: { expected: "", actual: "" },
  };
  for (const collection of ["record", "comment", "link"] as const) {
    const want = expected[collection];
    const actual = new Map<string, unknown>();
    for (const key of target.keys(collection)) {
      const value = target.read(collection, key);
      if (value !== undefined) actual.set(key, value);
    }
    digests[collection] = {
      expected: digestOf(want),
      actual: digestOf(actual),
    };
    for (const [key, value] of want) {
      if (!actual.has(key)) diffs.push({ key, reason: "missing" });
      else if (canonicalJson(actual.get(key)) !== canonicalJson(value))
        diffs.push({ key, reason: "different" });
    }
    for (const key of actual.keys())
      if (!want.has(key)) diffs.push({ key, reason: "extra" });
  }
  if (target.recordFloor !== projection.issueFloor)
    diffs.push({ key: "recordFloor", reason: "floor" });
  const closes = projection.issues.filter(
    (issue) => issue.value.status === "closed",
  ).length;
  const expectedOutcomes =
    projection.issueFloor +
    projection.comments.length +
    projection.links.length +
    closes;
  if (target.counts.lease !== 0)
    diffs.push({ key: "lease", reason: "collection" });
  if (target.counts.witness !== 0)
    diffs.push({ key: "witness", reason: "collection" });
  if (target.counts.evidence !== 0)
    diffs.push({ key: "evidence", reason: "collection" });
  if (target.counts.outcome !== expectedOutcomes)
    diffs.push({ key: "outcome", reason: "collection" });
  diffs.sort((a, b) => a.key.localeCompare(b.key));
  return {
    ok: diffs.length === 0,
    diffs,
    counts: {
      records: expected.record.size,
      comments: projection.comments.length,
      links: projection.links.length,
      closes,
      recordFloor: projection.issueFloor,
      lease: target.counts.lease,
      witness: target.counts.witness,
      evidence: target.counts.evidence,
      outcome: target.counts.outcome,
    },
    digests,
    leftBehindSha256: projection.leftBehind.sha256,
  };
}

export async function compareV3Import(options: {
  backup: string;
  manifest: string;
  target: V3ParityTarget;
}) {
  const projection = await loadProjection(options);
  return parityReport(projection, options.target);
}

const errorCode = (error: unknown): string =>
  error instanceof ForgeFailure ? error.error.code : "UNAVAILABLE";

const errorReport = (error: unknown) => ({
  ok: false as const,
  error: {
    code: errorCode(error),
    message:
      error instanceof ForgeFailure
        ? error.error.message
        : "v3 parity target could not be loaded",
  },
});

export async function targetFromCloudFile(options: {
  path: string;
  project: string;
  sealKey: string;
}): Promise<V3ParityTarget & { close: () => Promise<void> }> {
  const handles: OwnedHandle<SqlDatabase>[] = [];
  const db = await opened(options.path, true, handles);
  const closeHandles = async (): Promise<void> => {
    const settled = await Promise.allSettled(
      handles.reverse().map(async (handle) => handle.close()),
    );
    const failed = settled.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failed !== undefined) throw failed.reason;
  };
  const refusing = () => {
    throw unavailable();
  };
  try {
    const seal = sealOf(
      { V3_SEAL_KEY: options.sealKey },
      { toString: () => options.project },
    );
    const image = recoverV3(
      db,
      seal,
      archivedCheck(db, { admit: refusing, failure: unavailable }),
    );
    const read = (collection: Compared, key: string) =>
      readV3Value(db, image, collection, key);
    return {
      recordFloor: image.recordFloor,
      read,
      keys: (collection: Compared) =>
        [...image.entries[collection].keys()].filter(
          (key) => read(collection, key) !== undefined,
        ),
      counts: {
        lease: image.entries.lease.size,
        witness: image.entries.witness.size,
        evidence: image.entries.evidence.size,
        outcome: image.entries.outcome.size,
      },
      close: closeHandles,
    };
  } catch (error) {
    await closeHandles().catch(() => undefined);
    throw error;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  let line: string;
  let exit = 1;
  try {
    const { values: flags } = parseArgs({
      options: Object.fromEntries(
        ["backup", "manifest", "target", "project"].map((name) => [
          name,
          { type: "string", multiple: true },
        ]),
      ),
    });
    const one = (name: string) => {
      const values = flags[name];
      if (!Array.isArray(values) || values.length !== 1) invalid();
      return values?.[0] ?? invalid();
    };
    const sealKey = process.env.V3_SEAL_KEY ?? invalid();
    const target = await targetFromCloudFile({
      path: one("target"),
      project: one("project"),
      sealKey,
    });
    let report: Awaited<ReturnType<typeof compareV3Import>> | undefined;
    let loadError: unknown;
    try {
      report = await compareV3Import({
        backup: one("backup"),
        manifest: one("manifest"),
        target,
      });
    } catch (error) {
      loadError = error;
    }
    const closeError = await target.close().then(
      () => undefined,
      (error: unknown) => error,
    );
    if (loadError !== undefined) {
      line = JSON.stringify(errorReport(loadError));
    } else if (report !== undefined && closeError !== undefined) {
      line = JSON.stringify({
        ...report,
        ok: false,
        closeError: errorCode(closeError),
      });
    } else if (report !== undefined) {
      line = JSON.stringify(report);
      exit = report.ok ? 0 : 1;
    } else {
      line = JSON.stringify(errorReport(new Error("missing parity report")));
    }
  } catch (error) {
    line = JSON.stringify(errorReport(error));
  }
  process.stdout.write(line + "\n");
  process.exitCode = exit;
}
