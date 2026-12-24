import type { ReadOnlyDeviceFiles } from "../../../src/ports/device-files.ts";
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
  for (const path of ["/users/me/work", "/projects/ab", "/custom/states"])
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
test("unsafe, private and overlong names cannot be children or path components", () => {
  for (const name of [
    ...'<>:"/\\|?*',
    "clock$",
    "conin$",
    "conout$",
    "com0",
    "lpt0",
    "NAME~1",
    "PROGRA~2.txt",
    "\u2028",
    "\u2029",
    "\ufdd0",
    "\u{10ffff}",
    "é".repeat(128),
    ".ssh",
    ".aws",
    ".gnupg",
    ".forge",
    ".azure",
    ".kube",
    ".docker",
    ".config",
    ".credentials",
    ".git",
    ".env",
    ".env.local",
    ".npmrc",
    ".yarnrc",
    ".yarnrc.yml",
    ".pnpmrc",
    ".netrc",
    "_netrc",
    ".gitconfig",
    ".git-credentials",
    ".bash_history",
    ".zsh_history",
    ".sh_history",
    ".history",
    "fish_history",
    ".pypirc",
    ".bunfig.toml",
  ]) {
    expect(plainChildName(name.toUpperCase())).toBe(false);
    expect(allowed("/data/" + name + "/x")).toBe(false);
  }
  expect(plainChildName("é".repeat(127) + "x")).toBe(true);
}, 1000);
test("folder evidence must be complete and consistent", () => {
  for (const evidence of [
    undefined,
    null,
    {},
    ...[
      { home: undefined },
      { protectedRoots: [] },
      { protectedRoots: [undefined] },
      { protectedRoots: ["C:\\state"] },
      { home: "C:\\users\\me" },
    ].map((value) => ({ ...context, resolvedPath: "/data", ...value })),
  ])
    expect(Reflect.apply(eligibleFolder, undefined, ["/data", evidence])).toBe(
      false,
    );
}, 1000);
test("system and other profile trees are excluded", () => {
  for (const root of [
    "etc",
    "proc",
    "sys",
    "dev",
    "root",
    "run",
    "boot",
    "var",
    "usr",
    "bin",
    "sbin",
    "lib",
    "System",
    "Library",
    "private",
    "users/me/AppData",
    "USERS/ME/Library",
    "users/other",
    "home/other",
    "CUSTOM/State",
  ])
    expect(allowed("/" + root + "/x")).toBe(false);
  expect(allowed("/USERS/ME")).toBe(false);
  const windows = (resolvedPath: string) =>
    eligibleFolder(resolvedPath, {
      ...context,
      resolvedPath,
      home: "C:\\Users\\Me",
      protectedRoots: ["D:\\State"],
    });
  for (const root of [
    "Windows",
    "Program Files",
    "Program Files (x86)",
    "ProgramData",
    "Users\\other",
    "Users\\ME\\AppData",
    "Users\\me\\Library",
  ])
    expect(windows("C:\\" + root + "\\x")).toBe(false);
  expect(windows("C:\\data")).toBe(true);
  expect(windows("C:\\Users\\me\\work")).toBe(true);
}, 1000);
test("the folder contract separates unsupported systems and opaque denials from bounded results", async () => {
  const unavailable: ReadOnlyDeviceFiles = {
    supported: false,
    reason: "unsupported_system",
  };
  expect("openChosenFolder" in unavailable).toBe(false);
  const adapter: ReadOnlyDeviceFiles = {
    supported: true,
    openChosenFolder(chosenPath, eligible) {
      if (!eligible({ resolvedPath: chosenPath, filesystem: "local" }))
        return Promise.resolve({ ok: false, reason: "denied" } as const);
      return Promise.resolve({
        ok: true,
        folder: {
          list() {
            return Promise.resolve({
              ok: true,
              value: [{ name: "x", value: "file" }],
              truncated: true,
            });
          },
          read(name) {
            return Promise.resolve(
              name === "x"
                ? {
                    ok: true,
                    value: { name, value: new Uint8Array() },
                    truncated: false,
                  }
                : { ok: false, reason: "denied" },
            );
          },
          close() {
            return Promise.resolve();
          },
        },
      });
    },
  };
  const result = await adapter.openChosenFolder("/data", (evidence) =>
    eligibleFolder("/data", { ...context, ...evidence }),
  );
  if (!result.ok) throw Error("unexpected refusal");
  expect(await result.folder.list(1)).toMatchObject({ truncated: true });
  expect(await result.folder.read("x", 1)).toMatchObject({ truncated: false });
  for (const name of ["missing", ".env", "refused"])
    expect(await result.folder.read(name, 1)).toEqual({
      ok: false,
      reason: "denied",
    });
  await result.folder.close();
}, 1000);
