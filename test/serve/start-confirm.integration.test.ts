import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

test("a launcher reading the previous message cannot block startup confirmation", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-confirm-"));
  try {
    const script = join(root, "launch.mjs");
    const source = pathToFileURL(resolve("src/assembly/serve/background.ts"));
    writeFileSync(
      script,
      `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { background, child, serveUntilStopped } from ${JSON.stringify(source.href)};
      if (child) {
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          if (!fs.existsSync(to)) return rename(from, to);
          const reader = fs.openSync(to, "r");
          try {
            if (process.platform !== "win32") throw Object.assign(new Error("busy"), { code: "EPERM" });
            rename(from, to);
          } finally {
            fs.closeSync(reader);
          }
        };
        syncBuiltinESMExports();
        await serveUntilStopped(process.cwd(), "local", [], undefined, async () => {});
      } else {
        console.log(await background(process.cwd(), {}, ["serve"], []));
      }
    `,
    );
    const result = spawnSync("node", [script], {
      cwd: root,
      env: {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        FORGE_HOME: root,
        TMP: root,
        TEMP: root,
        TMPDIR: root,
      },
      encoding: "utf8",
      timeout: 20000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("local");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 25000);
