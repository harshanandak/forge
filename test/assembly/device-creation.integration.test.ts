import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalState } from "../../src/assembly/state.ts";
import { StateOwner } from "../../src/core/state/index.ts";

setDefaultTimeout(30_000);

for (const [file, create] of [
  ["records.sqlite", (root: string) => LocalState.deviceRecords(root)],
  ["trust.sqlite", (root: string) => LocalState.deviceTrust(root)],
] as const) {
  test(`${file} keeps failed initialization private and admits competing first writes`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-device-first-"));
    const path = join(root, file);
    const failed = create(root);
    const reader = create(root);
    const initialize = spyOn(StateOwner.prototype, "initialize");
    try {
      initialize.mockImplementationOnce(() => {
        throw new Error("interrupted initialization");
      });
      await expect(failed.open(true)).rejects.toThrow();
      expect(initialize).toHaveBeenCalledTimes(1);
      expect(existsSync(path)).toBe(false);
      expect(await reader.open(false)).toBeUndefined();
      await Promise.all(
        ["one", "two"].map(async (key) => {
          const writer = create(root);
          try {
            const owner = await writer.open(true);
            owner!.put(
              "forge/test",
              key,
              true,
              { kind: "human", id: "test" },
              { expectRevision: 0 },
            );
          } finally {
            await writer.close();
          }
        }),
      );
      const owner = await reader.open(false);
      for (const key of ["one", "two"])
        expect(owner?.get("forge/test", key)?.value).toBe(true);
      expect(statSync(path).nlink).toBe(1);
      if (process.platform !== "win32")
        expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      initialize.mockRestore();
      await failed.close();
      await reader.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
