import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowsPrivateFiles } from "../../../src/adapters/process/windows-acl.ts";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { nativeFolderFixture } from "../../fixtures/windows-native-folder.ts";

setDefaultTimeout(30_000);

for (const earlier of [false, true])
  test(`legacy zero close preserves ${earlier ? "an earlier failure" : "the returned store binding"}`, async () => {
    const work = mkdtempSync(join(tmpdir(), "forge-legacy-close-"));
    const f = nativeFolderFixture("legacy-zero");
    const native = windowsPrivateFiles(f.native);
    try {
      const result = await createSqliteStore(
        work,
        {
          security: {
            directory() {},
            file() {},
            holdDirectory: native.holdDirectory!.bind(native),
          },
          step(name) {
            if (earlier && name === "connected")
              throw new Error("earlier failure");
          },
        },
        true,
      ).open({ path: join(work, "records.sqlite"), readOnly: false });
      if (earlier)
        expect(result).toMatchObject({
          ok: false,
          unavailable: { reason: "Error: earlier failure" },
        });
      else {
        expect(result.ok).toBe(true);
        if (result.ok) {
          try {
            result.handle.value.exec("CREATE TABLE binding_alive (id INTEGER)");
          } finally {
            await result.handle.close();
          }
        }
      }
      expect(f.closed).toEqual(f.handles);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
