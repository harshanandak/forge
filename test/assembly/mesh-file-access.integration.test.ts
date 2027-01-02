import { writeGuard } from "../../src/assembly/mesh-config.ts";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerList, gatherList } from "../../src/assembly/mesh-list.ts";
import { setupAccess } from "./mesh-file-access.fixture.ts";

function denyListing(dir: string) {
  const user = execFileSync(
    join(process.env.SystemRoot ?? "C:/Windows", "System32", "whoami.exe"),
    { encoding: "utf8" },
  ).trim();
  execFileSync("icacls", [dir, "/deny", user + ":(RD)"]);
  return () => execFileSync("icacls", [dir, "/remove:d", user]);
}

function listingDenied() {
  const dir = mkdtempSync(join(tmpdir(), "mesh-probe-"));
  try {
    const restore = denyListing(dir);
    try {
      readdirSync(dir);
      return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EACCES" && code !== "EPERM") throw error;
      return true;
    } finally {
      restore();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const denied = process.platform === "win32" && listingDenied();
test.skipIf(process.platform !== "win32")(
  denied
    ? "Windows lists a folder below a parent permitting traversal but denying listing"
    : "Windows lists a folder when the parent remains readable despite a list deny rule",
  async () => {
    const folder = realpathSync.native(
      mkdtempSync(join(tmpdir(), "mesh-access-")),
    );
    try {
      const { root, peer, dir } = setupAccess(folder);
      const below = join(dir, "below");
      mkdirSync(below);
      writeFileSync(join(below, "data"), "hello");
      const restore = denyListing(dir);
      try {
        if (denied) expect(() => readdirSync(dir)).toThrow();
        else expect(readdirSync(dir)).toEqual(["below"]);
        const handle = answerList(root);
        expect(
          await gatherList(
            {
              exchange: async (request, signal) =>
                handle(request, peer, signal),
            },
            new AbortController().signal,
            below,
          ),
        ).toMatchObject({ entries: [{ name: "data", kind: "file" }] });
      } finally {
        restore();
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
  15000,
);

for (const name of ["mesh-guard.json", "payroll-private.xlsx"]) {
  test.skipIf(process.platform !== "win32")(
    `Windows refuses short names for ${name} during description and probes`,
    async () => {
      const folder = realpathSync.native(
        mkdtempSync(join(tmpdir(), "mesh-alias-")),
      );
      try {
        const { root, dir, open } = setupAccess(folder);
        const path = join(dir, name);
        writeFileSync(path, "private");
        if (name !== "mesh-guard.json")
          writeGuard(root, [
            {
              field: "path",
              pathPrefixes: [path],
              result: "block",
              message: "stop",
            },
          ]);
        const short = execFileSync(
          "cmd.exe",
          ["/d", "/c", "for %I in (" + name + ") do @echo %~snxI"],
          { cwd: dir, encoding: "utf8" },
        ).trim();
        expect(short).toBeTruthy();
        if (short.toLowerCase() === name) return;
        const alias = join(dir, short);
        expect(realpathSync.native(alias)).toBe(path);
        const files = open(true);
        await expect(files.describe(alias)).rejects.toThrow();
        for (const create of [false, true])
          await expect(files.probe(alias, create)).rejects.toThrow();
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
    15000,
  );
}
