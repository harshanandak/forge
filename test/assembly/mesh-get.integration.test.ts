import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  truncateSync,
  writeFileSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";
import { destination, safeName } from "../../src/adapters/fs/durable-io.ts";
import type { DeviceConnection } from "../../src/assembly/artifact-transfer/connect.ts";
import { writeMeshNodeConfig } from "../../src/assembly/mesh-config.ts";
import { answerGet, getFile, getPrefix } from "../../src/assembly/mesh-get.ts";
import { devices } from "./mesh-devices.ts";

function setup() {
  const fleet = devices();
  const { root } = fleet.device("desk");
  writeMeshNodeConfig(root, { v: 1, files: true });
  const source = join(fleet.folder, "data");
  const folder = join(fleet.folder, "out");
  mkdirSync(folder);
  const target = join(folder, "data");
  const peer = {
    nodeId: "laptop",
    role: "worker" as const,
    publicKey: generateKeyPairSync("ed25519").publicKey,
  };
  const handle = answerGet(root);
  const offsets: number[] = [];
  const controller = new AbortController();
  const pauses: number[] = [];
  let sessions = 0;
  function copy(
    before: () => void = () => {},
    replace = false,
    start: (session: number) => void = () => {},
    piece: (attempt: number) => void = () => {},
  ) {
    const connect: DeviceConnection = async (_device, _signal, use) => {
      start(++sessions);
      return use({
        async exchange(request, signal) {
          const { offset } = JSON.parse(
            Buffer.from(request).toString().slice(getPrefix.length),
          ) as { offset: number };
          offsets.push(offset);
          piece(offsets.length);
          if (offsets.length === 2) before();
          return handle(request, peer, signal);
        },
      });
    };
    return getFile(
      connect,
      controller.signal,
      { name: "desk", path: source, local: folder, replace },
      (ms) => {
        pauses.push(ms);
        return Promise.resolve();
      },
    );
  }
  return {
    source,
    folder,
    target,
    root,
    copy,
    offsets,
    pauses,
    controller,
    sessions: () => sessions,
    remove: () => fleet.remove(),
  };
}
test("a broken connection resumes at the first unwritten byte", async () => {
  const f = setup();
  try {
    const data = randomBytes(5_000_000);
    writeFileSync(f.source, data);
    expect(
      await f.copy(() => {
        throw new Error("dropped");
      }),
    ).toEqual({ path: f.target, bytes: data.length, grew: false });
    expect(f.sessions()).toBe(2);
    expect(f.offsets[1]).toBeGreaterThan(0);
    expect(f.offsets[2]).toBe(f.offsets[1]);
    expect(readFileSync(f.target).equals(data)).toBe(true);
  } finally {
    f.remove();
  }
}, 15000);
test("an empty file replaces an existing file only on request", async () => {
  const f = setup();
  try {
    writeFileSync(f.source, "");
    writeFileSync(f.target, "keep");
    await expect(f.copy()).rejects.toThrow("exists");
    expect(readFileSync(f.target, "utf8")).toBe("keep");
    expect(await f.copy(undefined, true)).toEqual({
      path: f.target,
      bytes: 0,
      grew: false,
    });
    expect(readFileSync(f.target).length).toBe(0);
  } finally {
    f.remove();
  }
}, 15000);
test("a growing file finishes at the first length", async () => {
  const f = setup();
  try {
    const data = randomBytes(2100000);
    writeFileSync(f.source, data);
    expect(await f.copy(() => appendFileSync(f.source, "extra"))).toEqual({
      path: f.target,
      bytes: data.length,
      grew: true,
    });
    expect(readFileSync(f.target).equals(data)).toBe(true);
  } finally {
    f.remove();
  }
}, 15000);
test("exclusive publication preserves a file created mid-copy", async () => {
  const f = setup();
  try {
    writeFileSync(f.source, Buffer.alloc(2100000));
    await expect(f.copy(() => writeFileSync(f.target, "mine"))).rejects.toThrow(
      "exists",
    );
    expect(readFileSync(f.target, "utf8")).toBe("mine");
    expect(readdirSync(f.folder)).toEqual(["data"]);
  } finally {
    f.remove();
  }
}, 15000);
for (const action of ["shrink", "replace", "rewrite", "off", "cancel"]) {
  test(
    action + " during transfer leaves no temporary or final file",
    async () => {
      const f = setup();
      try {
        writeFileSync(f.source, Buffer.alloc(2100000));
        const pending = f.copy(() => {
          if (action === "off")
            writeMeshNodeConfig(f.root, { v: 1, files: false });
          if (action === "cancel") f.controller.abort(new Error("cancelled"));
          if (action === "shrink") truncateSync(f.source, 1);
          if (action === "rewrite") {
            writeFileSync(f.source, Buffer.alloc(2100000, 1));
            utimesSync(f.source, 10, 10);
          }
          if (action === "replace") {
            renameSync(f.source, f.source + ".old");
            writeFileSync(f.source, Buffer.alloc(2100000));
          }
        });
        await expect(pending).rejects.toThrow(
          action === "off"
            ? "turned off"
            : action === "cancel"
              ? "cancelled"
              : "changed",
        );
        expect(f.pauses).toEqual([]);
        expect(readdirSync(f.folder)).toEqual([]);
      } finally {
        f.remove();
      }
    },
    15000,
  );
}
test("folders are refused", async () => {
  const f = setup();
  try {
    mkdirSync(f.source);
    await expect(f.copy()).rejects.toThrow("regular file");
  } finally {
    f.remove();
  }
}, 10000);
test.skipIf(process.platform === "win32")(
  "a pipe needs no writer to be refused",
  async () => {
    const f = setup();
    try {
      execFileSync("mkfifo", [f.source]);
      await expect(f.copy()).rejects.toThrow("regular file");
    } finally {
      f.remove();
    }
  },
  5000,
);
test("Windows implicit names cannot select devices or streams", () => {
  for (const name of [
    "a:b.txt",
    "NUL",
    "con.log",
    "LPT1",
    "COM²",
    "bad.",
    "bad ",
    "..\\x",
  ])
    expect(safeName(name, true)).toBe(false);
  expect(safeName("ok.txt", true)).toBe(true);
}, 5000);
test("a first connection failure stops immediately", async () => {
  const f = setup();
  try {
    await expect(
      f.copy(undefined, false, () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
    expect(f.sessions()).toBe(1);
    expect(f.pauses).toEqual([]);
  } finally {
    f.remove();
  }
}, 5000);
test("five reconnections per piece start afresh after progress", async () => {
  const f = setup();
  try {
    writeFileSync(f.source, Buffer.alloc(3000000));
    const drop = () => {
      throw new Error("drop");
    };
    await expect(
      f.copy(
        drop,
        false,
        (n) => {
          if (n !== 1 && n !== 6 && n !== 7) drop();
        },
        (attempt) => {
          if (attempt === 4) drop();
        },
      ),
    ).resolves.toEqual({ path: f.target, bytes: 3000000, grew: false });
    expect(f.pauses).toEqual([1000, 2000, 4000, 8000, 8000, 1000]);
  } finally {
    f.remove();
  }
}, 15000);
test("six consecutive drops abandon the temporary file", async () => {
  const f = setup();
  try {
    writeFileSync(f.source, Buffer.alloc(2100000));
    const drop = () => {
      throw new Error("drop");
    };
    await expect(
      f.copy(drop, false, (n) => {
        if (n > 1) drop();
      }),
    ).rejects.toThrow("drop");
    expect(f.pauses).toEqual([1000, 2000, 4000, 8000, 8000]);
    expect(f.sessions()).toBe(6);
    expect(readdirSync(f.folder)).toEqual([]);
  } finally {
    f.remove();
  }
}, 15000);
for (const race of [false, true])
  test(
    "a disk without hard links preserves exclusive creation, race=" +
      String(race),
    () => {
      const f = setup();
      try {
        const out = destination(
          f.target,
          "data",
          false,
          () => {},
          () => {
            if (race) writeFileSync(f.target, "mine");
            throw Object.assign(new Error("unsupported"), { code: "EPERM" });
          },
        );
        try {
          out.write(Buffer.from("copy"));
          if (race) expect(() => out.finish()).toThrow(/EEXIST/);
          else out.finish();
        } finally {
          out.dispose();
        }
        expect(readFileSync(f.target, "utf8")).toBe(race ? "mine" : "copy");
        expect(readdirSync(f.folder)).toEqual(["data"]);
      } finally {
        f.remove();
      }
    },
    5000,
  );
