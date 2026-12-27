import { expect, test } from "bun:test";
import { createRunnerOutput } from "../../../src/adapters/runner-output/index.ts";

const output = createRunnerOutput();
const passing = "Tests: 1 passed, 1 total";
for (const failed of [1, 0]) {
  const value = { numTotalTests: 1, numFailedTests: failed, success: !failed };
  const empty = JSON.stringify({ padding: "", ...value });
  const long = JSON.stringify({
    padding: "x".repeat(65_537 - Buffer.byteLength(empty)),
    ...value,
  });
  for (const [layout, json] of [
    ["pretty", JSON.stringify(value, null, 2)],
    ["prefixed", "runner: " + JSON.stringify(value)],
    ["overlong", long],
  ] as const)
    for (const stream of ["stdout", "stderr"] as const)
      for (const bytewise of [false, true])
        test(`${layout} ${failed ? "failing" : "passing"} report on ${stream}, ${bytewise ? "bytewise" : "whole"}`, () => {
          if (layout === "overlong") {
            expect(Buffer.byteLength(json)).toBe(65_537);
            expect(json.indexOf('"numTotalTests"')).toBeGreaterThan(65_000);
          }
          const stdout =
            "runner setup\n" +
            passing +
            (stream === "stdout" ? "\n" + json : "");
          const stderr = stream === "stderr" ? json : "";
          const recognizer = output.recognize("auto");
          for (const [channel, text] of [
            ["stdout", stdout],
            ["stderr", stderr],
          ] as const) {
            const bytes = Buffer.from(text);
            if (bytewise)
              for (const byte of bytes)
                recognizer.push(channel, Uint8Array.of(byte));
            else recognizer.push(channel, bytes);
          }
          const report = recognizer.report();
          expect(report).toEqual(output.parse(stdout, stderr, "auto"));
          expect(recognizer.observed()).toEqual({
            stdout: Buffer.byteLength(stdout),
            stderr: Buffer.byteLength(stderr),
          });
          if (failed)
            expect(
              report.kind === "malformed" ||
                (report.kind === "recognized" && (report.failed ?? 0) > 0),
            ).toBe(true);
          else
            expect(report).toMatchObject({
              kind: "recognized",
              testCount: 1,
              failed: 0,
            });
          expect(recognizer.report()).toEqual(report);
        }, 10_000);
}

for (const key of ["numTotalTests", "numFailedTests"])
  for (const stream of ["stdout", "stderr"] as const)
    test(`incomplete property ${key} on ${stream} cannot hide behind passing text`, () => {
      const json = `runner: {\n  "${key}" \n :`;
      const stdout = passing + (stream === "stdout" ? "\n" + json : "");
      const stderr = stream === "stderr" ? json : "";
      const recognizer = output.recognize("auto");
      for (const [channel, text] of [
        ["stdout", stdout],
        ["stderr", stderr],
      ] as const)
        for (const byte of Buffer.from(text))
          recognizer.push(channel, Uint8Array.of(byte));
      expect(recognizer.report().kind).toBe("malformed");
      expect(output.parse(stdout, stderr, "auto").kind).toBe("malformed");
    }, 10_000);

const failedReport = { numTotalTests: 1, numFailedTests: 1, success: false };
const nestedFailure = JSON.stringify({
  numTotalTests: 1,
  numFailedTests: 0,
  reports: [failedReport],
});
for (const bytewise of [false, true])
  test(`a passing nested report envelope stays passing, ${bytewise ? "bytewise" : "whole"}`, () => {
    const text = `${passing}\nrunner: {"reports":[{"numTotalTests":1,"numFailedTests":0,"success":true}]}`;
    const recognizer = output.recognize("auto");
    const bytes = Buffer.from(text);
    if (bytewise)
      for (const byte of bytes) recognizer.push("stdout", Uint8Array.of(byte));
    else recognizer.push("stdout", bytes);
    const report = recognizer.report();
    expect(report).toEqual(output.parse(text, "", "auto"));
    expect(report).toMatchObject({
      kind: "recognized",
      testCount: 1,
      failed: 0,
    });
    expect(recognizer.report()).toEqual(report);
  }, 10_000);

for (const [name, text, malformedResult] of [
  [
    "unfinished string before a failing object",
    `${passing}\nlog: {"message":"unfinished\n${JSON.stringify(failedReport)}`,
    false,
  ],
  ["nested failure beside passing text", `${nestedFailure}\n${passing}`, true],
  [
    "malformed property without a summary",
    '{"other":0 "numFailedTests":1}',
    true,
  ],
  [
    "newline recovery before pretty failure",
    `${passing}\nlog: {"message":"unfinished\n${JSON.stringify(failedReport, null, 2)}`,
    false,
  ],
  [
    "nested failure in a prefixed object",
    `log: ${nestedFailure}\n${passing}`,
    false,
  ],
  [
    "newline recovery retains earlier report evidence",
    `${passing}\nlog: {"numTotalTests":1,"message":"unfinished\nrunner: {"numTotalTests":1,"numFailedTests":0,"success":true}`,
    true,
  ],
] as const)
  for (const bytewise of [false, true])
    test(`${name}, ${bytewise ? "bytewise" : "whole"}`, () => {
      const recognizer = output.recognize("auto");
      const bytes = Buffer.from(text);
      if (bytewise)
        for (const byte of bytes)
          recognizer.push("stdout", Uint8Array.of(byte));
      else recognizer.push("stdout", bytes);
      const report = recognizer.report();
      expect(report).toEqual(output.parse(text, "", "auto"));
      if (malformedResult) expect(report.kind).toBe("malformed");
      else expect(report).toMatchObject({ kind: "recognized", failed: 1 });
      expect(recognizer.report()).toEqual(report);
    }, 10_000);

const bunPassing = "3 pass\n0 fail\nRan 3 tests across 1 file.";
const bothWays = (stdout: string, stderr: string) => {
  const report = output.parse(stdout, stderr, "auto");
  const recognizer = output.recognize("auto");
  for (const byte of Buffer.from(stdout))
    recognizer.push("stdout", Uint8Array.of(byte));
  for (const byte of Buffer.from(stderr))
    recognizer.push("stderr", Uint8Array.of(byte));
  expect(recognizer.report()).toEqual(report);
  return report;
};
const reportOf = (total: number, failed: number) => ({
  numTotalTests: total,
  numFailedTests: failed,
  success: !failed,
});
const passed = { kind: "recognized", testCount: 3, failed: 0 };
const failedOne = { kind: "recognized", testCount: 3, failed: 1 };

for (const [name, value, expected] of [
  ["passing", reportOf(3, 0), passed],
  ["failing", reportOf(3, 1), failedOne],
  ["zero-test", reportOf(0, 0), { ...passed, testCount: 0 }],
  ["nested failing", { reports: [reportOf(3, 1)] }, failedOne],
] as const)
  for (const stream of ["stdout", "stderr"] as const)
    test(`a one-line ${name} report on ${stream} reads like the same report over several lines`, () => {
      const line = JSON.stringify(value);
      const read = (json: string) =>
        stream === "stdout"
          ? bothWays(`${bunPassing}\n${json}\n`, "")
          : bothWays(bunPassing, `warming up\n${json}\r\ndone\n`);
      expect(read(line)).toMatchObject(expected);
      expect(read(line)).toEqual(read(JSON.stringify(value, null, 2)));
    }, 10_000);

const passingLine = JSON.stringify(reportOf(3, 0));
const failingLine = JSON.stringify(reportOf(3, 1));
for (const [name, stdout, stderr, expected] of [
  ["failure on stderr wins", passingLine, failingLine, failedOne],
  ["failure on stdout wins", failingLine, passingLine, failedOne],
  [
    "failure wins over a later pass on one stream",
    bunPassing,
    `${failingLine}\n${passingLine}`,
    failedOne,
  ],
  ["one report on both streams counts once", passingLine, passingLine, passed],
  [
    "one report after a summary on both streams counts once",
    `${bunPassing}\n${passingLine}`,
    passingLine,
    passed,
  ],
  [
    "warnings, progress and unrelated JSON change nothing",
    bunPassing,
    'warning: slow\n[1/2] { building\n{"level":"info","tests":0}\n{"note":"numFailedTests"}',
    passed,
  ],
] as const)
  test(`one-line reports: ${name}`, () => {
    expect(bothWays(stdout, stderr)).toMatchObject(expected);
  }, 10_000);

const color = String.fromCharCode(27);
for (const [name, line] of [
  ["truncated", passingLine.slice(0, -1)],
  ["cut inside its first count", '{"numTotalTests":'],
  ["missing a comma", '{"other":0 "numFailedTests":1}'],
  ["without a total", '{"numFailedTests":0}'],
  ["with more failures than tests", '{"numTotalTests":1,"numFailedTests":2}'],
  [
    "with color codes inside",
    `{${color}[32m"numTotalTests"${color}[39m:3,${color}[32m"numFailedTests"${color}[39m:1}`,
  ],
  ["inside an unclosed object", `progress {\n${passingLine}`],
  [
    "followed by a truncated one",
    `${passingLine}\n${passingLine.slice(0, -1)}`,
  ],
] as const)
  test(`a one-line report ${name} is malformed on either stream`, () => {
    expect(bothWays(bunPassing, line).kind).toBe("malformed");
    expect(bothWays(`${bunPassing}\n${line}`, "").kind).toBe("malformed");
  }, 10_000);

test("a one-line stderr report over the read limit is malformed", () => {
  const recognizer = output.recognize("auto");
  recognizer.push("stdout", Buffer.from(bunPassing));
  recognizer.push("stderr", Buffer.from('{"padding":"'));
  recognizer.push("stderr", Buffer.alloc(8_388_608, "a"));
  recognizer.push("stderr", Buffer.from(`",${passingLine.slice(1)}`));
  expect(recognizer.report().kind).toBe("malformed");
}, 10_000);

test("configured formats keep their handling of a one-line stderr report", () => {
  for (const line of [passingLine, failingLine]) {
    expect(output.parse(passingLine, line, "json").kind).toBe("malformed");
    expect(
      output.parse('{"status":"PASS"}', line, "status-json"),
    ).toMatchObject({ kind: "recognized", status: "PASS", failed: 0 });
    expect(output.parse(bunPassing, line, "exit-code").kind).toBe("unknown");
  }
}, 10_000);
