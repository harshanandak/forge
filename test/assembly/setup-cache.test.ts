import { expect, test } from "bun:test";
import type { PathRecord } from "../../src/adapters/fs/index.ts";
import { recordedPathsUnchanged } from "../../src/assembly/setup-cache.ts";

const SECOND = 1_000_000_000n;

test("an unchanged file is trusted only when it was written before the timestamp window", () => {
  const capturedAt = 100n * SECOND;
  const trusted = (mtimeNs: bigint) => {
    const record = [1n, 2n, 3n, mtimeNs, 4n, 5n] as unknown as PathRecord;
    return recordedPathsUnchanged(
      new Map([["config.yaml", record]]),
      capturedAt,
      () => record,
    );
  };
  expect(trusted(97n * SECOND)).toBe(true);
  expect(trusted(98n * SECOND)).toBe(false);
  expect(trusted(100n * SECOND)).toBe(false);
}, 5_000);
