import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { yamlConfigCodec } from "../../../src/adapters/config-yaml/index.ts";
import { nodeConfigFiles } from "../../../src/adapters/fs/index.ts";
import { createCloneFiles } from "../../../src/adapters/fs/clone-files.ts";
import { nodeDeviceIdentity } from "../../../src/adapters/fs/device-identity.ts";
import {
  writeBinding,
  BINDING_PATH,
} from "../../../src/assembly/cloud-profile.ts";
import {
  initProjectManifest,
  PROJECT_MANIFEST,
} from "../../../src/assembly/project-manifest.ts";
import { commit, LOCK_FILE } from "../../../src/core/config/store.ts";

const cases = [
  [
    BINDING_PATH,
    (root: string) => {
      const binding = {
        schema: 1,
        identity: "local",
        origin: "https://example.org",
        project: "example",
      } as const;
      expect(writeBinding(root, binding)).toBe("created");
      expect(
        JSON.parse(fs.readFileSync(join(root, BINDING_PATH), "utf8")),
      ).toEqual(binding);
    },
  ],
  [
    PROJECT_MANIFEST,
    (root: string) => {
      const manifest = initProjectManifest(root);
      expect(
        JSON.parse(fs.readFileSync(join(root, PROJECT_MANIFEST), "utf8")),
      ).toEqual(manifest);
    },
  ],
  [
    LOCK_FILE,
    (root: string) => {
      const deps = {
        files: nodeConfigFiles(root),
        codec: yamlConfigCodec,
        clock: { now: () => 0 },
      };
      commit(deps, "edit", undefined, () => {
        expect(fs.existsSync(join(root, LOCK_FILE))).toBe(true);
        return { bytes: null };
      });
      expect(fs.existsSync(join(root, LOCK_FILE))).toBe(false);
    },
  ],
  [
    "device-id",
    (root: string) => {
      const device = nodeDeviceIdentity(root);
      const id = device.acquire();
      expect(device.read()).toBe(id);
    },
  ],
  [
    "write",
    (root: string) => {
      clone(root).write("write", "new", { expected: null });
      expect(fs.readFileSync(join(root, "write"), "utf8")).toBe("new");
    },
  ],
  [
    "restore",
    (root: string) => {
      fs.writeFileSync(join(root, "restore"), "old");
      clone(root).write("restore", "new", { expected: "old" });
    },
  ],
] as const;

function clone(root: string) {
  return createCloneFiles(
    {
      projectRoot: root,
      gitDirectory: root,
      commonDirectory: root,
      read: true,
      write: true,
      signal: new AbortController().signal,
    },
    {
      afterClaim() {
        throw new Error("stop after claim");
      },
    },
  );
}

for (const [name, run] of cases) {
  for (const phase of process.platform === "win32"
    ? ["before"]
    : ["before", "after"]) {
    test(`${name} sync failure ${phase} exclusive link`, () => {
      const root = fs.realpathSync(
        fs.mkdtempSync(join(tmpdir(), "exclusive-")),
      );
      const target = join(root, name);
      const sync = fs.fsyncSync;
      let failed = false;
      const spy = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        if (
          !failed &&
          (phase === "before"
            ? fs.fstatSync(fd).isFile()
            : fs.fstatSync(fd).isDirectory() &&
              fs.statSync(target, { throwIfNoEntry: false })?.nlink === 2)
        ) {
          failed = true;
          throw new Error("sync failed");
        }
        sync(fd);
      });
      try {
        if (phase === "before") {
          expect(() => run(root)).toThrow();
          expect(fs.existsSync(target)).toBe(name === "restore");
        } else if (name === "restore") {
          expect(() => run(root)).toThrow("stop after claim");
          expect(fs.readdirSync(root)).toEqual(["restore"]);
          expect(fs.readFileSync(target, "utf8")).toBe("old");
        } else run(root);
        expect(failed).toBe(true);
      } finally {
        spy.mockRestore();
        fs.rmSync(root, { recursive: true, force: true });
      }
    }, 5000);
  }
}
