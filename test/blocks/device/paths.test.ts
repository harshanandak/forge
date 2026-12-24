import { test, expect } from "bun:test";
import {
  plainChildName,
  eligibleFolder,
} from "../../../src/blocks/device/paths.ts";
test("direct child names are portable", () => {
  for (const name of [
    "",
    "..",
    ".",
    "a/b",
    "a\\b",
    "/x",
    "D:x",
    "a:b",
    "CON",
    "prn.log",
    "nul .txt",
    "AUX",
    "com1.txt",
    "lpt²",
    "CONOUT$",
    "end.",
    "end ",
    "\n",
    "a\u200bb",
    "x\u202e",
    "e\u0301",
    "a*",
    "x?",
    "\ud800",
  ])
    expect(plainChildName(name)).toBe(false);
  for (const name of [
    "日本語.txt",
    "résumé",
    "two words",
    "नमस्ते",
    "COM10",
    ".profile",
  ])
    expect(plainChildName(name)).toBe(true);
}, 1000);
const context = {
  home: "/users/me",
  protectedRoots: ["/projects/a/.forge", "/custom/state"],
  filesystem: "local",
  resolvedPath: "",
};
function allowed(path: string) {
  return eligibleFolder(path, { ...context, resolvedPath: path });
}
test("only resolved local folders disjoint from sensitive roots", () => {
  for (const path of [
    "/",
    "C:\\",
    "C:",
    "relative",
    "/a/../b",
    "/x//y",
    "/users",
    "/users/me",
    "/users/me/.SSH/x",
    "/x/.aws",
    "/a/.forge",
    "/projects/a",
    "/custom/state",
    "/custom/state/x",
    "\\\\server\\share",
    "\\\\?\\C:\\data",
    "\\\\.\\pipe",
    "//host/share",
  ])
    expect(allowed(path)).toBe(false);
  for (const path of [
    "/users/me/work",
    "/projects/ab",
    "/custom/states",
    "C:\\data",
  ])
    expect(allowed(path)).toBe(true);
  expect(eligibleFolder("/data", { ...context, resolvedPath: "/other" })).toBe(
    false,
  );
  expect(
    eligibleFolder("/data", {
      ...context,
      resolvedPath: "/data",
      filesystem: "unknown",
    }),
  ).toBe(false);
}, 1000);
