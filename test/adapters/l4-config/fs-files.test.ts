// The ConfigFiles port: core config reaches the filesystem only through it, and the `fs` adapter is
// its Node implementation. The contract suite runs against that adapter.
import {
  afterEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as durableIO from "../../../src/adapters/fs/durable-io.ts";
import {
  listBoundedEntries,
  nodeConfigFiles,
  restoreClaim,
} from "../../../src/adapters/fs/index.ts";

setDefaultTimeout(30_000);

const realLstat = nodeFs.lstatSync as unknown as (
  path: string,
  options?: unknown,
) => unknown;
const realFstat = nodeFs.fstatSync as unknown as (
  fd: number,
  options?: unknown,
) => unknown;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function root(): string {
  const made = mkdtempSync(join(tmpdir(), "forge-l4-fs-"));
  roots.push(made);
  return made;
}

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (data: Uint8Array | undefined): string | undefined =>
  data === undefined ? undefined : new TextDecoder().decode(data);

describe("the fs adapter implements ConfigFiles", () => {
  test("reads, atomically replaces, lists and removes project-relative files", () => {
    const dir = root();
    const files = nodeConfigFiles(dir);
    expect(files.read(".forge/config.yaml")).toBeUndefined();
    expect(files.list(".forge")).toEqual([]);
    files.write(".forge/config.yaml", bytes("a: 1\n"));
    files.write(".forge/config.yaml", bytes("a: 2\n"));
    expect(text(files.read(".forge/config.yaml"))).toBe("a: 2\n");
    expect(readFileSync(join(dir, ".forge", "config.yaml"), "utf8")).toBe(
      "a: 2\n",
    );
    // no temporary file is left beside it
    expect(readdirSync(join(dir, ".forge"))).toEqual(["config.yaml"]);
    files.write(".forge/notes/000002.json", bytes("{}"));
    files.write(".forge/notes/000001.json", bytes("{}"));
    expect(files.list(".forge/notes")).toEqual(["000001.json", "000002.json"]);
    files.remove(".forge/config.yaml", bytes("a: 2\n"));
    files.remove(".forge/config.yaml", bytes("a: 2\n"));
    expect(files.read(".forge/config.yaml")).toBeUndefined();
  });

  test("remove deletes only when the file still holds the bytes that were read", () => {
    const dir = root();
    const files = nodeConfigFiles(dir);
    files.write(".forge/cloud.json", bytes("project-a"));
    files.remove(".forge/cloud.json", bytes("project-a"));
    expect(files.read(".forge/cloud.json")).toBeUndefined();
    files.write(".forge/cloud.json", bytes("project-b"));
    expect(() => files.remove(".forge/cloud.json", bytes("project-a"))).toThrow(
      /changed since it was read/,
    );
    expect(text(files.read(".forge/cloud.json"))).toBe("project-b");
    expect(readdirSync(join(dir, ".forge"))).toEqual(["cloud.json"]);
    expect(() => files.remove(".forge/cloud.json", bytes("project-"))).toThrow(
      /changed since it was read/,
    );
    expect(text(files.read(".forge/cloud.json"))).toBe("project-b");
    files.remove(".forge/absent.json", bytes("project-a"));
  });

  test("a failure while comparing leaves the file at its path", () => {
    const dir = root();
    const files = nodeConfigFiles(dir);
    files.write(".forge/cloud.json", bytes("project-a"));
    const hostile = bytes("project-a");
    Object.defineProperty(hostile, "byteLength", {
      get() {
        throw new Error("boom");
      },
    });
    expect(() => files.remove(".forge/cloud.json", hostile)).toThrow("boom");
    expect(text(files.read(".forge/cloud.json"))).toBe("project-a");
    expect(readdirSync(join(dir, ".forge"))).toEqual(["cloud.json"]);
  });

  test("a refused removal never leaves the path empty for another editor to take", () => {
    const files = nodeConfigFiles(root());
    files.write(".forge/config.lock", bytes("other-editor"));
    const mine = bytes("mine");
    const taken: boolean[] = [];
    Object.defineProperty(mine, "byteLength", {
      get() {
        taken.push(files.createExclusive(".forge/config.lock", bytes("third")));
        return 4;
      },
    });
    expect(() => files.remove(".forge/config.lock", mine)).toThrow(
      /changed since it was read/,
    );
    expect(taken.length).toBeGreaterThan(0);
    expect(taken.every((won) => !won)).toBe(true);
    expect(text(files.read(".forge/config.lock"))).toBe("other-editor");
  }, 30_000);

  test.skipIf(process.platform === "win32")(
    "a same-content file swapped in after the read is not removed",
    () => {
      const dir = root();
      const files = nodeConfigFiles(dir);
      files.write(".forge/config.lock", bytes("held"));
      const expected = bytes("held");
      Object.defineProperty(expected, "byteLength", {
        get() {
          files.write(".forge/config.lock", bytes("held"));
          return 4;
        },
      });
      expect(() => files.remove(".forge/config.lock", expected)).toThrow(
        /changed since it was read/,
      );
      expect(text(files.read(".forge/config.lock"))).toBe("held");
      expect(readdirSync(join(dir, ".forge"))).toEqual(["config.lock"]);
    },
    30_000,
  );

  test("a failure checking the claimed file puts it back at its path", () => {
    const dir = root();
    const files = nodeConfigFiles(dir);
    files.write(".forge/config.lock", bytes("held"));
    const stat = spyOn(nodeFs, "lstatSync").mockImplementation(((
      path: string,
      options?: unknown,
    ) => {
      if (path.endsWith(".claim")) throw new Error("lstat boom");
      return realLstat(path, options);
    }) as typeof nodeFs.lstatSync);
    try {
      expect(() => files.remove(".forge/config.lock", bytes("held"))).toThrow(
        "lstat boom",
      );
    } finally {
      stat.mockRestore();
    }
    expect(text(files.read(".forge/config.lock"))).toBe("held");
    expect(readdirSync(join(dir, ".forge"))).toEqual(["config.lock"]);
  }, 30_000);

  test("a failed restore stays attached to the original remove failure", () => {
    const dir = root();
    const files = nodeConfigFiles(dir);
    const path = ".forge/config.lock";
    files.write(path, bytes("held"));
    const failure = new Error("claim check failed");
    const linkFailure = new Error("link failed");
    const stat = spyOn(nodeFs, "lstatSync").mockImplementation(((
      path: string,
      options?: unknown,
    ) => {
      if (path.endsWith(".claim") && options) throw failure;
      return realLstat(path, options);
    }) as typeof nodeFs.lstatSync);
    const publish = spyOn(durableIO, "publishExclusive").mockImplementation(
      () => {
        throw linkFailure;
      },
    );
    let caught: unknown;
    try {
      files.remove(path, bytes("held"));
    } catch (error) {
      caught = error;
    } finally {
      stat.mockRestore();
      publish.mockRestore();
    }
    expect(caught).toBe(failure);
    const claims = readdirSync(join(dir, ".forge"));
    expect(claims).toHaveLength(1);
    const [claim = ""] = claims;
    expect(claim).toMatch(/\.claim$/);
    const restoreFailure = failure.cause as Error;
    expect(restoreFailure.message).toContain(join(".forge", claim));
    expect(restoreFailure.cause).toBe(linkFailure);
    expect(readFileSync(join(dir, ".forge", claim), "utf8")).toBe("held");
  });

  test("a frozen remove failure keeps both errors when the restore fails", () => {
    const dir = root();
    const files = nodeConfigFiles(dir);
    const path = ".forge/config.lock";
    files.write(path, bytes("held"));
    const failure: Error = Object.freeze(new Error("claim check failed"));
    const linkFailure = new Error("link failed");
    const stat = spyOn(nodeFs, "lstatSync").mockImplementation(((
      path: string,
      options?: unknown,
    ) => {
      if (path.endsWith(".claim") && options) throw failure;
      return realLstat(path, options);
    }) as typeof nodeFs.lstatSync);
    const publish = spyOn(durableIO, "publishExclusive").mockImplementation(
      () => {
        throw linkFailure;
      },
    );
    let caught: unknown;
    try {
      files.remove(path, bytes("held"));
    } catch (error) {
      caught = error;
    } finally {
      stat.mockRestore();
      publish.mockRestore();
    }
    expect(caught).toBeInstanceOf(AggregateError);
    const aggregate = caught as AggregateError;
    const errors: unknown[] = aggregate.errors;
    expect(errors).toContain(failure);
    expect(errors).toHaveLength(2);
    const restoreError = errors.find((error) => error !== failure);
    expect(aggregate.cause).toBe(restoreError);
    const claims = readdirSync(join(dir, ".forge"));
    expect(claims).toHaveLength(1);
    const [claim = ""] = claims;
    expect(claim).toMatch(/\.claim$/);
    expect((restoreError as Error).message).toContain(join(".forge", claim));
    expect(readFileSync(join(dir, ".forge", claim), "utf8")).toBe("held");
  });

  test("a file index of zero never stands in for identity", () => {
    const dir = root();
    const files = nodeConfigFiles(dir);
    files.write(".forge/config.lock", bytes("held"));
    const zeroed = (info: unknown): unknown =>
      Object.assign(
        Object.create(Object.getPrototypeOf(info) as object | null),
        info,
        {
          ino: 0n,
        },
      );
    const stat = spyOn(nodeFs, "lstatSync").mockImplementation(((
      path: string,
      options?: unknown,
    ) => {
      if (path.endsWith(".claim")) writeFileSync(path, "other");
      return zeroed(realLstat(path, options));
    }) as typeof nodeFs.lstatSync);
    const fstat = spyOn(nodeFs, "fstatSync").mockImplementation(((
      fd: number,
      options?: unknown,
    ) => zeroed(realFstat(fd, options))) as typeof nodeFs.fstatSync);
    try {
      expect(() => files.remove(".forge/config.lock", bytes("held"))).toThrow(
        /changed since it was read/,
      );
    } finally {
      stat.mockRestore();
      fstat.mockRestore();
    }
    expect(text(files.read(".forge/config.lock"))).toBe("other");
    expect(readdirSync(join(dir, ".forge"))).toEqual(["config.lock"]);
  }, 30_000);

  test("a failed link count lookup keeps the original restore error", () => {
    const dir = root();
    mkdirSync(join(dir, ".forge"));
    const claimed = join(dir, ".forge", ".config.lock.x.claim");
    writeFileSync(claimed, "mine");
    const publish = spyOn(durableIO, "publishExclusive").mockImplementation(
      () => {
        throw new Error("link failed");
      },
    );
    const stat = spyOn(nodeFs, "lstatSync").mockImplementation(((
      path: string,
      options?: unknown,
    ) => {
      if (path.endsWith(".claim")) throw new Error("lstat boom");
      return realLstat(path, options);
    }) as typeof nodeFs.lstatSync);
    let caught: unknown;
    try {
      restoreClaim(
        ".forge/config.lock",
        join(dir, ".forge", "config.lock"),
        claimed,
      );
    } catch (error) {
      caught = error;
    } finally {
      publish.mockRestore();
      stat.mockRestore();
    }
    expect((caught as Error).message).toMatch(/could not be put back/);
    expect(((caught as Error).cause as Error).message).toBe("link failed");
  }, 30_000);

  test("restoring a claim keeps the original error when dropping the claim fails", () => {
    const dir = root();
    mkdirSync(join(dir, ".forge"));
    const claimed = join(dir, ".forge", ".config.lock.x.claim");
    const target = join(dir, ".forge", "config.lock");
    writeFileSync(claimed, "mine");
    const drop = spyOn(durableIO, "removeDurable").mockImplementation(() => {
      throw new Error("unlink failed");
    });
    try {
      expect(() =>
        restoreClaim(".forge/config.lock", target, claimed),
      ).not.toThrow();
    } finally {
      drop.mockRestore();
    }
    expect(readFileSync(target, "utf8")).toBe("mine");
  }, 30_000);

  test("a restore whose directory sync fails says the file is back at its path", () => {
    const dir = root();
    mkdirSync(join(dir, ".forge"));
    const claimed = join(dir, ".forge", ".config.lock.x.claim");
    const target = join(dir, ".forge", "config.lock");
    writeFileSync(claimed, "mine");
    const publish = spyOn(durableIO, "publishExclusive").mockImplementation(
      (from, to) => {
        linkSync(from, to);
        throw new Error("fsync failed");
      },
    );
    try {
      expect(() => restoreClaim(".forge/config.lock", target, claimed)).toThrow(
        /was put back.*could not be made durable/,
      );
    } finally {
      publish.mockRestore();
    }
    expect(readFileSync(target, "utf8")).toBe("mine");
  }, 30_000);

  test("createExclusive creates once and refuses while the file exists", () => {
    const files = nodeConfigFiles(root());
    expect(files.createExclusive(".forge/config.lock", bytes("one"))).toBe(
      true,
    );
    expect(files.createExclusive(".forge/config.lock", bytes("two"))).toBe(
      false,
    );
    expect(text(files.read(".forge/config.lock"))).toBe("one");
    files.remove(".forge/config.lock", bytes("one"));
    expect(files.createExclusive(".forge/config.lock", bytes("three"))).toBe(
      true,
    );
  });
});

// Directory links are junctions on Windows (no privilege needed); file links need symlink privilege
// there, so those cases are skipped — and say so — only when the OS refuses to create one.
function linkDir(target: string, link: string): void {
  symlinkSync(target, link, "junction");
}
function tryLinkFile(target: string, link: string): boolean {
  try {
    symlinkSync(target, link, "file");
    return true;
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error.code === "EPERM" || error.code === "EACCES")
    ) {
      console.warn(`skipped: this OS cannot create file symlinks (${link})`);
      return false;
    }
    throw error;
  }
}

describe("the fs adapter refuses to leave the project root", () => {
  test("a symlinked config file pointing outside the root is neither read nor replaced", () => {
    const outside = root();
    const dir = root();
    writeFileSync(join(outside, "secret.txt"), "outside");
    mkdirSync(join(dir, ".forge"));
    if (
      !tryLinkFile(
        join(outside, "secret.txt"),
        join(dir, ".forge", "config.yaml"),
      )
    )
      return;
    const files = nodeConfigFiles(dir);
    expect(() => files.read(".forge/config.yaml")).toThrow(
      /outside|symlink|root/i,
    );
    expect(() => files.write(".forge/config.yaml", bytes("pwn"))).toThrow(
      /outside|symlink|root/i,
    );
    expect(() =>
      files.createExclusive(".forge/config.yaml", bytes("pwn")),
    ).toThrow(/outside|symlink|root/i);
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("outside");
  });

  test("a symlinked parent directory cannot carry reads, writes, removals or listings out", () => {
    const outside = root();
    const dir = root();
    writeFileSync(join(outside, "config.yaml"), "outside");
    linkDir(outside, join(dir, ".forge"));
    const files = nodeConfigFiles(dir);
    expect(() => files.read(".forge/config.yaml")).toThrow(
      /outside|symlink|root/i,
    );
    expect(() => files.write(".forge/config.yaml", bytes("pwn"))).toThrow(
      /outside|symlink|root/i,
    );
    expect(() =>
      files.write(".forge/deep/er/config.yaml", bytes("pwn")),
    ).toThrow(/outside|symlink|root/i);
    expect(() => files.remove(".forge/config.yaml", bytes("outside"))).toThrow(
      /outside|symlink|root/i,
    );
    expect(() => files.list(".forge")).toThrow(/outside|symlink|root/i);
    expect(() =>
      files.createExclusive(".forge/config.lock", bytes("x")),
    ).toThrow(/outside|symlink|root/i);
    expect(readdirSync(outside)).toEqual(["config.yaml"]);
    expect(readFileSync(join(outside, "config.yaml"), "utf8")).toBe("outside");
  });

  test("a dangling symlink — as a parent or as the file — is refused, not written through", () => {
    const outside = root();
    const dir = root();
    // dangling directory link: its target is removed after linking
    const gone = join(outside, "gone");
    mkdirSync(gone);
    linkDir(gone, join(dir, ".forge"));
    rmSync(gone, { recursive: true });
    const files = nodeConfigFiles(dir);
    expect(() => files.write(".forge/config.yaml", bytes("pwn"))).toThrow(
      /outside|symlink|root|dangling/i,
    );
    expect(() =>
      files.createExclusive(".forge/config.lock", bytes("x")),
    ).toThrow(/outside|symlink|root|dangling/i);
    expect(readdirSync(outside)).toEqual([]);
    // dangling file link pointing at a path outside the root that does not exist yet
    mkdirSync(join(dir, "cfg"));
    if (
      tryLinkFile(join(outside, "new.yaml"), join(dir, "cfg", "config.yaml"))
    ) {
      const cfg = nodeConfigFiles(dir);
      expect(() => cfg.write("cfg/config.yaml", bytes("pwn"))).toThrow(
        /outside|symlink|root|dangling/i,
      );
      expect(() =>
        cfg.createExclusive("cfg/config.yaml", bytes("pwn")),
      ).toThrow(/outside|symlink|root|dangling/i);
      expect(readdirSync(outside)).toEqual([]);
    }
  });

  test("a symlink at the final component is not followed by remove", () => {
    const outside = root();
    const dir = root();
    writeFileSync(join(outside, "keep.txt"), "outside");
    mkdirSync(join(dir, "cfg"));
    if (
      !tryLinkFile(join(outside, "keep.txt"), join(dir, "cfg", "config.yaml"))
    )
      return;
    expect(() =>
      nodeConfigFiles(dir).remove("cfg/config.yaml", bytes("outside")),
    ).toThrow(/changed since it was read/);
    expect(lstatSync(join(dir, "cfg", "config.yaml")).isSymbolicLink()).toBe(
      true,
    );
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("outside");
  });

  test("`..` traversal and absolute paths are refused", () => {
    const outside = root();
    const dir = root();
    writeFileSync(join(outside, "secret.txt"), "outside");
    const files = nodeConfigFiles(dir);
    for (const path of [
      "../secret.txt",
      ".forge/../../secret.txt",
      "..",
      join(outside, "secret.txt").replaceAll("\\", "/"),
      join(outside, "secret.txt"),
    ]) {
      expect(() => files.read(path)).toThrow(/outside|root|absolute/i);
      expect(() => files.write(path, bytes("pwn"))).toThrow(
        /outside|root|absolute/i,
      );
      expect(() => files.remove(path, bytes("pwn"))).toThrow(
        /outside|root|absolute/i,
      );
      expect(() => files.createExclusive(path, bytes("pwn"))).toThrow(
        /outside|root|absolute/i,
      );
    }
    expect(() => files.list("..")).toThrow(/outside|root|absolute/i);
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("outside");
  });

  test("a link that stays inside the project root still works for directories", () => {
    const dir = root();
    mkdirSync(join(dir, "real"));
    linkDir(join(dir, "real"), join(dir, "alias"));
    const files = nodeConfigFiles(dir);
    files.write("alias/config.yaml", bytes("a: 1\n"));
    expect(text(files.read("real/config.yaml"))).toBe("a: 1\n");
    expect(files.list("alias")).toEqual(["config.yaml"]);
  });

  test("a write that fails leaves no temporary file behind", () => {
    const dir = root();
    const files = nodeConfigFiles(dir);
    mkdirSync(join(dir, "cfg", "config.yaml"), { recursive: true });
    expect(() => files.write("cfg/config.yaml", bytes("x"))).toThrow();
    expect(readdirSync(join(dir, "cfg"))).toEqual(["config.yaml"]);
  });
});

function onDirectoryOpen(
  unlimited: boolean,
  change: () => void,
  afterRead: () => void = () => undefined,
) {
  if (unlimited) {
    const read = nodeFs.readdirSync;
    return spyOn(nodeFs, "readdirSync").mockImplementationOnce(((
      path: string,
    ) => {
      change();
      const names = read(path);
      afterRead();
      return names;
    }) as typeof read);
  }
  const open = nodeFs.opendirSync;
  return spyOn(nodeFs, "opendirSync").mockImplementationOnce((path) => {
    change();
    const opened = open(path);
    const close = opened.closeSync.bind(opened);
    opened.closeSync = () => {
      close();
      afterRead();
    };
    return opened;
  });
}

function linkDirectory(target: string, path: string) {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

describe("directory identity during listing", () => {
  for (const mode of ["unlimited", "limited", "bounded"]) {
    for (const folder of ["parent/child", "parent"]) {
      test(`${mode} refuses a link replacing ${folder} before open`, () => {
        const dir = root();
        const outside = root();
        const path = "parent/child";
        mkdirSync(join(dir, path), { recursive: true });
        const destination = folder === path ? outside : join(outside, "child");
        mkdirSync(destination, { recursive: true });
        writeFileSync(join(destination, "private"), "");
        const files = nodeConfigFiles(dir);
        const spy = onDirectoryOpen(mode === "unlimited", () => {
          const target = join(dir, folder);
          nodeFs.renameSync(target, join(dir, "original"));
          symlinkSync(
            outside,
            target,
            process.platform === "win32" ? "junction" : "dir",
          );
        });
        try {
          if (mode === "bounded")
            expect(listBoundedEntries(dir, path, 4)).toEqual({
              names: [],
              truncated: false,
              error: "REFUSED",
            });
          else
            expect(() =>
              files.list(path, mode === "limited" ? 4 : undefined),
            ).toThrow(/refusing/);
          expect(spy).toHaveBeenCalled();
        } finally {
          spy.mockRestore();
        }
      });
    }
  }

  for (const mode of ["unlimited", "limited", "bounded"]) {
    const unlimited = mode === "unlimited";
    const list = (dir: string) =>
      nodeConfigFiles(dir).list("folder", unlimited ? undefined : 4);

    test(`${mode} reports a plain file as ENOTDIR and never lists its replacement`, () => {
      const dir = root();
      const outside = root();
      const target = join(dir, "folder");
      writeFileSync(target, "");
      writeFileSync(join(outside, "private"), "");
      if (mode === "bounded")
        expect(listBoundedEntries(dir, "folder", 4)).toEqual({
          names: [],
          truncated: false,
          error: "ENOTDIR",
        });
      else
        expect(() => list(dir)).toThrow(
          expect.objectContaining({ code: "ENOTDIR" }),
        );
      const spy = onDirectoryOpen(unlimited, () => {
        nodeFs.renameSync(target, join(dir, "original"));
        linkDirectory(outside, target);
      });
      try {
        if (mode === "bounded")
          expect(listBoundedEntries(dir, "folder", 4).names).toEqual([]);
        else expect(() => list(dir)).toThrow();
      } finally {
        spy.mockRestore();
      }
    });

    for (const swapped of [false, true]) {
      test(`${mode} treats a folder ${swapped ? "swapped for a link and then removed" : "deleted at open"} as missing`, () => {
        const dir = root();
        const outside = root();
        const target = join(dir, "folder");
        mkdirSync(target);
        writeFileSync(join(outside, "private"), "");
        const spy = onDirectoryOpen(
          unlimited,
          () => {
            nodeFs.renameSync(target, join(dir, "original"));
            if (swapped) linkDirectory(outside, target);
          },
          () => {
            if (swapped) nodeFs.renameSync(target, join(dir, "unlinked"));
          },
        );
        try {
          if (mode === "bounded")
            expect(listBoundedEntries(dir, "folder", 4)).toEqual({
              names: [],
              truncated: false,
              error: "ENOENT",
            });
          else expect(list(dir)).toEqual([]);
          expect(spy).toHaveBeenCalled();
          expect(nodeFs.existsSync(target)).toBe(false);
        } finally {
          spy.mockRestore();
        }
      });
    }
  }

  test("bounded keeps the names read before an error in an unchanged folder", () => {
    const dir = root();
    mkdirSync(join(dir, "folder"));
    writeFileSync(join(dir, "folder", "a"), "");
    const spy = onDirectoryOpen(
      false,
      () => undefined,
      () => {
        throw Object.assign(new Error("read failed"), { code: "EIO" });
      },
    );
    try {
      expect(listBoundedEntries(dir, "folder", 4)).toEqual({
        names: ["a"],
        truncated: false,
        error: "EIO",
      });
    } finally {
      spy.mockRestore();
    }
  });

  test("a file added at open leaves the directory valid", () => {
    const dir = root();
    const files = nodeConfigFiles(dir);
    expect(files.list("folder", 4)).toEqual([]);
    mkdirSync(join(dir, "folder"));
    writeFileSync(join(dir, "folder", "z"), "");
    const spy = onDirectoryOpen(false, () =>
      writeFileSync(join(dir, "folder", "a"), ""),
    );
    try {
      expect(files.list("folder", 4)).toEqual(["a", "z"]);
    } finally {
      spy.mockRestore();
    }
    expect(listBoundedEntries(dir, "folder", 4)).toEqual({
      names: ["a", "z"],
      truncated: false,
    });
    symlinkSync(
      join(dir, "folder"),
      join(dir, "alias"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(files.list("alias", 4)).toEqual(["a", "z"]);
  });
});
