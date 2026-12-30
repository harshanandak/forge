import type { ReadOnlyDeviceFiles } from "../../../src/ports/device-files.ts";
import { test, expect } from "bun:test";
import { plainChildName } from "../../../src/contract/file-names.ts";
import { eligibleFolder } from "../../../src/blocks/device/paths.ts";
const home = "/home/alice";
const path = home + "/work";
const context = {
  home,
  resolvedPath: path,
  filesystem: "local",
  protectedRoots: [home + "/Projects/a/.forge", home + "/State"],
};
function allowed(resolvedPath: string) {
  return eligibleFolder(resolvedPath, { ...context, resolvedPath });
}
test("direct child names reject hidden files, credentials and unsafe components", () => {
  for (const name of [null, 42]) expect(plainChildName(name)).toBe(false);
  for (const name of [
    "",
    ".",
    "..",
    "a/b",
    "a\\b",
    "/x",
    "D:x",
    "a:b",
    "end.",
    "end ",
    "\n",
    "a\u200bb",
    "x\u202e",
    "\u0600",
    "\u034f",
    "e\u0301",
    "\ud800",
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
    "fish_history",
    ".gitconfig",
    ".git-credentials",
    ".bash_history",
    ".zsh_history",
    ".sh_history",
    ".history",
    ".pypirc",
    ".bunfig.toml",
    ".profile",
    ".envrc",
    ".pgpass",
    "id_rsa",
    "id_dsa.pub",
    "id_ecdsa_old",
    "id_ed25519",
    ...[
      "pem",
      "key",
      "p12",
      "pfx",
      "jks",
      "keystore",
      "kdbx",
      "ppk",
      "tfvars",
      "tfstate",
    ].map((ext) => "server." + ext),
    "credential.json",
    "credentials.json",
    "my-secret.txt",
    "client_secrets.yaml",
    "Tokens.txt",
    "password",
    "passwords.csv",
    "auth_token",
    "terraform.tfstate.backup",
    "terraform.tfvars.json",
    "prod.auto.tfvars.json",
  ]) {
    expect(plainChildName(name.toUpperCase())).toBe(false);
    if (!name.includes("/"))
      expect(allowed(path + "/" + name + "/x")).toBe(false);
  }
  for (const name of [
    "日本語.txt",
    "résumé",
    "two words",
    "नमस्ते",
    "COM10",
    "é".repeat(127) + "x",
    "tokenizer",
    "monkey.keynote",
  ])
    expect(plainChildName(name)).toBe(true);
}, 1000);
test("only visible descendants of the exact home disjoint from protected roots qualify", () => {
  for (const value of [
    "/",
    "C:\\",
    "C:",
    "C:\\Users\\Me\\work",
    "relative",
    "\\\\server\\share",
    "//host/share",
    "/home",
    home,
    "/home/Alice/x",
    "/home/alice2/x",
    "/home/alice23/x",
    "home/alice/work",
    "/home/other/x",
    "/data",
    "/opt/x",
    ...[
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
      "users/other",
    ].map((root) => "/" + root + "/x"),
    "/mnt/x",
    ...[
      "../b",
      "x//y",
      "x\\y",
      ".SSH/x",
      "work/.hidden/x",
      "projects/a",
      "state",
      "state/x",
    ].map((part) => home + "/" + part),
  ])
    expect(allowed(value)).toBe(false);
  for (const value of [path, home + "/projects/ab", home + "/states"])
    expect(allowed(value)).toBe(true);
  for (const root of ["/", "/home", "/root"]) {
    const resolvedPath = root === "/" ? path : root + "/work";
    expect(
      eligibleFolder(resolvedPath, { ...context, home: root, resolvedPath }),
    ).toBe(root === "/root");
  }
}, 1000);
test("folder evidence must be complete and consistent", () => {
  for (const evidence of [
    undefined,
    null,
    {},
    ...[
      { resolvedPath: "/other" },
      { filesystem: "unknown" },
      { home: undefined },
      { home: "C:\\users\\me" },
      { protectedRoots: [] },
      { protectedRoots: "/state" },
      { protectedRoots: [undefined] },
      { protectedRoots: ["C:\\state"] },
      { protectedRoots: ["home/alice/State"] },
    ].map((value) => ({ ...context, ...value })),
  ])
    expect(Reflect.apply(eligibleFolder, undefined, [path, evidence])).toBe(
      false,
    );
  let reads = 0;
  expect(
    eligibleFolder(path, {
      ...context,
      get protectedRoots() {
        reads++;
        return context.protectedRoots;
      },
    }),
  ).toBe(true);
  expect(reads).toBe(1);
  expect(
    eligibleFolder(home + "/\u0390", {
      ...context,
      resolvedPath: home + "/\u0390",
      protectedRoots: [home + "/\u03AA\u0301"],
    }),
  ).toBe(false);
  expect(
    eligibleFolder(home + "/ß", {
      ...context,
      resolvedPath: home + "/ß",
      protectedRoots: [home + "/ss"],
    }),
  ).toBe(false);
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
      if (
        !eligible({
          resolvedPath: chosenPath,
          filesystem: "local",
          identity: "1:20",
        })
      )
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
  const result = await adapter.openChosenFolder(path, (evidence) =>
    eligibleFolder(path, { ...context, ...evidence }),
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
