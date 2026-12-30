import { expect, test } from "bun:test";
import { jobLimits } from "../../../src/adapters/process/windows-job.ts";

test("only confirmed job membership uses the queried limits", () => {
  for (const membership of [false, true, undefined]) {
    for (const flags of [
      undefined,
      0,
      0x800,
      0x1000,
      0x1800,
      0x2000,
      0x2800,
      0x3000,
      0x3800,
    ]) {
      expect(jobLimits(membership, flags)).toEqual({
        breakaway: membership === true && (flags === 0x800 || flags === 0x2800),
        killOnClose:
          membership === undefined ||
          (membership && (flags === undefined || flags >= 0x2000)),
      });
    }
  }
}, 1000);
