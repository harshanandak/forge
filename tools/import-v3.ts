import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { copyPrivateFile } from "../src/adapters/store-sqlite/file-ops.ts";
import { privateFileGuard } from "../src/adapters/store-sqlite/private-files.ts";
import { windowsPrivateFiles } from "../src/adapters/process/windows-acl.ts";
import { ForgeFailure } from "../src/contract/failure.ts";
import {
  canonicalJson,
  digestValue,
  isObject,
} from "../src/core/config/pointer.ts";
import { StateOwner } from "../src/core/state/index.ts";
import { migrate, stateMigrations } from "../src/core/state/migrations.ts";
import type { Actor, StateRecord } from "../src/generated/types.ts";
import {
  validateActor,
  validateTrackerItem,
} from "../src/generated/validators.ts";
import type { SqlDatabase } from "../src/ports/store.ts";
import type { OwnedHandle } from "../src/ports/lifetime.ts";
import { success } from "../src/surface/dispatch.ts";
import { failure, respond } from "../src/surface/result.ts";
import * as dump from "../cloud/src/dump.ts";
import { prepareReceipt } from "../cloud/src/command-write.ts";
import {
  receiptScope,
  type ReceiptPrincipal,
} from "../cloud/src/issue-request-id.ts";
import { PAGE_BYTES, TRANSCRIPT_PAGES } from "../cloud/src/v3-store.ts";
import {
  closeEffect,
  commentEffect,
  linkEffect,
  shownLinks,
} from "../cloud/src/v3-record-transitions.ts";
import {
  v3ImportBundleSha256,
  type V3ImportBundle,
} from "../cloud/src/v3-import.ts";
import {
  projectSource,
  digest,
  isolatedBackup,
  migrateVerifiedCopy,
  migrationPrefix,
  opened,
  sourceManifest,
  workRecords,
  type SourceManifest,
} from "./import-source.ts";
import { previewImport } from "./import-v3-preview.ts";

const MIN_FRAME_BYTES = 128;
export const MAX_TRANSCRIPT_FRAMES =
  TRANSCRIPT_PAGES * Math.floor(PAGE_BYTES / MIN_FRAME_BYTES);

const principal: ReceiptPrincipal = ["owner", "laptop", "v3-import"];
const legacyCloseReason =
  "Imported: closed before Forge required close evidence";
const unencoded = [
  "landing",
  "reopen",
  "attempt",
  "evidence",
  "cleanup",
  "selection",
  "slots",
] as const;

function invalid(
  message = "Invalid offline v3 import input",
  observed?: { id: string; reason: string },
): never {
  throw new ForgeFailure({
    code: "INPUT_INVALID",
    message,
    retry: "never",
    ...(observed === undefined ? {} : { observed }),
  });
}

function ackRefused(sha256: string): never {
  return invalid("left-behind report requires --acknowledge-left-behind", {
    id: "left-behind",
    reason: sha256,
  });
}

export interface V3LocalIssue {
  readonly number: number;
  readonly value: Record<string, unknown>;
  readonly updatedAt: string;
  readonly updatedBy: Actor;
}

export interface V3LocalComment {
  readonly number: number;
  readonly ordinal: number;
  readonly body: string;
  readonly updatedAt: string;
  readonly updatedBy: Actor;
  readonly payload: boolean;
}

export interface V3LocalLink {
  readonly number: number;
  readonly ordinal: number;
  readonly id: string;
  readonly relation: string;
  readonly url: string;
  readonly updatedAt: string;
  readonly updatedBy: Actor;
}

export interface V3LocalProjection {
  readonly manifest: SourceManifest;
  readonly prefix: string;
  readonly repaired: {
    readonly records: number;
    readonly historicalUpdates: number;
  };
  readonly issues: readonly V3LocalIssue[];
  readonly comments: readonly V3LocalComment[];
  readonly links: readonly V3LocalLink[];
  readonly issueFloor: number;
  readonly commentFloors: ReadonlyMap<number, number>;
  readonly linkFloors: ReadonlyMap<number, number>;
  readonly leftBehind: {
    readonly report: {
      readonly format: string;
      readonly source: SourceManifest;
      readonly records: {
        readonly namespace: string;
        readonly shape: string;
        readonly count: number;
        readonly reason?: string;
      }[];
      readonly liveLeases: number;
    };
    readonly bytes: string;
    readonly sha256: string;
  };
}

const actorOf = (record: StateRecord): Actor => {
  if (!validateActor(record.updatedBy).ok) invalid();
  return record.updatedBy;
};

const timeOf = (stamp: string): number => {
  const time = Date.parse(stamp);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== stamp)
    invalid();
  return time;
};

const workNumber = (digits: string): number => {
  const number = Number(digits);
  if (!Number.isSafeInteger(number) || number < 1)
    invalid("Work number is out of range");
  return number;
};

const floorNumber = (number: number): number => {
  if (!Number.isSafeInteger(number) || number < 0)
    invalid("Number floor is out of range");
  return number;
};

const FORBIDDEN_CREATE = new Set([
  "receipt",
  "withoutReceipt",
  "closeReason",
  "status",
]);

export function createdValue(
  value: Record<string, unknown>,
  prefix: string,
): Record<string, unknown> {
  const rest: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value))
    if (!FORBIDDEN_CREATE.has(key) && key !== "prefix") rest[key] = entry;
  return { ...rest, status: "open", prefix };
}

export function closedWithoutReceipt(value: Record<string, unknown>): string {
  if (typeof value.withoutReceipt === "string" && value.withoutReceipt !== "")
    return value.withoutReceipt;
  if (typeof value.receipt === "string" && value.receipt !== "")
    return `Imported: closed with receipt ${value.receipt}`;
  return legacyCloseReason;
}

function sequenceGroups(
  floors: ReadonlyMap<number, number>,
  present: ReadonlyMap<number, readonly number[]>,
  label: string,
): void {
  for (const [number, ordinals] of present) {
    const sorted = [...ordinals].sort((a, b) => a - b);
    if (sorted.some((ordinal, index) => ordinal !== index + 1))
      invalid(
        `${label} numbering for work-${number} cannot be reproduced without reuse`,
      );
    const floor = floors.get(number) ?? sorted.length;
    if (floor !== sorted.length)
      invalid(`${label} number floor for work-${number} cannot be reproduced`);
  }
  for (const [number, floor] of floors)
    if (floor > 0 && !present.has(number))
      invalid(`${label} number floor for work-${number} cannot be reproduced`);
}

function archived(raw: string, result: unknown, time: number) {
  const { requestId, fingerprint } = prepareReceipt("command", principal, raw, {
    op: raw,
    input: {},
  });
  return {
    id: requestId,
    fingerprint,
    scope: { family: "command" as const, ...receiptScope(principal) },
    status: "ok" as const,
    resultDigest: digestValue(result),
    retryUntil: time + 3_600_000,
  };
}

export function buildFrames(projection: V3LocalProjection) {
  floorNumber(projection.issueFloor);
  if (projection.issueFloor > MAX_TRANSCRIPT_FRAMES)
    invalid(
      `Issue number floor exceeds the transcript capacity (${MAX_TRANSCRIPT_FRAMES} frames)`,
    );
  const frames: Record<string, unknown>[] = [];
  const push = (frame: Record<string, unknown>) => {
    frames.push({
      format: "forge-cloud-commit/3",
      sequence: frames.length + 1,
      ...frame,
    });
  };
  const byNumber = new Map(
    projection.issues.map((issue) => [issue.number, issue]),
  );
  const created = new Map<number, Record<string, unknown>>();
  for (let n = 1; n <= projection.issueFloor; n++) {
    const issue = byNumber.get(n);
    if (issue === undefined) {
      const time = timeOf(projection.manifest.at);
      const iso = new Date(time).toISOString();
      const value = {
        id: `work-${n}`,
        prefix: projection.prefix,
        status: "open",
        labels: [],
        dependsOn: [],
        createdAt: iso,
        title: `Imported placeholder ${n}`,
      };
      const shown = {
        ...value,
        id: `${projection.prefix}-${n}`,
        revision: 1,
        updatedAt: iso,
      };
      delete (shown as Record<string, unknown>).prefix;
      if (!validateTrackerItem(shown).ok) invalid();
      const { id: _id, prefix: _prefix, ...item } = value;
      push({
        operation: "issue.create",
        time,
        events: [{ key: `r${n}`, revision: 1, value }],
        changes: [
          { key: `r${n}`, value: { revision: 1, value, updatedAt: iso } },
        ],
        outcome: archived(
          `import-create-${n}`,
          {
            ...item,
            id: `${projection.prefix}-${n}`,
            revision: 1,
            updatedAt: iso,
          },
          time,
        ),
      });
      push({
        operation: "fixture.delete",
        time,
        events: [{ key: `r${n}`, revision: 2 }],
        changes: [{ key: `r${n}`, value: { revision: 2, deleted: true } }],
      });
      continue;
    }
    const value = createdValue(issue.value, projection.prefix);
    created.set(n, value);
    const time = timeOf(String(issue.value.createdAt));
    const iso = new Date(time).toISOString();
    if (issue.value.createdAt !== iso) invalid();
    const { id: _id, prefix: _prefix, ...item } = value;
    if (
      !Array.isArray(value.dependsOn) ||
      !value.dependsOn.every((id): id is string => typeof id === "string") ||
      (value.parent !== undefined && typeof value.parent !== "string")
    )
      invalid();
    const shown = {
      ...item,
      ...shownLinks(
        {
          dependsOn: value.dependsOn,
          ...(value.parent === undefined ? {} : { parent: value.parent }),
        },
        projection.prefix,
      ),
      id: `${projection.prefix}-${n}`,
      revision: 1,
      updatedAt: iso,
    };
    if (!validateTrackerItem(shown).ok) invalid();
    push({
      operation: "issue.create",
      time,
      events: [{ key: `r${n}`, revision: 1, value }],
      changes: [
        { key: `r${n}`, value: { revision: 1, value, updatedAt: iso } },
      ],
      outcome: archived(`import-create-${n}`, shown, time),
    });
  }
  const commentGroups = new Map<number, number[]>();
  for (const comment of projection.comments) {
    const group = commentGroups.get(comment.number) ?? [];
    group.push(comment.ordinal);
    commentGroups.set(comment.number, group);
  }
  sequenceGroups(projection.commentFloors, commentGroups, "comment");
  for (const comment of [...projection.comments].sort(
    (a, b) => a.number - b.number || a.ordinal - b.ordinal,
  )) {
    if (!byNumber.has(comment.number)) invalid();
    const time = timeOf(comment.updatedAt);
    const actor = comment.updatedBy;
    if (!validateActor(actor).ok) invalid();
    const effect = commentEffect({
      id: `work-${comment.number}`,
      body: comment.body,
      actor,
      floor: comment.ordinal - 1,
      time,
      prefix: projection.prefix,
    });
    push({
      operation: "issue.comment",
      time,
      events: effect.events,
      outcome: archived(
        `import-comment-${comment.number}-${comment.ordinal}`,
        effect.result,
        time,
      ),
    });
  }
  const linkGroups = new Map<number, number[]>();
  for (const link of projection.links) {
    const group = linkGroups.get(link.number) ?? [];
    group.push(link.ordinal);
    linkGroups.set(link.number, group);
  }
  sequenceGroups(projection.linkFloors, linkGroups, "link");
  for (const link of [...projection.links].sort(
    (a, b) => a.number - b.number || a.ordinal - b.ordinal,
  )) {
    if (!byNumber.has(link.number)) invalid();
    const time = timeOf(link.updatedAt);
    const effect = linkEffect({
      id: `work-${link.number}`,
      relation: link.relation,
      url: link.url,
      actor: link.updatedBy,
      floor: link.ordinal - 1,
      time,
      prefix: projection.prefix,
    });
    push({
      operation: "issue.link",
      time,
      events: effect.events,
      outcome: archived(
        `import-link-${link.number}-${link.ordinal}`,
        effect.result,
        time,
      ),
    });
  }
  let closes = 0;
  for (const issue of projection.issues) {
    if (issue.value.status !== "closed") continue;
    closes++;
    const withoutReceipt = closedWithoutReceipt(issue.value);
    if ([...withoutReceipt].length > 2000 || !/\S/.test(withoutReceipt))
      invalid();
    const time = timeOf(issue.updatedAt);
    const current = created.get(issue.number)!;
    const reason =
      typeof issue.value.closeReason === "string" &&
      issue.value.closeReason !== ""
        ? issue.value.closeReason
        : undefined;
    const effect = closeEffect(
      {
        key: `r${issue.number}`,
        prefix: projection.prefix,
        revision: 2,
        withoutReceipt,
        ...(reason === undefined ? {} : { reason }),
      },
      current,
      time,
      undefined,
    );
    push({
      operation: "issue.close",
      time,
      events: effect.events,
      changes: effect.changes,
      outcome: archived(`import-close-${issue.number}`, effect.result, time),
    });
  }
  if (frames.length > MAX_TRANSCRIPT_FRAMES)
    invalid(
      `Import transcript exceeds the transcript capacity (${MAX_TRANSCRIPT_FRAMES} frames)`,
    );
  return { frames, closes };
}

function chunk(frames: readonly Record<string, unknown>[]): string[] {
  const pages: string[] = [];
  const openingBytes = 1;
  const separatorBytes = 1;
  let current: string[] = [];
  let bytes = openingBytes;
  for (const frame of frames) {
    const text = canonicalJson(frame);
    const added = Buffer.byteLength(text) + separatorBytes;
    if (openingBytes + added > PAGE_BYTES)
      invalid("a single import frame exceeds the page cap");
    if (bytes + added > PAGE_BYTES) {
      pages.push(`[${current.join(",")}]`);
      current = [];
      bytes = openingBytes;
    }
    current.push(text);
    bytes += added;
  }
  pages.push(`[${current.join(",")}]`);
  return pages;
}

export { chunk as importPages };

export interface V3LocalOptions {
  backup: string;
  manifest: string;
  out?: string;
  limits?: dump.Limits;
  acknowledgeLeftBehind?: string | undefined;
}

async function releaseCopy(
  handles: OwnedHandle<SqlDatabase>[],
  directory: string | undefined,
) {
  const closes = await Promise.allSettled(
    handles.reverse().map(async (handle) => handle.close()),
  );
  const failed = closes.find((close) => close.status === "rejected");
  try {
    if (directory)
      fs.rmSync(directory, {
        recursive: true,
        maxRetries: 10,
        retryDelay: 100,
      });
  } catch (error) {
    if (!failed) throw error;
  }
  if (failed) throw failed.reason;
}

export async function loadProjection(options: {
  backup: string;
  manifest: string;
  limits?: dump.Limits;
  measureOnly?: boolean;
}): Promise<V3LocalProjection & { usage: ReturnType<typeof dump.dumpUsage> }> {
  const { backup, measureOnly = false } = options;
  const manifest = sourceManifest(options.manifest);
  const limits = options.limits ?? dump.limitsFrom({});
  const handles: OwnedHandle<SqlDatabase>[] = [];
  let sourceDirectory: string | undefined;
  const clock = { now: () => Date.parse(manifest.at) };
  const checkPin = async (file = backup) => {
    if ((await digest(file)) !== manifest.sha256) invalid();
  };
  try {
    isolatedBackup(backup);
    await checkPin();
    const security =
      process.platform === "win32"
        ? privateFileGuard(windowsPrivateFiles())
        : undefined;
    sourceDirectory = fs.mkdtempSync(join(tmpdir(), ".forge-import-v3-"));
    security?.directory(sourceDirectory, true);
    const copy = join(sourceDirectory, ".source.sqlite");
    copyPrivateFile(backup, copy);
    await checkPin(copy);
    const source = await opened(copy, true, handles);
    const integrity = source.all("PRAGMA integrity_check");
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok")
      invalid();
    const scratch = await opened(":memory:", false, handles);
    const migrations = migrationPrefix(source);
    if (migrations.length < stateMigrations.length) {
      migrate(scratch, migrations);
      const writable = await opened(copy, false, handles);
      migrateVerifiedCopy(writable, scratch, clock);
    }
    source.exec("BEGIN");
    new StateOwner(scratch, clock).initialize();
    const {
      summary: projected,
      retained,
      numberFloors,
    } = projectSource(source, scratch, manifest, limits);
    const liveLeases = (projected.leftBehind.report as { liveLeases: number })
      .liveLeases;
    if (liveLeases > 0 && !measureOnly)
      invalid(`Live leases cannot be imported (${liveLeases} live)`);
    const eventRows = Number(
      source.get("SELECT COUNT(*) AS n FROM state_events")!.n,
    );
    const requestRows = Number(
      source.get("SELECT COUNT(*) AS n FROM state_requests")!.n,
    );
    const leaseRows = Number(
      source.get("SELECT COUNT(*) AS n FROM state_leases")!.n,
    );
    const issues: V3LocalIssue[] = [];
    const comments: V3LocalComment[] = [];
    const links: V3LocalLink[] = [];
    const extraCounts = new Map<string, number>();
    let commentPayload = 0;
    let linkPayload = 0;
    let closedReceipts = 0;
    const explicitPrefixes = new Set<string>();
    for (const record of retained ?? workRecords(source)) {
      const family = record.key.split(":")[0]!;
      if (family === "issue") {
        const match = /^issue:work-([1-9][0-9]*)$/.exec(record.key);
        if (!match || !isObject(record.value)) invalid();
        const value = record.value as Record<string, unknown>;
        const prefix =
          typeof value.prefix === "string" && value.prefix !== ""
            ? value.prefix
            : undefined;
        if (prefix !== undefined) {
          if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(prefix)) invalid();
          explicitPrefixes.add(prefix);
        }
        if (
          value.status === "closed" &&
          typeof value.receipt === "string" &&
          value.receipt !== ""
        )
          closedReceipts++;
        issues.push({
          number: workNumber(match[1]!),
          value,
          updatedAt: record.updatedAt,
          updatedBy: actorOf(record),
        });
      } else if (family === "comment") {
        const match = /^comment:work-([1-9][0-9]*):([1-9][0-9]*)$/.exec(
          record.key,
        );
        if (!match || !isObject(record.value)) invalid();
        const value = record.value as Record<string, unknown>;
        if (typeof value.body !== "string" || value.body === "") invalid();
        const payload = Object.keys(value).some(
          (key) => key !== "id" && key !== "body",
        );
        if (payload) commentPayload++;
        comments.push({
          number: workNumber(match[1]!),
          ordinal: workNumber(match[2]!),
          body: value.body,
          updatedAt: record.updatedAt,
          updatedBy: actorOf(record),
          payload,
        });
      } else if (family === "link") {
        const match = /^link:work-([1-9][0-9]*):([1-9][0-9]*)$/.exec(
          record.key,
        );
        if (!match || !isObject(record.value)) invalid();
        const value = record.value as Record<string, unknown>;
        if (
          typeof value.id !== "string" ||
          typeof value.relation !== "string" ||
          typeof value.url !== "string"
        )
          invalid();
        if (
          value.id !== `work-${match[1]}` ||
          Object.keys(value).some(
            (key) => key !== "id" && key !== "relation" && key !== "url",
          )
        )
          linkPayload++;
        links.push({
          number: workNumber(match[1]!),
          ordinal: workNumber(match[2]!),
          id: value.id,
          relation: value.relation,
          url: value.url,
          updatedAt: record.updatedAt,
          updatedBy: actorOf(record),
        });
      } else if (family === "allocation") {
        continue;
      } else if ((unencoded as readonly string[]).includes(family)) {
        extraCounts.set(family, (extraCounts.get(family) ?? 0) + 1);
      } else {
        invalid();
      }
    }
    if (explicitPrefixes.size > 1)
      invalid("mixed issue prefixes cannot be imported");
    let issueFloor = 0;
    const commentFloors = new Map<number, number>();
    const linkFloors = new Map<number, number>();
    for (const [key, entry] of numberFloors) {
      if (key === "allocation:issue:work-") {
        issueFloor = floorNumber(entry.number);
      } else {
        const comment = /^allocation:comment:work-([1-9][0-9]*):$/.exec(key);
        const link = /^allocation:link:work-([1-9][0-9]*):$/.exec(key);
        if (comment)
          commentFloors.set(workNumber(comment[1]!), floorNumber(entry.number));
        else if (link)
          linkFloors.set(workNumber(link[1]!), floorNumber(entry.number));
        else invalid();
      }
    }
    for (const issue of issues)
      if (issue.number > issueFloor && issueFloor > 0) invalid();
    if (issues.length > 0 && issueFloor === 0)
      issueFloor = Math.max(...issues.map((issue) => issue.number));
    if (issueFloor > MAX_TRANSCRIPT_FRAMES && !measureOnly)
      invalid(
        `Issue number floor exceeds the transcript capacity (${MAX_TRANSCRIPT_FRAMES} frames)`,
      );
    const extras = [
      ...[...extraCounts.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([family, count]) => ({
          namespace: "forge/work",
          shape: `${family}:*`,
          count,
          reason: "no v3 encoding; retained in the pre-cutover snapshot",
        })),
      ...(commentPayload > 0
        ? [
            {
              namespace: "forge/work",
              shape: "comment-payload:*",
              count: commentPayload,
              reason:
                "comment call or checkpoint payload beyond id and body has no v3 encoding",
            },
          ]
        : []),
      ...(linkPayload > 0
        ? [
            {
              namespace: "forge/work",
              shape: "link-payload:*",
              count: linkPayload,
              reason:
                "link identity beyond the stored work id or payload beyond id, relation and url has no v3 encoding",
            },
          ]
        : []),
      ...(closedReceipts > 0
        ? [
            {
              namespace: "forge/work",
              shape: "closed-receipt:*",
              count: closedReceipts,
              reason:
                "close receipt id is carried only as import text by a without-receipt close",
            },
          ]
        : []),
      ...(issues.length > 0
        ? [
            {
              namespace: "forge/work",
              shape: "issue-updated-metadata:*",
              count: issues.length,
              reason:
                "issue revision updatedAt and updatedBy are renumbered on replay; retained in the pre-cutover snapshot",
            },
          ]
        : []),
      ...(eventRows > 0
        ? [
            {
              namespace: "forge/work",
              shape: "state-events:*",
              count: eventRows,
              reason:
                "local event history is verified then discarded; the v3 head is the replayed frames",
            },
          ]
        : []),
      ...(requestRows > 0
        ? [
            {
              namespace: "*",
              shape: "request-receipts:*",
              count: requestRows,
              reason:
                "receipts that recognize a repeated request are dropped; repeating an old request after the import counts as new",
            },
          ]
        : []),
      ...(leaseRows - liveLeases > 0
        ? [
            {
              namespace: "forge/work",
              shape: "expired-leases:*",
              count: leaseRows - liveLeases,
              reason:
                "expired or released leases are dropped; no lease frames are imported",
            },
          ]
        : []),
    ];
    const base = projected.leftBehind
      .report as V3LocalProjection["leftBehind"]["report"];
    const report: V3LocalProjection["leftBehind"]["report"] = {
      ...base,
      records: [...base.records, ...extras],
    };
    const bytes = canonicalJson(report);
    return {
      manifest,
      prefix: explicitPrefixes.size === 1 ? [...explicitPrefixes][0]! : "work",
      repaired: projected.repaired,
      usage: projected.usage,
      issues: issues.sort((a, b) => a.number - b.number),
      comments,
      links,
      issueFloor,
      commentFloors,
      linkFloors,
      leftBehind: {
        report,
        bytes,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    };
  } finally {
    await releaseCopy(handles, sourceDirectory);
  }
}

interface BundleOwnership {
  created: boolean;
  existedAtStart: boolean;
  startBytes?: string;
  producedBytes?: string;
}

export function bundleFor(projection: V3LocalProjection) {
  const { leftBehind } = projection;
  const { frames, closes } = buildFrames(projection);
  const pages = chunk(frames);
  if (pages.length > TRANSCRIPT_PAGES)
    invalid(
      `Import transcript exceeds the transcript capacity (${TRANSCRIPT_PAGES} pages)`,
    );
  const bundleWithoutSha: Omit<V3ImportBundle, "bundleSha256"> = {
    format: "forge-v3-import/1",
    source: projection.manifest,
    prefix: projection.prefix,
    pages,
    pageSha256: pages.map((page) =>
      createHash("sha256").update(page).digest("hex"),
    ),
    counts: {
      issues: projection.issues.length,
      placeholders:
        projection.issueFloor -
        projection.issues.filter(
          (issue) => issue.number <= projection.issueFloor,
        ).length,
      comments: projection.comments.length,
      links: projection.links.length,
      closes,
      frames: frames.length,
    },
    leftBehind: { report: leftBehind.report, sha256: leftBehind.sha256 },
  };
  const bundleSha256 = v3ImportBundleSha256(bundleWithoutSha);
  const bundle: V3ImportBundle = { ...bundleWithoutSha, bundleSha256 };
  return bundle;
}

async function convertV3Inner(
  options: V3LocalOptions,
  ownership: BundleOwnership,
) {
  const projection = await loadProjection(options);
  const { leftBehind } = projection;
  const bundle = bundleFor(projection);
  const { pages, bundleSha256 } = bundle;
  ownership.producedBytes = JSON.stringify(bundle);
  if (options.out !== undefined) {
    const { out } = options;
    fs.mkdirSync(out, { mode: 0o700, recursive: true });
    const security =
      process.platform === "win32"
        ? privateFileGuard(windowsPrivateFiles())
        : undefined;
    security?.directory(out, true);
    const leftFile = join(out, "left-behind.json");
    if (leftBehind.report.records.length > 0) {
      if (fs.existsSync(leftFile)) {
        if (fs.readFileSync(leftFile, "utf8") !== leftBehind.bytes) invalid();
      } else {
        fs.writeFileSync(leftFile, leftBehind.bytes, {
          flag: "wx",
          mode: 0o600,
        });
      }
    }
    if (
      leftBehind.report.records.length > 0 &&
      options.acknowledgeLeftBehind !== leftBehind.sha256
    )
      ackRefused(leftBehind.sha256);
    if (
      leftBehind.report.records.length === 0 &&
      options.acknowledgeLeftBehind !== undefined &&
      options.acknowledgeLeftBehind !== leftBehind.sha256
    )
      invalid();
    isolatedBackup(options.backup);
    if ((await digest(options.backup)) !== projection.manifest.sha256)
      invalid();
    const file = join(out, "bundle.json");
    const bytes = JSON.stringify(bundle);
    if (fs.existsSync(file)) {
      if (fs.readFileSync(file, "utf8") !== bytes) invalid();
    } else {
      let createdHere = false;
      try {
        fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
        createdHere = true;
        ownership.created = true;
        if (JSON.stringify(JSON.parse(fs.readFileSync(file, "utf8"))) !== bytes)
          invalid();
      } catch (error) {
        if (createdHere) {
          fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 100 });
          throw error;
        }
        const code = (error as { code?: unknown }).code;
        if (
          code !== "EEXIST" ||
          !fs.existsSync(file) ||
          fs.readFileSync(file, "utf8") !== bytes
        )
          throw error;
      }
    }
  } else if (
    leftBehind.report.records.length > 0 &&
    options.acknowledgeLeftBehind !== leftBehind.sha256
  ) {
    ackRefused(leftBehind.sha256);
  }
  return {
    bundle,
    summary: {
      format: bundle.format,
      prefix: bundle.prefix,
      repaired: projection.repaired,
      counts: bundle.counts,
      pages: pages.length,
      bundleSha256,
      leftBehindSha256: leftBehind.sha256,
      leftBehindRecords: leftBehind.report.records.reduce(
        (total, entry) => total + entry.count,
        0,
      ),
    },
  };
}

export async function convertV3(options: V3LocalOptions) {
  const ownership: BundleOwnership = { created: false, existedAtStart: false };
  const file =
    options.out === undefined ? undefined : join(options.out, "bundle.json");
  if (file !== undefined && fs.existsSync(file)) {
    ownership.existedAtStart = true;
    ownership.startBytes = fs.readFileSync(file, "utf8");
  }
  try {
    return await convertV3Inner(options, ownership);
  } catch (error) {
    if (file !== undefined && fs.existsSync(file)) {
      const current = fs.readFileSync(file, "utf8");
      const identicalToProduced =
        ownership.producedBytes !== undefined &&
        current === ownership.producedBytes;
      const staleUnchanged =
        ownership.existedAtStart && current === ownership.startBytes;
      if (ownership.created || (staleUnchanged && !identicalToProduced))
        fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 100 });
    }
    throw error;
  }
}

export async function run(
  options: V3LocalOptions,
  convert: (options: V3LocalOptions) => Promise<unknown> = async (given) =>
    (await convertV3(given)).summary,
) {
  try {
    return respond(success("import-v3", await convert(options)));
  } catch (error) {
    const result = failure(
      error instanceof ForgeFailure ? error.error.code : "UNAVAILABLE",
      error instanceof ForgeFailure
        ? error.error.message
        : "Offline v3 import refused; no verified bundle",
    );
    return respond({
      ...result,
      error: {
        ...result.error,
        ...(error instanceof ForgeFailure && error.error.observed
          ? { observed: error.error.observed }
          : {}),
      },
    });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const args = process.argv.slice(2);
  const preview = args.includes("--preview");
  try {
    const { values: flags } = parseArgs({
      args: args.filter((arg) => arg !== "--preview"),
      options: Object.fromEntries(
        ["backup", "manifest", "out", "acknowledge-left-behind"].map((name) => [
          name,
          { type: "string", multiple: true },
        ]),
      ),
    });
    const one = (name: string) => {
      const values = flags[name];
      if (!Array.isArray(values) || values.length !== 1) invalid();
      return values[0]!;
    };
    if (preview && flags.out !== undefined) invalid();
    const source = { backup: one("backup"), manifest: one("manifest") };
    const reply = preview
      ? await run(source, previewImport)
      : await run({
          ...source,
          out: one("out"),
          acknowledgeLeftBehind: flags["acknowledge-left-behind"]?.[0],
        });
    process.stdout.write(JSON.stringify(reply.envelope) + "\n");
    process.exitCode = reply.exitCode;
  } catch {
    const reply = respond(
      failure(
        "INPUT_INVALID",
        preview
          ? "Expected --preview with --backup and --manifest, and no --out"
          : "Expected --backup, --manifest, --out and optional --acknowledge-left-behind SHA256",
      ),
    );
    process.stdout.write(JSON.stringify(reply.envelope) + "\n");
    process.exitCode = reply.exitCode;
  }
}
