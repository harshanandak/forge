import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { projectTemp } from "./project-temp.ts";

test("projectTemp uses RUNNER_TEMP on win32 when set", () => {
  expect(projectTemp("win32", { RUNNER_TEMP: "D:\\runner-temp" })).toBe(
    "D:\\runner-temp",
  );
}, 5_000);

test("projectTemp falls back to os.tmpdir on win32 when RUNNER_TEMP is unset or empty", () => {
  expect(projectTemp("win32", {})).toBe(tmpdir());
  expect(projectTemp("win32", { RUNNER_TEMP: "" })).toBe(tmpdir());
}, 5_000);

test("projectTemp ignores RUNNER_TEMP on non-win32 platforms", () => {
  expect(projectTemp("linux", { RUNNER_TEMP: "/fast-tmp" })).toBe(tmpdir());
  expect(projectTemp("darwin", { RUNNER_TEMP: "/fast-tmp" })).toBe(tmpdir());
  expect(projectTemp("linux", {})).toBe(tmpdir());
}, 5_000);
