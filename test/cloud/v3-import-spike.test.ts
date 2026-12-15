import { expect, setDefaultTimeout, test } from "bun:test";
import { prepareReceipt } from "../../cloud/src/command-write.ts";
import {
  receiptScope,
  type ReceiptPrincipal,
} from "../../cloud/src/issue-request-id.ts";
import type { AdmitLeaseRequest } from "../../cloud/src/lease-command.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { authorityFault, isDigest } from "../../cloud/src/v3-authority.ts";
import { scopeRequestId } from "../../cloud/src/issue-request-id.ts";
import {
  digestProjection,
  inventory,
  pack,
  archivedCheck,
} from "../../cloud/src/v3-checkpoint.ts";
import {
  encodePortable,
  readPortableObject,
  restoreV3Object,
} from "../../cloud/src/v3-restore.ts";
import { signManifest } from "../../cloud/src/v3-seal.ts";
import {
  COLLECTIONS,
  foldTranscriptPages,
  readV3Value,
  recoverPortableTranscript,
  recoverV3,
  unavailable,
  type Frame,
} from "../../cloud/src/v3-store.ts";
import {
  closeEffect,
  commentEffect,
  linkEffect,
  recordNumber,
  resultMatches,
} from "../../cloud/src/v3-record-transitions.ts";
import { evaluateMergeEvidence } from "../../cloud/src/merge-evidence.ts";
import {
  buildEvidenceReceipt,
  evidenceReceiptId,
} from "../../cloud/src/v3-evidence.ts";
import { fixture as mergeFixture } from "./merge-evidence.fixture.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
} from "../../src/core/config/pointer.ts";
import { guardFixture, newKey } from "./v3-project.fixture.ts";

setDefaultTimeout(30_000);

const time = Date.parse("2026-11-20T12:00:00.000Z");
const updatedAt = new Date(time).toISOString();
const actor = { kind: "agent", id: "fixture" } as const;
const principal: ReceiptPrincipal = ["owner", "laptop", "fixture"];
const prefix = "forge";
const refuseAdmit: AdmitLeaseRequest = () => {
  throw new Error("imported transcript must not contain lease frames");
};

type WireFrame = Frame & {
  readonly format: "forge-cloud-commit/3";
  readonly sequence: number;
};

const archivedOutcome = (raw: string, result: unknown) => {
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
};

const item = {
  status: "open",
  labels: [] as string[],
  dependsOn: [] as string[],
  createdAt: updatedAt,
  title: "Imported issue",
  body: "Details",
};
const issueValue = { ...item, id: "work-1", prefix };
const createResult = { ...item, id: "forge-1", revision: 1, updatedAt };

const createFrame = (revision = 1): WireFrame => ({
  format: "forge-cloud-commit/3",
  operation: "issue.create",
  sequence: 1,
  time,
  events: [{ key: "r1", revision, value: issueValue }],
  changes: [{ key: "r1", value: { revision, value: issueValue, updatedAt } }],
  outcome: archivedOutcome("import-create", createResult),
});

const commentBody = "First comment";
const comment = commentEffect({
  id: "work-1",
  body: commentBody,
  actor,
  floor: 0,
  time: time + 1_000,
  prefix,
});
const commentFrame: WireFrame = {
  format: "forge-cloud-commit/3",
  operation: "issue.comment",
  sequence: 2,
  time: time + 1_000,
  events: comment.events,
  outcome: archivedOutcome("import-comment", comment.result),
};

const linkRelation = "see-also";
const linkUrl = "https://example.com/spec";
const link = linkEffect({
  id: "work-1",
  relation: linkRelation,
  url: linkUrl,
  actor,
  floor: 0,
  time: time + 2_000,
  prefix,
});
const linkFrame: WireFrame = {
  format: "forge-cloud-commit/3",
  operation: "issue.link",
  sequence: 3,
  time: time + 2_000,
  events: link.events,
  outcome: archivedOutcome("import-link", link.result),
};

const goldenFrames = [createFrame(), commentFrame, linkFrame];
const goldenPage = canonicalJson(goldenFrames);

const fold = (
  frames: readonly unknown[],
  admit: AdmitLeaseRequest = refuseAdmit,
) => {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
  });
  const db = writableStore(f.storage);
  try {
    const page = canonicalJson(frames);
    return { f, db, image: recoverPortableTranscript(db, [page], admit) };
  } catch (error) {
    f.db.close();
    throw error;
  }
};

const foldError = (frames: readonly unknown[]) => {
  try {
    fold(frames);
  } catch (error) {
    return error;
  }
  throw new Error("expected the fold to refuse");
};

const expectUnavailable = (error: unknown) => {
  expect(error).toBeInstanceOf(ForgeFailure);
  expect((error as ForgeFailure).error.code).toBe("UNAVAILABLE");
};

test("golden forge-cloud-commit/3 frames pass authorityFault in portable replay and fold through the unverified path", () => {
  for (const frame of goldenFrames)
    expect(authorityFault(frame as never, true)).toBeUndefined();
  const { f, image } = fold(goldenFrames);
  using _db = f.db;
  expect(image.head).toBe(3);
  expect(image.eventWatermark).toBe(3);
  expect(image.recordFloor).toBe(1);
  expect(image.entries.lease.size).toBe(0);
  expect(image.entries.witness.size).toBe(0);
});

test("a lease.claim frame reaches the admit callback and the refusing admit rejects the import fold", () => {
  const holder = {
    actor,
    session: { id: "fixture", device: "laptop" },
  };
  const lease = {
    subject: "issue:work-1",
    holder,
    generation: 1,
    expiresAt: new Date(time + 60_000).toISOString(),
  };
  const scope = receiptScope(principal);
  const fingerprint = canonicalJson({
    scope,
    route: "claim",
    subject: lease.subject,
    holder,
    generation: null,
    ttlMs: 60_000,
  });
  const outcome = {
    id: scopeRequestId("lease", principal, "import-lease-claim"),
    fingerprint,
    scope: { family: "lease" as const, ...scope },
    status: "ok",
    retryUntil: time + 3_600_000,
  };
  const frame: WireFrame = {
    format: "forge-cloud-commit/3",
    operation: "lease.claim",
    sequence: 1,
    time,
    events: [],
    lease,
    outcome,
    witness: {
      namespace: "forge/work",
      id: outcome.id,
      subject: lease.subject,
      generation: 1,
      digest: digestBytes(fingerprint),
    },
  };
  expect(authorityFault(frame as never, true)).toBeUndefined();
  let admitted = 0;
  const refusingAdmit: AdmitLeaseRequest = () => {
    admitted++;
    throw new Error("imported transcript must not contain lease frames");
  };
  let error: unknown;
  try {
    fold([frame], refusingAdmit);
  } catch (caught) {
    error = caught;
  }
  expect(admitted).toBe(1);
  expectUnavailable(error);
});

test("golden frames carry no comments links or evidence frame keys and those collections are derived by verifyRecordFrame", () => {
  const frameKeys =
    "basis,changes,events,evidence,format,lease,operation,outcome,sequence,time,witness".split(
      ",",
    );
  for (const frame of goldenFrames) {
    expect(Object.keys(frame).every((key) => frameKeys.includes(key))).toBe(
      true,
    );
    expect(frame).not.toHaveProperty("comments");
    expect(frame).not.toHaveProperty("links");
  }
  expect(commentFrame).not.toHaveProperty("changes");
  expect(linkFrame).not.toHaveProperty("changes");
  const { f, db, image } = fold(goldenFrames);
  using _db = f.db;
  expect(readV3Value(db, image, "record", "r1")).toEqual(issueValue);
  expect(readV3Value(db, image, "comment", "c1.1")).toEqual(
    comment.writes[0]!.value,
  );
  expect(readV3Value(db, image, "comment", "c1")).toEqual({ floor: 1 });
  expect(readV3Value(db, image, "link", "l1.1")).toEqual(link.writes[0]!.value);
  expect(readV3Value(db, image, "link", "l1")).toEqual({ floor: 1 });
  expect(image.entries.evidence.size).toBe(0);
});

test("a literal comments frame key is refused by validShape during portable fold", () => {
  const control = fold([createFrame(), commentFrame, linkFrame]);
  using _db = control.f.db;
  expect(control.image.head).toBe(3);
  const bad = { ...commentFrame, comments: comment.writes };
  expect(authorityFault(bad, true)).toBeUndefined();
  expectUnavailable(foldError([createFrame(), bad, linkFrame]));
});

test("an evidence key outside a receipted issue.close is an authority fault because evidence is derived only there", () => {
  expect(authorityFault({ ...commentFrame, evidence: { id: "x" } }, true)).toBe(
    "evidence",
  );
});

test("issue.create genesis must be revision 1 so a local revision 7 cannot be imported as issue.create", () => {
  const control = fold([createFrame(1)]);
  using _db = control.f.db;
  expect(control.image.head).toBe(1);
  const rev7 = createFrame(7);
  expect(authorityFault(rev7 as never, true)).toBeUndefined();
  expect(resultMatches(rev7.outcome!, createResult)).toBe(true);
  expect(rev7.events[0]).toEqual({
    key: "r1",
    revision: 7,
    value: issueValue,
  });
  expectUnavailable(foldError([rev7]));
});

test("fixture.put genesis carries revision 7 because verifyRecordFrame only requires a nat above the prior revision there", () => {
  const frame: WireFrame = {
    format: "forge-cloud-commit/3",
    operation: "fixture.put",
    sequence: 1,
    time,
    events: [{ key: "r1", revision: 7, value: issueValue }],
    changes: [{ key: "r1", value: { revision: 7, value: issueValue } }],
  };
  expect(authorityFault(frame as never, true)).toBeUndefined();
  const { f, db, image } = fold([frame]);
  using _db = f.db;
  expect(image.recordFloor).toBe(1);
  expect(image.entries.record.get("r1")?.revision).toBe(7);
  expect(readV3Value(db, image, "record", "r1")).toEqual(issueValue);
  const items = inventory(image, new Map());
  expect(items).toContainEqual(["record", "r1", canonicalJson(issueValue), 7]);
});

test("landing reopen attempt cleanup selection and slots have no v3 collection and cannot be encoded as record keys because recordNumber requires rN", () => {
  expect([...COLLECTIONS].sort() as string[]).toEqual(
    [
      "block",
      "comment",
      "control",
      "evidence",
      "issuehead",
      "lease",
      "link",
      "memory",
      "outcome",
      "record",
      "witness",
    ].sort(),
  );
  const keys = [
    "landing:work-1:1",
    "reopen:work-1:1",
    "attempt:work-1:attempt-1",
    "evidence:attempt:work-1:attempt-1:1",
    "cleanup:work-1",
    "selection:work-1",
    "slots:work-1",
  ];
  expect(recordNumber("r1")).toBe(1);
  const control = fold([
    {
      format: "forge-cloud-commit/3",
      operation: "fixture.put",
      sequence: 1,
      time,
      events: [{ key: "r1", revision: 1, value: { id: "work-1" } }],
      changes: [{ key: "r1", value: { revision: 1, value: { id: "work-1" } } }],
    },
  ]);
  using _controlDb = control.f.db;
  expect(control.image.head).toBe(1);
  for (const key of keys) {
    expect(recordNumber(key)).toBe(0);
    const frame: WireFrame = {
      format: "forge-cloud-commit/3",
      operation: "fixture.put",
      sequence: 1,
      time,
      events: [{ key, revision: 1, value: { id: "work-1" } }],
      changes: [{ key, value: { revision: 1, value: { id: "work-1" } } }],
    };
    expect(authorityFault(frame as never, true)).toBeUndefined();
    expectUnavailable(foldError([frame]));
  }
});

test("landing reopen attempt cleanup selection and slots can only ride inside the rN aggregate value today", () => {
  const value = {
    ...issueValue,
    slots: { count: 1, next: 2 },
    selection: { mode: "none", chosen: [] },
  };
  const frame: WireFrame = {
    format: "forge-cloud-commit/3",
    operation: "fixture.put",
    sequence: 1,
    time,
    events: [{ key: "r1", revision: 1, value }],
    changes: [{ key: "r1", value: { revision: 1, value } }],
  };
  const { f, db, image } = fold([frame]);
  using _db = f.db;
  expect(readV3Value(db, image, "record", "r1")).toEqual(value);
});

test("folded golden image mints inventory and a signed portable object that restoreV3Object activates stopped into an empty project with identical readback", () => {
  const source = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key: newKey() },
  );
  using _sourceDb = source.db;
  const sourceDb = writableStore(source.storage);
  const seal = source.seal();
  const image = recoverPortableTranscript(sourceDb, [goldenPage], refuseAdmit);
  const items = inventory(image, new Map());
  const pages = new Map(pack(items, 1));
  pages.set("transcript:0", goldenPage);
  const members = ["directory:0", "snapshot:0", "transcript:0"].map((id) => ({
    id,
    bytes: Buffer.byteLength(pages.get(id)!),
    hash: digestBytes(pages.get(id)!),
  }));
  const unsigned = {
    format: "forge-cloud-portable/5" as const,
    head: image.head,
    eventWatermark: image.eventWatermark,
    recordFloor: image.recordFloor,
    publicDigest: digestProjection(items),
    pages: members,
    source: "local-import:fixture",
  };
  const manifest = signManifest(seal, unsigned);
  const pin = digestBytes(canonicalJson(manifest));
  const portablePages = members.map(({ id }) => ({ id, body: pages.get(id)! }));
  const bytes = encodePortable(manifest, portablePages, pin);
  const r2Key = `portable/5/${digestBytes(bytes).slice("sha256:".length)}`;
  const portable = readPortableObject(seal, r2Key, bytes);

  const target = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key: source.env.V3_SEAL_KEY as string },
  );
  using _targetDb = target.db;
  const targetDb = writableStore(target.storage);
  expect(
    restoreV3Object(targetDb, target.seal(), portable, refuseAdmit),
  ).toEqual({
    page: 0,
    verified: true,
  });
  const restored = recoverV3(
    targetDb,
    target.seal(),
    archivedCheck(targetDb, {
      admit: refuseAdmit,
      failure: unavailable,
      backing: portable,
    }),
  );
  expect(typeof restored.root.activationDigest).toBe("string");
  expect(isDigest(restored.root.activationDigest)).toBe(true);
  const control = readV3Value(targetDb, restored, "control", "global") as {
    version: unknown;
    incarnation: unknown;
    epoch: unknown;
    resumeAllEpoch: unknown;
    stopAll: string;
  };
  expect(Object.keys(control).sort()).toEqual([
    "epoch",
    "incarnation",
    "resumeAllEpoch",
    "stopAll",
    "version",
  ]);
  expect(control).toMatchObject({
    version: 1,
    incarnation: restored.root.incarnation,
    epoch: 1,
    resumeAllEpoch: 0,
  });
  expect(typeof control.stopAll).toBe("string");
  expect(Number.isNaN(Date.parse(control.stopAll))).toBe(false);
  expect(new Date(control.stopAll).toISOString()).toBe(control.stopAll);
  expect(readV3Value(targetDb, restored, "record", "r1")).toEqual(issueValue);
  expect(readV3Value(targetDb, restored, "comment", "c1.1")).toEqual(
    comment.writes[0]!.value,
  );
  expect(readV3Value(targetDb, restored, "comment", "c1")).toEqual({
    floor: 1,
  });
  expect(readV3Value(targetDb, restored, "link", "l1.1")).toEqual(
    link.writes[0]!.value,
  );
  expect(readV3Value(targetDb, restored, "link", "l1")).toEqual({ floor: 1 });
  expect(restored.entries.lease.size).toBe(0);
  expect(restored.entries.witness.size).toBe(0);
  const buffers = new Map(
    [...portable.pages].map(([id, body]) => [id, Buffer.from(body)]),
  );
  const restoredItems = inventory(restored, buffers);
  for (const item of items) expect(restoredItems).toContainEqual(item);
  expect(restoredItems.length).toBe(items.length + 1);
  expect(
    restoredItems.filter(([collection]) => collection === "control"),
  ).toHaveLength(1);
});

test("a receipted issue.close derives the evidence collection keyed by issue id because verifyRecordFrame returns evidence only on that path", () => {
  const delivers = linkEffect({
    id: "work-1",
    relation: "delivers",
    url: "https://github.com/owner/repo/pull/490",
    actor,
    floor: 0,
    time: time + 1_000,
    prefix,
  });
  const deliversFrame: WireFrame = {
    format: "forge-cloud-commit/3",
    operation: "issue.link",
    sequence: 2,
    time: time + 1_000,
    events: delivers.events,
    outcome: archivedOutcome("import-delivers", delivers.result),
  };
  const mf = mergeFixture();
  const binding = {
    ...mf.expected,
    issueId: "work-1",
    linkKey: "link:work-1:1",
    prNumber: 490,
  };
  const observation = { ...mf.observation, binding };
  const evaluated = evaluateMergeEvidence(
    mf.policy,
    binding,
    observation,
    updatedAt,
  );
  expect(evaluated.eligible).toBe(true);
  if (!evaluated.eligible) return;
  const closeIdentity = prepareReceipt("command", principal, "import-close", {
    op: "import-close",
    input: {},
  });
  const receiptId = evidenceReceiptId(
    prefix,
    "work-1",
    closeIdentity.requestId,
  );
  const receipt = buildEvidenceReceipt(
    {
      candidate: evaluated.candidate,
      policy: mf.policy,
      binding: evaluated.candidate.binding,
      repository: { host: "github.com", owner: "owner", repo: "repo" },
    } as never,
    "fixture",
    "fixture",
    "1",
    receiptId,
  );
  const closeTime = time + 2_000;
  const effect = closeEffect(
    { key: "r1", prefix, revision: 2, receipt: receipt.id },
    issueValue,
    closeTime,
    undefined,
  );
  const closeFrame: WireFrame = {
    format: "forge-cloud-commit/3",
    operation: "issue.close",
    sequence: 3,
    time: closeTime,
    events: effect.events,
    changes: effect.changes,
    evidence: receipt,
    outcome: {
      id: closeIdentity.requestId,
      fingerprint: closeIdentity.fingerprint,
      scope: { family: "command" as const, ...receiptScope(principal) },
      status: "ok",
      resultDigest: digestValue(effect.result),
      retryUntil: time + 3_600_000,
    },
  };
  expect(authorityFault(closeFrame as never, true)).toBeUndefined();
  const { f, db, image } = fold([createFrame(), deliversFrame, closeFrame]);
  using _db = f.db;
  expect(readV3Value(db, image, "evidence", "work-1")).toEqual(receipt);
  expect(readV3Value(db, image, "record", "r1")).toEqual(
    (effect.changes[0]!.value as { value: unknown }).value,
  );
  expect(image.entries.record.get("r1")?.revision).toBe(2);
});

test("foldTranscriptPages in portable mode folds the same golden page as recoverPortableTranscript", () => {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
  });
  using _db = f.db;
  const db = writableStore(f.storage);
  const viaPages = foldTranscriptPages(
    db,
    [goldenPage],
    "portable",
    refuseAdmit,
  );
  expect(viaPages.head).toBe(3);
  expect(inventory(viaPages, new Map())).toEqual(
    inventory(
      recoverPortableTranscript(db, [goldenPage], refuseAdmit),
      new Map(),
    ),
  );
});
