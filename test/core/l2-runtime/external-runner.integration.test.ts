import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExternalProgramHost } from "../../../src/adapters/fs/external-program.ts";
import {
  createProcessPort,
  processIsGone,
  processStartTime,
} from "../../../src/adapters/process/index.ts";
import {
  waitForExit,
  windowsProcessStartTime,
} from "../../../src/adapters/process/windows-job.ts";
import { Catalog } from "../../../src/core/catalog/index.ts";
import { Runtime } from "../../../src/core/runtime/index.ts";
import {
  TrustStore,
  type OwnerApproval,
} from "../../../src/core/trust/index.ts";

import type { ExternalProgramHost } from "../../../src/ports/external-program.ts";
import {
  captureExternal,
  externalManifest,
  externalOperation,
} from "../../fixtures/external-block.ts";
import { removeQuietly } from "../../spawn-budget.ts";

const program = readFileSync(
  join(import.meta.dirname, "../../fixtures/external-server.mjs"),
  "utf8",
);
const node = spawnSync("node", ["-p", "process.execPath"], {
  encoding: "utf8",
  windowsHide: true,
}).stdout.trim();

let root: string;
let pids: string;
let startedTimes: Map<number, string>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "forge-external-"));
  pids = join(root, "pids");
  startedTimes = new Map();
});
afterEach(() => removeQuietly(root));

interface Setup {
  readonly timeoutMs?: number;
  readonly names?: readonly string[];
  readonly variables?: Readonly<Record<string, string>>;
  readonly granted?: boolean;
  readonly strict?: boolean;
  readonly input?: unknown;
  readonly host?: (host: ExternalProgramHost) => ExternalProgramHost;
}

async function run(mode: string, setup: Setup = {}) {
  const { names, granted = true, input = { name: "Ada" } } = setup;
  const effects = [
    "external:process",
    ...(names ? ["environment:read" as const] : []),
  ] as const;
  const block = captureExternal(
    {
      ...externalManifest,
      external: {
        ...externalManifest.external,
        args: [mode, pids],
        ...(names ? { env: names } : {}),
      },
      operations: {
        "greeter.hello": {
          ...externalOperation,
          timeoutMs: setup.timeoutMs ?? 20_000,
          effects,
          ...(setup.strict ? { processContainment: "strict" as const } : {}),
        },
      },
    },
    program,
  );
  const trust = new TrustStore(undefined, () => true);
  const approval = {} as OwnerApproval;
  trust.admit(approval, block.digest);
  if (granted) trust.grant(approval, block.digest, [...effects]);
  const baseProcess = createProcessPort({
    supervision: {
      cleanupTimeoutMs: 5000,
      pollIntervalMs: 25,
      drainTimeoutMs: 2000,
      maxConcurrent: 1,
    },
  });
  const host = createExternalProgramHost({
    node,
    process: {
      ...baseProcess,
      async run(executable, args, options) {
        const { converse, observer } = options;
        let running = true;
        const capture = (): void => {
          if (running) recordStarted();
        };
        const timer = setTimeout(capture, Math.min(200, options.timeoutMs / 2));
        try {
          return await baseProcess.run(executable, args, {
            ...options,
            ...(converse
              ? {
                  converse(opened) {
                    capture();
                    return converse(opened);
                  },
                }
              : {}),
            ...(observer
              ? {
                  observer: {
                    ...observer,
                    push(stream, chunk) {
                      capture();
                      return observer.push(stream, chunk);
                    },
                  },
                }
              : {}),
          });
        } finally {
          running = false;
          clearTimeout(timer);
        }
      },
    },
    env: {
      SystemRoot: process.env["SystemRoot"] ?? "",
      FORGE_SESSION: "forge-only",
      UNASKED: "not requested",
      ...setup.variables,
    },
    privateRoot: join(root, "programs"),
  });
  const runtime = new Runtime(
    new Catalog(
      {
        schemaVersion: "forge.config/1",
        blocks: { greeter: { source: { path: "./block" } } },
      },
      new Map([["greeter", block]]),
    ),
    trust,
    { external: setup.host?.(host) ?? host },
  );
  return runtime.invoke({
    schemaVersion: "forge.invocation/1",
    requestId: "external-1",
    op: "greeter.hello",
    input,
    caller: "human",
    context: {},
  });
}

function recordStarted(): void {
  for (const pid of started()) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || startedTimes.has(pid))
      continue;
    const time =
      process.platform === "win32"
        ? windowsProcessStartTime(pid)
        : processStartTime(pid);
    if (time !== undefined) startedTimes.set(pid, time);
  }
}

function alive(pid: number): boolean {
  const time = startedTimes.get(pid);
  if (time !== undefined) return !processIsGone(pid, time);
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const started = (): number[] =>
  existsSync(pids)
    ? readFileSync(pids, "utf8").trim().split("\n").map(Number)
    : [];

async function expectNothingLeft(): Promise<void> {
  const list = started();
  if (process.platform === "win32")
    await waitForExit(
      list.map((pid) => ({ pid, started: startedTimes.get(pid) })),
      { deadlineMs: 0 },
    );
  else expect(list.filter(alive)).toEqual([]);
  const programs = join(root, "programs");
  expect(existsSync(programs) ? readdirSync(programs) : []).toEqual([]);
}

test.each(["ok", "paged"])(
  "an approved tool answers in one process that is gone afterwards (%s)",
  async (mode) => {
    expect(await run(mode)).toMatchObject({
      ok: true,
      result: { message: "Hello, Ada" },
    });
    expect(started()).toHaveLength(1);
    await expectNothingLeft();
  },
  30_000,
);

test.each([
  ["unlisted", "INTERFACE_INCOMPATIBLE", 'does not offer the tool "say_hello"'],
  ["changed-input", "INTERFACE_INCOMPATIBLE", "not approved"],
  ["changed-output", "INTERFACE_INCOMPATIBLE", "not approved"],
  ["old-protocol", "INTERFACE_INCOMPATIBLE", "no MCP version"],
  ["notifies", "OUTPUT_INVALID", 'extra message, "notifications/progress"'],
  ["answers-twice", "OUTPUT_INVALID", "extra message"],
  ["unfinished", "OUTPUT_INVALID", "extra message after its answer"],
  ["invalid-json", "OUTPUT_INVALID", "not a valid JSON message"],
  ["large", "LIMIT_EXCEEDED", "maxOutputBytes"],
  ["bad-output", "OUTPUT_INVALID", "does not match operation schema"],
  ["tool-error", "BLOCK_EXECUTION_FAILED", "reported: [{"],
  ["early-exit", "BLOCK_EXECUTION_FAILED", "exit code 3"],
  ["fails-after-answer", "BLOCK_EXECUTION_FAILED", "exit code 4"],
  ["ignores-end", "BLOCK_EXECUTION_FAILED", "kept running"],
  ["leaves-child", "BLOCK_EXECUTION_FAILED", "left other processes running"],
  ["silent", "INVOCATION_TIMEOUT", ""],
  ["silent-call", "INVOCATION_TIMEOUT", ""],
  ["sampling/createMessage", "OUTPUT_INVALID", "answers no requests"],
  ["roots/list", "OUTPUT_INVALID", "answers no requests"],
  ["elicitation/create", "OUTPUT_INVALID", "answers no requests"],
] as const)(
  "a program that misbehaves is refused and leaves nothing running (%s)",
  async (mode, code, message) => {
    const reply = await run(
      mode,
      code === "INVOCATION_TIMEOUT" ? { timeoutMs: 1500 } : {},
    );
    expect(reply).toMatchObject({ ok: false, error: { code } });
    expect(reply.ok ? "" : reply.error.message).toContain(message);
    expect(started().length).toBeGreaterThan(0);
    await expectNothingLeft();
  },
  30_000,
);

test("a program that exits in time is not blamed for slow cleanup", async () => {
  const reply = await run("ok", {
    host: (host) => ({
      ...host,
      process: {
        ...host.process,
        async run(executable, args, options) {
          const result = await host.process.run(executable, args, options);
          const { signal } = options;
          if (signal && !signal.aborted)
            await new Promise((resolve) =>
              signal.addEventListener("abort", resolve, { once: true }),
            );
          return result;
        },
      },
    }),
  });
  expect(reply).toMatchObject({ ok: true, result: { message: "Hello, Ada" } });
  await expectNothingLeft();
}, 30_000);

test.each([true, false])(
  "a strict operation asks its own process provider for containment (available: %p)",
  async (available) => {
    const modes: unknown[] = [];
    const reply = await run("ok", {
      strict: true,
      host: (host) => ({
        ...host,
        process: {
          ...host.process,
          containment: () =>
            Promise.resolve(
              available
                ? { available, backend: "linux-cgroup" }
                : { available, reason: "no cgroup here" },
            ),
          run(executable, args, options) {
            modes.push(options.containment);
            return host.process.run(executable, args, {
              ...options,
              containment: "supervised",
            });
          },
        },
      }),
    });
    expect(reply).toMatchObject(
      available
        ? { ok: true, result: { message: "Hello, Ada" } }
        : { ok: false, error: { code: "CONTAINMENT_UNAVAILABLE" } },
    );
    expect(modes).toEqual(available ? ["strict"] : []);
    expect(started()).toHaveLength(available ? 1 : 0);
    await expectNothingLeft();
  },
  30_000,
);

test("what a program writes to stderr is short, escaped and only in the error", async () => {
  const reply = await run("early-exit");
  const { previous } = (reply.ok ? {} : reply.error.observed) as {
    previous: { stderr: string };
  };
  const { stderr } = previous;
  expect(stderr).toStartWith("\\u001b[31mbroken\\u0007 yyy");
  expect(stderr.length).toBeLessThan(500);
}, 30_000);

test.each(["leaks-in-stderr", "leaks-in-answer"])(
  "a credential a program prints is masked in the error: %s",
  async (mode) => {
    const reply = await run(mode);
    expect(reply).toMatchObject({
      ok: false,
      error: { code: "BLOCK_EXECUTION_FAILED" },
    });
    expect(JSON.stringify(reply)).not.toContain("ghp_");
  },
  30_000,
);

test("a variable with a built-in property's name is passed on or refused, never dropped", async () => {
  const names = ["__proto__"];
  const variables = { ["__proto__"]: "eu" };
  const reply = await run("environment", { names, variables });
  const { message } = (reply.ok ? reply.result : {}) as { message: string };
  expect(message).toContain('"__proto__":"eu"');
  const missing = await run("environment", { names });
  expect(missing.ok ? "" : missing.error.message).toContain("is not set");
}, 30_000);

test("a program receives only the variables it asked for and the system minimum", async () => {
  const reply = await run("environment", {
    names: ["REGION"],
    variables: { REGION: "eu" },
  });
  const { message } = (reply.ok ? reply.result : {}) as { message: string };
  const received = JSON.parse(message) as Record<string, string>;
  expect(received).toMatchObject({ REGION: "eu" });
  expect(Object.keys(received)).not.toContain("UNASKED");
  expect(Object.keys(received).filter((name) => /FORGE/i.test(name))).toEqual(
    [],
  );
  expect(received["PATH"]).toBeUndefined();
}, 30_000);

test.each([
  ["nothing runs without the grant", { granted: false }, "GRANT_REQUIRED", ""],
  [
    "input is checked before the program starts",
    { input: { name: 7 } },
    "INPUT_INVALID",
    "",
  ],
  [
    "a missing variable is named",
    { names: ["REGION"] },
    "UNAVAILABLE",
    "REGION is not set",
  ],
  [
    "a value that looks like a credential is kept back",
    {
      names: ["REGION"],
      variables: { REGION: `ghp_${"a1B2c3D4e5F6".repeat(3)}` },
    },
    "UNAVAILABLE",
    "REGION looks like a credential",
  ],
  [
    "a copy that is not the approved program is refused",
    {
      host: (host) => ({
        ...host,
        copy(name, text) {
          const copied = host.copy(name, text);
          return { ...copied, value: { ...copied.value, text: `${text} ` } };
        },
      }),
    },
    "INPUT_CONFLICT",
    "not the approved one",
  ],
  [
    "a copy that cannot be written leaves no folder behind",
    {
      host: (host) => ({
        ...host,
        copy: (name, text) => host.copy(`\0${name}`, text),
      }),
    },
    "BLOCK_EXECUTION_FAILED",
    "",
  ],
  [
    "a host without Node says so",
    { host: (host) => ({ ...host, node: undefined }) },
    "UNAVAILABLE",
    "No Node executable",
  ],
] satisfies [string, Setup, string, string][])(
  "%s",
  async (_name, setup, code, message) => {
    const reply = await run("ok", setup);
    expect(reply).toMatchObject({ ok: false, error: { code } });
    expect(reply.ok ? "" : reply.error.message).toContain(message);
    expect(JSON.stringify(reply)).not.toContain("ghp_");
    expect(started()).toEqual([]);
    await expectNothingLeft();
  },
  30_000,
);
