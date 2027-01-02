import { expect, test } from "bun:test";
import { findUncheckedAbortListeners } from "./lib/abort-listener.ts";
import {
  CODE_FILE,
  format,
  isTestFile,
  listRepoFiles,
  readRepoFiles,
} from "./lib/repo.ts";

test("every abort listener checks aborted or throwIfAborted in its function", async () => {
  const files = readRepoFiles(
    listRepoFiles().filter(
      (path) =>
        (path.startsWith("src/") || path.startsWith("tools/")) &&
        CODE_FILE.test(path) &&
        !isTestFile(path),
    ),
  );
  expect(format(await findUncheckedAbortListeners(files))).toEqual([]);
}, 30_000);

const check = async (text: string): Promise<number> =>
  (await findUncheckedAbortListeners([{ path: "src/a.ts", text }])).length;

test("the guard rejects an abort listener without an aborted check on the same signal", async () => {
  expect(
    await check(
      'async function waitClose(signal: AbortSignal, done: Promise<void>) {\n  const abort = () => {};\n  signal.addEventListener("abort", abort, { once: true });\n  await done;\n}\n',
    ),
  ).toBe(1);
  expect(
    await check(
      'function race(a: AbortSignal, b: AbortSignal, fn: () => void) {\n  a.addEventListener("abort", fn, { once: true });\n  if (b.aborted) fn();\n}\n',
    ),
  ).toBe(1);
  expect(
    await check(
      'const sleep = (ms: number, signal?: AbortSignal) =>\n  new Promise((resolve) => {\n    const timer = setTimeout(resolve, ms);\n    signal?.addEventListener("abort", () => clearTimeout(timer), { once: true });\n  });\n',
    ),
  ).toBe(1);
  expect(
    await check(
      'function computed(signal: AbortSignal, fn: () => void) {\n  signal["addEventListener"]("abort", fn);\n}\n',
    ),
  ).toBe(1);
}, 30_000);

test("the guard accepts abort listeners paired with aborted or throwIfAborted", async () => {
  expect(
    await check(
      'function wait(signal: AbortSignal, fn: () => void) {\n  signal.addEventListener("abort", fn, { once: true });\n  if (signal.aborted) fn();\n}\n',
    ),
  ).toBe(0);
  expect(
    await check(
      'async function run(signal?: AbortSignal) {\n  const stop = new Promise<void>((resolve) => {\n    signal?.addEventListener("abort", () => resolve(), { once: true });\n  });\n  signal?.throwIfAborted();\n  await stop;\n}\n',
    ),
  ).toBe(0);
  expect(
    await check(
      'function other(target: EventTarget, fn: () => void) {\n  target.addEventListener("close", fn);\n}\n',
    ),
  ).toBe(0);
  expect(
    await check(
      'const sample = `signal.addEventListener("abort", fn)`;\n// signal.addEventListener("abort", fn)\n',
    ),
  ).toBe(0);
}, 30_000);

test("the guard accepts a fresh local AbortController only when unawaited and unaborted before the listener", async () => {
  expect(
    await check(
      'async function bounded(parent: AbortSignal, ms: number) {\n  parent.throwIfAborted();\n  const control = new AbortController();\n  const cancel = () => control.abort(parent.reason);\n  parent.addEventListener("abort", cancel, { once: true });\n  try {\n    const limit = new Promise<void>((resolve) => {\n      control.signal.addEventListener("abort", () => resolve(), { once: true });\n      setTimeout(() => control.abort(), ms);\n    });\n    await limit;\n  } finally {\n    parent.removeEventListener("abort", cancel);\n  }\n}\n',
    ),
  ).toBe(0);
  expect(
    await check(
      'async function bounded(parent: AbortSignal, ms: number, setup: Promise<void>) {\n  parent.throwIfAborted();\n  const control = new AbortController();\n  const cancel = () => control.abort(parent.reason);\n  parent.addEventListener("abort", cancel, { once: true });\n  await setup;\n  try {\n    const limit = new Promise<void>((resolve) => {\n      control.signal.addEventListener("abort", () => resolve(), { once: true });\n      setTimeout(() => control.abort(), ms);\n    });\n    await limit;\n  } finally {\n    parent.removeEventListener("abort", cancel);\n  }\n}\n',
    ),
  ).toBe(1);
  expect(
    await check(
      'async function bounded(parent: AbortSignal, ms: number) {\n  parent.throwIfAborted();\n  const control = new AbortController();\n  control.abort();\n  const limit = new Promise<void>((resolve) => {\n    control.signal.addEventListener("abort", () => resolve(), { once: true });\n    setTimeout(() => control.abort(), ms);\n  });\n  await limit;\n}\n',
    ),
  ).toBe(1);
  expect(
    await check(
      'function wait(control: AbortController, fn: () => void) {\n  control.signal.addEventListener("abort", fn, { once: true });\n}\n',
    ),
  ).toBe(1);
}, 30_000);
