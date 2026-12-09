import { expect, setDefaultTimeout, test } from "bun:test";
import {
  PAGE_BYTES,
  TRANSCRIPT_PAGES,
  transcriptAdmissionBytes,
  transcriptPagesFrom,
} from "../../cloud/src/v3-store.ts";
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

test("transcript admission bytes use the conservative fragmentation bound", () => {
  expect(transcriptAdmissionBytes(1)).toBe(PAGE_BYTES);
  expect(transcriptAdmissionBytes(2)).toBe(PAGE_BYTES);
  expect(transcriptAdmissionBytes(3)).toBe(PAGE_BYTES);
  expect(transcriptAdmissionBytes(4)).toBe(2 * PAGE_BYTES);
  expect(transcriptAdmissionBytes(638)).toBe(319 * PAGE_BYTES);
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
