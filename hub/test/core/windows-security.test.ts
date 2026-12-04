import { expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { win32 } from "node:path";
import { verifyWindowsDescriptor } from "../../src/core/windows-security.ts";
import { fixtures, recipes } from "./protect-windows-fixture.ts";
import { referenceAfterStartup } from "./protect-windows-reference.ts";

test.skipIf(process.platform !== "win32")(
  "portable ACL predicates match Windows PowerShell across rows 01–29",
  async () => {
    const fixture = fixtures();
    const launch = spyOn(childProcess, "execFile");
    let oracle;
    try {
      const { results, startupMs, workMs, deadlineMs } =
        await referenceAfterStartup(
          fixture.cases.map(({ request }) => request),
          AbortSignal.timeout(60_000),
        );
      oracle = results;
      expect(launch).toHaveBeenCalledTimes(1);
      const [file] = launch.mock.calls[0]!;
      expect(win32.basename(file).toLowerCase()).toBe("powershell.exe");
      expect(deadlineMs).toBe(5_000);
      console.log(
        `PORTABLE ACL TIMING sid=${fixture.sidLookupMs}ms build=${fixture.descriptorBuildMs}ms oracleStartup=${startupMs}ms oracle=${workMs}ms oracleLaunches=1`,
      );
    } finally {
      launch.mockRestore();
    }
    expect(oracle).toHaveLength(fixture.cases.length);
    const observations = fixture.cases.map(
      ({ row, variant, request, expected }, index) => {
        const result = verifyWindowsDescriptor(
          {
            user: () => fixture.user,
            read(path, directory) {
              const entry = request.descriptors[path];
              if (!entry || entry.directory !== directory)
                throw new Error("Cannot read fixture path");
              return Buffer.from(entry.bytes, "base64");
            },
          },
          request.path,
          request.kind,
          request.chain,
        );
        return {
          row,
          variant,
          expected,
          reference: oracle[index]!.ok,
          core: result,
        };
      },
    );
    expect(observations).toHaveLength(87);
    expect(observations.map(({ row, variant }) => [row, variant])).toEqual(
      recipes().map(({ row, variant }) => [row, variant]),
    );
    for (const result of observations) console.log(JSON.stringify(result));
    expect(observations.map(({ reference }) => reference)).toEqual(
      observations.map(({ expected }) => expected),
    );
    expect(observations.map(({ core }) => core)).toEqual(
      observations.map(({ reference }) => reference),
    );
    const rows = [
      ...new Set(observations.map(({ row }) => Number.parseInt(row, 10))),
    ].sort((a, b) => a - b);
    expect(rows).toEqual(Array.from({ length: 29 }, (_, index) => index + 1));
    console.log(
      `REFERENCE COVERED ${rows.length} OF 29: ${observations.length} cases`,
    );
  },
  60_000,
);
