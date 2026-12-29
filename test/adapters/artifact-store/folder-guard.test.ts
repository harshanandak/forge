import { expect, setDefaultTimeout, test, spyOn } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  utimesSync,
} from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  folderArtifactStore,
  type ArtifactFolderGuard,
} from "../../../src/adapters/fs/artifact-fs/index.ts";
import { windowsPrivateFiles } from "../../../src/adapters/process/windows-acl.ts";
import { privateArtifactStore } from "../../../src/assembly/artifact-folder.ts";
import { conformance } from "./suite.ts";

setDefaultTimeout(30_000);
const data = new Uint8Array([0, 255, 4]);
const options = {
  expectedDigest: "sha256:" + createHash("sha256").update(data).digest("hex"),
  maxBytes: data.length,
};

function temporary() {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), "forge-blob-"));
  const root = join(parent, "store");
  return {
    parent,
    root,
    names: () => (existsSync(root) ? readdirSync(root) : []),
    change: (key: string) => writeFileSync(join(root, key), "bad"),
    close: () => rmSync(parent, { recursive: true, force: true }),
  };
}

function linkedDevice() {
  const f = temporary();
  const link = join(f.parent, "link");
  const device = join(f.parent, "device");
  mkdirSync(device);
  symlinkSync(device, link, "junction");
  return {
    ...f,
    link,
    device,
    store: privateArtifactStore(join(link, "store")),
  };
}

test("a linked device parent supports private puts and gets", async () => {
  const f = linkedDevice();
  try {
    const key = randomUUID();
    await f.store.put(key, data, options);
    expect((await f.store.get(key, options)).body).toEqual(data);
    expect(readFileSync(join(f.device, "store", key))).toEqual(
      Buffer.from(data),
    );
  } finally {
    f.close();
  }
});

test("a linked device parent never permits a linked store", async () => {
  const f = linkedDevice();
  try {
    expect(await f.store.stat(randomUUID())).toBeUndefined();
    mkdirSync(f.root, { mode: 0o700 });
    symlinkSync(f.root, join(f.device, "store"), "junction");
    await refusedWithoutPath(
      f.store.put(randomUUID(), data, options),
      f.parent,
    );
    const reopened = privateArtifactStore(join(f.link, "store"));
    await refusedWithoutPath(
      reopened.put(randomUUID(), data, options),
      f.parent,
    );
    expect(f.names()).toEqual([]);
  } finally {
    f.close();
  }
});

test("retargeting a linked device parent during upload cannot redirect later access", async () => {
  const f = linkedDevice();
  try {
    const key = randomUUID();
    mkdirSync(f.root);
    await f.store.put(key, data, {
      ...options,
      beforePublish() {
        rmSync(f.link);
        symlinkSync(f.root, f.link, "junction");
      },
    });
    expect((await f.store.get(key, options)).body).toEqual(data);
    await f.store.put(randomUUID(), data, options);
    expect(f.names()).toEqual([]);
  } finally {
    f.close();
  }
});

type Call = "open" | "create" | "stage" | "stored";
function guarded() {
  const folder = temporary();
  const calls: Call[] = [];
  let refused: Call | undefined;
  function record(call: Call, path: string) {
    calls.push(call);
    if (call === refused) throw new Error(`refused ${path}`);
  }
  const guard: ArtifactFolderGuard = {
    directory: (path, created) => record(created ? "create" : "open", path),
    file(path) {
      record(basename(path).startsWith(".stage-") ? "stage" : "stored", path);
      if (lstatSync(path).nlink !== 1) throw new Error(`linked ${path}`);
    },
  };
  return {
    ...folder,
    calls,
    refuse: (call: Call | undefined) => (refused = call),
    store: folderArtifactStore(folder.root, process.platform, guard),
  };
}

async function refusedWithoutPath(run: Promise<unknown>, parent: string) {
  const error = await run.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toMatchObject({ code: "BLOB_UNAVAILABLE" });
  const shown = Bun.inspect(error) + String((error as Error).cause);
  expect(shown).not.toContain(basename(parent));
}

for (const call of ["create", "stage"] as const)
  test(`a refused ${call} check publishes nothing and hides the path`, async () => {
    const f = guarded();
    try {
      f.refuse(call);
      await refusedWithoutPath(
        f.store.put(randomUUID(), data, options),
        f.parent,
      );
      expect(f.names()).toEqual([]);
      expect(f.calls).toContain(call);
    } finally {
      f.close();
    }
  });

const operations = {
  stat: (f, key) => f.store.stat(key),
  "batch stat": (f, key) => f.store.batchStat([key]),
  get: (f, key) => f.store.get(key, options),
  delete: (f, key) => f.store.delete(key),
  "repeated put": (f, key) => f.store.put(key, data, options),
} satisfies Record<
  string,
  (f: ReturnType<typeof guarded>, key: string) => Promise<unknown>
>;
for (const [name, run] of Object.entries(operations))
  for (const call of ["open", "stored"] as const)
    test(`a refused ${call} check stops ${name}, keeps the file and hides the path`, async () => {
      const f = guarded();
      const key = randomUUID();
      try {
        await f.store.put(key, data, options);
        f.refuse(call);
        await refusedWithoutPath(run(f, key), f.parent);
        expect(f.names()).toEqual([key]);
        f.refuse(undefined);
        expect((await f.store.get(key, options)).body).toEqual(data);
      } finally {
        f.close();
      }
    });

test("a reader and a repeated put wait for a publisher to drop its staged name", async () => {
  const f = guarded();
  const key = randomUUID();
  try {
    await f.store.put(key, data, options);
    const stage = join(f.root, `.stage-${process.pid}-${randomUUID()}`);
    linkSync(join(f.root, key), stage);
    const reading = f.store.get(key, options);
    unlinkSync(stage);
    expect((await reading).body).toEqual(data);
    async function* parts() {
      yield Promise.resolve(data);
      linkSync(join(f.root, key), stage);
      setTimeout(() => unlinkSync(stage), 1);
    }
    expect((await f.store.put(key, parts(), options)).created).toBe(false);
  } finally {
    f.close();
  }
});

for (const [name, run] of Object.entries(operations))
  test(`${name} refuses a folder that stops being private while it waits for a publisher`, async () => {
    const f = guarded();
    const key = randomUUID();
    try {
      await f.store.put(key, data, options);
      const stage = join(f.root, `.stage-${process.pid}-${randomUUID()}`);
      linkSync(join(f.root, key), stage);
      const waiting = refusedWithoutPath(run(f, key), f.parent);
      f.refuse("open");
      unlinkSync(stage);
      await waiting;
      expect(f.names()).toEqual([key]);
    } finally {
      f.close();
    }
  });

test("a delete that is stopped while it waits for a publisher keeps the file", async () => {
  const f = guarded();
  const key = randomUUID();
  try {
    await f.store.put(key, data, options);
    const stage = join(f.root, `.stage-${process.pid}-${randomUUID()}`);
    linkSync(join(f.root, key), stage);
    const control = new AbortController();
    const waiting = refusedWithoutPath(
      f.store.delete(key, () => control.signal.throwIfAborted()),
      f.parent,
    );
    control.abort();
    unlinkSync(stage);
    await waiting;
    expect(f.names()).toEqual([key]);
  } finally {
    f.close();
  }
});

test("a staged name left behind makes the file unavailable and is not removed", async () => {
  const f = guarded();
  const key = randomUUID();
  try {
    await f.store.put(key, data, options);
    const stage = `.stage-2147483647-${randomUUID()}`;
    linkSync(join(f.root, key), join(f.root, stage));
    await refusedWithoutPath(f.store.get(key, options), f.parent);
    expect(f.names().sort()).toEqual([stage, key].sort());
  } finally {
    f.close();
  }
});

test("a new upload removes what a stopped upload left behind and nothing else", async () => {
  const f = guarded();
  const [published, key] = [randomUUID(), randomUUID()];
  const gone = 2147483647;
  const old = new Date(Date.now() - 2 * 3_600_000);
  const leave = (name: string, time: Date) => {
    writeFileSync(join(f.root, name), "partial");
    utimesSync(join(f.root, name), time, time);
    return name;
  };
  try {
    await f.store.put(published, data, options);
    leave(`.stage-${gone}-${randomUUID()}`, old);
    const linked = join(f.root, `.stage-${gone}-${randomUUID()}`);
    linkSync(join(f.root, published), linked);
    utimesSync(linked, old, old);
    const folder = `.stage-${gone}-${randomUUID()}`;
    mkdirSync(join(f.root, folder));
    utimesSync(join(f.root, folder), old, old);
    const kept = [
      folder,
      leave(`.stage-${gone}-${randomUUID()}`, new Date()),
      leave(`.stage-${process.pid}-${randomUUID()}`, old),
      leave(`.stage-9999999999-${randomUUID()}`, old),
      leave(`.stage-${gone}-notes`, old),
      leave("notes.txt", old),
    ];
    expect(await f.store.put(key, data, options)).toMatchObject({
      created: true,
    });
    expect(f.names().sort()).toEqual([...kept, published, key].sort());
    expect((await f.store.get(published, options)).body).toEqual(data);
  } finally {
    f.close();
  }
});

test("an upload succeeds when the folder's names can't be listed", async () => {
  const f = guarded();
  const key = randomUUID();
  const listing = spyOn(fs, "readdirSync").mockImplementation(() => {
    throw Object.assign(new Error("refused"), { code: "EACCES" });
  });
  try {
    expect(await f.store.put(key, data, options)).toMatchObject({
      created: true,
    });
    expect(listing).toHaveBeenCalled();
  } finally {
    listing.mockRestore();
    f.close();
  }
});

if (process.platform === "win32") {
  conformance(() => {
    const folder = temporary();
    return { ...folder, store: privateArtifactStore(folder.root) };
  });

  test("Windows refuses an existing folder open to everyone and leaves its access list alone", async () => {
    const f = temporary();
    try {
      mkdirSync(f.root);
      const native = windowsPrivateFiles();
      native.protect(f.root, `D:P(A;OICI;FA;;;${native.sid})(A;OICI;FR;;;WD)`);
      const before = native.read(f.root);
      const store = privateArtifactStore(f.root);
      const key = randomUUID();
      await refusedWithoutPath(store.put(key, data, options), f.parent);
      await refusedWithoutPath(store.stat(key), f.parent);
      expect(native.read(f.root)).toBe(before);
      expect(f.names()).toEqual([]);
    } finally {
      f.close();
    }
  });

  test("Windows refuses a stored file that lets everyone read", async () => {
    const f = temporary();
    try {
      const native = windowsPrivateFiles();
      const store = privateArtifactStore(f.root);
      const key = randomUUID();
      await store.put(key, data, options);
      const path = join(f.root, key);
      native.protect(path, `D:P(A;;FA;;;${native.sid})(A;;FR;;;WD)`);
      await refusedWithoutPath(store.stat(key), f.parent);
      await refusedWithoutPath(store.get(key, options), f.parent);
      await refusedWithoutPath(store.delete(key), f.parent);
      expect(new Uint8Array(readFileSync(path))).toEqual(data);
    } finally {
      f.close();
    }
  });
}
