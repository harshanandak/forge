import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { runInNewContext } from "node:vm";
import { setupAccess } from "./mesh-file-access.fixture.ts";
import { expect, test, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import { folderPage, writeVerified } from "../../src/adapters/fs/durable-io.ts";
import { join } from "node:path";
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { answerList, gatherList } from "../../src/assembly/mesh-list.ts";
import { homedir, tmpdir } from "node:os";
import { meshFiles, filePolicy } from "../../src/assembly/mesh-file-access.ts";
import {
  writeMeshNodeConfig,
  writeGuard,
} from "../../src/assembly/mesh-config.ts";
import { validateMeshNodeConfig } from "../../src/contract/mesh-config.ts";
const linux = test.skipIf(process.platform !== "linux");
const linuxNonRoot = test.skipIf(
  process.platform !== "linux" || process.getuid?.() === 0,
);
const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "mesh-access-")));
afterEach(() => rmSync(folder, { recursive: true, force: true }));
const data = Buffer.from("hello");
const hash = createHash("sha256").update(data).digest("hex");
const setup = () => setupAccess(folder);
test("listing alone grants no bytes and keeps the old configuration shape", async () => {
  const { root, path, open } = setup();
  writeFileSync(path, data);
  await expect(open().read(path, 5242880)).rejects.toThrow();
  await expect(open().create(path + "2", [data], 5, hash)).rejects.toThrow();
  const saved = JSON.parse(
    readFileSync(join(root, "mesh-node.json"), "utf8"),
  ) as Record<string, unknown>;
  expect(
    Object.keys(saved).every((k) =>
      "v files enabled role nodeId transports telemetry peers"
        .split(" ")
        .includes(k),
    ),
  ).toBe(true);
  expect(validateMeshNodeConfig(saved).files).toBe(true);
}, 15000);
test("private names, traversal, blocked, approval and damaged rules refuse access", () => {
  const { root, dir, path } = setup();
  for (const name of [
    root,
    root.toUpperCase(),
    join(dir, ".forge", "state"),
    join(dir, "node-key.pem"),
    dir + "/../owner/key",
  ]) {
    expect(() => filePolicy(root, "list_directory")(name)).toThrow();
  }
  for (const result of ["block", "require_approval"] as const) {
    writeGuard(root, [
      { field: "path", pathPrefixes: [dir], result, message: "stop" },
    ]);
    for (const tool of [
      "read_file",
      "write_file",
      "create_directory",
      "list_directory",
    ] as const)
      expect(() => filePolicy(root, tool)(path)).toThrow();
  }
  writeFileSync(join(root, "mesh-guard.json"), "{");
  expect(() => filePolicy(root, "read_file")(path)).toThrow();
}, 15000);
linux(
  "publishes verified bytes exclusively and refuses links and devices",
  async () => {
    const { path, dir, open, root } = setup();
    const files = open(true);
    await files.create(path, [data], 5, hash);
    await expect(files.read(path, 4)).rejects.toThrow();
    expect(await files.read(path, 5)).toEqual(data);
    symlinkSync(path, path + "sym");
    symlinkSync(root, dir + "alias", "dir");
    linkSync(path, path + "hard");
    for (const name of [
      path,
      path + "hard",
      path + "sym",
      dir + "alias/file",
      "/dev/null",
      dir,
    ])
      await expect(files.read(name, 5)).rejects.toThrow();
  },
  15000,
);
linux(
  "parent replacement cannot redirect publication to the device",
  async () => {
    const { root, path, dir, open } = setup();
    writeFileSync(join(root, "node-key.pem"), "secret");
    function* swap() {
      renameSync(dir, dir + "old");
      symlinkSync(root, dir);
      yield data;
    }
    await expect(open(true).create(path, swap(), 5, hash)).rejects.toThrow();
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(dir + "old")).toEqual([]);
    await expect(
      open(true).read(join(dir, "node-key.pem"), 5),
    ).rejects.toThrow();
  },
  15000,
);
for (const mode of [0o711, 0o300, 0o100]) {
  (mode === 0o711 ? linux : linuxNonRoot)(
    `listing, reading and creating work below a parent with mode ${mode.toString(8)}`,
    async () => {
      const { root, peer, open } = setup();
      const parent = join(folder, "parent");
      const below = join(parent, "below");
      mkdirSync(below, { recursive: true, mode: 0o700 });
      writeFileSync(join(below, "data"), data);
      chmodSync(parent, mode);
      try {
        const handle = answerList(root);
        const list = (path: string) =>
          gatherList(
            {
              exchange: async (request, signal) =>
                handle(request, peer, signal),
            },
            new AbortController().signal,
            path,
          );
        expect(await list(below)).toMatchObject({
          entries: [{ name: "data", kind: "file" }],
        });
        const files = open(true);
        expect(await files.read(join(below, "data"), 5)).toEqual(data);
        await files.create(join(below, "created"), [data], 5, hash);
        expect(readFileSync(join(below, "created"))).toEqual(data);
      } finally {
        chmodSync(parent, 0o700);
      }
    },
    15000,
  );
}
for (const mode of [0o300, 0o100]) {
  linuxNonRoot(
    `listing a last folder with mode ${mode.toString(8)} is refused`,
    async () => {
      const { root, peer } = setup();
      const target = join(folder, "unreadable");
      mkdirSync(target, { mode: 0o700 });
      writeFileSync(join(target, "data"), data);
      chmodSync(target, mode);
      try {
        const handle = answerList(root);
        expect(
          await gatherList(
            {
              exchange: async (request, signal) =>
                handle(request, peer, signal),
            },
            new AbortController().signal,
            target,
          ),
        ).toEqual({ error: "Permission denied on that device." });
      } finally {
        chmodSync(target, 0o700);
      }
    },
    15000,
  );
}
linux(
  "a parent swapped for a link during listing is still refused",
  async () => {
    const { root, peer } = setup();
    const parent = join(folder, "parent");
    const below = join(parent, "below");
    const decoy = join(folder, "decoy");
    mkdirSync(below, { recursive: true, mode: 0o700 });
    mkdirSync(decoy, { mode: 0o700 });
    writeFileSync(join(below, "data"), data);
    writeFileSync(join(decoy, "decoy"), data);
    const handle = answerList(root, async (at, cursor, limit, allowed) => {
      renameSync(parent, parent + "-old");
      symlinkSync(decoy, parent, "dir");
      return folderPage(at, cursor, limit, allowed);
    });
    expect(
      await gatherList(
        { exchange: async (request, signal) => handle(request, peer, signal) },
        new AbortController().signal,
        below,
      ),
    ).toEqual({ error: "Permission denied on that device." });
  },
  15000,
);
linux(
  "unusual names stay listed while private entries, guard rules and backslash access stay refused",
  async () => {
    const { root, dir, peer, open } = setup();
    mkdirSync(join(dir, ".ssh"));
    writeFileSync(join(dir, ".ssh", "id"), "secret");
    writeFileSync(join(dir, ".ssh\\secret"), "secret");
    writeFileSync(join(dir, "prefix\\.ssh"), "secret");
    writeFileSync(join(dir, "guarded\\file"), "secret");
    writeFileSync(join(dir, "back\\slash"), data);
    writeFileSync(join(dir, "ordinary"), data);
    writeFileSync(
      Buffer.concat([Buffer.from(join(dir, "odd-")), Buffer.from([0x80])]),
      data,
    );
    writeGuard(root, [
      {
        field: "path",
        tool: "list_directory",
        pathPrefixes: [join(dir, "guarded")],
        result: "block",
        message: "stop",
      },
    ]);
    const handle = answerList(root);
    const list = (path: string) =>
      gatherList(
        { exchange: async (request, signal) => handle(request, peer, signal) },
        new AbortController().signal,
        path,
      );
    expect(await list(dir)).toEqual({
      entries: [
        {
          name: "back\\slash",
          kind: "file",
          size: 5,
          modifiedMs: expect.any(Number) as number,
        },
        {
          name: "odd-\\x80 [invalid UTF-8 / Forge cannot open]",
          kind: "other",
        },
        {
          name: "ordinary",
          kind: "file",
          size: 5,
          modifiedMs: expect.any(Number) as number,
        },
      ],
    });
    const files = open(true);
    await expect(files.read(join(dir, "back\\slash"), 5)).rejects.toThrow();
    await expect(
      files.create(join(dir, "new\\slash"), [data], 5, hash),
    ).rejects.toThrow();
    expect(existsSync(join(dir, "new\\slash"))).toBe(false);
  },
  15000,
);
linux(
  "short, corrupt, interrupted, revoked and competing writes leave only the winner",
  async () => {
    const { root, path, dir, open, config } = setup();
    const files = open(true);
    await expect(files.create(path, [data], 6, hash)).rejects.toThrow();
    await expect(files.create(path, [data], 5, "bad")).rejects.toThrow();
    for (const action of [
      () => {
        throw Object.assign(new Error(), { code: "ENOSPC" });
      },
      () => writeMeshNodeConfig(root, { ...config, files: false }),
      () => writeMeshNodeConfig(root, { ...config, peers: [] }),
      () => writeFileSync(path, "winner"),
    ]) {
      writeMeshNodeConfig(root, config);
      function* stream() {
        yield data.subarray(0, 2);
        action();
        yield data.subarray(2);
      }
      await expect(files.create(path, stream(), 5, hash)).rejects.toThrow();
    }
    expect(readFileSync(path, "utf8")).toBe("winner");
    expect(readdirSync(dir)).toEqual(["data"]);
  },
  15000,
);

test("listing filters private entries before metadata and denies the device and its aliases", async () => {
  const { root, dir, peer, path } = setup();
  writeFileSync(path, data);
  writeFileSync(join(dir, "node-key.pem"), "secret");
  writeFileSync(join(dir, "blocked"), "secret");

  writeGuard(root, [
    {
      field: "path",
      tool: "list_directory",
      pathPrefixes: [join(dir, "blocked")],
      result: "require_approval",
      message: "stop",
    },
  ]);
  const handle = answerList(root);
  const list = (path: string) =>
    gatherList(
      { exchange: async (request, signal) => handle(request, peer, signal) },
      new AbortController().signal,
      path,
    );
  expect(await list(dir)).toMatchObject({
    entries: [{ name: "data", kind: "file" }],
  });
  expect(await list(join(dir, "blocked"))).toEqual({
    error: "Folder blocked by device policy.",
  });
  expect(await list(root)).toHaveProperty("error");
  const alias = dir + "-alias";
  symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
  expect(await list(alias)).toHaveProperty("error");
  writeFileSync(join(root, "mesh-guard.json"), "{");
  expect(await list(dir)).toHaveProperty("error");
}, 15000);
linux(
  "revoking listing between read chunks withholds the whole result",
  async () => {
    const { open, path, root, config } = setup();
    writeFileSync(path, Buffer.alloc(1024 * 1024));
    const pending = open(true).read(path, 5242880);
    writeMeshNodeConfig(root, { ...config, files: false });
    await expect(pending).rejects.toThrow();
  },
  15000,
);
linux(
  "cleanup preserves a replacement for the unfinished file",
  async () => {
    const { dir, path, open } = setup();
    function* change() {
      yield data;
      const temp = join(dir, readdirSync(dir)[0]!);
      renameSync(temp, path + "old");
      writeFileSync(temp, "replacement");
    }
    await expect(open(true).create(path, change(), 5, hash)).rejects.toThrow();
    expect(existsSync(path)).toBe(false);
    expect(
      readFileSync(
        join(
          dir,
          readdirSync(dir).find((name) => name.startsWith(".mesh-copy-"))!,
        ),
        "utf8",
      ),
    ).toBe("replacement");
  },
  15000,
);

test("listing through a link preserves hard links and ordinary configuration folders", async () => {
  const { root, dir, peer, path } = setup();
  writeFileSync(path, data);
  linkSync(path, path + "2");
  mkdirSync(join(dir, ".config"));
  const alias = dir + "-link";
  symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
  const handle = answerList(root);
  const list = (path: string) =>
    gatherList(
      { exchange: async (request, signal) => handle(request, peer, signal) },
      new AbortController().signal,
      path,
    );
  for (const name of [dir, alias])
    expect(await list(name)).toEqual(await folderPage(name, "", 512));
}, 15000);
linux(
  "listing on a separate tmpfs mount matches folderPage",
  async () => {
    const { root, peer } = setup();
    const dir = mkdtempSync("/dev/shm/mesh-list-");
    try {
      writeFileSync(join(dir, "data"), data);
      const handle = answerList(root);
      expect(
        await gatherList(
          {
            exchange: async (request, signal) => handle(request, peer, signal),
          },
          new AbortController().signal,
          dir,
        ),
      ).toEqual(await folderPage(dir, "", 512));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  15000,
);

const windows = test.skipIf(process.platform !== "win32");
windows(
  "Windows holds parents through binary reads and creates",
  async () => {
    const { path, dir, open } = setup();
    const bytes = Buffer.alloc(1048576, 0xff);
    bytes[1] = 0;
    const digest = createHash("sha256").update(bytes).digest("hex");
    const files = open(true);
    await files.create(path, [bytes], bytes.length, digest);
    const pending = files.read(path, bytes.length);
    expect(() => renameSync(dir, dir + "old")).toThrow();
    expect(
      createHash("sha256")
        .update(await pending)
        .digest("hex"),
    ).toBe(digest);
    await expect(files.read(path, bytes.length - 1)).rejects.toThrow();
    symlinkSync(dir, dir + "alias", "junction");
    await expect(
      files.read(join(dir + "alias", "data"), bytes.length),
    ).rejects.toThrow();
    linkSync(path, path + "hard");
    await expect(files.read(path, bytes.length)).rejects.toThrow();
  },
  30000,
);
windows(
  "Windows rejects private aliases and ambiguous names",
  async () => {
    const { dir, open } = setup();
    writeFileSync(join(dir, "node-key.pem"), data);
    writeFileSync(join(dir, "data"), data);
    const files = open(true);

    const long = join(dir, "longer-private");
    mkdirSync(long);
    writeFileSync(join(long, "node-key.pem"), data);
    const short = join(dir, "LONGER~1", "node-key.pem");
    if (existsSync(short)) expect(readFileSync(short)).toEqual(data);
    await expect(files.read(short, 5)).rejects.toThrow();
    for (const name of [
      "node-key.pem",
      "NODE-KEY.PEM",
      "node-key.pem::$DATA",
      "data::$DATA",
      "NUL",
      "data.",
      "data ",
    ])
      await expect(files.read(join(dir, name), 5)).rejects.toThrow(
        "File access refused.",
      );
  },
  15000,
);
function canLink() {
  if (process.platform !== "win32") return false;
  try {
    symlinkSync(join(folder, "missing"), join(folder, "probe"), "file");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  }
}
test.skipIf(!canLink())(
  "Windows refuses a file symlink",
  async () => {
    const { path, open } = setup();
    writeFileSync(path, data);
    symlinkSync(path, path + "alias", "file");
    await expect(open(true).read(path + "alias", 5)).rejects.toThrow();
  },
  15000,
);
windows(
  "Windows keeps a concurrent destination and honors cancellation",
  async () => {
    const { path, open, root, peer, dir } = setup();
    function* race() {
      yield data;
      writeFileSync(path, "winner");
    }
    await expect(open(true).create(path, race(), 5, hash)).rejects.toThrow();
    expect(readFileSync(path, "utf8")).toBe("winner");
    expect(readdirSync(dir)).toEqual(["data"]);
    writeFileSync(path, Buffer.alloc(1048576));
    const stop = new AbortController();
    const pending = meshFiles(root, true)(peer, stop.signal).read(
      path,
      1048576,
    );
    stop.abort();
    await expect(pending).rejects.toThrow();
  },
  20000,
);

test.skipIf(!["win32", "linux"].includes(process.platform))(
  "source errors stay private and only a refused piece closes the iterator",
  async () => {
    const { open, path, dir } = setup();
    const files = open(true);
    await expect(
      files.create(join(path, "absent"), [], 0, hash),
    ).rejects.toMatchObject({ code: "missing" });
    for (const kind of ["failed", "ended", "refused"]) {
      let calls = 0;
      const source: AsyncIterable<Uint8Array> = {
        [Symbol.asyncIterator]() {
          return {
            next(): Promise<IteratorResult<Uint8Array>> {
              if (kind === "failed")
                return Promise.reject(
                  Object.assign(new Error(path), { code: path }),
                );
              if (kind === "ended")
                return Promise.resolve({ done: true, value: undefined });
              return Promise.resolve({ done: false, value: data });
            },
            return(): Promise<never> {
              calls++;
              return Promise.reject(new Error(path));
            },
          };
        },
      };
      await expect(files.create(path, source, 1, hash)).rejects.toMatchObject({
        code: kind === "failed" ? "failed" : "changed",
        message: "File access refused.",
      });
      expect(calls).toBe(kind === "refused" ? 1 : 0);
      expect(readdirSync(dir)).toEqual([]);
    }
    await expect(files.create(path, [data], 5, "bad")).rejects.toMatchObject({
      code: "changed",
    });
  },
  15000,
);
linux(
  "a group writable destination has its own reason",
  async () => {
    const { open, path, dir } = setup();
    chmodSync(dir, 0o720);
    await expect(
      open(true).create(path, [data], 5, hash),
    ).rejects.toMatchObject({ code: "writable-parent" });
  },
  5000,
);

const supported = test.skipIf(!["win32", "linux"].includes(process.platform));
for (const code of ["EEXIST", "ENOENT"]) {
  supported(
    `source ${code} stays private`,
    async () => {
      const { open, path } = setup();
      function* source() {
        yield data;
        throw Object.assign(new Error(path), { code });
      }
      await expect(
        open(true).create(path, source(), 5, hash),
      ).rejects.toMatchObject({
        code: "failed",
        message: "File access refused.",
      });
    },
    15000,
  );
}
for (const [code, reason] of [
  ["ENOSPC", "no-space"],
  ["EEXIST", "exists"],
  ["EACCES", "permission"],
] as const) {
  supported(
    `local ${code} returns ${reason}`,
    async () => {
      const { root, peer, path } = setup();
      const files = meshFiles(root, true, undefined, undefined, {
        write() {
          throw Object.assign(new Error(path), { code });
        },
      })(peer, new AbortController().signal);
      await expect(files.create(path, [data], 5, hash)).rejects.toMatchObject({
        code: reason,
        message: "File access refused.",
      });
    },
    15000,
  );
}
supported(
  "listener shutdown reports failed removal after cancellation",
  async () => {
    const { root, peer, path } = setup();
    const lifetime = new AbortController();
    const writes = new Set<Promise<unknown>>();
    const reports: string[] = [];
    const ready = Promise.withResolvers<void>();
    const files = meshFiles(root, true, lifetime.signal, writes, {
      remove() {
        throw Object.assign(new Error(path), { code: "EACCES" });
      },
      report(message) {
        reports.push(message);
      },
    })(peer, new AbortController().signal);
    async function* source() {
      ready.resolve();
      await new Promise<never>(() => {});
      yield data;
    }
    const result = files
      .create(path, source(), 5, hash)
      .catch((error: unknown) => error);
    await ready.promise;
    lifetime.abort();
    await Promise.allSettled(writes);
    expect(await result).toMatchObject({
      code: "failed",
      message: "File access refused.",
    });
    expect(reports).toEqual(["Device file cleanup failed."]);
  },
  15000,
);
supported(
  "dual sources prefer asynchronous bytes and synchronous next failures stay private",
  async () => {
    const { path, open } = setup();
    const files = open(true);
    const broken = {
      [Symbol.iterator]() {
        return {
          next(): never {
            throw new Error(path);
          },
        };
      },
    };
    await expect(files.create(path, broken, 5, hash)).rejects.toMatchObject({
      code: "failed",
      message: "File access refused.",
    });
    const dual = {
      ...broken,
      async *[Symbol.asyncIterator]() {
        yield await Promise.resolve(data);
      },
    };
    await files.create(path, dual, 5, hash);
    expect(readFileSync(path)).toEqual(data);
  },
  15000,
);
supported(
  "cancellation between synchronous chunks stops before pulling the next chunk",
  async () => {
    const { root, peer, path } = setup();
    const request = new AbortController();
    let pulled = false;
    function* chunks() {
      yield data;
      pulled = true;
      yield data;
    }
    const files = meshFiles(root, true, undefined, undefined, {
      write() {
        request.abort();
        return data.length;
      },
    })(peer, request.signal);
    await expect(files.create(path, chunks(), 10, hash)).rejects.toMatchObject({
      code: "cancelled",
    });
    expect(pulled).toBe(false);
    expect(existsSync(path)).toBe(false);
  },
  15000,
);
supported(
  "cancellation while closing the source ends the write and removes the partial file",
  async () => {
    const { root, peer, path, dir } = setup();
    const request = new AbortController();
    const source: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ done: false, value: data }),
        get return() {
          request.abort();
          return () => new Promise<never>(() => {});
        },
      }),
    };
    const files = meshFiles(root, true)(peer, request.signal);
    await expect(files.create(path, source, 1, hash)).rejects.toMatchObject({
      message: "File access refused.",
    });
    expect(readdirSync(dir)).toEqual([]);
  },
  5000,
);
for (const stage of [
  "creation",
  "value",
  "without signal",
  "rejected",
  "rejected without signal",
]) {
  supported(
    `async source closes once and removes temporary files (${stage})`,
    async () => {
      const { path, dir } = setup();
      const request = new AbortController();
      const signal = stage.endsWith("without signal")
        ? undefined
        : request.signal;
      let closed = 0;
      const source: AsyncIterable<Uint8Array> = {
        [Symbol.asyncIterator]() {
          if (stage === "creation") request.abort();
          return {
            next: () =>
              Promise.resolve({
                done: false as const,
                get value() {
                  if (signal) request.abort();
                  return (stage.startsWith("rejected")
                    ? Promise.reject(new Error("late"))
                    : new Promise<never>(() => {})) as unknown as Uint8Array;
                },
              }),
            return() {
              closed++;
              return signal
                ? new Promise<never>(() => {})
                : Promise.resolve({ done: true as const, value: undefined });
            },
          };
        },
      };
      const write = writeVerified(
        path,
        source,
        5,
        hash,
        () => {},
        { directory() {}, file() {}, holdDirectory: () => () => {} },
        signal,
      );
      await expect(write).rejects.toThrow("File source failed.");
      await Bun.sleep(5);
      expect(closed).toBe(1);
      expect(readdirSync(dir)).toEqual([]);
    },
    3000,
  );
}
const copyGuard = { directory() {}, file() {}, holdDirectory: () => () => {} };
for (const [name, value] of [
  ["null", null],
  ["null without signal", null],
  ["string", "hello"],
  ["array", [...data]],
  ["promise", Promise.resolve(data)],
  ["throwing return", null],
  ["failed write", data],
] as const) {
  supported(
    `copy refuses ${name} without waiting for source cleanup`,
    async () => {
      const { path, dir } = setup();
      let closed = 0;
      const source: AsyncIterable<Uint8Array> = {
        [Symbol.asyncIterator]: () => ({
          next: () =>
            Promise.resolve({ done: false, value: value as Uint8Array }),
          return() {
            closed++;
            if (name === "throwing return") throw new Error(path);
            return new Promise<never>(() => {});
          },
        }),
      };
      const signal = name.endsWith("without signal")
        ? undefined
        : new AbortController().signal;
      await expect(
        writeVerified(path, source, 5, hash, () => {}, copyGuard, signal, {
          write: () => 0,
        }),
      ).rejects.toThrow(
        name === "failed write" ? "Incomplete write." : "File source failed.",
      );
      expect(closed).toBe(1);
      expect(readdirSync(dir)).toEqual([]);
    },
    3000,
  );
}
supported(
  "copies synchronous and asynchronous bytes from another realm",
  async () => {
    const { path } = setup();
    const bytes = runInNewContext(
      "new Uint8Array([104,101,108,108,111])",
    ) as Uint8Array;
    for (const source of [
      [bytes],
      {
        async *[Symbol.asyncIterator]() {
          yield await Promise.resolve(bytes);
        },
      },
    ]) {
      await writeVerified(path, source, 5, hash, () => {}, copyGuard);
      expect(readFileSync(path)).toEqual(data);
      rmSync(path);
    }
  },
  3000,
);
supported(
  "failed temporary removal after publication reports the written target",
  async () => {
    const { root, peer, path } = setup();
    const reports: string[] = [];
    const files = meshFiles(root, true, undefined, undefined, {
      remove() {
        throw new Error(path);
      },
      report(message) {
        reports.push(message);
      },
    })(peer, new AbortController().signal);
    await expect(files.create(path, [data], 5, hash)).rejects.toMatchObject({
      code: "published",
    });
    expect(readFileSync(path)).toEqual(data);
    expect(reports).toEqual(["Device file cleanup failed."]);
  },
  15000,
);
supported(
  "copy paths are described and probed without touching what exists",
  async () => {
    const { dir, path, open } = setup();
    const files = open(true);
    const made = join(dir, "made");
    const link = join(dir, "link");
    writeFileSync(path, data);
    expect(await files.describe(path)).toBe(data.length);
    expect(await files.probe(path, false)).toBe(false);
    expect(await files.probe(path, true)).toBe(false);
    expect(readFileSync(path)).toEqual(data);
    expect(await files.probe(made, false)).toBe(true);
    expect(existsSync(made)).toBe(false);
    expect(await files.probe(made, true)).toBe(true);
    expect(await files.probe(made, true)).toBe(false);
    expect(await files.describe(made)).toEqual([]);
    expect(await files.describe(dir)).toEqual(["data", "made"]);
    symlinkSync(path, link, "file");
    await expect(files.describe(link)).rejects.toThrow();
    await expect(files.describe(join(dir, "gone"))).rejects.toMatchObject({
      code: "missing",
    });
    await expect(open().probe(join(dir, "other"), true)).rejects.toThrow();
    expect(existsSync(join(dir, "other"))).toBe(false);
  },
  15000,
);
for (const name of [".forge", "blocked"]) {
  supported(
    `copy description refuses the whole folder containing ${name}`,
    async () => {
      const { root, dir, path, open } = setup();
      writeFileSync(path, data);
      const child = join(dir, name);
      mkdirSync(child);
      if (name === "blocked")
        writeGuard(root, [
          {
            field: "path",
            tool: "list_directory",
            pathPrefixes: [child],
            result: "block",
            message: "stop",
          },
        ]);
      await expect(open(true).describe(dir)).rejects.toMatchObject({
        code: "policy",
      });
    },
    15000,
  );
}
linux(
  "both copy probes refuse a group-writable parent",
  async () => {
    const { dir, path, open } = setup();
    chmodSync(dir, 0o720);
    for (const create of [false, true]) {
      await expect(open(true).probe(path, create)).rejects.toMatchObject({
        code: "writable-parent",
      });
      expect(existsSync(path)).toBe(false);
    }
  },
  15000,
);
supported(
  "concurrent copy probes preserve the winning folder",
  async () => {
    const { path, open } = setup();
    const files = open(true);
    const results = await Promise.allSettled([
      files.probe(path, true),
      files.probe(path, true),
    ]);
    expect(
      results.filter((r) => r.status === "fulfilled" && r.value),
    ).toHaveLength(1);
    const child = join(path, "keep");
    writeFileSync(child, data);
    expect(await files.probe(path, true)).toBe(false);
    expect(readFileSync(child)).toEqual(data);
  },
  15000,
);
test.skipIf(process.platform !== "win32")(
  "copy folders have owner-only access",
  async () => {
    const { path, open } = setup();
    expect(await open(true).probe(path, true)).toBe(true);
    privateFileGuard(windowsPrivateFiles(), {
      requireOwner: true,
      verifyOnly: true,
    }).directory(path);
  },
  15000,
);

supported(
  "copy descriptions accept 256 entries and refuse 257",
  async () => {
    const { dir, open } = setup();
    const names = Array.from({ length: 256 }, (_, i) => String(i)).sort();
    for (const name of names) writeFileSync(join(dir, name), data);
    const files = open(true);
    expect(await files.describe(dir)).toEqual(names);
    writeFileSync(join(dir, "extra"), data);
    await expect(files.describe(dir)).rejects.toMatchObject({
      code: "too-many",
    });
  },
  15000,
);

linux(
  "copy descriptions refuse invalid UTF-8 names",
  async () => {
    const { dir, open } = setup();
    writeFileSync(
      Buffer.concat([Buffer.from(dir + "/"), Buffer.from([255])]),
      data,
    );
    await expect(open(true).describe(dir)).rejects.toThrow();
  },
  15000,
);

for (const kind of ["file", "folder"]) {
  test.skipIf(
    kind === "folder"
      ? process.platform !== "linux"
      : !["win32", "linux"].includes(process.platform),
  )(
    `failed parent sync after publishing a ${kind} preserves the destination`,
    async () => {
      const { root, peer, path } = setup();
      const reports: string[] = [];
      const files = meshFiles(root, true, undefined, undefined, {
        syncParent() {
          throw new Error("sync failed");
        },
        report(message) {
          reports.push(message);
        },
      })(peer, new AbortController().signal);
      const result =
        kind === "folder"
          ? files.probe(path, true)
          : files.create(path, [data], data.length, hash);
      await expect(result).rejects.toMatchObject({ code: "published" });
      expect(reports).toHaveLength(1);
      if (kind === "folder") expect(readdirSync(path)).toEqual([]);
      else expect(readFileSync(path)).toEqual(data);
    },
    15000,
  );
}
for (const reason of [
  "ended pairing",
  "damaged rules",
  "cancellation",
  "shutdown",
]) {
  supported(
    `copy probe and describe refuse after ${reason}`,
    async () => {
      const { root, peer, dir, path, config } = setup();
      const request = new AbortController(),
        lifetime = new AbortController();
      const files = meshFiles(
        root,
        true,
        lifetime.signal,
      )(peer, request.signal);
      if (reason === "ended pairing")
        writeMeshNodeConfig(root, { ...config, peers: [] });
      if (reason === "damaged rules")
        writeFileSync(join(root, "mesh-guard.json"), "{");
      if (reason === "cancellation") request.abort();
      if (reason === "shutdown") lifetime.abort();
      await expect(files.describe(dir)).rejects.toThrow();
      await expect(files.probe(path, true)).rejects.toThrow();
      expect(existsSync(path)).toBe(false);
    },
    15000,
  );
}
supported(
  "a staged copy reports copy-pending",
  async () => {
    const { dir, open } = setup();
    writeFileSync(join(dir, ".mesh-copy-leftover"), data);
    await expect(open(true).describe(dir)).rejects.toMatchObject({
      code: "copy-pending",
    });
  },
  15000,
);
test("copy description stops at 257 of 10000 names", async () => {
  let reads = 0;
  function* names() {
    for (let i = 0; i < 10000; i++) {
      reads++;
      yield Buffer.from(String(i));
    }
  }
  const { dir } = setup();
  const page = await folderPage(dir, "", 256, undefined, true, names);
  expect(reads).toBe(257);
  expect(page.cursor).toBeDefined();
}, 15000);
for (const [label, owner, descriptor] of [
  ["foreign owner", "S-1-5-21-42", "D:(A;;FA;;;SY)"],
  ["Everyone", "", "D:(A;;FW;;;WD)"],
  ["named account", "", "D:(A;;0x4;;;S-1-5-21-42)"],
  ["Anonymous", "", "D:(A;;FA;;;AN)"],
  ["Guests", "", "D:(A;;0x2;;;BG)"],
  ["unreadable", "", ""],
  ["normal", "", "D:AI(A;OICIID;0x1301bf;;;AU)(A;;0x6;;;BU)"],
] as const) {
  windows(
    `copy parent permissions: ${label}`,
    async () => {
      const { root, peer, path, dir } = setup();
      const native = windowsPrivateFiles();
      let reads = 0;
      const files = meshFiles(root, true, undefined, undefined, {
        native: {
          ...native,
          inspectDirectory(at) {
            const held = native.inspectDirectory!(at);
            if (at !== dir) return held;
            reads++;
            return { ...held, owner: owner || native.sid, descriptor };
          },
        },
      })(peer, new AbortController().signal);
      const result = files.probe(path, true);
      if (label === "normal") expect(await result).toBe(true);
      else await expect(result).rejects.toThrow();
      expect(existsSync(path)).toBe(label === "normal");
      expect(reads).toBe(1);
    },
    15000,
  );
}
supported(
  "paired device file access refuses creating autorun paths while keeping reads",
  async () => {
    const { dir, open } = setup();
    const files = open(true);
    const bashrc = join(dir, ".bashrc");
    const hooks = join(dir, "repo", ".git", "hooks");
    const config = join(dir, "repo", ".git", "config");
    mkdirSync(join(dir, "repo", ".git"), { recursive: true, mode: 0o700 });
    writeFileSync(bashrc, data);
    writeFileSync(config, data);
    expect(await files.read(bashrc, data.length)).toEqual(data);
    expect(await files.read(config, data.length)).toEqual(data);
    const zshrc = join(homedir(), ".autorun-probe-test");
    await expect(
      files.create(zshrc, [data], data.length, hash),
    ).rejects.toMatchObject({ code: "autorun" });
    await expect(
      files.create(
        join(dir, ".claude", "settings.json"),
        [data],
        data.length,
        hash,
      ),
    ).rejects.toMatchObject({ code: "autorun" });
    await expect(files.probe(hooks, true)).rejects.toMatchObject({
      code: "autorun",
    });
    await expect(
      files.create(join(hooks, "pre-commit"), [data], data.length, hash),
    ).rejects.toMatchObject({ code: "autorun" });
    await expect(
      files.create(config, [data], data.length, hash),
    ).rejects.toMatchObject({ code: "autorun" });
    expect(existsSync(zshrc)).toBe(false);
    expect(existsSync(join(dir, ".claude", "settings.json"))).toBe(false);
    expect(existsSync(hooks)).toBe(false);
  },
  15000,
);
