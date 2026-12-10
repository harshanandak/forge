import { expect, setDefaultTimeout, test } from "bun:test";
import {
  DIRECTORY_PAGES,
  PAGE_BYTES,
  ROSTER_PAGES,
  TRANSCRIPT_PAGES,
  admits,
  transcriptAdmissionBytes,
  transcriptPagesFrom,
} from "../../cloud/src/v3-store.ts";
import { roster } from "../../cloud/src/v3-checkpoint.ts";
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { fixture } from "./v3-project.fixture.ts";

setDefaultTimeout(1000);

const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeFailure);
    return (error as ForgeFailure).error;
  }
  throw new Error("Expected the transcript page configuration to be refused");
};

test("FORGE_CLOUD_V3_TRANSCRIPT_PAGES defaults to the roster-scale budget", () => {
  expect(transcriptPagesFrom({})).toBe(TRANSCRIPT_PAGES);
  expect(transcriptPagesFrom({ FORGE_CLOUD_V3_TRANSCRIPT_PAGES: "1" })).toBe(1);
  expect(
    transcriptPagesFrom({
      FORGE_CLOUD_V3_TRANSCRIPT_PAGES: String(TRANSCRIPT_PAGES),
    }),
  ).toBe(TRANSCRIPT_PAGES);
});

test("the transcript page default leaves room for the widest bucket roster", () => {
  expect(TRANSCRIPT_PAGES).toBe(ROSTER_PAGES - 2 * DIRECTORY_PAGES);
  expect(TRANSCRIPT_PAGES + 2 * DIRECTORY_PAGES).toBe(ROSTER_PAGES);
});

test("half-page frames that would overflow the widest roster fail admission", () => {
  const zero = {
    transcript: 0,
    snapshot: 0,
    directory: 0,
    rows: 0,
    raw: 0,
    leases: 0,
  };
  const frames = TRANSCRIPT_PAGES + 1;
  const body = canonicalJson([{ pad: "x".repeat(PAGE_BYTES / 2) }]);
  expect(Buffer.byteLength(body)).toBeGreaterThan(PAGE_BYTES / 2);
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(PAGE_BYTES);
  const pages = new Map<string, string>();
  for (let ordinal = 0; ordinal < DIRECTORY_PAGES; ordinal++) {
    pages.set(`directory:${ordinal}`, "[]");
    pages.set(`snapshot:${ordinal}`, "");
  }
  const bytes = Buffer.byteLength(body);
  const hash = digestBytes(body);
  const transcripts = Array.from({ length: frames }, (_value, ordinal) => ({
    id: `transcript:${ordinal}`,
    ordinal,
    count: 1,
    bytes,
    hash,
  }));
  for (let ordinal = 0; ordinal < frames; ordinal++)
    pages.set(`transcript:${ordinal}`, body);
  expect(frames + 2 * DIRECTORY_PAGES).toBeGreaterThan(ROSTER_PAGES);
  expect(() => roster(pages, [], frames, transcripts)).toThrow();
  const transcript = frames * Buffer.byteLength(body);
  expect(transcript).toBeGreaterThan(transcriptAdmissionBytes());
  expect(transcript).toBeLessThan(transcriptAdmissionBytes(638));
  expect(admits(zero, { ...zero, transcript }, zero, zero, 638)).toBe(true);
  expect(admits(zero, { ...zero, transcript }, zero, zero)).toBe(false);
});

test("transcript admission bytes use the conservative fragmentation bound", () => {
  expect(transcriptAdmissionBytes(1)).toBe(PAGE_BYTES);
  expect(transcriptAdmissionBytes(2)).toBe(PAGE_BYTES);
  expect(transcriptAdmissionBytes(3)).toBe(PAGE_BYTES);
  expect(transcriptAdmissionBytes(4)).toBe(2 * PAGE_BYTES);
  expect(transcriptAdmissionBytes(TRANSCRIPT_PAGES)).toBe(288 * PAGE_BYTES);
});

test.each(["", "0", "-1", "1.5", "3x", " 3", String(TRANSCRIPT_PAGES + 1)])(
  "FORGE_CLOUD_V3_TRANSCRIPT_PAGES refuses invalid value %s",
  (value) => {
    const env = { FORGE_CLOUD_V3_TRANSCRIPT_PAGES: value };
    expect(refusal(() => transcriptPagesFrom(env))).toMatchObject({
      code: "UNAVAILABLE",
      retry: "never",
    });
    expect(refusal(() => fixture(undefined, env))).toMatchObject({
      code: "UNAVAILABLE",
      retry: "never",
    });
  },
);
