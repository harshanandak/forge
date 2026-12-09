import { expect, test } from "bun:test";
import { waitForServeStop } from "../../src/assembly/serve/commands.ts";

test("waitForServeStop resolves for an already aborted signal without leaking listeners", async () => {
  const controller = new AbortController();
  controller.abort();
  const sigintBefore = process.listenerCount("SIGINT");
  const sigtermBefore = process.listenerCount("SIGTERM");
  await waitForServeStop(controller.signal);
  expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
  expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
}, 30_000);

test("waitForServeStop removes signal listeners after an abort", async () => {
  const controller = new AbortController();
  const sigintBefore = process.listenerCount("SIGINT");
  const sigtermBefore = process.listenerCount("SIGTERM");
  const waiting = waitForServeStop(controller.signal);
  expect(process.listenerCount("SIGINT")).toBe(sigintBefore + 1);
  expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore + 1);
  controller.abort();
  await waiting;
  expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
  expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
}, 30_000);
