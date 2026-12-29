import { expect, test } from "bun:test";
import {
  compareReports,
  pairProofs,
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

function asks(machine: string, peer: string, change: Partial<Report> = {}) {
  const passed = pairProofs.map(([id]) => ({
    id,
    status: "PASS" as const,
    sentence: "It worked.",
    ms: 1,
  }));
  const schemaVersion = "forge.canary-check/1" as const;
  return { schemaVersion, machine, peer, commit, proofs: passed, ...change };
}
const both = [asks("one", "two"), asks("two", "one")];

test(
  "machines with the same build and every proof passed in both directions are a pass",
  () => {
    const result = compareReports([report("one"), report("two"), ...both]);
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
  "each direction is shown, and a missing, failed or other-build one is never a pass",
  () => {
    const runs = [report("one"), report("two")];
    const [there, back] = both as [Report, Report];
    const half = compareReports([...runs, there]);
    expect(half.status).toBe("INCOMPLETE");
    expect(half.pairs.map((row) => [row.direction, row.revocation])).toEqual([
      ["one asks two", "PASS"],
      ["two asks one", "NOT_EXECUTED"],
    ]);
    const failed = { ...back.proofs[0]!, status: "FAIL" as const };
    const broken = { ...back, proofs: [failed, ...back.proofs.slice(1)] };
    expect(compareReports([...runs, there, broken]).status).toBe("FAIL");
    const other = { ...back, commit: "d".repeat(40) };
    expect(compareReports([...runs, there, other]).status).toBe("FAIL");
    expect(compareReports([report("one"), ...both]).status).toBe("INCOMPLETE");
    expect(() => compareReports([...runs, there, there])).toThrow("label");
    expect(() => compareReports(both)).toThrow("result of run");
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
    expect(compareReports([report("one"), missing, ...both]).status).toBe(
      "INCOMPLETE",
    );
    expect(
      compareReports([report("one"), first("NOT_EXECUTED"), ...both]).status,
    ).toBe("INCOMPLETE");
    expect(compareReports([report("one"), first("FAIL"), ...both]).status).toBe(
      "FAIL",
    );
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
    const later = proofs.find(([id]) => id === "external-block")![2];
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
      { root: "", digest: "", options: {} },
    );
    expect(results.map(({ id, status }) => [id, status])).toEqual([
      ["breaks", "FAIL"],
      ["works", "PASS"],
      ["later", "NOT_EXECUTED"],
    ]);
    expect(JSON.stringify(results)).not.toContain("someone");
    expect(results[2]?.sentence).toContain("approved build");
  },
  TIMEOUT,
);

test(
  "compare needs both personal checks even when every other proof passed",
  () => {
    const all = [report("one"), report("two"), ...both];
    for (const id of ["trust-removal", "external-block"]) {
      const partial = all.map((r) => ({
        ...r,
        proofs: r.proofs.filter((proof) => proof.id !== id),
      }));
      expect(compareReports(partial).status).toBe("INCOMPLETE");
    }
    expect(compareReports(all).status).toBe("PASS");
  },
  TIMEOUT,
);
