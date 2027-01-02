import { expect, setDefaultTimeout, test } from "bun:test";
import {
  clusterPrFailures,
  live,
  main,
  normalizeFailureSignature,
} from "../../tools/workflows/ci-failure-clusters.ts";

setDefaultTimeout(5000);

test("runner noise leaves the assertion intact", () => {
  expect(
    normalizeFailureSignature(
      "linux\ttest\t2027-01-01T12:00:00.123Z [runner 1] AssertionError: expected 3 at /tmp/job-a PID=123 in 22ms",
    ),
  ).toBe(
    normalizeFailureSignature(
      "[12:00:01] AssertionError: expected 3 at /var/tmp/job-b pid: 456 in 1.2s",
    ),
  );
});

test("a repeated test counts once per PR and sorts shared failures first", () => {
  expect(
    clusterPrFailures([
      { pr: 12, log: "(fail) saves [12ms]\n(fail) loads" },
      { pr: 12, log: "(fail) loads" },
      { pr: 2, log: "(fail) saves [1.5s]" },
    ]),
  ).toEqual([
    { signature: "saves", prs: [2, 12], status: "shared" },
    { signature: "loads", prs: [12], status: "isolated" },
  ]);
});

test("different assertions stay isolated despite identical exit messages", () => {
  const logs = [1, 2].map((pr) => ({
    pr,
    log: `AssertionError: expected ${pr}\n##[error]Process completed with exit code 1.`,
  }));
  expect(clusterPrFailures(logs).map((row) => row.prs)).toEqual([[1], [2]]);
});

test("empty and passing logs yield no failures", () => {
  expect(clusterPrFailures([])).toEqual([]);
  expect(clusterPrFailures([{ pr: 1, log: "(pass) saves\n0 fail" }])).toEqual(
    [],
  );
});

test("JSON CLI reads stdin and rejects malformed inputs with exit 2", () => {
  const output: string[] = [];
  const run = (input: string) =>
    main(
      ["--json", "--input", "-"],
      () => input,
      (line) => output.push(line),
    );
  expect(run("[]")).toBe(0);
  expect(JSON.parse(output[0]!)).toEqual({ ok: true, clusters: [] });
  for (const value of ["{", '[{"pr":0,"log":"error"}]', "null"]) {
    expect(run(value)).toBe(2);
    expect(JSON.parse(output.at(-1)!)).toMatchObject({ ok: false });
  }
});

test("CLI accepts multiple saved logs", () => {
  const output: string[] = [];
  expect(
    main(
      ["3:a", "4:b", "--json"],
      () => "(fail) saves",
      (line) => output.push(line),
    ),
  ).toBe(0);
  expect(JSON.parse(output[0]!)).toEqual({
    ok: true,
    clusters: [{ signature: "saves", prs: [3, 4], status: "shared" }],
  });
});

test("redacts POSIX, Windows, space-containing, device, and temp paths while keeping safe file and line", () => {
  expect(
    normalizeFailureSignature(
      "Error at /home/alice/checkout/src/alpha.ts:12 expected 1",
    ),
  ).toBe("Error at [redacted]/alpha.ts:12 expected 1");
  expect(
    normalizeFailureSignature(
      String.raw`Error at C:\Users\alice\checkout\src\beta.ts:42 expected 2`,
    ),
  ).toBe("Error at [redacted]/beta.ts:42 expected 2");
  expect(
    normalizeFailureSignature(
      "Error at /home/alice smith/my repo/src/gamma.ts:8",
    ),
  ).toBe("Error at [redacted]/gamma.ts:8");
  expect(
    normalizeFailureSignature(
      String.raw`Error at C:\Users\Alice Smith\my repo\src\delta.ts:9`,
    ),
  ).toBe("Error at [redacted]/delta.ts:9");
  expect(
    normalizeFailureSignature(
      String.raw`Error at C:\Users\Alice Smith\my repo\private file.ts:9`,
    ),
  ).toBe("Error at [redacted]:9");
  expect(
    normalizeFailureSignature(
      String.raw`Error at \Device\HarddiskVolume3\Users\Alice\repo\eps.ts:7`,
    ),
  ).toBe("Error at [redacted]/eps.ts:7");
  expect(
    normalizeFailureSignature(
      String.raw`Error at C:\Users\Alice Smith\AppData\Local\Temp\forge 123\run.ts:5`,
    ),
  ).toBe("Error at <tmp>:5");
  expect(normalizeFailureSignature("Error at /tmp/my dir/sub/run.ts:5")).toBe(
    "Error at <tmp>:5",
  );
  expect(
    clusterPrFailures([
      { pr: 1, log: "AssertionError at /home/a/repo/src/one.ts:10" },
      { pr: 2, log: "AssertionError at /home/b/repo/src/two.ts:10" },
    ]).map((row) => row.prs),
  ).toEqual([[1], [2]]);
});

test("keeps assertion text after paths without line numbers when safely bounded", () => {
  expect(
    normalizeFailureSignature(
      "Error at /home/alice/checkout/src/alpha.ts expected 1 received 2",
    ),
  ).toBe("Error at [redacted]/alpha.ts expected 1 received 2");
  expect(
    normalizeFailureSignature(
      String.raw`Error at C:\Users\alice\checkout\src\beta.ts expected 1 received 2`,
    ),
  ).toBe("Error at [redacted]/beta.ts expected 1 received 2");
  expect(
    normalizeFailureSignature(
      'Error at "/home/alice smith/my repo/src/alpha.ts" expected 1 received 2',
    ),
  ).toBe('Error at "[redacted]/alpha.ts" expected 1 received 2');
  expect(
    normalizeFailureSignature(
      "'/home/alice smith/my repo/private file.ts' expected 1 received 2",
    ),
  ).toBe("'[redacted]' expected 1 received 2");
  expect(
    normalizeFailureSignature(
      String.raw`Error at "C:\Users\Alice Smith\my repo\src\delta.ts" expected 1 received 2`,
    ),
  ).toBe(String.raw`Error at "[redacted]/delta.ts" expected 1 received 2`);
  expect(
    normalizeFailureSignature(
      String.raw`Error at 'C:\Users\Alice Smith\my repo\private file.ts' expected 1 received 2`,
    ),
  ).toBe("Error at '[redacted]' expected 1 received 2");
  expect(
    normalizeFailureSignature(
      "Error at /home/alice smith/my repo/src/alpha.ts expected 1 received 2",
    ),
  ).toBe("Error at [redacted]");
  expect(
    normalizeFailureSignature(
      "Error at /home/alice.smith/my repo/src/alpha.ts expected 1 received 2",
    ),
  ).toBe("Error at [redacted]");
  expect(
    normalizeFailureSignature(
      String.raw`Error at C:\Users\Alice Smith\my repo\private file.ts expected 1 received 2`,
    ),
  ).toBe("Error at [redacted]");
  expect(
    normalizeFailureSignature(
      String.raw`Error at C:\Users\alice.smith\my repo\src\delta.ts expected 1 received 2`,
    ),
  ).toBe("Error at [redacted]");
});

test("CLI redacts unreadable file paths in JSON and text error modes", () => {
  const jsonOutput: string[] = [];
  const textErrors: string[] = [];
  const missingPosix = "/home/alice smith/private/missing.log";
  const missingWin = String.raw`C:\Users\Alice Smith\private\missing.log`;
  const failRead = (path: string): string => {
    throw new Error(`ENOENT: no such file or directory, open '${path}'`);
  };
  expect(
    main(["--json", "--input", missingPosix], failRead, (line) =>
      jsonOutput.push(line),
    ),
  ).toBe(2);
  const parsed = JSON.parse(jsonOutput[0]!) as { ok: boolean; error: string };
  expect(parsed.ok).toBe(false);
  expect(parsed.error).not.toContain("alice");
  expect(parsed.error).not.toContain("missing.log");
  expect(parsed.error).toContain("[redacted]");

  const origError = console.error;
  console.error = (...args: unknown[]) => textErrors.push(args.join(" "));
  try {
    expect(main(["--input", missingWin], failRead, () => {})).toBe(2);
  } finally {
    console.error = origError;
  }
  expect(textErrors[0]).toBeDefined();
  expect(textErrors[0]).not.toContain("Alice");
  expect(textErrors[0]).not.toContain("missing.log");
  expect(textErrors[0]).toContain("[redacted]");
});

test("live collects both FAILURE and TIMED_OUT jobs and skips SUCCESS", () => {
  const calls: string[][] = [];
  const logs = live("harshanandak/forge", (_program, args) => {
    calls.push(args);
    if (args[0] === "pr") {
      return JSON.stringify([
        {
          number: 42,
          statusCheckRollup: [
            {
              conclusion: "FAILURE",
              detailsUrl:
                "https://github.com/harshanandak/forge/actions/runs/1/job/101",
            },
            {
              conclusion: "TIMED_OUT",
              detailsUrl:
                "https://github.com/harshanandak/forge/actions/runs/1/job/102",
            },
            {
              conclusion: "SUCCESS",
              detailsUrl:
                "https://github.com/harshanandak/forge/actions/runs/1/job/103",
            },
          ],
        },
      ]);
    }
    return `(fail) job-${args[args.indexOf("--job") + 1]}`;
  });
  expect(logs).toEqual([
    { pr: 42, log: "(fail) job-101" },
    { pr: 42, log: "(fail) job-102" },
  ]);
  expect(calls.length).toBe(3);
});
