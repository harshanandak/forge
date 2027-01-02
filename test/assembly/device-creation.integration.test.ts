import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openAuthorityLock } from "../../src/adapters/store-sqlite/authority-lock.ts";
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

const projectScript = fileURLToPath(
  new URL("../node-fixtures/state/private-store.mjs", import.meta.url),
);

function projectState(root: string) {
  return new LocalState(
    join(root, ".forge", "state.sqlite"),
    undefined,
    undefined,
    undefined,
    root,
    undefined,
    undefined,
    () => openAuthorityLock(root),
  );
}

function projectStage(path: string) {
  const files =
    process.platform === "win32"
      ? ops.securedFileOps(privateFileGuard(windowsPrivateFiles()))
      : undefined;
  return ops.makePrivateTempDirectory(path + ".reinit-", files);
}

function snapshotFolder(folder: string): string[] {
  return readdirSync(folder)
    .sort()
    .flatMap((name) => {
      const full = join(folder, name);
      const info = lstatSync(full, { bigint: true });
      const row = `${name}:${info.dev}:${info.ino}:${info.nlink}:${info.size}:${info.mtimeNs}`;
      if (!info.isDirectory()) return [row];
      return [
        row,
        ...readdirSync(full)
          .sort()
          .map((child) => {
            const sub = lstatSync(join(full, child), { bigint: true });
            return `${name}/${child}:${sub.dev}:${sub.ino}:${sub.nlink}:${sub.size}:${sub.mtimeNs}`;
          }),
      ];
    });
}

test("project store recovers killed publication with data intact only on write", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-project-interrupted-"));
  const folder = join(root, ".forge");
  const path = join(folder, "state.sqlite");
  const reader = projectState(root);
  const writer = projectState(root);
  try {
    const child = spawnSync("node", [projectScript, "kill-linked"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(child.status, child.stderr).not.toBe(0);
    expect(statSync(path).nlink).toBe(2);
    const other = join(projectStage(path), "state.sqlite");
    writeFileSync(other, "pending");
    const before = snapshotFolder(folder);
    await expect(reader.open(false)).rejects.toThrow(/write access/);
    expect(snapshotFolder(folder)).toEqual(before);
    const owner = await writer.open(true);
    expect(owner?.get("forge/test", "saved")?.value).toBe(true);
    owner!.put(
      "forge/test",
      "next",
      true,
      { kind: "human", id: "test" },
      { expectRevision: 0 },
    );
    await writer.close();
    expect(statSync(path).nlink).toBe(1);
    expect(existsSync(other)).toBe(true);
    const read = await reader.open(false);
    expect(read?.get("forge/test", "saved")?.value).toBe(true);
    expect(read?.get("forge/test", "next")?.value).toBe(true);
  } finally {
    await writer.close();
    await reader.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("project store refuses unrelated hard links even beside a staging directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-project-alias-"));
  const folder = join(root, ".forge");
  const path = join(folder, "state.sqlite");
  const creator = projectState(root);
  const reader = projectState(root);
  const writer = projectState(root);
  try {
    await creator.open(true);
    await creator.close();
    const other = join(projectStage(path), "state.sqlite");
    writeFileSync(other, "pending");
    linkSync(path, join(folder, "alias"));
    await expect(reader.open(false)).rejects.toThrow(/Hard-linked/);
    await expect(writer.open(true)).rejects.toThrow(/Hard-linked/);
    expect(statSync(path).nlink).toBe(2);
    expect(existsSync(other)).toBe(true);
  } finally {
    await creator.close();
    await reader.close();
    await writer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "project store refuses a matching link in a nonprivate staging folder",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-project-unsafe-stage-"));
    const folder = join(root, ".forge");
    const path = join(folder, "state.sqlite");
    const creator = projectState(root);
    const writer = projectState(root);
    try {
      await creator.open(true);
      await creator.close();
      const directory = projectStage(path);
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

test("two project writers recovering at once end with one good store", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-project-race-recover-"));
  const folder = join(root, ".forge");
  const path = join(folder, "state.sqlite");
  const reader = projectState(root);
  try {
    const child = spawnSync("node", [projectScript, "kill-linked"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(child.status, child.stderr).not.toBe(0);
    expect(statSync(path).nlink).toBe(2);
    await Promise.all(
      ["one", "two"].map(async (key) => {
        const writer = projectState(root);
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
    expect(statSync(path).nlink).toBe(1);
    if (process.platform !== "win32")
      expect(statSync(path).mode & 0o777).toBe(0o600);
    const owner = await reader.open(false);
    for (const key of ["saved", "one", "two"])
      expect(owner?.get("forge/test", key)?.value).toBe(true);
  } finally {
    await reader.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "project store recovers interrupted publication inside a 0755 .forge folder",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-project-cloned-"));
    const folder = join(root, ".forge");
    const path = join(folder, "state.sqlite");
    const config = join(folder, "config.yaml");
    const reader = projectState(root);
    const writer = projectState(root);
    try {
      mkdirSync(folder, { mode: 0o755 });
      chmodSync(folder, 0o755);
      writeFileSync(config, "name: demo\n");
      const child = spawnSync("node", [projectScript, "kill-linked"], {
        cwd: root,
        encoding: "utf8",
      });
      expect(child.status, child.stderr).not.toBe(0);
      expect(statSync(path).nlink).toBe(2);
      expect(statSync(folder).mode & 0o777).toBe(0o755);
      const before = snapshotFolder(folder);
      await expect(reader.open(false)).rejects.toThrow(/write access/);
      expect(snapshotFolder(folder)).toEqual(before);
      expect(statSync(folder).mode & 0o777).toBe(0o755);
      const owner = await writer.open(true);
      expect(owner?.get("forge/test", "saved")?.value).toBe(true);
      await writer.close();
      expect(statSync(path).nlink).toBe(1);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(folder).mode & 0o777).toBe(0o755);
      expect(readFileSync(config, "utf8")).toBe("name: demo\n");
    } finally {
      await writer.close();
      await reader.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "project store refuses recovery inside a group-writable .forge folder",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-project-group-write-"));
    const folder = join(root, ".forge");
    const path = join(folder, "state.sqlite");
    const reader = projectState(root);
    const writer = projectState(root);
    try {
      const child = spawnSync("node", [projectScript, "kill-linked"], {
        cwd: root,
        encoding: "utf8",
      });
      expect(child.status, child.stderr).not.toBe(0);
      expect(statSync(path).nlink).toBe(2);
      chmodSync(folder, 0o775);
      await expect(reader.open(false)).rejects.toThrow(/could not be verified/);
      await expect(writer.open(true)).rejects.toThrow(/could not be verified/);
      expect(statSync(path).nlink).toBe(2);
    } finally {
      await writer.close();
      await reader.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("recovered project .forge permissions match normal creation", async () => {
  const normal = mkdtempSync(join(tmpdir(), "forge-project-normal-acl-"));
  const recovered = mkdtempSync(join(tmpdir(), "forge-project-recover-acl-"));
  const creator = projectState(normal);
  const reader = projectState(recovered);
  const writer = projectState(recovered);
  try {
    await creator.open(true);
    await creator.close();
    const normalFolder = join(normal, ".forge");
    const recoveredFolder = join(recovered, ".forge");
    const child = spawnSync("node", [projectScript, "kill-linked"], {
      cwd: recovered,
      encoding: "utf8",
    });
    expect(child.status, child.stderr).not.toBe(0);
    if (process.platform === "win32") {
      const native = windowsPrivateFiles();
      const beforeAcl = native.read(recoveredFolder);
      expect(beforeAcl).toContain("ID;");
      await expect(reader.open(false)).rejects.toThrow(/write access/);
      expect(native.read(recoveredFolder)).toBe(beforeAcl);
      await writer.open(true);
      await writer.close();
      expect(native.read(recoveredFolder)).toBe(native.read(normalFolder));
      expect(native.read(recoveredFolder)).toMatch(/^D:P(?:AI)?\(A;OICI;FA;;;/);
    } else {
      await expect(reader.open(false)).rejects.toThrow(/write access/);
      await writer.open(true);
      await writer.close();
      expect(statSync(recoveredFolder).mode & 0o777).toBe(
        statSync(normalFolder).mode & 0o777,
      );
    }
  } finally {
    await creator.close();
    await reader.close();
    await writer.close();
    rmSync(normal, { recursive: true, force: true });
    rmSync(recovered, { recursive: true, force: true });
  }
});
