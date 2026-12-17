import { expect, setDefaultTimeout, test } from "bun:test";
import { createRequire } from "node:module";
import { loadWindowsNative } from "../../../src/adapters/process/windows-native.ts";

setDefaultTimeout(30_000);

const windowsTest = test.if(process.platform === "win32");

windowsTest("the Windows library loads without koffi's slower wrapper", () => {
  const real = createRequire(import.meta.url);
  const asked: string[] = [];
  const recording = Object.assign(
    (name: string): unknown => {
      asked.push(name);
      return real(name) as unknown;
    },
    { resolve: real.resolve },
  ) as NodeJS.Require;
  const native = loadWindowsNative(recording) as {
    load(name: string): { func(declaration: string): () => number };
  };
  const current = native
    .load("kernel32.dll")
    .func("uint32_t __stdcall GetCurrentProcessId()");
  expect(current()).toBe(process.pid);
  expect(asked).toEqual([]);
});

test("koffi itself is used when its platform package cannot be found", () => {
  const wrapper = { wrapper: true };
  const missing = Object.assign(() => wrapper, {
    resolve: () => {
      throw new Error("not found");
    },
  }) as unknown as NodeJS.Require;
  expect(loadWindowsNative(missing)).toBe(wrapper);
});
