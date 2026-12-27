import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  ARTIFACT_NAMESPACE,
  artifactRecords,
  type ArtifactRow,
} from "../../../src/blocks/artifact/store.ts";
import type { StateOwner } from "../../../src/core/state/index.ts";
import { memory } from "../../adapters/artifact-store/memory.ts";
import { actor, failure, workspace } from "./fixture.ts";

setDefaultTimeout(30_000);

const bytes = Buffer.from("a report");
const alpha = { project: "alpha", actor };
const about = {
  name: "report.txt",
  mediaType: "text/plain",
  classification: "internal",
} as const;

let space: ReturnType<typeof workspace>;
let blobs: ReturnType<typeof memory>;
beforeEach(() => {
  space = workspace();
  blobs = memory();
});
afterEach(() => space.close());

const rows = (owner: StateOwner) =>
  owner.list(ARTIFACT_NAMESPACE).map((row) => row.value as ArtifactRow);

test("put writes a pending row before the bytes and marks it verified after them", () =>
  space.state(async (owner) => {
    const states: string[] = [];
    const records = artifactRecords(
      owner,
      {
        ...blobs.store,
        put(key, input, options) {
          states.push(rows(owner)[0]!.state);
          return blobs.store.put(key, input, options);
        },
      },
      alpha,
    );
    const { row, created } = await records.put(bytes, about);
    expect(created).toBe(true);
    expect(states).toEqual(["pending"]);
    expect(rows(owner)).toEqual([row]);
    expect(row).toMatchObject({
      state: "verified",
      engine: "folder",
      classification: "internal",
      descriptor: { mediaType: "text/plain", size: bytes.length },
    });
    expect(row.storageKey).not.toContain(row.id.slice(4));
  }));

test("an interrupted put stays unverified, and putting the bytes again finishes it", () =>
  space.state(async (owner) => {
    const broken = artifactRecords(
      owner,
      {
        ...blobs.store,
        async put(key, input, options) {
          await blobs.store.put(key, input, options);
          throw new Error("power cut");
        },
      },
      alpha,
    );
    await expect(broken.put(bytes, about)).rejects.toThrow("power cut");
    const [left] = rows(owner);
    expect(left!.state).toBe("pending");
    const records = artifactRecords(owner, blobs.store, alpha);
    expect((await records.put(bytes, about)).row.id).toBe(left!.id);
    expect(rows(owner)[0]!.state).toBe("verified");
    expect(blobs.names()).toEqual([left!.storageKey]);
  }));

test("a put whose stored bytes do not match their digest is never marked verified", () =>
  space.state(async (owner) => {
    const records = artifactRecords(
      owner,
      {
        ...blobs.store,
        async put(key, input, options) {
          const result = await blobs.store.put(key, input, options);
          blobs.change(key);
          return result;
        },
      },
      alpha,
    );
    await expect(records.put(bytes, about)).rejects.toMatchObject({
      code: "BLOB_DIGEST_MISMATCH",
    });
    expect(rows(owner).map(({ state }) => state)).toEqual(["pending"]);
  }));

test("the same bytes twice in one project give one artifact, and another project gets its own", () =>
  space.state(async (owner) => {
    const records = artifactRecords(owner, blobs.store, alpha);
    const first = await records.put(bytes, about);
    const again = await records.put(bytes, { ...about, name: "b.txt" });
    expect(again).toEqual({ row: first.row, created: false });
    expect(blobs.names()).toHaveLength(1);
    const other = await artifactRecords(owner, blobs.store, {
      ...alpha,
      project: "beta",
    }).put(bytes, about);
    expect(other.created).toBe(true);
    expect(other.row.id).not.toBe(first.row.id);
    expect(blobs.names()).toHaveLength(2);
  }));

test("a row from an engine this Forge does not know is refused", () =>
  space.state(async (owner) => {
    const records = artifactRecords(owner, blobs.store, alpha);
    const { row } = await records.put(bytes, about);
    const [record] = owner.list(ARTIFACT_NAMESPACE);
    owner.put(
      ARTIFACT_NAMESPACE,
      record!.key,
      { ...row, engine: "later" },
      actor,
      { expectRevision: record!.revision },
    );
    expect((await failure(records.put(bytes, about))).code).toBe("UNAVAILABLE");
  }));
