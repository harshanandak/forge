import assert from "node:assert/strict";
import type { SqlDatabase } from "../../src/ports/store.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
} from "../../src/core/config/pointer.ts";
import {
  digestProjection,
  inventory,
  pack,
  roster,
} from "../src/v3-checkpoint.ts";
import {
  archive,
  COMMIT_FORMAT,
  PAGE_BYTES,
  recoverPortableTranscript,
  transcriptDigestOf,
  TRANSCRIPT_PAGES,
} from "../src/v3-store.ts";
import { commentEffect, linkEffect } from "../src/v3-record-transitions.ts";
import { signRoot, type Seal } from "../src/v3-seal.ts";

const ACTOR = { kind: "agent", id: "v3-cost-seed" } as const;
const PREFIX = "work";
const TIME = 1_700_000_000_000;
const BATCH = 400;
const EVERY = 10;
const principal = `sha256:${"0".repeat(64)}`;

interface OutcomeInput {
  readonly operation: string;
  readonly input: unknown;
}

const inputDigest = ({ operation, input }: OutcomeInput) =>
  digestValue({
    op: operation,
    requestId: `v3-cost-${operation}`,
    input,
    context: { actor: ACTOR },
    device: "v3-cost-device",
  });

function outcome(
  seed: string,
  operation: string,
  input: unknown,
  result: unknown,
) {
  return {
    id: `c2:${digestValue(seed).slice(7)}`,
    fingerprint: canonicalJson({
      scope: { principal, version: 2 },
      input: inputDigest({ operation, input }),
    }),
    scope: { family: "command", principal, version: 2 },
    status: "ok",
    result,
    retryUntil: TIME + 3_600_000,
  };
}

function fixtureFrames(size: number): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = [];
  for (let start = 1; start <= size; start += BATCH) {
    const end = Math.min(size, start + BATCH - 1);
    const events = [];
    for (let number = start; number <= end; number++) {
      const value = {
        id: `work-${number}`,
        prefix: PREFIX,
        title: `v3 cost seed ${number}`,
        status: "open",
        labels: [],
        dependsOn: [],
        createdAt: new Date(TIME).toISOString(),
      };
      events.push({
        key: `r${number}`,
        revision: 1,
        value,
      });
    }
    frames.push({
      operation: "fixture.put",
      time: TIME,
      events,
      changes: events.map(({ key, revision, value }) => ({
        key,
        value: { revision, value },
      })),
    });
  }
  return frames;
}

function effectFrames(size: number): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = [];
  for (let number = EVERY; number <= size; number += EVERY) {
    const id = `work-${number}`;
    const commentInput = {
      id,
      body: `v3 cost seeded comment ${number}`,
    };
    const comment = commentEffect({
      id,
      body: commentInput.body,
      actor: ACTOR,
      floor: 0,
      time: TIME + number,
      prefix: PREFIX,
    });
    frames.push({
      operation: "issue.comment",
      time: TIME + number,
      events: comment.events,
      outcome: outcome(
        `comment-${number}`,
        "issue.comment",
        commentInput,
        comment.result,
      ),
    });
    const linkInput = {
      id,
      relation: "related",
      url: `https://example.invalid/v3-cost/${number}`,
    };
    const link = linkEffect({
      id,
      relation: linkInput.relation,
      url: linkInput.url,
      actor: ACTOR,
      floor: 0,
      time: TIME + number + 1,
      prefix: PREFIX,
    });
    frames.push({
      operation: "issue.link",
      time: TIME + number + 1,
      events: link.events,
      outcome: outcome(`link-${number}`, "issue.link", linkInput, link.result),
    });
  }
  return frames;
}

function transcriptPages(frames: readonly Record<string, unknown>[]): {
  readonly bodies: readonly string[];
  readonly count: number;
} {
  const archived = frames.map((frame, index) =>
    archive(
      canonicalJson({
        ...frame,
        format: COMMIT_FORMAT,
        sequence: index + 1,
      }),
    ),
  );
  for (const frame of archived)
    assert.ok(
      Buffer.byteLength(canonicalJson([frame])) <= PAGE_BYTES,
      "seed frame exceeds the transcript page cap",
    );
  const bodies: string[] = [];
  let current: unknown[] = [];
  const flush = () => {
    if (current.length === 0) return;
    bodies.push(canonicalJson(current));
    current = [];
  };
  for (const frame of archived) {
    const next = [...current, frame];
    if (
      current.length > 0 &&
      Buffer.byteLength(canonicalJson(next)) > PAGE_BYTES
    )
      flush();
    current.push(frame);
  }
  flush();
  return { bodies, count: archived.length };
}

export interface V3CostSeedSummary {
  readonly head: number;
  readonly buckets: number;
  readonly transcriptPages: number;
  readonly projectionPages: number;
  readonly issues: number;
  readonly comments: number;
  readonly links: number;
}

export function writeV3CostSeed(
  db: SqlDatabase,
  seal: Seal,
  size: number,
): V3CostSeedSummary {
  assert.ok(size === 1000 || size === 8000);
  const genesisRow = db.get("SELECT body FROM cloud_v3_root WHERE id=1") as
    { body?: unknown } | undefined;
  assert.ok(genesisRow !== undefined && typeof genesisRow.body === "string");
  const genesisBody = genesisRow.body;
  const frames = [...fixtureFrames(size), ...effectFrames(size)];
  const transcript = transcriptPages(frames);
  const image = recoverPortableTranscript(db, transcript.bodies, () => {
    throw new Error("seed transcript must not contain lease frames");
  });
  assert.equal(image.head, transcript.count);
  const items = inventory(image, new Map());
  let buckets = 1;
  let projectionPages = pack(items, buckets);
  while (
    buckets < 32 &&
    [...projectionPages.values()].some(
      (body) => Buffer.byteLength(body) > PAGE_BYTES,
    )
  ) {
    buckets *= 2;
    projectionPages = pack(items, buckets);
  }
  assert.ok(
    [...projectionPages.values()].every(
      (body) => Buffer.byteLength(body) <= PAGE_BYTES,
    ),
  );
  const pages = new Map(projectionPages);
  transcript.bodies.forEach((body, ordinal) =>
    pages.set(`transcript:${ordinal}`, body),
  );
  const projection = roster(
    pages,
    items,
    image.head,
    undefined,
    TRANSCRIPT_PAGES,
  );
  const genesis = JSON.parse(genesisBody) as Record<string, unknown>;
  const root = {
    ...genesis,
    ...projection,
    generation: 1,
    parentDigest: digestBytes(genesisBody),
    coveredHead: image.head,
    eventWatermark: image.eventWatermark,
    transcriptDigest: transcriptDigestOf(transcript.bodies),
    publicDigest: digestProjection(items),
    privateDigest: digestValue([]),
  };
  const body = canonicalJson(root);
  db.transaction(() => {
    db.run("DELETE FROM cloud_v3_commits");
    db.run("DELETE FROM cloud_v3_pages");
    for (const page of projection.pages)
      db.run("INSERT INTO cloud_v3_pages(id,body) VALUES (?,?)", [
        page.id,
        pages.get(page.id)!,
      ]);
    db.run("UPDATE cloud_v3_root SET body=?, seal=? WHERE id=1", [
      body,
      signRoot(seal, body),
    ]);
  });
  return {
    head: image.head,
    buckets,
    transcriptPages: transcript.bodies.length,
    projectionPages: projection.pages.length,
    issues: size,
    comments: Math.floor(size / EVERY),
    links: Math.floor(size / EVERY),
  };
}
