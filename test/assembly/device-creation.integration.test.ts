import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ops from "../../src/adapters/store-sqlite/file-ops.ts";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { StateOwner } from "../../src/core/state/index.ts";

setDefaultTimeout(30_000);

function stagingDirectory(path: string) {
  const files =
    process.platform === "win32"
      ? ops.securedFileOps(
          privateFileGuard(windowsPrivateFiles(), { requireOwner: "device" }),
        )
      : undefined;
  return ops.makePrivateTempDirectory(path + ".reinit-", files);
}

for (const [file, create] of [
  ["records.sqlite", (root: string) => LocalState.deviceRecords(root)],
  ["trust.sqlite", (root: string) => LocalState.deviceTrust(root)],
] as const) {
  test(`${file} recovers interrupted publication only on write`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-interrupted-"));
    const path = join(root, file);
    const creator = create(root);
    const reader = create(root);
    const writer = create(root);
    const cleanup = spyOn(ops, "removeDurable");
    try {
      cleanup.mockImplementationOnce(() => {
        expect(statSync(path).nlink).toBe(2);
        throw new Error("interrupted publication");
      });
      await expect(creator.open(true)).rejects.toThrow();
      cleanup.mockRestore();
      await creator.close();
      expect(statSync(path).nlink).toBe(2);
      const other = join(stagingDirectory(path), "state.sqlite");
      writeFileSync(other, "pending");
      await expect(reader.open(false)).rejects.toThrow(/write access/);
      expect(statSync(path).nlink).toBe(2);
      expect(await writer.open(true)).toBeDefined();
      expect(statSync(path).nlink).toBe(1);
      expect(existsSync(other)).toBe(true);
      expect(await reader.open(false)).toBeDefined();
    } finally {
      cleanup.mockRestore();
      await creator.close();
      await writer.close();
      await reader.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  test(`${file} refuses unrelated hard links even beside a staging directory`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-alias-"));
    const path = join(root, file);
    const creator = create(root);
    const writer = create(root);
    try {
      await creator.open(true);
      await creator.close();
      const other = join(stagingDirectory(path), "state.sqlite");
      writeFileSync(other, "pending");
      linkSync(path, join(root, "alias"));
      await expect(writer.open(true)).rejects.toThrow();
      expect(statSync(path).nlink).toBe(2);
      expect(existsSync(other)).toBe(true);
    } finally {
      await creator.close();
      await writer.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  test.skipIf(process.platform === "win32")(
    `${file} refuses a matching link in a nonprivate staging folder`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "forge-unsafe-stage-"));
      const path = join(root, file);
      const creator = create(root);
      const writer = create(root);
      try {
        await creator.open(true);
        await creator.close();
        const directory = stagingDirectory(path);
        const staged = join(directory, "state.sqlite");
        linkSync(path, staged);
        chmodSync(directory, 0o755);
        await expect(writer.open(true)).rejects.toThrow();
        expect(statSync(staged).nlink).toBe(2);
      } finally {
        await creator.close();
        await writer.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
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

test("device folder is private before publication completes", async () => {
  const failures: string[] = [];
  for (const [file, create] of [
    ["records.sqlite", (root: string) => LocalState.deviceRecords(root)],
    ["trust.sqlite", (root: string) => LocalState.deviceTrust(root)],
  ] as const) {
    const root = mkdtempSync(join(tmpdir(), "forge-device-private-"));
    const path = join(root, file);
    const creator = create(root);
    const cleanup = spyOn(ops, "removeDurable");
    try {
      cleanup.mockImplementationOnce(() => {
        expect(statSync(path).nlink).toBe(2);
        throw new Error("interrupted publication");
      });
      await expect(creator.open(true)).rejects.toThrow();
      cleanup.mockRestore();
      await creator.close();
      expect(statSync(path).nlink).toBe(2);
      if (process.platform === "win32") {
        try {
          privateFileGuard(windowsPrivateFiles(), {
            requireOwner: "device",
            verifyOnly: true,
          }).directory(root);
        } catch (error) {
          const err = error as Error;
          failures.push(`${file}: ${err.name}: ${err.message}`);
        }
      } else {
        expect(statSync(root).mode & 0o777).toBe(0o700);
      }
    } finally {
      cleanup.mockRestore();
      await creator.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
  expect(failures).toEqual([]);
}, 30_000);
