import { expect, test } from "bun:test";
import {
  compareReports,
  proofs,
  runProofs,
  type Report,
} from "../../../tools/e2e/internal-canary/canary.ts";

const TIMEOUT = 5_000;
const commit = "a".repeat(40);

function report(machine: string, change: Partial<Report> = {}): Report {
  return {
    schemaVersion: "forge.canary-check/1",
    machine,
    commit,
    tarballSha256: "b".repeat(64),
    installedSha256: "c".repeat(64),
    proofs: proofs.map(([id]) => ({
      id,
      status: "PASS",
      sentence: "It worked.",
      ms: 1,
    })),
    ...change,
  };
}

test(
  "machines with the same build and every proof passed are a pass",
  () => {
    const result = compareReports([report("one"), report("two")]);
    expect(result.status).toBe("PASS");
    expect(result.same).toBe(true);
  },
  TIMEOUT,
);

test.each([
  ["commit", { commit: "d".repeat(40) }],
  ["tarball digest", { tarballSha256: "d".repeat(64) }],
  ["installed files digest", { installedSha256: "d".repeat(64) }],
  ["unknown installed files digest", { installedSha256: null }],
] as const)(
  "one different %s fails",
  (_name, change) => {
    expect(
      compareReports([report("one"), report("two"), report("three", change)])
        .status,
    ).toBe("FAIL");
  },
  TIMEOUT,
);

test(
  "a build unknown on every machine is never a match",
  () => {
    const unknown = { installedSha256: null };
    expect(
      compareReports([report("one", unknown), report("two", unknown)]).status,
    ).toBe("FAIL");
  },
  TIMEOUT,
);

test(
  "a missing or unexecuted proof is incomplete and a failed one wins over it",
  () => {
    const two = report("two");
    const missing = { ...two, proofs: two.proofs.slice(1) };
    const first = (status: "NOT_EXECUTED" | "FAIL") => ({
      ...missing,
      proofs: missing.proofs.map((proof, index) =>
        index === 0 ? { ...proof, status } : proof,
      ),
    });
    expect(compareReports([report("one"), missing]).status).toBe("INCOMPLETE");
    expect(compareReports([report("one"), first("NOT_EXECUTED")]).status).toBe(
      "INCOMPLETE",
    );
    expect(compareReports([report("one"), first("FAIL")]).status).toBe("FAIL");
  },
  TIMEOUT,
);

test(
  "one machine alone is incomplete and two reports with one label are refused",
  () => {
    expect(compareReports([report("one")]).status).toBe("INCOMPLETE");
    expect(() => compareReports([report("one"), report("one")])).toThrow(
      "label",
    );
  },
  TIMEOUT,
);

test(
  "the table shows each proof by machine",
  () => {
    const one = report("one");
    one.proofs[1] = { ...one.proofs[1]!, status: "FAIL" };
    const { rows } = compareReports([one, report("two")]);
    expect(rows).toHaveLength(proofs.length);
    expect<unknown>(rows[1]).toEqual({
      proof: proofs[1]![0],
      one: "FAIL",
      two: "PASS",
    });
  },
  TIMEOUT,
);

test(
  "a proof that throws fails with a safe message and later proofs still run",
  async () => {
    const later = proofs.at(-1)![2] as () => Promise<string>;
    const results = await runProofs(
      [
        [
          "breaks",
          "Breaks.",
          () => Promise.reject(new Error("ENOENT /home/someone/work")),
        ],
        ["works", "Works.", () => Promise.resolve("Fine.")],
        ["later", "Later.", later],
      ],
      undefined,
    );
    expect(results.map(({ id, status }) => [id, status])).toEqual([
      ["breaks", "FAIL"],
      ["works", "PASS"],
      ["later", "NOT_EXECUTED"],
    ]);
    expect(JSON.stringify(results)).not.toContain("someone");
    expect(results[2]?.sentence).toBe("Not in this build yet.");
  },
  TIMEOUT,
);
