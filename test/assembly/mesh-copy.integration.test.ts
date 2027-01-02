import { linuxDeviceFs } from "../../src/adapters/fs/durable-io.ts";
import { resolvePinnedPeer } from "../../src/contract/mesh-config.ts";
import { readLiveMeshNodeConfig } from "../../src/assembly/mesh-config.ts";
import { readdirSync, renameSync } from "node:fs";
import { spyOn, expect, test, afterEach } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  linkSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { meshIdentity } from "../../src/assembly/mesh-identity.ts";
import { writeMeshNodeConfig } from "../../src/assembly/mesh-config.ts";
import {
  answerDevices,
  connectTrusted,
} from "../../src/assembly/mesh-commands.ts";
import {
  answerCopy,
  copyFiles,
  copyPrefix,
} from "../../src/assembly/mesh-copy.ts";
import type { DeviceConnection } from "../../src/assembly/artifact-transfer/connect.ts";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
async function setup() {
  const dir = realpathSync.native(mkdtempSync(join(homedir(), "copy-")));
  dirs.push(dir);
  const root = join(dir, "me"),
    other = join(dir, "pc");
  const key = async (nodeId: string) => ({
    nodeId,
    role: "worker" as const,
    publicKeyPem: (
      await meshIdentity(join(dir, nodeId)).acquire()
    ).publicKeyPem(),
  });
  const me = await key("me"),
    pc = await key("pc");
  const base = {
    v: 1,
    enabled: true,
    files: true,
    role: "worker",
    transports: { lan: { enabled: true } },
  };
  const remote = { ...base, nodeId: "pc", peers: [me] };
  writeMeshNodeConfig(other, remote);
  function configure(port = 12345) {
    writeMeshNodeConfig(root, {
      ...base,
      files: false,
      nodeId: "me",
      peers: [
        { ...pc, lan: { host: "127.0.0.1", port } },
        { ...me, nodeId: "c" },
      ],
    });
  }
  configure();
  const signal = new AbortController().signal;
  const copy = (
    from: string,
    to: string,
    connect: DeviceConnection = connectTrusted(root),
  ) => copyFiles(root, from, to, signal, connect);
  return {
    root,
    other,
    configure,
    copy,
    signal,
    remote,
    dir,
    a: join(dir, "a"),
    b: join(dir, "b"),
  };
}
const supported = test.skipIf(!["linux", "win32"].includes(process.platform));
for (const stall of ["return", "value"]) {
  supported(
    "listener drains a synchronous source with a pending " + stall,
    async () => {
      const { other, signal, dir, b } = await setup();
      const server = await answerDevices(other, 0, signal, undefined, true);
      const peer = resolvePinnedPeer(readLiveMeshNodeConfig(other), "me")!;
      const reached = Promise.withResolvers<void>();
      const never = new Promise<never>(() => {});
      const source = {
        [Symbol.iterator]() {
          return {
            next() {
              if (stall === "value") reached.resolve();
              return {
                done: false as const,
                value: stall === "value" ? never : Buffer.from("extra"),
              };
            },
            return() {
              reached.resolve();
              return { done: true as const, value: never };
            },
          };
        },
      };
      const result = server
        .files(peer, signal)
        .create(b, source as Iterable<Uint8Array>, 0, "unused")
        .catch((error: unknown) => error);
      await reached.promise;
      await server.close();
      expect(await result).toBeInstanceOf(Error);
      expect(existsSync(b)).toBe(false);
      expect(
        readdirSync(dir).filter((name) => name.startsWith(".mesh-copy-")),
      ).toEqual([]);
    },
    15000,
  );
}
supported(
  "two devices transfer files and trees in both directions",
  async () => {
    const { other, configure, copy, signal, a, b } = await setup();
    const server = await answerDevices(other, 0, signal, undefined, true);
    try {
      configure(server.port);
      await expect(copy(a, "pc:" + b)).rejects.toThrow(/here.*not found/);
      await expect(copy("pc:" + a, b)).rejects.toThrow(/pc.*not found/);
      await expect(copy(a, "pc:" + b + "/x")).rejects.toThrow(/pc.*parent/);
      await expect(copy("pc:" + a, b + "/x")).rejects.toThrow(/here.*parent/);
      await expect(copy("pc:" + a + "/node-key.pem", b)).rejects.toThrow(
        /refused/,
      );
      if (process.platform === "linux" && process.getuid?.() !== 0) {
        writeFileSync(a + "locked", "private", { mode: 0 });
        try {
          await expect(copy("pc:" + a + "locked", b)).rejects.toThrow(
            /pc.*Permission denied/,
          );
        } finally {
          chmodSync(a + "locked", 0o600);
        }
      }
      const data = Buffer.from([0, 255, 3]);
      mkdirSync(a, { mode: 0o700 });
      mkdirSync(join(a, "empty"), { mode: 0o700 });
      writeFileSync(join(a, "字 a"), data);
      writeFileSync(join(a, "zero"), "");
      expect(await copy(a, "pc:" + b)).toMatchObject({ files: 2, bytes: 3 });
      await copy("pc:" + b, b + "2");
      expect(readFileSync(join(b + "2", "字 a"))).toEqual(data);
      expect(existsSync(join(b + "2", "empty"))).toBe(true);
      await copy(join(a, "字 a"), "pc:" + b + "3");
      await copy("pc:" + b + "3", b + "4");
      expect(readFileSync(b + "4")).toEqual(data);
      await expect(copy(a, "pc:" + b)).rejects.toThrow(/exist/);
    } finally {
      await server.close();
    }
  },
  30000,
);
supported(
  "ambiguous drives, two local and two remote operands are refused",
  async () => {
    const { copy } = await setup();
    for (const pair of [
      ["c:foo", "pc:b"],
      ["x", "y"],
      ["pc:x", "pc:y"],
    ])
      await expect(copy(pair[0]!, pair[1]!)).rejects.toThrow(/device|path/);
    await expect(
      copy("D:/x", "pc:b", () => Promise.reject(new Error())),
    ).rejects.toThrow(/reach/);
  },
  15000,
);
supported(
  "limits and unsafe entries stop before publication",
  async () => {
    const { a, b, copy, other, configure, signal } = await setup();
    const server = await answerDevices(other, 0, signal, undefined, true);
    try {
      configure(server.port);
      mkdirSync(a, { mode: 0o700 });
      const run = () => copy(a, "pc:" + b);
      for (const [name, make] of [
        ["node-key.pem", (path: string) => writeFileSync(path, "secret")],
        [
          "hard",
          (path: string) => {
            writeFileSync(a + "2", "x");
            linkSync(a + "2", path);
          },
        ],
        ["alias", (path: string) => symlinkSync(a, path, "junction")],
      ] as const) {
        make(join(a, name));
        await expect(run()).rejects.toThrow(
          name === "node-key.pem" ? /refused/ : /link or special file/i,
        );
        rmSync(join(a, name), { recursive: true });
      }
      writeFileSync(join(a, "x"), Buffer.alloc(983041));
      await expect(run()).rejects.toThrow("960 KiB");
      rmSync(join(a, "x"));
      for (let i = 0; i < 18; i++)
        writeFileSync(join(a, String(i)), Buffer.alloc(983040));
      await expect(run()).rejects.toThrow("16 MiB");
      for (let i = 0; i < 257; i++) writeFileSync(join(a, String(i)), "");
      await expect(run()).rejects.toThrow("Folder exceeds 256 entries.");
      expect(existsSync(b)).toBe(false);
    } finally {
      await server.close();
    }
  },
  30000,
);
supported(
  "a hostile listing, forged file or old listener cannot create a target",
  async () => {
    const { a, b, copy } = await setup();
    for (const [reply, pattern] of [
      [{ refused: "unknown_kind" }, /Update Forge/],
      [{ error: "disabled" }, /permission/],
      [{ error: "off" }, /Sharing/],
      [{ error: "too-many" }, /Folder exceeds 256 entries\./],
      [{ error: "copy-pending" }, /Copy already in progress in this folder\./],
      [{ hash: "bad", size: 0 }, /SHA-256/],
      ...["..", ".", "x/y", "C:", "x\\y", ""].map(
        (name) => [{ names: [name] }, /entry name/] as const,
      ),
    ] as const) {
      const mock: DeviceConnection = (_id, _signal, use) =>
        use({
          exchange: (raw) =>
            Promise.resolve(
              Buffer.from(
                JSON.stringify(
                  Buffer.from(raw).includes('"hello"') && !("refused" in reply)
                    ? { ok: true }
                    : reply,
                ) + "\n",
              ),
            ),
        });
      await expect(copy("pc:" + a, b, mock)).rejects.toThrow(pattern);
      expect(existsSync(b)).toBe(false);
    }
  },
  15000,
);
supported(
  "a lost write reply is unknown and never retried, while a target race preserves the winner",
  async () => {
    const { root, other, configure, signal, a, b, copy } = await setup();
    const server = await answerDevices(other, 0, signal, undefined, true);
    try {
      configure(server.port);
      writeFileSync(a, "source");
      let writes = 0;
      const intercept: DeviceConnection = (name, s, use) =>
        connectTrusted(root)(name, s, (channel) =>
          use({
            exchange: async (raw, cancel) => {
              const put = Buffer.from(raw).includes('"put"');
              if (put && ++writes === 2) writeFileSync(b + "2", "winner");
              const result = await channel.exchange(raw, cancel);
              if (put && writes === 1) throw new Error("lost");
              return result;
            },
          }),
        );
      await expect(copy(a, "pc:" + b, intercept)).rejects.toMatchObject({
        error: { code: "RESULT_UNKNOWN" },
      });
      expect(writes).toBe(1);
      expect(readFileSync(b, "utf8")).toBe("source");
      await expect(copy(a, "pc:" + b + "2", intercept)).rejects.toThrow();
      expect(readFileSync(b + "2", "utf8")).toBe("winner");
    } finally {
      await server.close();
    }
  },
  20000,
);
for (const mode of ["files", "pairing", "local pairing"])
  supported(
    "incomplete folder names received files after losing " + mode,
    async () => {
      const { root, other, configure, signal, a, b, copy, remote } =
        await setup();
      const server = await answerDevices(other, 0, signal, undefined, true);
      try {
        configure(server.port);
        mkdirSync(a, { mode: 0o700 });
        for (const name of ["first", "second"])
          writeFileSync(join(a, name), "ok");
        const intercept: DeviceConnection = (name, s, use) =>
          connectTrusted(root)(name, s, (channel) =>
            use({
              exchange: async (raw, cancel) => {
                const result = await channel.exchange(raw, cancel);
                if (Buffer.from(raw).includes('"put"'))
                  writeMeshNodeConfig(
                    mode === "local pairing" ? root : other,
                    mode === "files"
                      ? { ...remote, files: false }
                      : {
                          ...remote,
                          nodeId: mode === "local pairing" ? "me" : "pc",
                          peers: [],
                        },
                  );
                return result;
              },
            }),
          );
        await expect(copy(a, "pc:" + b, intercept)).rejects.toThrow(
          /incomplete.*first/,
        );
        expect(readFileSync(join(b, "first"), "utf8")).toBe("ok");
        expect(existsSync(join(b, "second"))).toBe(false);
      } finally {
        await server.close();
      }
    },
    20000,
  );

supported(
  "the five-minute deadline and Ctrl-C both preserve an uncertain write",
  async () => {
    const { root, a, b } = await setup();
    writeFileSync(a, "data");
    for (const timeout of [true, false]) {
      const stop = new AbortController();
      const deadline = new AbortController();
      const timer = spyOn(AbortSignal, "timeout").mockReturnValue(
        deadline.signal,
      );
      try {
        const connect: DeviceConnection = (_name, _s, use) =>
          use({
            exchange: (raw, signal) => {
              if (Buffer.from(raw).includes('"put"')) {
                (timeout ? deadline : stop).abort();
                signal.throwIfAborted();
              }
              return Promise.resolve(Buffer.from('{"ok":true}\n'));
            },
          });
        await expect(
          copyFiles(root, a, "pc:" + b, stop.signal, connect),
        ).rejects.toMatchObject({ error: { code: "RESULT_UNKNOWN" } });
        expect(timer).toHaveBeenCalledWith(300000);
      } finally {
        timer.mockRestore();
      }
    }
  },
  15000,
);
supported(
  "a refused source that never finishes closing holds neither the write nor the listener",
  async () => {
    const { other, signal, dir, b } = await setup();
    const server = await answerDevices(other, 0, signal, undefined, true);
    const peer = resolvePinnedPeer(readLiveMeshNodeConfig(other), "me")!;
    const closing = Promise.withResolvers<void>();
    const pending = server.files(peer, signal).create(
      b,
      {
        [Symbol.asyncIterator]() {
          return {
            next() {
              return Promise.resolve({
                done: false as const,
                value: Buffer.from("extra"),
              });
            },
            return() {
              closing.resolve();
              return new Promise<never>(() => {});
            },
          };
        },
      },
      0,
      "unused",
    );
    const result = pending.catch((error: unknown) => error);
    await closing.promise;
    expect(await result).toMatchObject({ message: "File access refused." });
    await server.close();
    expect(existsSync(b)).toBe(false);
    expect(
      readdirSync(dir).filter((name) => name.startsWith(".mesh-copy-")),
    ).toEqual([]);
  },
  15000,
);
supported(
  "one request can end before the listener drains the remaining stalled writes",
  async () => {
    const { other, signal, dir, b } = await setup();
    const server = await answerDevices(other, 0, signal, undefined, true);
    const peer = resolvePinnedPeer(readLiveMeshNodeConfig(other), "me")!;
    const request = new AbortController();
    const writes = [request.signal, signal, signal].map((current, i) => {
      const ready = Promise.withResolvers<void>();
      const pending = server.files(peer, current).create(
        b + i,
        {
          [Symbol.asyncIterator]() {
            return {
              next() {
                ready.resolve();
                return new Promise<never>(() => {});
              },
            };
          },
        },
        1,
        "unused",
      );
      return {
        ready: ready.promise,
        result: pending.catch((error: unknown) => error),
      };
    });
    const stages = () =>
      readdirSync(dir).filter((name) => name.startsWith(".mesh-copy-"));
    try {
      await Promise.all(writes.map((w) => w.ready));
      request.abort();
      expect(await writes[0]!.result).toMatchObject({ code: "cancelled" });
      expect(stages()).toHaveLength(2);
    } finally {
      await server.close();
    }
    expect(stages()).toEqual([]);
    for (const write of writes)
      expect(await write.result).toMatchObject({ code: "cancelled" });
    expect(stages()).toEqual([]);
    for (const i of writes.keys()) expect(existsSync(b + i)).toBe(false);
  },
  15000,
);
supported(
  "closing the listener drains a write stalled after five bytes",
  async () => {
    const { other, signal, dir, b } = await setup();
    const server = await answerDevices(other, 0, signal, undefined, true);
    const peer = resolvePinnedPeer(readLiveMeshNodeConfig(other), "me")!;
    const waiting = Promise.withResolvers<void>();
    let closed = false;
    let first = true;
    const source: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            if (first) {
              first = false;
              return { done: false, value: Buffer.from("hello") };
            }
            waiting.resolve();
            return new Promise<never>(() => {});
          },
          return() {
            closed = true;
            return Promise.resolve({ done: true as const, value: undefined });
          },
        };
      },
    };
    const pending = server.files(peer, signal).create(b, source, 10, "unused");
    let rejected = false;
    void pending.catch(() => {
      rejected = true;
    });
    await waiting.promise;
    expect(
      readdirSync(dir).some((name) => name.startsWith(".mesh-copy-")),
    ).toBe(true);
    await server.close();
    expect(closed).toBe(true);
    expect(rejected).toBe(true);
    expect(existsSync(b)).toBe(false);
    expect(
      readdirSync(dir).some((name) => name.startsWith(".mesh-copy-")),
    ).toBe(false);
  },
  15000,
);
test.skipIf(process.platform !== "linux")(
  "copy explains how to fix a group-writable destination",
  async () => {
    const { other, signal, configure, copy, a, b } = await setup();
    const server = await answerDevices(other, 0, signal, undefined, true);
    try {
      configure(server.port);
      writeFileSync(a, "hello");
      mkdirSync(b);
      chmodSync(b, 0o775);
      await expect(copy(a, "pc:" + join(b, "file"))).rejects.toThrow(
        /pc.*writable.*chmod go-w/,
      );
      expect(readdirSync(b)).toEqual([]);
    } finally {
      await server.close();
    }
  },
  15000,
);

for (const fault of ["cancel", "change", "link", "existing"])
  supported(
    "a copy refuses " + fault + " without publishing partial data",
    async () => {
      const { root, other, configure, signal, a, b, dir } = await setup();
      const stop = new AbortController();
      const server = await answerDevices(other, 0, signal, undefined, true);
      const chunk = linuxDeviceFs.readChunk;
      const read = spyOn(linuxDeviceFs, "readChunk");
      try {
        configure(server.port);
        writeFileSync(a, Buffer.alloc(524288));
        if (fault === "existing") writeFileSync(b, "winner");
        read.mockImplementationOnce((fd, buf, n) => {
          const count = chunk(fd, buf, n);
          if (fault === "cancel") stop.abort();
          if (fault === "change") writeFileSync(a, Buffer.alloc(524288, 1));
          if (fault === "link") linkSync(a, a + "2");
          return count;
        });
        await expect(
          copyFiles(root, "pc:" + a, b, stop.signal, connectTrusted(root)),
        ).rejects.toThrow();
        if (fault === "existing")
          expect(readFileSync(b, "utf8")).toBe("winner");
        else {
          expect(read).toHaveBeenCalled();
          expect(existsSync(b)).toBe(false);
        }
        expect(
          readdirSync(dir).filter((name) => name.startsWith(".mesh-copy-")),
        ).toEqual([]);
      } finally {
        read.mockRestore();
        await server.close();
      }
    },
    15000,
  );

supported(
  "a directory swapped for a junction after inspection cannot redirect reads",
  async () => {
    const { root, other, configure, signal, a, b, copy } = await setup();
    const server = await answerDevices(other, 0, signal, undefined, true);
    try {
      configure(server.port);
      mkdirSync(a);
      writeFileSync(join(a, "item"), "private");
      let swapped = false;
      const intercept: DeviceConnection = (name, s, use) =>
        connectTrusted(root)(name, s, (channel) =>
          use({
            exchange: async (raw, cancel) => {
              if (!swapped && Buffer.from(raw).includes('"get"')) {
                renameSync(a, a + "2");
                symlinkSync(a + "2", a, "junction");
                swapped = true;
              }
              return channel.exchange(raw, cancel);
            },
          }),
        );
      await expect(copy("pc:" + a, b, intercept)).rejects.toThrow();
      expect(swapped).toBe(true);
      expect(existsSync(b)).toBe(false);
    } finally {
      await server.close();
    }
  },
  15000,
);

test.skipIf(process.platform !== "win32")(
  "a Windows receiver refuses backslash names and Windows alias names from Linux",
  async () => {
    const { other, signal, a } = await setup();
    const peer = resolvePinnedPeer(readLiveMeshNodeConfig(other), "me")!;
    const handle = answerCopy(other, true);
    mkdirSync(a, { mode: 0o700 });
    const data = Buffer.from("x");
    const send = (op: string, path: string, body = Buffer.alloc(0)) =>
      handle(
        Buffer.concat([
          Buffer.from(copyPrefix),
          Buffer.from(
            JSON.stringify({
              op,
              path,
              ...(op === "put"
                ? {
                    size: body.length,
                    hash: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
                  }
                : {}),
            }) + "\n",
          ),
          body,
        ]),
        peer,
        signal,
      );
    for (const name of [
      "a\\b",
      "CON",
      "con.txt",
      "PRN",
      "AUX",
      "NUL",
      "COM1",
      "LPT1",
      "CONIN$",
      "CONOUT$",
      "data.",
      "data ",
      "data::$DATA",
    ]) {
      const reply = JSON.parse(
        (await send("put", a + "/" + name, data)).toString().trim(),
      ) as { error?: string };
      expect(reply.error).toBe(name === "a\\b" ? "denied" : "permission");
      expect(readdirSync(a)).toEqual([]);
    }
  },
  15000,
);

supported(
  "answerCopy refuses get when read byte length mismatches described size",
  async () => {
    const { other, signal, a } = await setup();
    const peer = resolvePinnedPeer(readLiveMeshNodeConfig(other), "me")!;
    const handle = answerCopy(other, true, () => ({
      probe: () => Promise.resolve(true),
      describe: () => Promise.resolve(5),
      read: () => Promise.resolve(Buffer.from("abc")),
      create: () => Promise.resolve(),
    }));
    const raw = await handle(
      Buffer.concat([
        Buffer.from(copyPrefix),
        Buffer.from(JSON.stringify({ op: "get", path: a }) + "\n"),
      ]),
      peer,
      signal,
    );
    expect(JSON.parse(raw.toString().trim())).toEqual({ error: "changed" });
  },
  15000,
);

supported(
  "copying a folder with a git repository refuses the autorun entry with path and reason",
  async () => {
    const { other, configure, copy, signal, a, b, dir } = await setup();
    const server = await answerDevices(other, 0, signal, undefined, true);
    try {
      configure(server.port);
      mkdirSync(join(a, ".git", "hooks"), { recursive: true, mode: 0o700 });
      writeFileSync(join(a, "README.md"), "hi");
      writeFileSync(join(a, ".git", "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(a, ".git", "config"), "[core]\n");
      writeFileSync(join(a, ".git", "hooks", "pre-commit"), "#!/bin/sh\n");
      await expect(copy(a, "pc:" + b)).rejects.toThrow(
        /pc: Cannot create a file or folder the system or shell runs automatically\. Entry: "\.git"/,
      );
      expect(existsSync(join(b, ".git", "config"))).toBe(false);
      expect(existsSync(join(b, ".git", "hooks", "pre-commit"))).toBe(false);
      const remoteTarget = join(dir, ".mcp.json");
      const remoteError = await copy(
        join(a, "README.md"),
        "pc:" + remoteTarget,
      ).then(
        () => "",
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      );
      expect(remoteError).toContain(
        "pc: Cannot create a file or folder the system or shell runs automatically.",
      );
      expect(remoteError).not.toContain("Path:");
      expect(remoteError).not.toContain(homedir());
      expect(remoteError).not.toContain(remoteTarget);
      expect(existsSync(remoteTarget)).toBe(false);
      const localDir = join(dir, "local");
      mkdirSync(localDir, { mode: 0o700 });
      const localTarget = join(localDir, ".mcp.json");
      const localError = await copy(
        "pc:" + join(a, "README.md"),
        localTarget,
      ).then(
        () => "",
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      );
      expect(localError).toContain(
        "here: Cannot create a file or folder the system or shell runs automatically.",
      );
      expect(localError).not.toContain("Path:");
      expect(localError).not.toContain(homedir());
      expect(localError).not.toContain(localTarget);
      expect(existsSync(localTarget)).toBe(false);
    } finally {
      await server.close();
    }
  },
  30000,
);
