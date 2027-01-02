import { expect, test } from "bun:test";
import { onAbort } from "../../src/contract/abort.ts";

test("onAbort runs the listener when a live signal aborts", () => {
  const controller = new AbortController();
  let calls = 0;
  onAbort(controller.signal, () => {
    calls += 1;
  });
  expect(calls).toBe(0);
  controller.abort();
  expect(calls).toBe(1);
}, 5000);

test("onAbort runs the listener immediately for an already aborted signal", () => {
  let calls = 0;
  const remove = onAbort(AbortSignal.abort(), () => {
    calls += 1;
  });
  expect(calls).toBe(1);
  remove();
  expect(calls).toBe(1);
}, 5000);

test("onAbort does not run the listener after remove is called", () => {
  const controller = new AbortController();
  let calls = 0;
  const remove = onAbort(controller.signal, () => {
    calls += 1;
  });
  remove();
  controller.abort();
  expect(calls).toBe(0);
}, 5000);

test("onAbort runs the listener at most once across repeated abort events", () => {
  const controller = new AbortController();
  let calls = 0;
  const remove = onAbort(controller.signal, () => {
    calls += 1;
  });
  controller.abort();
  controller.signal.dispatchEvent(new Event("abort"));
  remove();
  controller.signal.dispatchEvent(new Event("abort"));
  expect(calls).toBe(1);
}, 5000);

test("onAbort never runs the listener again if already aborted and abort is dispatched again", () => {
  const signal = AbortSignal.abort();
  let calls = 0;
  const remove = onAbort(signal, () => {
    calls += 1;
  });
  signal.dispatchEvent(new Event("abort"));
  remove();
  signal.dispatchEvent(new Event("abort"));
  expect(calls).toBe(1);
}, 5000);

test("onAbort stops the listener when remove is called during callback", () => {
  const controller = new AbortController();
  let calls = 0;
  let remove = () => {};
  remove = onAbort(controller.signal, () => {
    calls += 1;
    remove();
    controller.signal.dispatchEvent(new Event("abort"));
  });
  controller.abort();
  expect(calls).toBe(1);
}, 5000);
