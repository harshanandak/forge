import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runBounded } from "../../integration/fixtures/run.ts";
import { type CapturedProcess, spawnCapture } from "../../spawn-capture.ts";

setDefaultTimeout(30_000);
const script = resolve(
  import.meta.dirname,
  "../../../templates/delivery/harness/output-guard.mjs",
);
const node = Bun.which("node")!;
const root = mkdtempSync(join(tmpdir(), "forge-output-guard-"));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP)$/i.test(name),
  ),
);
const CONCURRENCY = 6;
afterAll(() => rmSync(root, { recursive: true, force: true }));
type Timing = {
  events: string[];
  timerMs: number | null;
  stdinEndMs: number | null;
  exitCode: number | null;
  exitMs: number | null;
};
type Run = CapturedProcess & { elapsedMs: number; timing: Timing | null };
let spawned = 0;
function timingProbe(file: string) {
  const source = `import { writeFileSync } from "node:fs";
const events = [];
const t = { events, timerMs: null, stdinEndMs: null, exitCode: null, exitMs: null };
const up = () => Math.round(process.uptime() * 1000);
const setTimer = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) =>
  ms !== 1000
    ? setTimer(fn, ms, ...rest)
    : setTimer((...args) => { events.push("timer"); t.timerMs = up(); return fn(...args); }, ms);
process.stdin.once("end", () => { events.push("stdin-end"); t.stdinEndMs = up(); });
process.once("exit", (code) => { t.exitCode = code; t.exitMs = up(); writeFileSync(${JSON.stringify(file)}, JSON.stringify(t)); });
`;
  return `data:text/javascript,${encodeURIComponent(source)}`;
}
function childArgs(harness: string, file: string, preload?: string) {
  return [
    "--import",
    timingProbe(file),
    ...(preload ? ["--import", preload] : []),
    script,
    harness,
  ];
}
function readTiming(file: string): Timing | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Timing;
  } catch {
    return null;
  }
}
function invoke(
  harness: string,
  input: unknown,
  raw = false,
  preload?: string,
): Promise<Run> {
  const file = join(root, `timing-${spawned++}.json`);
  const started = performance.now();
  return spawnCapture(node, childArgs(harness, file, preload), {
    cwd: root,
    env,
    timeout: 10_000,
    input: raw ? String(input) : JSON.stringify(input),
  }).then((result) => ({
    ...result,
    elapsedMs: performance.now() - started,
    timing: readTiming(file),
  }));
}
function invokeHoldingStdin(harness: string): Promise<Run> {
  const file = join(root, `timing-${spawned++}.json`);
  const started = performance.now();
  return new Promise((done, reject) => {
    const child = spawn(node, childArgs(harness, file), {
      cwd: root,
      env,
      windowsHide: true,
    });
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.stdin.on("error", () => {});
    child.stdin.write("{");
    child.once("error", reject);
    child.once("close", (status, signal) =>
      done({
        status,
        signal,
        stdout,
        stderr,
        error: null,
        elapsedMs: performance.now() - started,
        timing: readTiming(file),
      }),
    );
  });
}
function order(timing: Timing | null): string {
  if (!timing) return "no timing file";
  const timer = timing.events.indexOf("timer");
  const stdin = timing.events.indexOf("stdin-end");
  if (timer !== -1 && (stdin === -1 || timer < stdin))
    return "timer fired before stdin ended";
  if (stdin !== -1) return "stdin ended first";
  return "neither fired before exit";
}
function diagnostic(run: Run): string {
  const timing = run.timing;
  return [
    `output guard timing: ${order(timing)}`,
    `timer ms=${timing?.timerMs ?? "none"}, stdin end ms=${timing?.stdinEndMs ?? "none"}, exit ms=${timing?.exitMs ?? "none"}`,
    `exit code=${timing?.exitCode ?? "none"}, status=${run.status}, signal=${run.signal}`,
    `spawn to close ms=${Math.round(run.elapsedMs)}, stdout bytes=${Buffer.byteLength(run.stdout)}, stderr bytes=${Buffer.byteLength(run.stderr)}`,
  ].join("\n");
}
function diagnosed(run: Run, check: () => void) {
  try {
    check();
  } catch {
    throw new Error(diagnostic(run));
  }
}
const payload = (
  tool_response: unknown,
  tool_name = "Bash",
  hook_event_name = "PostToolUse",
) => ({ hook_event_name, tool_name, tool_response });
// Independent protocol oracle: compare the entire output, including stderr.
const warning =
  "A tool result may contain a credential. Do not repeat it; tell the user to rotate it.";
function expected(harness: string, failure = false) {
  return (
    JSON.stringify(
      harness === "codex"
        ? {
            systemMessage: warning,
            hookSpecificOutput: {
              hookEventName: "PostToolUse",
              additionalContext: warning,
            },
          }
        : {
            hookSpecificOutput: {
              hookEventName: failure ? "PostToolUseFailure" : "PostToolUse",
              additionalContext: warning,
            },
          },
    ) + "\n"
  );
}
const alphabet = "Ab7cD2eF9gH4jK6mN8pQ3rS5tU1vW0xYz";
const material = (length: number) =>
  alphabet.repeat(Math.ceil(length / alphabet.length)).slice(0, length);
const providers = [
  ["sk", "ant", material(100)].join("-"),
  ["sk", material(48)].join("-"),
  ["ghp", material(36)].join("_"),
  ["github", "pat", material(82)].join("_"),
  ["xoxb", "1234567890", "2345678901", material(24)].join("-"),
  ["AK", "IA", "ABCD2345EFGH6789"].join(""),
  ["AI", "za", material(35)].join(""),
];
test("near-limit output still warns across fields with an advancing clock", async () => {
  const clock = `data:text/javascript,${encodeURIComponent(
    "let now = 0; performance.now = () => (now += 1000);",
  )}`;
  const results = await runBounded(["claude", "codex"], 2, (harness) =>
    invoke(
      harness,
      payload({ stdout: "z".repeat(1_048_000), stderr: providers[2] }),
      false,
      clock,
    ),
  );
  for (const [index, result] of results.entries())
    diagnosed(result, () => {
      expect(result.status).toBe(0);
      expect(result.stdout + result.stderr).toBe(
        expected(["claude", "codex"][index]!),
      );
    });
});
const uri = (password: string) => `postgres://user:${password}@host/db`;
const positives: unknown[] = [];
for (const secret of providers) {
  for (const field of ["stdout", "stderr"])
    positives.push({
      stdout: "ordinary",
      stderr: "",
      interrupted: false,
      isImage: false,
      [field]: secret,
    });
}
positives.push({
  stdout: providers.join("\n"),
  stderr: providers[0],
  interrupted: true,
});
for (const secret of [
  "a4b9".repeat(10),
  Buffer.from(material(30)).toString("base64"),
  ["sk", material(9)].join("-"),
])
  for (const content of [
    `API_KEY=${secret}`,
    JSON.stringify({ TEST_TOKEN: secret }),
    `dbPassword: '${secret}'`,
  ])
    positives.push({ stdout: content, stderr: "" });
for (const password of [
  material(19),
  `${material(8)}%40${material(9)}%3A`,
  "credentials",
  "suppressed",
  "longcredentialsPhrase2026",
  "REDACTED",
  "[REDACTED]",
  "ordinaryREDACTED2026",
  "credential",
  "contain",
  "prefixcredentialSuffix",
])
  for (const response of [
    { stdout: uri(password), stderr: "" },
    { content: uri(password) },
  ])
    positives.push(response);
for (const key of ["primaryKey", "apiKey"])
  positives.push(
    { stdout: `${key}=${material(40)}`, stderr: "" },
    { nested: { [key]: material(40) } },
  );
positives.push(
  providers[2],
  { content: [{ type: "text", text: providers[2] }] },
  { stdout: providers[2], stderr: "", metadata: { count: 2 } },
  { stdout: providers[2], stderr: "", unexpected: "ordinary" },
  { nested: { SERVICE_SECRET: material(40) } },
);
for (const name of ["FOO", "x".repeat(100) + "_TOKEN", "bad-name-TOKEN"])
  positives.push({ stdout: `${name}=${providers[2]}`, stderr: "" });
const secret = "a4b9".repeat(8),
  other = "c7d2".repeat(8);
for (const content of [
  `SECRET_${secret}=${secret}`,
  `API_KEY=${secret}\nSECRET_${secret}=${other}`,
  `SECRET_${secret.slice(0, 8)}=${secret}`,
  `API_KEY=${secret}\nSECRET_${secret.slice(0, 8)}=${other}`,
])
  positives.push({ stdout: content, stderr: secret });
positives.push({
  stdout: `API_KEY=${providers[0]}\n`.repeat(1000),
  stderr: "",
});
positives.push(
  { stdout: `API_KEY=${providers[0]}`, stderr: "", interrupted: false },
  { stdout: `DATABASE_URL=${uri(providers[2]!)}`, stderr: "" },
  { stdout: `API_KEY=REPLACE_WITH_YOUR_OWN_API_KEY`, stderr: "" },
  { nested: { servicePassword: "a9c4".repeat(9) } },
);
for (const content of [
  `API_TOKEN=ordinary\n${["ghp", "Cd8Ef2".repeat(6)].join("_")}`,
  `API_TOKEN=ordinary; note=${["ghp", "Cd8Ef2".repeat(6)].join("_")}`,
  `${"A".repeat(130)}TOKEN=${["ghp", "Cd8Ef2".repeat(6)].join("_")}`,
])
  positives.push({ stdout: content, stderr: "" });

for (const harness of ["claude", "codex"])
  test(`${harness} property: every positive fixture emits only the fixed warning without altering or blocking tool results`, async () => {
    const cases = positives.map((response) => ({
      response,
      original: JSON.stringify(response),
    }));
    const results = await runBounded(cases, CONCURRENCY, async (fixture) => ({
      fixture,
      result: await invoke(
        harness,
        payload(fixture.response, "mcp__example__read"),
      ),
    }));
    for (const { fixture, result } of results)
      diagnosed(result, () => {
        const output = result.stdout + result.stderr;
        expect(result.status).toBe(0);
        expect(["", expected(harness)].includes(output)).toBe(true);
        expect(output === expected(harness)).toBe(true);
        expect(result.stdout + result.stderr === expected(harness)).toBe(true);
        expect(JSON.stringify(fixture.response)).toBe(fixture.original);
      });
  });

test("Codex envelope pins UI warning and model context", async () => {
  const result = await invoke("codex", payload({ stdout: providers[0] }));
  diagnosed(result, () => {
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      systemMessage: warning,
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: warning,
      },
    });
  });
});

test("Claude failure paths retain the fixed warning even for warning-word passwords", async () => {
  const inputs = [];
  for (const password of [
    providers[0]!,
    "credentials",
    "longcredentialsPhrase2026",
    "credential",
    "REDACTED",
  ])
    for (const input of [
      { hook_event_name: "PostToolUseFailure", error: uri(password) },
      {
        hook_event_name: "PostToolUseFailure",
        tool_response: { content: uri(password) },
        error: "ordinary",
      },
    ])
      inputs.push(input);
  const results = await runBounded(inputs, CONCURRENCY, (input) =>
    invoke("claude", input),
  );
  for (const result of results)
    diagnosed(result, () => {
      expect(result.status).toBe(0);
      expect(result.stdout + result.stderr === expected("claude", true)).toBe(
        true,
      );
    });
});

test("round-1 and round-2 negative cases remain silent", async () => {
  const uuid = ["014df517", "39d1", "4453", "b7b3", "9930c563627c"].join("-");
  const negatives: unknown[] = [
    {
      stdout: [
        "commit " + "a4b9".repeat(10),
        uuid,
        JSON.stringify({
          integrity: `sha512-${Buffer.from(material(64)).toString("base64")}`,
          sha: "abcdef1234567890".repeat(4),
        }),
        "bun test v1.4.4\n123 pass\n0 fail\nChecked 235 files\nOn branch feature\nnothing to commit, working tree clean",
        "API_KEY=<redacted>\nTOKEN=${TOKEN}\nSECRET=[REDACTED]\nhttps://user@example.test/path",
        "sk-short ghp_short AKIAshort AIzashort xoxb-short",
      ].join("\n"),
      stderr: "",
    },
    { stdout: `API_KEY: documentation\nsha=${"a4b9".repeat(10)}`, stderr: "" },
    {
      stdout: `note=${Buffer.from(material(30)).toString("base64")}`,
      stderr: "",
    },
  ];
  for (const key of ["primaryKey", "apiKey"])
    for (const value of [uuid, uuid.toUpperCase()])
      negatives.push(
        { stdout: `${key}=${value}`, stderr: "" },
        { nested: { [key]: value } },
      );
  const cases = [];
  for (const harness of ["claude", "codex"])
    for (const response of negatives) cases.push({ harness, response });
  const results = await runBounded(cases, CONCURRENCY, (fixture) =>
    invoke(fixture.harness, payload(fixture.response)),
  );
  for (const result of results) {
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).toBe("");
  }
});

test("depth, malformed, oversized and unsupported input fail open silently", async () => {
  let deep: unknown = providers[0];
  for (let i = 0; i < 70; i++) deep = { child: deep };
  const cases = [];
  for (const harness of ["claude", "codex"])
    for (const input of [
      `{${providers[0]}`,
      JSON.stringify(payload("z".repeat(1_048_577))),
      "null",
      "[]",
      "{}",
      JSON.stringify(payload("safe", "Bash", "PreToolUse")),
      JSON.stringify(payload(deep)),
    ])
      cases.push({ harness, input });
  const results = await runBounded(cases, CONCURRENCY, (fixture) =>
    invoke(fixture.harness, fixture.input, true),
  );
  for (const result of results) {
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).toBe("");
  }
});

test("an open stdin pipe is bounded without waiting for EOF", async () => {
  const started = performance.now();
  const child = spawn(node, [script, "codex"], {
    cwd: root,
    env,
    windowsHide: true,
  });
  let output = "",
    error = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    error += chunk.toString();
  });
  child.stdin.on("error", () => {});
  child.stdin.write("{");
  const status = await new Promise<number | null>((done, reject) => {
    child.on("error", reject);
    child.on("exit", done);
  });
  expect(status).toBe(0);
  expect(output + error).toBe("");
  expect(performance.now() - started < 3000).toBe(true);
}, 5000);

test("timing diagnostic tells a timer exit from a stdin-first exit", async () => {
  const held = await invokeHoldingStdin("codex");
  expect(held.status).toBe(0);
  expect(order(held.timing)).toBe("timer fired before stdin ended");
  const ended = await invoke(
    "codex",
    payload({ stdout: "ordinary", stderr: "" }),
  );
  expect(ended.status).toBe(0);
  expect(order(ended.timing)).toBe("stdin ended first");
});
